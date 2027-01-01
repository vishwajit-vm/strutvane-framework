/**
 * The pieces behind the RFC-0046 extras that need no database: the CSV cell writer (formula
 * injection, quoting, numeric columns), the query narrowing of options/count/export, batch body
 * reading and its limits, per-item issue paths, and the export stream (backpressure, the row cap,
 * the idle deadline, an error after the first byte).
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { Logger } from '../../src/contracts/logger.ts'
import { ForbiddenError, ValidationError } from '../../src/core/errors/errors.ts'
import { configureOrm, ormConfig } from '../../src/database/orm/config.ts'
import { csvCell, csvLine } from '../../src/http/app/csv.ts'
import {
  bulkForbidden,
  type ExportBatch,
  exportStream,
  isKeyValue,
  isRefusal,
  itemIssues,
  narrowQuery,
  readBatch,
} from '../../src/http/app/resource-extras-support.ts'

const issuesOf = (work: () => unknown): readonly unknown[] => {
  try {
    work()
  } catch (error) {
    if (error instanceof ValidationError) return error.issues
    throw error
  }
  throw new Error('expected a ValidationError')
}

describe('csvCell (CSV injection, RFC-0046 §4.3)', () => {
  it('neutralises every formula start in text', () => {
    for (const start of ['=', '+', '-', '@', '\t', '\r'])
      expect(csvCell(`${start}HYPERLINK("http://x")`).replace(/^"/, '')).toMatch(/^'/)
  })

  it('keeps plain numbers of numeric columns as numbers, and neutralises them in text columns', () => {
    expect(csvCell('-12.50', true)).toBe('-12.50')
    expect(csvCell(-3)).toBe('-3')
    expect(csvCell('-12.50')).toBe("'-12.50")
    // A numeric column whose value is not a plain number is text like any other.
    expect(csvCell('-1+2', true)).toBe("'-1+2")
  })

  it('quotes cells with quotes, commas and line breaks (RFC 4180)', () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""')
    expect(csvCell('two\nlines')).toBe('"two\nlines"')
    expect(csvCell('=a,b')).toBe(`"'=a,b"`)
  })

  it('writes null as empty, booleans and dates as values, objects as JSON', () => {
    expect(csvCell(null)).toBe('')
    expect(csvCell(undefined)).toBe('')
    expect(csvCell(true)).toBe('true')
    expect(csvCell(new Date('2027-01-01T00:00:00Z'))).toBe('2027-01-01T00:00:00.000Z')
    expect(csvCell({ a: '=1' })).toBe('"{""a"":""=1""}"')
    expect(csvCell(['-x'])).toBe('"[""-x""]"')
  })

  it('never leaves a formula start in any text cell (property)', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const cell = csvCell(text)
        const unquoted = cell.startsWith('"') ? cell.slice(1) : cell
        expect(/^[=+\-@\t\r]/.test(unquoted)).toBe(false)
      }),
    )
  })

  it('neutralises a formula after a separator a spreadsheet may split at (semicolon locales)', () => {
    expect(csvCell("x;=cmd|' /C calc'!A0")).toBe(`"x;'=cmd|' /C calc'!A0"`)
    expect(csvCell('a\t@SUM(1)')).toBe(`"a\t'@SUM(1)"`)
    expect(csvCell('1,-2')).toBe(`"1,'-2"`)
    expect(csvCell('a;b')).toBe('"a;b"')
    expect(csvCell('a; -b')).toBe('"a; -b"')
  })

  it('never leaves a formula start after any separator (property)', () => {
    const piece = fc.constantFrom('=', '+', '-', '@', ';', ',', '\t', 'a', '1', ' ', '"')
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 12 }).map((parts) => parts.join('')),
        (text) => {
          const cell = csvCell(text)
          const inner = cell.startsWith('"') ? cell.slice(1, -1) : cell
          for (const part of inner.split(/[;,\t]/)) expect(/^[=+\-@]/.test(part), cell).toBe(false)
        },
      ),
    )
  })

  it('ends every line with CRLF', () => {
    expect(csvLine(['id', '=x'])).toBe("id,'=x\r\n")
  })
})

describe('narrowQuery', () => {
  it('keeps allowed names and filters, refuses the rest with unknown_parameter', () => {
    const query = new URLSearchParams('search=a&filter[status]=open&filter[id][in][]=1')
    expect(narrowQuery(query, new Set(['search']), true).toString()).toBe(query.toString())
    expect(
      issuesOf(() =>
        narrowQuery(new URLSearchParams('include=x&page[total]=true'), new Set(['search']), true),
      ),
    ).toEqual([
      { path: ['query', 'include'], code: 'unknown_parameter', params: { name: 'include' } },
      {
        path: ['query', 'page[total]'],
        code: 'unknown_parameter',
        params: { name: 'page[total]' },
      },
    ])
    expect(
      issuesOf(() => narrowQuery(new URLSearchParams('filter[a]=1'), new Set(), false)),
    ).toHaveLength(1)
  })
})

describe('readBatch', () => {
  it('reads { data: [...] } and { ids: [...] }', () => {
    expect(readBatch({ data: [{ a: 1 }] }, 'data', 5)).toEqual([{ a: 1 }])
    expect(readBatch({ ids: [1, 'x'] }, 'ids', 5)).toEqual([1, 'x'])
  })

  it('refuses other shapes, an empty batch and one past the limit', () => {
    for (const body of [null, [], { data: {} }, { ids: [1] }, { data: [], extra: 1 }, 'x'])
      expect(issuesOf(() => readBatch(body, 'data', 5))).toEqual([
        { path: [], code: 'invalid_body' },
      ])
    expect(issuesOf(() => readBatch({ data: [] }, 'data', 5))).toEqual([
      { path: ['data'], code: 'batch_empty' },
    ])
    expect(issuesOf(() => readBatch({ ids: [1, 2, 3] }, 'ids', 2))).toEqual([
      { path: ['ids'], code: 'batch_too_large', params: { max: 2 } },
    ])
  })
})

describe('batch errors', () => {
  it('re-address an item issue under its place in the batch', () => {
    const error = new ValidationError([{ path: ['email'], code: 'unique' }])
    expect(itemIssues(error, ['data', 3])).toEqual([{ path: ['data', 3, 'email'], code: 'unique' }])
  })

  it('treat any 403 as a refusal and name the refused item', () => {
    expect(isRefusal(new ForbiddenError())).toBe(true)
    expect(isRefusal(new ValidationError([{ path: [], code: 'x' }]))).toBe(false)
    expect(isRefusal(new Error('x'))).toBe(false)
    const refused = bulkForbidden(2, new ForbiddenError())
    expect(refused.code).toBe('bulk_forbidden')
    expect(refused.status).toBe(403)
    expect(refused.params).toEqual({ index: 2 })
  })

  it('accept strings and safe integers as ids', () => {
    expect(isKeyValue(1)).toBe(true)
    expect(isKeyValue('a')).toBe(true)
    expect(isKeyValue('')).toBe(false)
    expect(isKeyValue(1.5)).toBe(false)
    expect(isKeyValue({})).toBe(false)
  })
})

/** A logger that remembers what it was told. */
function memoryLogger(): Logger & { readonly lines: string[] } {
  const lines: string[] = []
  const write = (message: string): void => {
    lines.push(message)
  }
  const logger: Logger & { readonly lines: string[] } = {
    lines,
    trace: write,
    debug: write,
    info: write,
    warn: write,
    error: write,
    fatal: write,
    child: () => logger,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  return logger
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return await new Response(stream).text()
}

describe('exportStream', () => {
  const pages =
    (batches: readonly ExportBatch[], asked: number[]) =>
    async (number: number): Promise<ExportBatch> => {
      asked.push(number)
      return batches[number - 1] ?? { rows: [], last: true }
    }
  const base = {
    columns: ['id', 'name'],
    numeric: [true, false],
    maxRows: 100,
    totalTimeoutMs: 60_000,
    idleTimeoutMs: 60_000,
    resource: 'customers',
  }

  it('writes a CSV header and every row, reading pages only as they are taken', async () => {
    const asked: number[] = []
    const stream = exportStream({
      ...base,
      format: 'csv',
      logger: memoryLogger(),
      page: pages(
        [
          { rows: [{ id: 1, name: '=evil' }], last: false },
          { rows: [], last: false }, // every row refused by view: not the end
          { rows: [{ id: 2, name: 'Bolt' }], last: true },
        ],
        asked,
      ),
    })
    // Nothing beyond the first page is read before the client reads.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(asked.length).toBeLessThanOrEqual(1)
    expect(await readAll(stream)).toBe("id,name\r\n1,'=evil\r\n2,Bolt\r\n")
    expect(asked).toEqual([1, 2, 3])
  })

  it('writes the JSON envelope and stops at the row cap', async () => {
    const asked: number[] = []
    const stream = exportStream({
      ...base,
      format: 'json',
      maxRows: 3,
      logger: memoryLogger(),
      page: pages(
        [
          { rows: [{ id: 1 }, { id: 2 }], last: false },
          { rows: [{ id: 3 }, { id: 4 }], last: false },
          { rows: [{ id: 5 }], last: true },
        ],
        asked,
      ),
    })
    expect(JSON.parse(await readAll(stream))).toEqual({ data: [{ id: 1 }, { id: 2 }, { id: 3 }] })
    expect(asked).toEqual([1, 2])
  })

  it('aborts (never closes cleanly) when a later page fails, and logs it', async () => {
    const logger = memoryLogger()
    const stream = exportStream({
      ...base,
      format: 'csv',
      logger,
      page: async (number) => {
        if (number === 2) throw new Error('connection lost')
        return { rows: [{ id: 1, name: 'a' }], last: false }
      },
    })
    await expect(readAll(stream)).rejects.toThrow()
    expect(logger.lines.join('\n')).toMatch(/aborted/)
  })

  it('cuts off a client that stops reading (idle deadline)', async () => {
    const logger = memoryLogger()
    const stream = exportStream({
      ...base,
      format: 'csv',
      idleTimeoutMs: 30,
      logger,
      page: async () => ({ rows: [{ id: 1, name: 'a' }], last: false }),
    })
    const reader = stream.getReader()
    await reader.read()
    await reader.read()
    await new Promise((resolve) => setTimeout(resolve, 120))
    await expect(
      (async () => {
        for (;;) {
          const { done } = await reader.read()
          if (done) return
        }
      })(),
    ).rejects.toThrow(/deadline/)
    expect(logger.lines.join('\n')).toMatch(/deadline/)
  })

  it('stops reading pages once the client cancels', async () => {
    const asked: number[] = []
    const stream = exportStream({
      ...base,
      format: 'csv',
      logger: memoryLogger(),
      page: async (number) => {
        asked.push(number)
        return { rows: [{ id: number, name: 'x' }], last: false }
      },
    })
    const reader = stream.getReader()
    await reader.read()
    await reader.read()
    await reader.cancel()
    const seen = asked.length
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(asked.length).toBe(seen)
  })
})

describe('configureOrm: the RFC-0046 limits', () => {
  it('have safe defaults and refuse anything outside 1 to their maximum', () => {
    expect(ormConfig()).toMatchObject({
      maxBatchSize: 100,
      maxExportRows: 10_000,
      maxOptionsPerPage: 50,
      exportTimeoutSeconds: 120,
    })
    const cases: [Record<string, number>, RegExp][] = [
      [{ maxBatchSize: 0 }, /maxBatchSize must be a whole number from 1 to 1,000/],
      [{ maxBatchSize: 1_001 }, /maxBatchSize/],
      [{ maxExportRows: 10_001 }, /maxExportRows must be a whole number from 1 to 10,000/],
      [{ maxOptionsPerPage: 1.5 }, /maxOptionsPerPage/],
      [{ exportTimeoutSeconds: Number.NaN }, /exportTimeoutSeconds/],
    ]
    for (const [changes, message] of cases) expect(() => configureOrm(changes)).toThrow(message)
    configureOrm({ maxBatchSize: 5 })
    try {
      expect(ormConfig().maxBatchSize).toBe(5)
    } finally {
      configureOrm({ maxBatchSize: 100 })
    }
  })
})
