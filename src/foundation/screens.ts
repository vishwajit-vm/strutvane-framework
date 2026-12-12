/**
 * The application's screen registry (RFC-0016 §3.3, §3.4): where add-ons register their admin
 * pages at boot, bound to `ScreenRegistryToken` before any provider registers.
 *
 * - **Namespaced per package** (§8 answer 1): `registry.for('@strutvane/inspector')` may only add
 *   ids `inspector` and `inspector.*`, and two different package names can't claim one prefix. So
 *   two add-ons never pick the same id by accident, and a collision names a package. The name is
 *   the caller's word, not verified: providers are listed by the app and the kernel doesn't know
 *   which package each came from, so this is **not a trust boundary between add-ons** (every
 *   provider runs with the app's privileges). Collisions still fail the boot in either order.
 * - **Validated at `add`** (`screen-validation.ts`): a bad entry stops the boot, naming the
 *   package, the screen and the member.
 * - **Collisions fail whatever the order**: a second registration with an id or a path already
 *   taken throws, and the message names both screens and both packages.
 * - **Frozen after boot**: the application freezes it at its last boot step, so the set of screens
 *   never depends on timing or on requests. {@link AppScreenRegistry.entries} is sorted by id, and
 *   the manifest sorts again by sidebar position, so the order of `bootstrap/providers.ts` never
 *   changes the output.
 *
 * @module
 */

import type { ScreenRegistrar, ScreenRegistration, ScreenRegistry } from '../contracts/screens.ts'
import type { Messages } from '../core/messages/catalog.ts'
import { BootError } from './boot-error.ts'
import { type CheckedRegistration, checkRegistration, screenPrefixOf } from './screen-validation.ts'

/**
 * The registry. The v2 `Application` creates one and binds it to `ScreenRegistryToken`.
 *
 * @example
 * const registry = new AppScreenRegistry()
 * registry.for('@strutvane/dashboards').add({ audience: 'any', permission: 'dashboards.sales', screen })
 * registry.freeze()
 */
export class AppScreenRegistry implements ScreenRegistry {
  readonly #byId = new Map<string, CheckedRegistration>()
  readonly #byPath = new Map<string, CheckedRegistration>()
  /** Prefix → the package that owns it. */
  readonly #owners = new Map<string, string>()
  #frozen = false

  /**
   * The registrar for one package (see the module comment).
   *
   * @example
   * const screens = registry.for('@strutvane/inspector')
   * screens.add({ audience: 'platform', visible: ({ actor }) => actor?.roles.includes('operator') === true, screen })
   */
  for(packageName: string): ScreenRegistrar {
    const prefix = screenPrefixOf(packageName)
    const owner = this.#owners.get(prefix)
    if (owner !== undefined && owner !== packageName)
      throw new BootError(
        'screen_prefix_taken',
        `${packageName} and ${owner} both want the screen id prefix "${prefix}".`,
        "Two packages with the same name after the scope collide; uninstall one, or register the app's own screens with registry.for('app').",
      )
    this.#owners.set(prefix, packageName)
    const add = (registration: ScreenRegistration): void => {
      this.#add(packageName, prefix, registration)
    }
    return Object.freeze({ packageName, prefix, add })
  }

  #add(packageName: string, prefix: string, registration: unknown): void {
    if (this.#frozen)
      throw new BootError(
        'screen_registry_frozen',
        `${packageName} added a screen after the app booted.`,
        "Register screens in a provider's boot() (or register()): the set of screens is fixed once the app has booted.",
      )
    const checked = checkRegistration(packageName, prefix, registration)
    const { id, path } = checked.screen
    const sameId = this.#byId.get(id)
    if (sameId !== undefined)
      throw new BootError(
        'duplicate_screen',
        `Two screens use the id "${id}": one from ${sameId.packageName} and one from ${packageName}.`,
        'Give each screen its own id, or remove one of the registrations.',
      )
    // Compared without case: a router may treat /Inspector and /inspector as one page.
    const pathKey = path.toLowerCase()
    const samePath = this.#byPath.get(pathKey)
    if (samePath !== undefined)
      throw new BootError(
        'duplicate_screen_path',
        `The screens "${samePath.screen.id}" (${samePath.packageName}) and "${id}" (${packageName}) both use the path ${path}.`,
        "Give one of them another path, through the add-on's path setting (for example dashboards' uiPath).",
      )
    this.#byId.set(id, checked)
    this.#byPath.set(pathKey, checked)
  }

  /** Whether the registry is frozen (the app has booted). */
  get frozen(): boolean {
    return this.#frozen
  }

  /**
   * Refuse every later `add()`. Called by the application at its last boot step.
   *
   * @example
   * registry.freeze()
   */
  freeze(): void {
    this.#frozen = true
  }

  /**
   * Every registration, sorted by id (never by registration order).
   *
   * @example
   * registry.entries().map((entry) => entry.screen.id) // ['dashboards.sales', 'inspector']
   */
  entries(): readonly CheckedRegistration[] {
    return [...this.#byId.values()].sort((a, b) => compareText(a.screen.id, b.screen.id))
  }

  /**
   * The boot-time checks that need the whole app (the application's last boot step):
   * - every label key without a fallback exists in a catalog (in the default locale chain), so a
   *   typo fails at boot instead of showing a key;
   * - no screen path collides with a route or a resource page: `conflictOf(path)` describes the
   *   collision, or returns `undefined`.
   *
   * @example
   * registry.check(messages, (path) => (path === '/posts' ? 'the Post resource page' : undefined))
   */
  check(messages: Messages, conflictOf: (path: string) => string | undefined): void {
    for (const entry of this.entries()) {
      for (const { member, text } of entry.texts)
        if (text.fallback === undefined && !messages.has(text.key))
          throw new BootError(
            'unknown_screen_message',
            `${entry.packageName} registered the screen "${entry.screen.id}" whose ${member} uses the message key "${text.key}", which no catalog defines.`,
            `Add it with app.addMessages(defineMessages('en', { '${text.key}': '…' })), or give the label a fallback.`,
          )
      const conflict = conflictOf(entry.screen.path)
      if (conflict !== undefined)
        throw new BootError(
          'screen_path_conflict',
          `The screen "${entry.screen.id}" (${entry.packageName}) uses the path ${entry.screen.path}, which ${conflict}.`,
          "Move the screen through the add-on's path setting (for example dashboards' uiPath), or move the other page.",
        )
    }
  }
}

/**
 * Compare by UTF-16 code units: the same answer on every machine and in every locale (unlike
 * `localeCompare`), which keeps the manifest byte-for-byte stable.
 *
 * @example
 * ['b', 'a'].sort(compareText) // ['a', 'b']
 */
export function compareText(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}
