/**
 * `node strut design:use <name>`: switch the look of the React UI to another design package
 * (blueprint §5.1: `@strutvane/ui` is behaviour only; `@strutvane/design-crisp` (the default) and
 * `@strutvane/design-vivid` give it its look). The installer's summary and the skeleton's
 * `config/ui.ts` both tell people to run it (acceptance FW-14, INST-2).
 *
 * What it changes, and nothing else:
 * 1. installs `@strutvane/design-<name>` (on the CLI's release channel) unless it is installed;
 * 2. `config/ui.ts`: `design: '<old>'` → `design: '<name>'`;
 * 3. `resources/ui/main.tsx`: the design import and the `designs['<old>']` key;
 * 4. `strutvane.json`: the recorded design and package, when the installer wrote them;
 * 5. removes the old design package.
 *
 * **Which designs.** Derived from the catalogue (`design-catalogue.ts`, issue #83): a package
 * `@strutvane/design-<name>` whose package.json declares `"strutvane": { "kind": "design", "id":
 * "<name>" }`. There is no list of names in this package, so a new design needs no framework
 * release. The derived list is still an install allowlist: anything the catalogue does not
 * declare a design is refused, and so is every check the registry can't answer. The first-party
designs (crisp, strata, vivid: `KNOWN_DESIGNS`) are the fallback: they are used without a registry
answer, and a release of theirs without the `strutvane` block is still accepted, so `design:use
crisp` / `vivid` behave as they always did and `design:use strata` works too.
 *
 * Failure scenarios, named: an unknown or malformed name, a package that does not declare itself a
 * design, and an unreachable registry are refused before anything runs; an install that fails
 * changes no file; a package that turns out not to be a design once installed is removed again
 * and changes no file; a file in a shape it does not recognise is left alone and the line to
 * change is printed (never a guess); a failing removal of the old package is a
 * warning with the command to run, since the switch itself is done. `theme.css` is the app's own
 * and is never touched, so overrides survive the switch. `--dry-run` writes and installs nothing.
 *
 * @module
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AnyCommand, type CommandContext, defineCommand } from '../framework/command.ts'
import { CliError } from '../framework/errors.ts'
import { EXIT } from '../framework/exit-codes.ts'
import {
  dependencyNames,
  detectPackageManager,
  packageManagerCommand,
  readInstalledPackage,
} from '../project/project.ts'
import { commandError } from './app/support.ts'
import {
  assertDesignId,
  designPackage,
  resolveDesign,
  verifyInstalledDesign,
} from './design-catalogue.ts'
import { installSpec, runPackageManager } from './packages.ts'

/** `design: 'crisp'` in config/ui.ts (single or double quotes). */
const CONFIG_DESIGN = /(\bdesign\s*:\s*)(['"])([a-z][a-z0-9-]*)\2/

/** One planned file change. */
interface Edit {
  readonly file: string
  readonly before: string
  readonly after: string
}

/** The design `config/ui.ts` names, or `undefined` when it names none in a known shape. */
export function currentDesign(root: string): string | undefined {
  const file = join(root, 'config', 'ui.ts')
  if (!existsSync(file)) return undefined
  return CONFIG_DESIGN.exec(readFileSync(file, 'utf8'))?.[3]
}

/**
 * The edits that switch `from` → `to`, and the files it could not edit safely (with the change
 * to make by hand).
 */
export function planDesignSwitch(
  root: string,
  from: string,
  to: string,
): { readonly edits: readonly Edit[]; readonly manual: readonly string[] } {
  const edits: Edit[] = []
  const manual: string[] = []
  const change = (relative: string, transform: (text: string) => string, hint: string): void => {
    const file = join(root, relative)
    if (!existsSync(file)) return
    const before = readFileSync(file, 'utf8')
    const after = transform(before)
    if (after !== before) edits.push({ file: relative, before, after })
    else manual.push(`${relative}: ${hint}`)
  }
  change(
    join('config', 'ui.ts'),
    (text) =>
      text.replace(CONFIG_DESIGN, (_, key: string, quote: string) => `${key}${quote}${to}${quote}`),
    `set design: '${to}'`,
  )
  change(
    join('resources', 'ui', 'main.tsx'),
    (text) =>
      text
        .replaceAll(`'${designPackage(from)}'`, `'${designPackage(to)}'`)
        .replaceAll(`"${designPackage(from)}"`, `"${designPackage(to)}"`)
        .replaceAll(`designs['${from}']`, `designs['${to}']`)
        .replaceAll(`designs["${from}"]`, `designs["${to}"]`),
    `import the design from '${designPackage(to)}' and use its '${to}' export`,
  )
  const record = join(root, 'strutvane.json')
  if (existsSync(record)) {
    const text = readFileSync(record, 'utf8')
    const after = text
      .replace(new RegExp(`("design"\\s*:\\s*)"${from}"`), `$1"${to}"`)
      .replaceAll(`"${designPackage(from)}"`, `"${designPackage(to)}"`)
    if (after !== text) edits.push({ file: 'strutvane.json', before: text, after })
  }
  return { edits, manual }
}

export const designUseCommand: AnyCommand = defineCommand({
  name: 'design:use',
  description: 'Switch the UI to another design package from the catalogue',
  details:
    'Installs @strutvane/design-<name>, points config/ui.ts and resources/ui/main.tsx at it and removes the old design. resources/ui/theme.css (your overrides) is kept. Only packages whose package.json declares "strutvane": { "kind": "design" } are used.',
  args: {
    name: { required: true, description: 'the design id (the package @strutvane/design-<name>)' },
  },
  examples: [
    'node strut design:use strata',
    'node strut design:use vivid',
    'node strut design:use crisp --dry-run',
  ],
  async run(ctx) {
    const project = ctx.requireProject()
    const root = project.root
    const name = ctx.args.name.trim().toLowerCase()
    await assertDesignId(ctx, project, name)
    const from = currentDesign(root)
    if (from === undefined)
      throw commandError(
        'no_ui_design',
        'config/ui.ts is missing or names no design, so this app has no UI design to switch.',
        `Add the UI first (an app made with --ui admin has it), or set design: '${name}' in config/ui.ts yourself.`,
        EXIT.VALIDATION,
      )
    // Nothing to install or write: no catalogue check needed (it may be an older design package
    // from before the `strutvane` block, and refusing it would help nobody).
    if (from === name && readInstalledPackage(root, designPackage(name)) !== undefined) {
      ctx.out.success(`The UI already uses the ${name} design.`)
      return { data: { design: name, changed: false } }
    }
    // Checked against the catalogue before anything is installed or written (fail closed).
    const design = await resolveDesign(ctx, project, name)
    const target = design.package
    const installed = readInstalledPackage(root, target) !== undefined
    const plan = planDesignSwitch(root, from, name)
    if (ctx.globals.dryRun) {
      if (!installed) ctx.out.line(`  would install ${target}`)
      for (const edit of plan.edits) ctx.out.line(`  would update ${edit.file.replace(/\\/g, '/')}`)
      for (const line of plan.manual) ctx.out.warn(`Change by hand: ${line}`)
      return { data: { design: name, changed: false, dryRun: true } }
    }
    // Install first: if it fails, no file has changed and the app still builds.
    if (!installed) {
      await runPackageManager(ctx, project, 'add', [installSpec(target, ctx.version)])
      try {
        await verifyInstalledDesign(ctx, project, design)
      } catch (error) {
        // Not a design after all: take it out again (best effort) before refusing.
        await removePackage(ctx, project, target)
        throw error
      }
    }
    for (const edit of plan.edits) writeFileSync(join(root, edit.file), edit.after)
    for (const line of plan.manual) ctx.out.warn(`Change by hand: ${line}`)
    await removeOldDesign(ctx, project, from, name)
    ctx.out.success(
      `The UI now uses the ${name} design. Restart node strut dev, or run node strut build for production.`,
    )
    return {
      data: { design: name, previous: from, changed: true, files: plan.edits.map((e) => e.file) },
    }
  },
})

/** Remove the previous design package; a failure is a warning (the switch itself is done). */
async function removeOldDesign(
  ctx: CommandContext,
  project: ReturnType<CommandContext['requireProject']>,
  from: string,
  to: string,
): Promise<void> {
  const old = designPackage(from)
  if (from === to || !dependencyNames(project.packageJson).includes(old)) return
  await removePackage(ctx, project, old)
}

/** Remove a package; a failure is a warning with the command to run. */
async function removePackage(
  ctx: CommandContext,
  project: ReturnType<CommandContext['requireProject']>,
  name: string,
): Promise<void> {
  try {
    await runPackageManager(ctx, project, 'remove', [name])
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    const { command, args } = packageManagerCommand(detectPackageManager(project), 'remove', [name])
    ctx.out.warn(`${name} could not be removed; remove it yourself (${command} ${args.join(' ')}).`)
  }
}
