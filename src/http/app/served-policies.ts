/**
 * The policy each model is served under, as the app's routes decide it (security review of
 * 0.5.6, H-1). A `ResourceController` checks *related* models too: `?include=`, written foreign
 * keys (`view` on the referenced row) and pivot writes (`update` on both parents). Those checks
 * must use the policy that guards the related model's own API, resolved exactly as boot and the
 * controller do (the controller's own `policy`, else `app/policies`, else its `fallbackPolicy()`),
 * or a related check could be looser than the model's own API.
 *
 * **Route gates.** Related checks consult the model's *policy* only. A route gate in front of
 * the model's own API (`can:billing`, or a role-style alias, see {@link ROUTE_GATE_ALIASES})
 * can't be replayed for an include or a foreign key, so a model any of whose serving routes
 * carries one is admins only in related checks (fail closed). To let others include or
 * reference it, put the rule in the model's policy rather than on the route.
 *
 * @module
 */
import type { Policy } from '../../auth/gate.ts'
import { type Token, token } from '../../core/container.ts'

/**
 * What the application answers for one model.
 *
 * - a policy: every controller that serves the model resolves to this one;
 * - `null`: the model is served, but by controllers whose policies differ, by one with none, or
 *   behind a route gate (the caller then answers admins only: fail closed);
 * - `undefined`: no route serves the model (the caller uses `app/policies`, else admins only).
 */
export type ServedPolicy = Policy<unknown> | null | undefined

/**
 * The application's map of served models to their policies, built from its routes on first use.
 *
 * @example
 * await app.make(ServedPoliciesToken).policyFor(Customer)
 */
export interface ServedPolicies {
  /** The policy `model` is served under (see {@link ServedPolicy}). */
  policyFor(model: object): Promise<ServedPolicy>
  /**
   * RFC-0046 §5: whether `model`'s own API lists it under its policy alone: some
   * `ResourceController` serves its `index`, and none of them narrows its lists further
   * (`indexConstraints()`) or turns `relatedQueries` off. Only then do the related query forms
   * (related list routes, nested and `*` includes, counts) follow its policy; otherwise they treat
   * it as admins only, because they can't replay what the model's own controller adds. Decided
   * per table (a relation may name another class for the same table, such as a scoped variant).
   * Absent (an older binding): `false`.
   */
  listedAlike?(table: string): Promise<boolean>
}

/**
 * Route middleware aliases that gate who may use a route, beyond being signed in: the core
 * `can`, and the names apps and add-ons use for role checks. A model served behind one of them
 * is admins only in related checks (see the module docs).
 *
 * @example
 * isRouteGate('can') // true
 * isRouteGate('throttle') // false
 */
export const ROUTE_GATE_ALIASES: readonly string[] = Object.freeze([
  'can',
  'role',
  'roles',
  'permission',
  'permissions',
  'ability',
  'abilities',
  'admin',
  'gate',
])

/**
 * Whether a route middleware alias gates access (see {@link ROUTE_GATE_ALIASES}).
 *
 * @example
 * isRouteGate('role') // true
 */
export function isRouteGate(alias: string): boolean {
  return ROUTE_GATE_ALIASES.includes(alias)
}

/** Bound by the v2 application; absent elsewhere (then related checks use `app/policies` or admins only). */
export const ServedPoliciesToken: Token<ServedPolicies> = token<ServedPolicies>(
  'strutvane.servedPolicies',
)
