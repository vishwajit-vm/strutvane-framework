/**
 * Reading one `config/<name>.ts` outside a booted app, the way the app reads it: the file's
 * default export, with a `defineConfig` build run against the given environment. The database
 * commands (`config/database.ts`) and the schema commands (the framework modules' table names)
 * use it, so the CLI and the app always see the same values.
 *
 * Only files inside the app's own `config/` folder are imported, by a fixed name.
 *
 * @module
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Env, type EnvSource } from './env.ts'

/** The config files read outside a booted app (a fixed set: never a name from input). */
export type ReadableConfigFile = 'database' | 'queue' | 'cache' | 'notifications' | 'api'

/**
 * `<root>/config/<name>.ts` as the app would see it, or `undefined` without the file or when it
 * exports no object. Errors thrown by the file itself propagate (fail closed: a config the app
 * can't read would stop its boot too).
 *
 * @example
 * (await readConfigFile('/srv/app', 'queue', process.env))?.['default'] // 'database'
 */
export async function readConfigFile(
  root: string,
  name: ReadableConfigFile,
  env: EnvSource,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  const file = join(root, 'config', `${name}.ts`)
  if (!existsSync(file)) return undefined
  const module = (await import(pathToFileURL(file).href)) as { readonly default?: unknown }
  const exported = module.default
  const build = isRecord(exported) ? exported['build'] : undefined
  const value: unknown =
    typeof build === 'function' ? Reflect.apply(build, exported, [new Env(env)]) : exported
  return isRecord(value) ? value : undefined
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
