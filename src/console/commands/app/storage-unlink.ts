/**
 * `node strut storage:unlink`: Laravel's `php artisan storage:unlink` (RFC-0048 §6). Removes every
 * link `storage:link` makes (`config/filesystems.ts` `links`, else `public/storage`).
 *
 * Safety: only symbolic links and junctions are removed, never a real file or folder (those are
 * left alone with an error); a link path outside the app folder is refused; the target folders and
 * their files are never touched. Running it twice succeeds (`missing`).
 *
 * @module
 */
import { realpathSync } from 'node:fs'
import { storageLinks } from '../../../runtime/storage-config.ts'
import type { AnyCommand } from '../../framework/command.ts'
import { unlinkStorage } from './storage-link.ts'
import { type AppCommandDeps, BOOT_FLAGS, defineAppCommand, withBootedApp } from './support.ts'

/**
 * The `storage:unlink` command.
 *
 * @example
 * storageUnlinkCommand(DEFAULT_APP_DEPS)
 */
export function storageUnlinkCommand(deps: AppCommandDeps): AnyCommand {
  return defineAppCommand({
    name: 'storage:unlink',
    description: 'Remove the links storage:link made (public/storage)',
    details:
      'Only links are removed, never real files or folders, and never the files the links point at. Links come from config/filesystems.ts "links" when set.',
    requiresProject: false,
    flags: { ...BOOT_FLAGS },
    examples: ['node strut storage:unlink'],
    async run(ctx) {
      const { base, links } = await withBootedApp(ctx, deps, (app) => ({
        base: app.basePath,
        links: storageLinks(
          app.configRepository.has('filesystems') ? app.config('filesystems') : undefined,
        ),
      }))
      const root = realpathSync(base)
      const results = Object.keys(links).map((link) => unlinkStorage(root, link))
      for (const result of results)
        if (result.status === 'missing') ctx.out.info(`${result.link} is not linked.`)
        else ctx.out.success(`${result.link} removed`)
      return { data: { links: results } }
    },
  })
}
