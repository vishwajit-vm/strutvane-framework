/**
 * `node strut make:command`, `make:rule`, `make:observer` and `make:controller`: app generators,
 * like artisan's.
 *
 * They behave like every other `make:*` (devkit's staged writes): `--dry-run` writes nothing,
 * `--diff` shows the change, an existing file is never replaced without `--force`, and a second run
 * with the same input changes nothing. Unlike the model generators they don't rebuild the
 * `strutvane.config.ts` registry: these files are wired up by hand (`withCommands`, a form request,
 * a provider), as their comments say.
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { defineGenerator, type Generator, runGenerator } from '../../../devkit/index.ts'
import { type AnyCommand, COMMAND_NAME, type CommandContext } from '../../framework/command.ts'
import { EXIT } from '../../framework/exit-codes.ts'
import { type Names, names } from '../../make/names.ts'
import {
  type ControllerModel,
  commandStub,
  controllerStub,
  observerStub,
  resourceControllerStub,
  ruleStub,
} from './stubs.ts'
import { appRoot, commandError, defineAppCommand } from './support.ts'

const FileInput = z.object({ path: z.string(), content: z.string() })

/** One generator for every app stub: the command computed the file, devkit stages it. */
const appFileGenerator: Generator<z.infer<typeof FileInput>> = defineGenerator({
  name: 'app-file',
  inputs: FileInput,
  files: (input) => [{ path: input.path, content: input.content }],
})

/** Strip a trailing type word (`SendReportsCommand` → `SendReports`), then derive the names. */
function baseNames(input: string, suffix: string, what: string): Names {
  const trimmed =
    input.endsWith(suffix) && input !== suffix ? input.slice(0, -suffix.length) : input
  return names(trimmed, what)
}

/** Write one file with the universal flags (`--dry-run`, `--diff`, `--force`). */
async function writeAppFile(
  ctx: CommandContext,
  path: string,
  content: string,
  next: string,
): Promise<{ readonly path: string; readonly action: string; readonly dryRun: boolean }> {
  const root = appRoot(ctx)
  const input = { path, content }
  // --force replaces an existing file; without it devkit refuses (file_exists, exit 4).
  const generator: Generator<z.infer<typeof FileInput>> = ctx.globals.force
    ? { ...appFileGenerator, files: (file) => [{ ...file, overwrite: true }] }
    : appFileGenerator
  const preview = await runGenerator(generator, input, { projectRoot: root, dryRun: true })
  if (ctx.globals.diff && preview.changes.length > 0) ctx.out.raw(preview.diff)
  const dryRun = ctx.globals.dryRun
  const change = preview.changes[0]
  if (change === undefined) {
    ctx.out.success(`Nothing to do: ${path} is already up to date.`)
    return { path, action: 'unchanged', dryRun }
  }
  if (!dryRun) await runGenerator(generator, input, { projectRoot: root, dryRun: false })
  ctx.out.line(`  ${ctx.out.style.green(`${dryRun ? 'would ' : ''}${change.kind}`)} ${path}`)
  if (dryRun) ctx.out.info('Dry run: nothing was written.')
  else ctx.out.line(`Next: ${next}`)
  return { path, action: change.kind, dryRun }
}

/**
 * The model's file name in `app/models/`: `<kebab>.ts` (what `make:migration` writes) or
 * `<kebab>.model.ts`; `undefined` when neither exists.
 *
 * @example
 * findModelFile('/srv/blog', names('Customer')) // 'customer.ts'
 */
function findModelFile(root: string, model: Names): string | undefined {
  return [`${model.kebab}.ts`, `${model.kebab}.model.ts`].find((file) =>
    existsSync(join(root, 'app', 'models', file)),
  )
}

/**
 * What a resource controller needs to know about its model: the file ({@link findModelFile},
 * read as text, never run), how it is exported, its table (`Model('people', …)`, else the
 * plural), and whether `.strutvane/schema.json` (written by `node strut migrate`) gives that
 * table an `owner_id` column.
 */
function controllerModel(root: string, model: Names): ControllerModel {
  const file = findModelFile(root, model)
  if (file === undefined)
    throw commandError(
      'model_not_found',
      `No model ${model.pascal} at app/models/${model.kebab}.ts.`,
      `Create it first (node strut make:migration create_${model.snakePlural}_table, then node strut migrate), name another with --model=<Model>, or leave out --resource for a plain controller.`,
      EXIT.VALIDATION,
    )
  const source = readFileSync(join(root, 'app', 'models', file), 'utf8')
  const defaultExport = new RegExp(`export\\s+default\\s+class\\s+${model.pascal}\\b`).test(source)
  const table = /\bModel\(\s*['"]([A-Za-z0-9_]+)['"]/.exec(source)?.[1] ?? model.snakePlural
  return {
    names: model,
    importPath: `../../models/${file}`,
    defaultExport,
    ownerColumn: hasColumn(root, table, 'owner_id'),
  }
}

/** `true` when `.strutvane/schema.json` lists `column` on `table` (false when unreadable). */
function hasColumn(root: string, table: string, column: string): boolean {
  try {
    const snapshot = JSON.parse(readFileSync(join(root, '.strutvane', 'schema.json'), 'utf8')) as {
      tables?: Record<string, { columns?: readonly { name?: unknown }[] } | undefined>
    }
    return snapshot.tables?.[table]?.columns?.some((entry) => entry.name === column) === true
  } catch {
    return false
  }
}

/**
 * The `make:command`, `make:rule`, `make:observer` and `make:controller` commands.
 *
 * @example
 * appMakeCommands()
 */
export function appMakeCommands(): readonly AnyCommand[] {
  return [
    defineAppCommand({
      name: 'make:command',
      supportsDryRun: true,
      description: 'Create a console command in app/console/commands',
      requiresProject: false,
      args: { name: { required: true, description: 'The command class name, e.g. SendReports' } },
      flags: {
        command: {
          type: 'string',
          valueName: '<name>',
          description: 'The name to run it by (default: app:<name>)',
        },
      },
      examples: [
        'node strut make:command SendReports',
        'node strut make:command SendReports --command=reports:send',
      ],
      async run(ctx) {
        const n = baseNames(ctx.args.name, 'Command', 'Command name')
        const command = ctx.flags.command ?? `app:${n.kebab}`
        if (!COMMAND_NAME.test(command))
          throw commandError(
            'invalid_command_name',
            `"${command}" is not a valid command name.`,
            'Use lowercase words joined by "-", in colon-separated groups, e.g. reports:send.',
            EXIT.USAGE,
          )
        const path = `app/console/commands/${n.kebab}.command.ts`
        const result = await writeAppFile(
          ctx,
          path,
          commandStub(n, command),
          `register it in bootstrap/app.ts with .withCommands([${n.camel}Command]), then run node strut ${command}`,
        )
        return { data: { ...result, command } }
      },
    }),
    defineAppCommand({
      name: 'make:rule',
      supportsDryRun: true,
      description: 'Create a validation rule in app/rules',
      requiresProject: false,
      args: { name: { required: true, description: 'The rule name, e.g. Uppercase' } },
      examples: ['node strut make:rule Uppercase'],
      async run(ctx) {
        const n = baseNames(ctx.args.name, 'Rule', 'Rule name')
        const path = `app/rules/${n.kebab}.rule.ts`
        const result = await writeAppFile(
          ctx,
          path,
          ruleStub(n),
          `use ${n.camel}Rule in a form request's rules()`,
        )
        return { data: result }
      },
    }),
    defineAppCommand({
      name: 'make:observer',
      supportsDryRun: true,
      description: 'Create a model observer in app/observers',
      requiresProject: false,
      args: { name: { required: true, description: 'The observer name, e.g. PostObserver' } },
      flags: {
        model: {
          type: 'string',
          valueName: '<Model>',
          description: 'The model it observes (default: from the name)',
        },
      },
      examples: [
        'node strut make:observer PostObserver',
        'node strut make:observer Audit --model=Post',
      ],
      async run(ctx) {
        const n = baseNames(ctx.args.name, 'Observer', 'Observer name')
        const model = names(ctx.flags.model ?? n.pascal, 'Model name')
        const root = appRoot(ctx)
        const modelFile = findModelFile(root, model)
        const path = `app/observers/${n.kebab}.observer.ts`
        const result = await writeAppFile(
          ctx,
          path,
          observerStub(n, model, modelFile === undefined ? undefined : `../models/${modelFile}`),
          `attach ${n.pascal}Observer to ${model.pascal} in a provider's boot()`,
        )
        return { data: { ...result, model: model.pascal, modelFound: modelFile !== undefined } }
      },
    }),
    defineAppCommand({
      name: 'make:controller',
      supportsDryRun: true,
      description: 'Create a controller in app/http/controllers',
      requiresProject: false,
      args: {
        name: { required: true, description: 'The controller class name, e.g. CustomerController' },
      },
      flags: {
        resource: {
          type: 'boolean',
          description: 'A CRUD controller for a model, extending ResourceController',
        },
        model: {
          type: 'string',
          valueName: '<Model>',
          description: 'The model it serves (default: from the name); implies --resource',
        },
      },
      examples: [
        'node strut make:controller CustomerController --resource',
        'node strut make:controller Billing --model=Invoice',
        'node strut make:controller ReportController',
      ],
      async run(ctx) {
        const n = baseNames(ctx.args.name, 'Controller', 'Controller name')
        const path = `app/http/controllers/${n.kebab}.controller.ts`
        const resource = ctx.flags.resource === true || ctx.flags.model !== undefined
        if (!resource) {
          const result = await writeAppFile(
            ctx,
            path,
            controllerStub(n),
            `point a route at it, e.g. Route.get('/${n.kebabPlural}', [${n.pascal}Controller, 'index'])`,
          )
          return { data: { ...result, resource: false } }
        }
        const model = names(ctx.flags.model ?? n.pascal, 'Model name')
        const target = controllerModel(appRoot(ctx), model)
        // `node strut migrate` uses app/http/controllers/<model>.controller.ts exporting
        // <Model>Controller in place of the generated one; any other name is routed by hand.
        const replacesGenerated = n.pascal === model.pascal
        const result = await writeAppFile(
          ctx,
          path,
          resourceControllerStub(n, target),
          replacesGenerated
            ? `run node strut migrate: routes/resources.gen.ts then uses ${n.pascal}Controller for ${model.pascal}`
            : `route it in routes/api.ts: Route.apiResource('${model.kebabPlural}', ${n.pascal}Controller).middleware('auth')`,
        )
        return {
          data: {
            ...result,
            resource: true,
            model: model.pascal,
            ownerColumn: target.ownerColumn,
            replacesGenerated,
          },
        }
      },
    }),
  ]
}
