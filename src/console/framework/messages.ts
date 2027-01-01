/**
 * The CLI's message catalog (RFC-0003 §2).
 *
 * Every user-facing error message and hint is looked up here by its stable code instead of being
 * written inline where the error is thrown. That keeps wording consistent across commands, lets
 * the docs list every message, and lets a later release add translations without touching command
 * code. Keys: `cli.error.<CODE>` for the message and `cli.hint.<CODE>` for the optional "how to
 * fix it" line. Placeholders use core's `{param}` syntax.
 *
 * @module
 */
import {
  createMessages,
  defineMessages,
  type MessageCatalog,
  type Messages,
} from '../../core/index.ts'

/** English messages for every CLI error code. */
export const CLI_MESSAGES_EN: MessageCatalog = defineMessages('en', {
  'cli.error.unknown_command': 'Unknown command "{name}".',
  'cli.hint.unknown_command': 'Run `node strut help` to see every command.',
  'cli.error.ambiguous_command': '"{name}" matches several commands: {matches}.',
  'cli.hint.ambiguous_command': 'Type more of the command name.',
  'cli.error.unknown_flag': '{detail}',
  'cli.hint.unknown_flag': 'Run `node strut help {command}` to see its flags.',
  'cli.error.invalid_flag_value': '{detail}',
  'cli.hint.invalid_flag_value': 'Run `node strut help {command}` to see its flags.',
  'cli.error.invalid_choice': '--{flag} must be one of: {choices} (got "{value}").',
  'cli.error.missing_argument': 'Missing required argument <{arg}>.',
  'cli.hint.missing_argument': 'Usage: {usage}',
  'cli.error.too_many_arguments': 'Unexpected argument "{value}".',
  'cli.hint.too_many_arguments': 'Usage: {usage}',
  'cli.error.invalid_argument': '{detail}',
  'cli.error.input_required': '{detail} needs an answer, but prompting is disabled.',
  'cli.hint.input_required': 'Pass it on the command line, or use --yes to accept defaults.',
  'cli.error.project_not_found': 'No Strutvane project found at or above {cwd}.',
  'cli.hint.project_not_found':
    'Run this inside a project (a folder with strutvane.config.ts, or whose package.json lists @strutvane/framework), or pass --cwd <path>. Drive roots, the temp folder and folders above your home directory never count. On Linux and macOS the project folder must also be owned by the user running the command (in a container, build and run as the same user, e.g. node).',
  'cli.error.cwd_not_found': 'The --cwd directory does not exist: {cwd}.',
  'cli.error.invalid_package_json': 'Could not read {path}: {detail}.',
  'cli.error.invalid_field': 'Invalid field "{spec}": {detail}',
  'cli.hint.invalid_field':
    'Field syntax: name:type[:modifier]…, arguments in [brackets] or (parentheses), e.g. status:enum[draft,paid]:default[draft]. On Windows use brackets: parentheses break inside the .cmd shims of npm and npx.',
  'cli.error.invalid_name': '{detail}',
  'cli.error.model_not_found': 'Model "{model}" does not exist ({path} is missing).',
  'cli.hint.model_not_found': 'Create it first: node strut make:model {model}',
  'cli.error.owned_file': '{path} is tracked in .strutvane/lock.json and is never overwritten.',
  'cli.hint.owned_file': 'Use `node strut upgrade` to merge template changes into owned files.',
  'cli.error.file_exists': '{detail}',
  'cli.error.unsafe_env_path': '{detail}',
  'cli.hint.unsafe_env_path':
    '.env must be a regular file (not a symbolic link, not hard-linked) so a secret is never written into another file.',
  'cli.error.env_write_failed': '{detail}',
  'cli.hint.env_write_failed':
    'Nothing was changed. On Windows, an editor or file watcher holding .env causes this; close it and try again.',
  'cli.hint.file_exists':
    'Pass --force to overwrite generated files, or --dry-run --diff to compare.',
  // RFC-0029 §2.3: devkit's readAppTenancy never guesses "off" (the detail says which file and why).
  'cli.error.tenancy_unreadable': '{detail}',
  'cli.hint.tenancy_unreadable':
    'Generators read config/tenancy.ts as text and never run it. Write enabled: true or enabled: false there as a literal (and a quoted column), then run the command again.',
  // RFC-0029 §12: the other new developer-error codes. The message is the error's own (it names
  // what went wrong); the hint is the fix, kept here so every code has one catalog entry.
  'cli.error.tenancy_unknown': '{detail}',
  'cli.hint.tenancy_unknown':
    "Read tenantColumn() and tenantMode() once the app has booted (a provider's boot(), a request, a job or a command), or call configureOrm() with the tenancy setting first in a standalone script.",
  'cli.error.model_catalog_frozen': '{detail}',
  'cli.hint.model_catalog_frozen':
    "Register models in a provider's register(): app.make(ModelCatalogToken).register(Model). Every lookup then sees the same classes.",
  'cli.error.invalid_model_class': '{detail}',
  'cli.hint.invalid_model_class':
    "Register a class built with Model('table') or packageModel('table'): the class itself, not an instance.",
  'cli.error.invalid_redaction_profile': '{detail}',
  'cli.hint.invalid_redaction_profile':
    "Use the profile 'strict' (the default, for logs and anything leaving the machine) or 'records' (business data stored as records).",
  'cli.error.registry_errors':
    'The registry has {count, plural, one {# error} other {# errors}}; nothing was written.',
  'cli.hint.registry_errors':
    'Fix the files listed above, then run `node strut registry:build` again.',
  'cli.error.registry_stale': '{path} is out of date.',
  'cli.hint.registry_stale': 'Run `node strut registry:build` and commit the result.',
  'cli.error.env_problems': '{count, plural, one {# env problem} other {# env problems}} found.',
  'cli.error.env_invalid':
    'Invalid environment: {count, plural, one {# problem} other {# problems}}.',
  'cli.hint.env_invalid':
    'Fix: set these keys in your .env file (see .env.example for every key and its meaning), then run the command again. `node strut env:check` compares the two.',
  'cli.error.env_example_missing': '{path} does not exist, so there is nothing to compare with.',
  'cli.hint.env_example_missing': 'Create .env.example listing every variable the app reads.',
  'cli.error.key_exists': 'APP_KEY is already set in {path}.',
  'cli.hint.key_exists':
    'Pass --force to replace it. Replacing the key invalidates sessions and encrypted data.',
  'cli.error.doctor_failed': '{count, plural, one {# check} other {# checks}} failed.',
  'cli.error.invalid_package_name': '"{name}" is not a valid npm package name.',
  'cli.hint.invalid_package_name':
    'Use a registry package name such as "auth" or "@strutvane/auth". Paths and URLs are refused.',
  'cli.error.package_not_installed': '{name} is not installed in this project.',
  'cli.error.unknown_installer': 'There is no installer called "{name}".',
  'cli.hint.unknown_installer':
    'Use a package name such as `node strut install:auth`, or install and set up a package in one step with `node strut add <package>`.',
  'cli.error.installer_package_missing':
    '{name} is not installed, so `install:{short}` has nothing to run.',
  'cli.hint.installer_package_missing':
    'Install it and run its installer in one step: node strut add {short}',
  'cli.error.installer_not_dependency':
    "{name} is in node_modules but not in this project's package.json, so its installer is not run.",
  'cli.hint.installer_not_dependency':
    'Declare it in package.json first (npm install {name}), then run its installer: node strut install:{short}',
  'cli.error.no_installer':
    '{name} has no installer (its package.json declares no strutvane.installer).',
  'cli.hint.no_installer': 'There is nothing to set up: import it in your code as its README says.',
  'cli.error.installer_use_add': '{name} has an installer, but its name has no `install:` form.',
  'cli.hint.installer_use_add': 'Run it with: node strut add {name}',
  'cli.error.unsafe_contribution':
    '{name} declares strutvane.{key} = "{path}", which resolves outside its package in node_modules.',
  'cli.hint.unsafe_contribution': 'This is refused for safety. Report it to the package author.',
  'cli.error.invalid_contribution': '{name}: strutvane.{key} is invalid: {detail}',
  'cli.error.incompatible_package':
    '{name}@{version} requires Strutvane {range}, but this CLI is {cli}.',
  'cli.hint.incompatible_package':
    'Upgrade both together (node strut upgrade), or install a matching version.',
  'cli.error.missing_compat':
    '{name}@{version} does not declare which Strutvane versions it supports (strutvane.compat), so it is not loaded.',
  'cli.hint.missing_compat':
    'Ask the plugin author to add "strutvane": { "compat": "{suggested}" } (the supported range) to its package.json.',
  'cli.error.incompatible_plugins':
    'Unknown command "{name}". These plugins were refused as incompatible: {plugins}.',
  'cli.hint.incompatible_plugins': 'Run `node strut doctor` for details.',
  'cli.error.framework_required': '`node strut {command}` is provided by @strutvane/framework.',
  'cli.hint.framework_required': 'Install it with: node strut add framework',
  'cli.error.framework_command_planned':
    '`node strut {command}` is planned but not available in any @strutvane/framework release yet.',
  'cli.hint.framework_command_planned':
    'Run `node strut list` to see the commands this project has. Track the plans in the framework changelog.',
  'cli.error.framework_command_missing':
    'The installed @strutvane/framework does not provide `node strut {command}`.',
  'cli.hint.framework_command_missing':
    'Run `node strut doctor` to see why its commands were not loaded (e.g. a version mismatch), then `node strut upgrade`.',
  'cli.error.dry_run_unsupported':
    '`node strut {command}` does not support --dry-run, so it was not run and nothing changed.',
  'cli.hint.dry_run_unsupported':
    'Run it without --dry-run to make the change. To preview database changes, use `node strut migrate --pretend`, `node strut migrate:rollback --pretend` or `node strut migrate:status`.',
  'cli.error.production_guard':
    '`node strut {command}` is destructive and APP_ENV is {env}; it runs without confirmation only in local, test, testing or development.',
  'cli.hint.production_guard':
    'Set APP_ENV for this project, or pass --force --i-understand if you really mean it.',
  // framework#83: `design:use` installs only what the catalogue declares a design (fail closed).
  // {designs} is the catalogue's design ids, or the catalogue's address when they can't be listed.
  'cli.error.unknown_design': 'There is no design called "{name}" in the catalogue.',
  'cli.hint.unknown_design':
    'Choose a design from the catalogue ({designs}). A design is a package @strutvane/design-<name> whose package.json declares "strutvane": { "kind": "design", "id": "<name>" }.',
  'cli.error.design_not_declared':
    '{package} does not declare itself a design, so design:use will not install it.',
  'cli.hint.design_not_declared':
    'Its package.json needs "strutvane": { "kind": "design", "id": "{id}" }. Ask the package author to add it (or update the package if a newer version has it), or choose a design from the catalogue ({designs}).',
  'cli.error.design_id_mismatch':
    '{package} declares the design id "{declared}", not "{id}", so design:use will not install it.',
  'cli.hint.design_id_mismatch':
    'The package @strutvane/design-<name> must declare the same name in "strutvane": { "id": "<name>" }. Ask the package author to fix it, or choose a design from the catalogue ({designs}).',
  'cli.error.design_subpath_missing':
    '{file} line {line} imports {subpath} from the design, but {package} does not export {subpath}, so design:use stops before changing any file.',
  'cli.hint.design_subpath_missing':
    'Remove that import or change it to a file {package} provides (see "exports" in its package.json), then run design:use again.',
  'cli.error.design_catalogue_unavailable':
    'Could not check {package} in the npm registry ({detail}), so design:use stops here.',
  'cli.hint.design_catalogue_unavailable':
    'design:use installs only packages the catalogue declares as designs. Check the network and the registry settings (.npmrc), then run it again. A design that is already installed is checked from node_modules, without the registry.',
  'cli.error.command_failed': '`{command}` failed with exit code {code}.',
  'cli.error.command_not_found': 'Could not find `{command}` on PATH.',
  'cli.hint.command_not_found':
    'Install it, or check PATH. Programs in the project folder itself are never run by name.',
  'cli.error.unsafe_argument': 'Refusing to pass "{value}" to a shell.',
  'cli.error.typecheck_failed': 'The project no longer type-checks after the upgrade.',
  'cli.hint.typecheck_failed': 'Fix the errors above. Your files were upgraded; see git diff.',
  'cli.error.merge_conflicts':
    'Upgrade wrote {count, plural, one {# file} other {# files}} with conflict markers: {files}.',
  'cli.hint.merge_conflicts': 'Resolve the conflict markers, then run your tests.',
  'cli.error.interrupted': 'Interrupted.',
  'cli.error.validation_failed': 'Validation failed.',
  'cli.error.devkit': '{detail}',
  'cli.hint.interrupted_transaction':
    'A previous run was interrupted. Run the command again; devkit recovers it first.',
  'cli.error.port_in_use': 'Port {port} on {host} is already in use.',
  'cli.hint.port_in_use':
    'Stop the other process, or choose another port: set APP_PORT in .env, or pass --port <number>. If you change APP_PORT, set APP_URL to the same port: sign-in is accepted only from APP_URL.',
  'cli.error.port_access_denied': 'Not allowed to listen on {host}:{port}.',
  'cli.hint.port_access_denied':
    'Ports below 1024 usually need extra privileges: set a higher APP_PORT in .env, or pass --port <number>.',
  'cli.error.address_not_available':
    'Cannot listen on {host}:{port}: this machine has no such address.',
  'cli.hint.address_not_available':
    'Pass --host 127.0.0.1 (this machine only) or --host 0.0.0.0 (every interface).',
  'cli.error.project_invalid': '{detail}',
  'cli.hint.project_invalid': 'Fix the file named above, then run the command again.',
  'cli.error.boot_failed': '{detail}',
  'cli.hint.boot_failed':
    'A service the app needs at startup failed. Check that it is running and that its settings in .env and config/ are right.',
  // framework#61: start/dev refuse a production APP_URL that is not https. Worded exactly as the
  // BootError the framework throws (src/security/boot-guards.ts); a test keeps the two identical.
  // `origin` is only the URL's origin, `not set`, `empty`, `not a URL` or `a <scheme> URL`: never a
  // credential, path or query.
  'cli.error.app_url_not_https':
    "The app refuses to start: APP_ENV=production with an APP_URL that is not https ({origin}): session and CSRF cookies can't be Secure.",
  'cli.hint.app_url_not_https':
    'Set APP_URL to the public https URL people open. Behind a TLS-terminating proxy that is still the https URL (and set TRUST_PROXY to the number of proxies). Only if a proxy in front rewrites the scheme and makes the cookies Secure itself, set APP_REQUIRE_HTTPS=false to start anyway.',
  'cli.error.boot_timeout': '{detail}',
  'cli.hint.boot_timeout':
    'Check that the database and other services in .env are reachable from this machine.',
  // framework#60: a database that is down, or refuses the login (exit 5). Params never hold a
  // password or a URL: engine, where (host:port, socket or file), user, the .env keys, and the
  // driver's error code, or (not for a login) its words with credentials removed.
  'cli.error.database_unreachable': 'Could not reach the {engine} server at {where}: {detail}',
  'cli.hint.database_unreachable':
    'Start the database server, or point {keys} in .env at the one that runs, then run the command again.',
  'cli.error.database_unreachable.sqlite': 'Could not open the SQLite database {where}: {detail}',
  'cli.hint.database_unreachable.sqlite':
    'Check {keys} in .env: its folder must exist, and the file must be a SQLite database this user may read and write (a missing file in an existing folder is created). Then run the command again.',
  'cli.error.database_login_failed':
    'The {engine} server at {where} refused the login for user "{user}": {detail}',
  'cli.hint.database_login_failed':
    'Check the user name and password in {keys} in .env (the account must exist on the server and be allowed to sign in from this machine), then run the command again.',
  // framework#64: the database itself does not exist (exit 5). {statement} is the one CREATE
  // DATABASE statement, for a database administrator to run (the app never creates databases,
  // ADR-0007); the `manual` variant is for a name no statement can be written for safely.
  'cli.error.database_missing':
    'The {engine} server at {where} has no database {database}: {detail}',
  'cli.hint.database_missing':
    'Create it as a database administrator (the app never creates databases): {statement} Or point {keys} in .env at a database that exists. Then run the command again.',
  'cli.hint.database_missing.manual':
    'Create the database as a database administrator (the app never creates databases, and no statement is shown for this name), or point {keys} in .env at a database that exists. Then run the command again.',
  // framework#70: MySQL 8's caching_sha2_password sign-in needs the server's RSA public key, the
  // connection has no TLS, and mysql2 (3.26+) may not ask for the key (RFC-0007 amendment 1).
  'cli.error.database_public_key_required':
    'The {engine} server at {where} needs its RSA public key to sign in user "{user}", and the connection has no TLS: {detail}',
  'cli.hint.database_public_key_required':
    "Do one of these in .env, then run the command again: set {prefix}SSLMODE=verify-full (with {prefix}SSL_CA for a private CA; the server's certificate must name its host, which MySQL's auto-generated one doesn't); or set {prefix}SERVER_PUBLIC_KEY to a file with the server's public key in PEM (its public_key.pem, or SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'); or, only for a server on this machine or a network you trust, set {prefix}ALLOW_PUBLIC_KEY_RETRIEVAL=true. {prefix}SSLMODE=require also signs in, but it does not check the server's certificate, so it only protects against passive listeners. A wrong password also ends here (it always takes the full sign-in), so check the password once this is fixed.",
  // The login was refused while a pinned key is set: a key that no longer matches the server
  // (a new server, a rotated key) is refused like a wrong password.
  'cli.hint.database_login_failed.pinned_key':
    "Check the user name and password in {keys} in .env (the account must exist on the server and be allowed to sign in from this machine), and check that the key in {prefix}SERVER_PUBLIC_KEY is still the server's current public key (it changes with a new server or a rotated key). Then run the command again.",
  'cli.error.internal_error': 'Unexpected error: {detail}',
  'cli.hint.internal_error': 'Run again with --verbose for the stack trace, and report the bug.',
})

/** Create the resolver the CLI renders messages with (CLI catalog over core's built-ins). */
export function createCliMessages(): Messages {
  return createMessages({ package: [CLI_MESSAGES_EN] })
}
