/**
 * The scheduler's message catalog for `eachTenant()` (RFC-0049 §3.4, RFC-0003 §2).
 *
 * Why a catalog: these texts reach operators through the logs, `schedule:run` and hooks, and the
 * docs list them; one place keeps the wording stable and lets a later release translate it
 * without touching the scheduler. Keys are `schedule.error.<code>` (the sentence),
 * `schedule.hint.<code>` (how to fix it) and `schedule.detail.<reason>` (what exactly went wrong,
 * placed into the error sentence). Placeholders use core's `{param}` syntax.
 *
 * Scheduler errors are developer-facing (logs and the console) and never HTTP problem codes, so
 * nothing here is registered with the app's problem registry.
 *
 * @module
 */
import { defineMessages, type MessageCatalog } from '../core/messages/catalog.ts'
import { formatMessage, type MessageParam } from '../core/messages/format.ts'

/**
 * English texts for the `eachTenant()` codes and the task-definition refusals.
 *
 * @example
 * SCHEDULE_MESSAGES_EN.messages['schedule.hint.schedule_tenant_directory_missing']
 */
export const SCHEDULE_MESSAGES_EN: MessageCatalog = defineMessages('en', {
  'schedule.error.schedule_tenant_directory_missing':
    'This app has tenancy and nothing lists its tenants, so "{task}" can\'t run once per tenant. Nothing ran.',
  'schedule.hint.schedule_tenant_directory_missing':
    'Install or upgrade @strutvane/auth (it lists its teams), or bind TenantDirectoryToken in a provider (RFC-0029 §8).',
  'schedule.error.schedule_tenant_directory_failed':
    'The tenant directory failed during "{task}" after {visited} tenant(s), so the remaining tenants were not visited: {detail}',
  'schedule.hint.schedule_tenant_directory_failed':
    'Fix the directory (RFC-0029 §8: ids only, a stable order, a cursor that moves forward), then run node strut schedule:test --name=<task> again; every per-tenant step is idempotent.',
  'schedule.detail.directory_unavailable':
    'TenantDirectoryToken could not be resolved ({message}).',
  'schedule.detail.directory_threw': 'list() failed ({message}).',
  'schedule.detail.malformed_page':
    'list() returned something that is not a page (an object with an ids array of strings and an optional string nextCursor).',
  'schedule.detail.invalid_id':
    'id number {position} of page {page} is not a tenant id (tenant ids are UUIDs). The value is not logged.',
  'schedule.detail.repeated_cursor':
    'list() returned a cursor it had already returned, so paging would never end.',
  'schedule.error.schedule_tenant_runs_failed':
    '{failed} of {visited} tenant run(s) of "{task}" failed: {tenants}.',
  'schedule.hint.schedule_tenant_runs_failed':
    'Each failure is logged with its tenant and code. Fix it, then re-run one tenant (node strut <command> --tenant=<id>) or wait for the next run.',
  'schedule.error.each_tenant_exec':
    "{where}: eachTenant() can't run an external program once per tenant; it has no tenant to run in.",
  'schedule.hint.each_tenant_exec':
    'Wrap the work in a node strut command that accepts --tenant (schedule.command(…).eachTenant()), or in schedule.call(…).eachTenant().',
  'schedule.error.each_tenant_flag':
    '{where}: eachTenant() passes --tenant=<id> itself, and the arguments already name --tenant.',
  'schedule.hint.each_tenant_flag':
    'Remove --tenant from the arguments, or drop eachTenant() to run for the named tenant only.',
})

/**
 * Render a scheduler text by key (English; a missing key renders as the key itself, so a typo is
 * visible instead of silent).
 *
 * @example
 * scheduleText('schedule.error.schedule_tenant_runs_failed', { failed: 1, visited: 3, task: 'x', tenants: 'b' })
 */
export function scheduleText(
  key: string,
  params: Readonly<Record<string, MessageParam | undefined>> = {},
): string {
  const template = SCHEDULE_MESSAGES_EN.messages[key]
  return template === undefined ? key : formatMessage(template, params, 'en').text
}
