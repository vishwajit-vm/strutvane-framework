/**
 * The policy each model is served under, as the app's routes decide it (security review of
 * 0.5.6, H-1). A `ResourceController` checks *related* models too: `?include=`, written foreign
 * keys (`view` on the referenced row) and pivot writes (`update` on both parents). Those checks
 * must use the policy that guards the related model's own API, resolved exactly as boot and the
 * controller do (the controller's own `policy`, else `app/policies`, else its `fallbackPolicy()`),
 * or a related check could be looser than the model's own API.
 *
 * @module
 */
import type { Policy } from '../../auth/gate.ts'
import { type Token, token } from '../../core/container.ts'

/**
 * What the application answers for one model.
 *
 * - a policy: every controller that serves the model resolves to this one;
 * - `null`: the model is served, but by controllers whose policies differ, or by one with none
 *   (the caller then answers admins only: fail closed);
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
}

/** Bound by the v2 application; absent elsewhere (then related checks use `app/policies` or admins only). */
export const ServedPoliciesToken: Token<ServedPolicies> = token<ServedPolicies>(
  'strutvane.servedPolicies',
)
