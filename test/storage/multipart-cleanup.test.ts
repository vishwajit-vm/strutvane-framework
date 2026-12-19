/**
 * A temp folder that can't be removed yet (Windows holds a just-closed file: EBUSY) must not
 * replace the upload's own error: the client gets the real 4xx, and `rm` retries before giving up.
 * Found by the 0.5.5 test-hygiene sweep.
 */
import type * as FsPromises from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { makeTempDir } from '../helpers/temp-dir.ts'

const calls: { path: string; options: unknown }[] = []

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    rm: async (path: string, options: unknown) => {
      calls.push({ path, options })
      if (String(path).includes('strutvane-upload-'))
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      return actual.rm(path, options as Parameters<typeof actual.rm>[1])
    },
  }
})

const { parseMultipart } = await import('../../src/storage/multipart.ts')

describe('multipart cleanup on failure', () => {
  test('the upload error wins over a folder that cannot be removed, and rm retries', async () => {
    const temp = makeTempDir('sv-multipart-cleanup-')
    // A file part that never ends: the body closes mid-part, so busboy fails the parse.
    const request = new Request('http://x.test', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=XYZ' },
      body: '--XYZ\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nabc',
    })
    const error = await parseMultipart(request, { tempDir: temp }).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toMatchObject({ code: 'upload_incomplete' })
    const upload = calls.find((call) => call.path.startsWith(join(temp, 'strutvane-upload-')))
    expect(upload?.options).toMatchObject({ recursive: true, force: true, maxRetries: 5 })
  })
})
