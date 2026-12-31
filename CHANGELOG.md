# Changelog

## Unreleased

- **Your website can sign people in with Apple.** `r.auth.setAppleWebClient(projectId, { servicesId?, callbackHost? })` and `run402 auth apple-key web [--services-id <id|none>] [--callback-host <host|none>]` set the Services ID your site signs people in with, signed for by the Sign in with Apple key the project already holds, and answer the `return_urls` to register at Apple. `r.auth.appleKeyStatus` gained `web`. Link to `/auth/sign-in/oauth/apple/start?returnTo=/` on your own host.
- **A SQL statement that ran out of time says so.** `r.projects.sql` and `run402 projects sql` reported a statement stopped at its time limit (15 s read-only, else 300 s) as `VALIDATION_FAILED`, like a syntax error. The API now answers `SQL_STATEMENT_TIME_LIMIT` with `details.limit_ms`. No client change is needed to receive it.
- **A run nobody is waiting for can step aside.** `r.functions.runs.create` takes `priority: "background"` and `run402 functions runs create` takes `--priority background`: while the project has a normal run due, its background runs wait, so a batch queued at once no longer holds up the run a person is waiting for. Omitted, a run is `"normal"`, as before. `FunctionRunHandle` carries `priority`.
- **A missing role is `NotAuthorizedError`, as documented.** When the wallet lacks the organization role or project grant an action needs, the API answers 403 `FORBIDDEN` with `details.required_role` (and `required_capability` on a project), but the SDK looked for a code the API never sends, `NOT_AUTHORIZED`. So `isNotAuthorized(e)` was never true, the CLI never printed its hint, and the MCP server advised on blocked SQL instead. All three now go by those details: `isNotAuthorized(e)` is true, `e.requiredRole` names the role, and `isUnauthorized(e)` is false for it. A `FORBIDDEN` that names no role or capability is still `Unauthorized`. `r.project(id).apply` and `run402 deploy` pass the refusal on as it is.
- **A rule can send its summary by email.** `run402 subscriptions add --email --window <seconds>` (`r.admin.rules.create({ channel: "email", windowSeconds })`) sends one email per closed window to your own verified contact email instead of a Telegram message: every group with its count, how many events of each type, and the command that stops it. The window is an hour or more, never one email per event; a day's window (`86400`) closes at 00:00 UTC.
- **A function log read says when it was cut short.** The gateway now stops a log read at 60 CloudWatch calls and says so. `r.functions.logs` and `r.functions.runs.logs` return `truncated: true` when it did, and `logsByRequestId` returns `truncated_functions` naming each function whose read stopped. The CLI's `run402 functions logs`, `run402 logs` and `run402 functions runs logs` print `truncated` with a hint to narrow the read (`--since`, `--until`, `--request-id`). `logsByRequestId` now reads three functions at a time instead of all of them at once, because each read uses the same account-wide CloudWatch limit.
- **An unverified email is no longer reported as a missing Telegram chat.** `run402 subscriptions add` with no `--binding` refused `NO_ACTIVE_TELEGRAM_BINDING` and sent you to `run402 contacts connect telegram` when the wallet's contact email was missing or not verified, though your chat was bound all along. It now refuses `CONTACT_EMAIL_NOT_VERIFIED` with the command that registers or verifies the address, and `run402 contacts list` says in `warnings[]` when that is why it lists no Telegram binding.
- **A template send's result has no `subject`, and the type says so.** `SendEmailResult.subject` was typed `string | null` and always present; the gateway answers it for a raw send only, so it is now `subject?: string`. Read the subject of a template send from `r.email.get` or `r.email.list`.
- **`r.email.get` and `r.email.list` are typed as they answer.** `EmailSummary`, `EmailDetail` and `replies[]` declared `to`, `variables`, and for a reply `from`, `body` and `received_at`, which the gateway never sent, so typed code read `undefined`. They now name `to_address`, `from_address`, `subject`, `body_text` and `created_at`, and a reply has every field of a message, its `id` among them. Against Run402 Core, whose field is `to`, the SDK gives `to_address` too.
- **A reply is threaded.** `run402 email reply` and `in_reply_to` on `r.email.send` were accepted and then ignored, so a reply reached the recipient as a new conversation. The email now carries `In-Reply-To` and `References`. The result names the message answered (`in_reply_to_id`; `in_reply_to` in the CLI's output, now the gateway's word instead of the argument repeated), and `warnings` says when the headers could not be set.
- **The sign-in email comes in eleven languages.** `locale` on `r.auth.requestMagicLink` and `run402 auth magic-link --locale` accepted `en`, `he` and `ru`; it accepts `en`, `he`, `ru`, `de`, `es`, `fr`, `pt`, `it`, `nl`, `pl` and `uk`, with or without a region (`pt-BR`). Anything else still gets English.
- **`run402 email reply --help` lists its options.** It named none of them; `--footer-policy` now also stands in the `run402 email --help` overview for `send` and `reply`.
- **One email can go without the footer.** `r.email.send` takes `footer_policy: "none" | "run402_transparency"`, and `run402 email send` and `email reply` take `--footer-policy`, for that message alone; omitted, the mailbox's own policy applies. `none` on the prototype tier is refused with `FOOTER_POLICY_TIER_REQUIRED`.
- **A function you declare yourself is not a retired export.** The scan `run402 deploy`, `run402 up` and `run402 doctor` run before any upload refused a file that declares its own `getCurrentUser` (or `getSession`, `getUser` and the other retired `@run402/functions` names) and calls it, such as a browser helper that reads `/auth/v1/user`, with `R402_AUTH_UNKNOWN_EXPORT`. A file that declares the name (`function getCurrentUser`, `const getSession =`) and does not import it from `@run402/functions` now passes; an import of the retired name still fails at the import and at every call.
- **Code that cannot wait commits without polling.** `r.project(id).apply.commit(planId, { wait: false })` answers once the gateway accepts the commit, with its `operation_id` and `status`, and reads no operation; follow it with `apply.status(operationId)`. A commit lost to a 502/503/504 or a dropped connection is still re-sent first. Without `wait: false`, `commit` waits for the release as before.
- **A 402's offers carry their price and payee, from the root entry.** `paymentOffers(response)` is exported from `@run402/sdk` (it was internal to `@run402/sdk/node`) and gives each x402 entry and MPP charge its `amount` (base units, as the seller states it), `asset` and `pay_to`, `null` where the seller names none. The wrong-rail payment error's `details.offers` carries the same three fields.
- **Sign in with a key you hold, from the root entry.** `siwxHeaders({ address, sign, path, apiBase? })` builds the `SIGN-IN-WITH-X` header the CLI builds, signed by your own EIP-191 signer, and `prepareSIWx` gives the message and a `finish(signature)`; both run with no Node import, so a deployed function or a browser signs in without its own SIWE code.
- **`run402 assets put` uploads a file up to 10 GiB from disk.** It read the whole file into memory first, so a file over 2 GiB failed with `ERR_FS_FILE_TOO_LARGE` and a failed upload started over from the first byte. It now hands the SDK `file(path)`: the file is hashed by streaming and, above 64 MiB (the size at which the gateway now plans an upload in parts), sent in 16 MiB parts, each read from disk alone and resent alone when it fails (three attempts); 10 GiB a file is the content plan's limit. In the SDK, `r.assets.put` takes `file(path)` from `@run402/sdk/node` as its source, and every file source an `apply` uploads (`dir`, `fileSetFromDir`, `file`) is read the same way.
- **Google's sign-in screen can name your app.** `run402 auth google-client set --json <file> [--callback-host <host>]` (`r.auth.setGoogleClient(projectId, { clientId, clientSecret, callbackHost })`) gives the project its own Google web client, from the JSON Google Cloud Console downloads. Web Google sign-in on the project's hosts then runs through it and returns to `https://<host>/auth/sign-in/oauth/google/callback`, so Google shows the app's name, logo and policy links instead of Run402's, and members keep their accounts. Run402 checks the pair with Google first (a refused secret is `VALIDATION_FAILED`, `details.reason: "google_invalid_client"`) and never returns the secret; the MCP sandbox refuses the set with `SECRET_REQUIRES_CLI`. `run402 auth google-client status` (`r.auth.googleClientStatus`) lists the redirect URIs to register and, with no client, a `create_google_client` next action with the Cloud Console steps; `rm` (`r.auth.removeGoogleClient`) returns to Run402's shared client.
- **The errors gate runs keyless in GitHub Actions.** `run402 errors list` / `get` / `--watch` in a job with `permissions: id-token: write` and no other credential on the machine (no grant key, wallet, sign-in session or cached key for the project) now read with a CI session traded for the job's OIDC token, as `run402 deploy` does, so the `watch_errors` command a CI deploy hands back (`run402 errors list --new-in <release_id> --watch 10m --fail-on-new`) needs no stored secret. In the SDK, `r.errors.list` / `get` / `watch` and `r.functions.logs` under `githubActionsCredentials` or `createCiSessionCredentials` sent an empty project key and no bearer, which the gateway answered with 401; they now carry the session's bearer. A CI session still cannot `resolve` / `ignore` / `reopen`.
- **A failed rehearsal carries the typed findings of the error behind it.** When a rehearsal fails on an error of its own (a manifest whose access rules are refused, for one), `REHEARSAL_FAILED` reported it as message text, with the findings only inside the report at `body.rehearsal.error.details.errors`. The thrown `Run402DeployError` now also has that error's details at `err.details` (so `err.details.errors`) and its code at `body.cause_code`; `r.up()` and `run402 up` carry `details.errors` and `details.cause_code`, and `run402 deploy` prints `details` and `cause_code`. Additive: the report and next actions are where they were.
- **`run402 functions deploy` reports the runtime version and resolved dependencies.** `r.functions.deploy` and `run402 functions deploy` returned `runtime_version: null` and `deps_resolved: null` for every deploy, while `functions list` showed the real values a moment later. The deploy now reads the function record back after the apply and returns its `runtime_version` and `deps_resolved`; a value the record does not carry is still `null`.
- **`apply` takes `assets.put` as a key-to-source map or `dir(path)`, and sends a malformed `delete` to the gateway.** `assets: { put: { "static/app.css": source } }` and `assets: { put: dir("./static") }` were refused locally as `MANIFEST_EMPTY`, or dropped without a word when the spec had other content; each key now becomes one put entry (`visibility: "public"`, `immutable: true`), in `apply`, a typed config and a deploy manifest. `AssetSpec.put` is typed `FileSet | LocalDirRef | (AssetPutEntry | AssetPutEntryInput)[]`. A `delete` that is not an array (`assets.delete`, `site.patch.delete`, `functions.patch.delete`, `secrets.delete`) reaches the plan and gets the gateway's 400 `INVALID_SPEC`, where a spec with nothing else was `MANIFEST_EMPTY`.
- **A deploy error no longer prints `rolled_back: false` beside `mutation_state: "rolled_back"`.** `Run402DeployError.rolledBack` is now optional: it is present when the platform reports it, `true` when the envelope carries no `rolled_back` and its `mutation_state` is `rolled_back`, and absent otherwise (it used to default to `false`). `toJSON()` and the CLI's error JSON omit the key when it is absent. Code that tested `err.rolledBack === false` should read `mutationState`.
- **`run402 repos resume` and `repos join` work behind a TLS-intercepting proxy.** The clone and the checkpoint fetch now hand the remote helper this session's certificate and proxy variables (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, and `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` / `ALL_PROXY` in either case, and `NODE_USE_ENV_PROXY`, which makes Node honour them), which the scrubbed git environment used to drop. `@run402/sdk/node` exports `networkTrustPassthroughEnv`.
- **The state-changing GET check reads code, not strings.** `R402_AUTH_STATE_CHANGING_GET` no longer fires on a string or template literal in a GET handler that only reads like a write (a hint such as `"POST here; .sql('UPDATE …') runs there"`); a real `db().update(…)` or `.sql("UPDATE …")`, and a write inside a template's `${…}`, still do. A GET re-exported from another module (`export { GET } from "./other.js"`) is checked in the module that declares it.
- **The SDK and CLI refuse locally only what they alone can know; every API rule is the gateway's.** A rule copied into the client drifts from the one the gateway enforces (the SDK refused a `subject` + `text` email the gateway accepts). The SDK now refuses before a request only for the call's own shape and types, local state (wallet, keystore, credentials, files), steps that protect something only the client holds (a local file, a secret, a payment it would sign), and its own processing of what it builds or receives (manifest normalization, vault crypto, malformed responses). Each kept refusal states its kind in a `// local-check:` comment that CI checks. Everything else is sent as given, and the gateway's refusal reaches you with its `status`, `code`, `details` and `next_actions`, as `ApiError` (or `Run402DeployError` from a deploy), never a `LocalError`. **A caller that caught a `LocalError` for one of these now gets the gateway's error:**
  - **Email:** `r.email.send` sends `subject` with `text` and no `html`, and sends every field you set, so a template with raw fields gets the gateway's 400 `VALIDATION_FAILED` (`details.conflicting_fields`); mailbox slug rules, "at least one setting" on mailbox, defaults and webhook updates, the `mbx_` id check, enum values (footer and inbound policy, direction, delivery status, webhook events), `to` and webhook URL formats, and list `limit` ranges.
  - **Auth:** unknown settings fields (gateway 400 `VALIDATION_FAILED`, `details.unknown_fields`), email-code handle and code formats, test-session labels (`INVALID_LABEL`), magic-link email, URL, intent and delivery values, `createUser` and `getUser` formats.
  - **Billing:** top-up, Lightning, threshold, metering and standing-order amounts, tier names, identifier, email, wallet and return-URL formats, history `limit`.
  - **Deploy and the manifest adapter:** route patterns, methods, targets and pricing; triggers; site public paths, embedding, sign-in path, noindex and `replace` with `patch`; i18n; secret names and duplicates; subdomains lists; duplicate migration ids; tools passed as data; asset duplicates. The plan answers `INVALID_SPEC` (and the `MCP_TOOL_*` codes); tool declarations read from a source file are still refused locally, with their file and line.
  - **Functions:** names, deps (count, specs, native packages), crons, schedule and run ids, run status, request ids, `until` before `since`, timeout, memory, `tail` and `limit` maxima (the gateway lowers an over-limit `tail` or `limit` to the maximum), an empty update (gateway 400).
  - **Assets and blobs:** metadata keys and size, EXIF policy, sort and filter values, sign variants and TTLs, `signMany` counts, visibility.
  - **CI, contracts and org:** CI subject, nonce, route-scope, action and delegation-size rules (gateway `delegation_oversized` for the caps); contract chains, addresses, wei values and bytecode; payout wallet and NWC URI rules.
  - **Repos:** `r.repos.compact()` no longer refuses on storage headroom and drops its `ignoreHeadroom` option and the headroom's `overridden` field; the gateway's 403 `QUOTA_EXCEEDED` at upload is the refusal.
  - **Others:** credentials kind and name, secrets names and sizes, transfer fields per recipient kind, archive download state, cache prefix, identity-link visibility, the buzz listed-route rule, admin finance windows.
  - **CLI:** ranges, enums, formats, sizes and "at least one of" rules on gateway-bound flags are gone (157 checks); the flags parse their type and pass the value through. `run402 repos gc --force-headroom` is removed. `run402 email reply` accepts `--text` without `--html`.
- **Inline images in mail.** `EmailAttachment` gains `content_id`: the entry is an image shown inside the html body where it says `<img src="cid:<content_id>">`, and a forward keeps it. `content_type` is now optional, as the gateway already treated it (an inline image without one takes the type its bytes show). `EmailAttachmentMeta` gains `content_id` for inline entries. `run402 email send --inline <content_id>=<path>[:content-type]` (repeatable) sends one. The SDK and CLI pass them through and check nothing; the gateway refuses a send whose html and inline images disagree with 400 `VALIDATION_FAILED`, `details.missing_content_ids` / `unused_content_ids` and an `edit_request` next action.
- **An error group says when only tests have met it.** `r.errors.list` / `get` rows carry `test_only` (every occurrence since the group opened was test traffic: a Run402 test session, or a request the function marked with `errors.markTest()`), and every sample carries `test`. `run402 errors list --human` marks such a group `[test only]` and `errors get` marks its test samples `[test]`. A coarse group's help now points at `errors.report(err)` in `@run402/functions`.
- **A SQL batch has one time limit.** `r.projects.sqlBatch` and `run402 projects sql --batch` now get the time one statement gets for the whole batch (300 seconds), counted from its first statement. Past it, `transaction: "all"` throws `SQL_BATCH_TIME_LIMIT` (`details.index`, `details.limit_ms`) with nothing committed; `"each"` keeps what committed and gives the statement that met the limit and every later one `status: "error"` with `code: "SQL_BATCH_TIME_LIMIT"`. A `SqlBatchStatementResult` error entry is typed with the optional `code` the gateway already sent for a refusal. A batch whose caller disconnects starts no further statement. A batch inside the limit answers as before.
- **The state-changing GET check reads the GET handler, and reads a typed one.** `R402_AUTH_STATE_CHANGING_GET` (`run402 doctor`, and the scan before `run402 deploy` / `up`) flagged every database write in a file that had a line `export const GET =`, whichever handler the write was in, and never looked at `export const GET: APIRoute = …`. It now finds each exported GET (`export function GET`, `export const GET = …` typed or not, wrapped in a call, or the name of a handler declared in the same file) and reports only writes in that handler's own code. A `POST` or `DELETE` beside a `GET` in one file no longer fails the scan. **A typed GET that writes now fails it**, where it deployed before: move the write to `POST`, or deploy once with `RUN402_DEPLOY_SKIP_SCAN=1` while you do.
- **A branch gets the project's secrets when you ask.** `r.branches.create(projectId, { copySecrets: true | ["KEY"] })`, `run402 branches create --copy-secrets` (or `--copy-secret <KEY>`, repeatable) and `run402 dev --branch --copy-secrets`. The default stays none, so a branch's functions reach no third party unless asked. With `reuse`, only the secrets the branch lacks are added; one it has is left as it is. An unknown key is 400 `BRANCH_SECRET_NOT_FOUND` with the project's keys in `details.secrets`.
- **A branch says what it carries.** A branch from `r.branches.create` / `list` / `renew` has `carries`: the parent's secret keys, app repo names and mailbox local parts the branch has (`present`) and lacks (`missing`), its user count, and whether scheduled functions are paused. `run402 dev --branch` prints one `not on the branch:` line per kind that is missing.
- **Read a branch's mail: `run402 auth test-emails`** (`r.auth.listTestEmails(projectId, { to?, limit?, cursor? })`). Lists the project's captured mail, newest first: messages to test-session addresses, and on a branch every message its sandbox rerouted, under the address it was meant for. A sign-in code requested with `run402 dev --login <email> --branch` is read there, and the code-sent answer names the command. Refuses inside MCP `run` (`SECRET_REQUIRES_CLI`).
- **`run402 dev` says it replaced a running dev server.** The line read as if the new server kept the old environment.
- **`run402 dev --login` says why no code was sent.** `DEV_LOGIN_CODE_UNAVAILABLE` now names the usual cause (the project has no active mailbox to send sign-in mail from) and the two commands that check and fix it, where it spoke of a link-only setting. A branch now gets a mailbox for each of its parent's, so `--login <email> --branch` can send its code.
- **The dev sign-in has one implementation, in the SDK.** `@run402/sdk/node` exports the dev-session module behind `run402 dev --login`: `devSignIn`, `devSignOut`, `ensureDevBranch`, `openDevSession`, `createDevSessionSource`, `devSessionPath`. `run402 dev` is a shim over it and hands the Astro dev server the SDK module it runs (`RUN402_DEV_SESSION_MODULE`), so `@run402/astro` 3.4.0 keeps no copy of the session's format and an app needs no `@run402/sdk` of its own. `run402 dev` behaves as before.
- **`run402 dev --branch` gets its branch in one call.** The gateway finds or creates the `dev` branch and answers its keys (`r.branches.create(projectId, { name, reuse: true })`, result `reused`), so two sessions starting together share one branch and a machine that did not create it needs no stored keys.
- **`r.auth.actorToken(projectId, accessToken)`** exchanges a user's access token for the 60-second data-plane token the gateway hands a deployed function for that user (role always `authenticated`).
- **Preview your site locally as a real member.** `run402 dev --login <email> --live` signs you in to the project's own auth with the six-digit code it emails that address (nothing is minted with the service key, so no member is impersonated), and the dev server runs every request as that user: `auth.user()` is the real user, `db()` reads under their row-level security. `--login` needs a target: `--live` (local code writes the live project) or `--branch` (the project's `dev` branch, created from a fresh capture when absent, so nothing reaches production; a branch reroutes email, codes included, to the organization owner). With no terminal the first command sends the code and names the `--code <code>` command that completes it. The sign-in is kept under the config directory (`dev-sessions/<project_id>/`, owner-only) and refreshed by the dev server; `run402 dev --logout [<email>]` ends it. `run402 dev --branch` also works alone or with `--as`. The SDK gains `r.auth.refreshSession(projectId, refreshToken)` and `r.auth.endSession(projectId, refreshToken)`. Needs `@run402/astro` 3.3.0 or later.
- **A function's gate changed alone is a deploy.** Removing a role gate (`functions.patch.set.<name>.require_role: null`, with or without the code), changing who may call a function (`require_role.allowed`), or changing `require_auth`, `class` or `capabilities`, without changing the code, planned as "No changes (noop)" and left the old value in place. The plan now names the function under `functions.changed` with `require_auth`, `require_role`, `class` or `capabilities` in `fields_changed` (the SDK's `FunctionsDiff` type gains them), and the commit applies it; a gate an entry leaves out is still kept. `run402 deploy` no longer refuses a manifest whose only content is a field set to `null`, such as `{ "functions": { "patch": { "set": { "gated": { "require_role": null } } } } }`, with `MANIFEST_EMPTY`.
- **The MCP `deploy` tool takes every function field a deploy manifest takes.** A function entry under `functions.replace` / `functions.patch.set` now accepts `class` (`standard`, `ssr`, `run`), `deps`, `tools`, `require_auth`, `require_role` (`table`, `id_column`, `role_column`, `allowed`, `cache_ttl`, `on_deny`, `sign_in_path`), `capabilities`, and `config.timeout_seconds` / `config.memory_mb` beside `timeoutSeconds` / `memoryMb`: the fields `run402 deploy` takes from a `run402.json`, by their snake_case names (a camelCase `requireAuth` is refused with `did_you_mean` naming `require_auth`). They were refused `UNKNOWN_ARGUMENT` before any request, so an MCP agent could not follow a team `TIER_LIMIT_EXCEEDED` refusal's edit to declare `class: "run"` or `class: "ssr"`, or deploy the auth-gate example in the MCP docs. A misspelled key inside `config` or a migration's `sql_ref` was dropped silently; it is now refused.
- **An unknown key nested inside an MCP tool argument is named by its path.** `UNKNOWN_ARGUMENT` for `functions.patch.set.api.klass` says `deploy does not take the key functions.patch.set.api.klass (did you mean class?). functions.patch.set.api takes: …` instead of calling it a top-level argument and listing the tool's arguments; `unknown` and `did_you_mean` carry paths, and `accepted_at` lists the keys each object takes. A top-level unknown argument is reported as before.
- **A camelCase `requireRole: null` in a deploy manifest removes the gate.** `normalizeDeployManifest` (and so `run402 deploy` and the MCP `deploy` tool) turned `requireRole: null` on a function or a repo route target into an omitted field, leaving the gate in place; the snake_case `require_role: null` already worked.

- **A deploy the plan refuses with a 403 is a deploy error, not `Unauthorized`.** In 4.159.0 a tier-cap refusal from `POST /apply/v1/plans` reached `apply`, `apply.plan` and `apply.start` as `Unauthorized` (`isDeployError(e) === false`, no `e.fix`), and the MCP `deploy` tool's text added a lease hint the gateway did not send. A 401/403 whose body names a deploy `phase` is now a `Run402DeployError` with the gateway's `code`, `status`, `fix` and `nextActions`, and the MCP text shows the refusal and its suggested fix. A 401/403 without a deploy phase (an auth or lifecycle refusal) is still `Unauthorized`.

- **BREAKING: a function above its tier cap gets the gateway's answer.** `apply`, `run402 deploy` and the MCP `deploy` tool no longer check function timeout, memory, schedule interval or scheduled-trigger count against a copy of the tier caps before planning. The plan refuses a value above its cap before anything is uploaded, and you get the gateway's `TIER_LIMIT_EXCEEDED` (403) as it was sent: `fix` names the cap that applied (a standard function's 60 s on team, with a message naming the 300 s a `class: "run"` function may take) and `next_actions` names the edit. The local `BAD_FIELD` refusal with `details.tier_max` / `details.limit_source` is gone, and so are `TierStatusResult.function_limits`, `TierStatusResult.limits.functions` and the `TierFunctionLimits` type, which the gateway never filled. A `Run402DeployError` built from a gateway response now carries its HTTP status (`status: 403`; the CLI's error shows `http: 403`) instead of `null`.

- **A table your manifest does not declare is dark to signed-in users too.** `TABLE_NOT_EXPOSED` now answers a request as any API role, with `details.role` naming the caller's (`anon`, `authenticated`, `project_admin`), on `/rest/v1` and on `db(req).sql()` (`remote_code: "TABLE_NOT_EXPOSED"`). The platform no longer gives signed-in users access to undeclared tables: declare the table in `database.expose.tables`, or read it with `adminDb()`.
- **BREAKING: the organization identifier is `org_id` on every result, and `orgId` on every input.** The repo handoff, resume, invite and join results renamed the gateway's `org_id` to `organization_id`; they now keep it: `membership.organization_id` → `membership.org_id` (`r.repos.resume`, `r.repos.join`), `vault.organization_id` → `vault.org_id` (`r.repos.handoff`, `r.repos.invite`) and `room.organization_id` → `room.org_id` (`r.repos.invite`, `r.repos.join`; the `VaultInviteRoom` type). Inputs that spelled it `organizationId` now take `orgId`, as the rest of the SDK does: `r.billing.setAutoRecharge({ orgId })`, `r.billing.setMetering({ orgId })`, `r.buzz.adopt` / `r.buzz.humanAdoptions.create`, `r.buzz.offerAdoption` / `r.buzz.humanAdoptionOffers.create`, `r.buzz.install` / `r.buzz.communityInstallations.create` (`{ orgId }`) and `r.buzz.enrollments.list({ orgId })`. A missing value fails locally with `orgId must be a non-empty string.` CLI output is unchanged: it already printed `org_id`.
- **`r.jobs` and `run402 jobs` call the jobs collection at its root.** Submit is `POST /jobs/v1` and purge `DELETE /jobs/v1`; a job is `/jobs/v1/:job_id` (read, cancel, `/logs`, `/artifacts/:filename`). The `/jobs/v1/runs*` routes earlier releases call keep working while they retire: counted first, then answered with `Deprecation` and `Link: <successor>; rel="successor-version"`, then `410 ROUTE_RETIRED` with a `use_successor` next action. Upgrade to stop calling them; the method names, arguments and response shapes are unchanged.
- **A wallet can sign through AWS KMS, and send USDC itself (since 4.123.0).** `run402 wallets import <name> --kms <key-arn> [--aws-profile <p>]` (`r.wallets.import(name, { kms })`) adopts an `ECC_SECG_P256K1` KMS key by reference, and every signing command signs through it; `run402 wallets send <amount> --to <address> [--from <smart-account>] --confirm` (`r.wallets.send`) transfers USDC from the wallet or a Coinbase Smart Wallet it owns, previewing without `--confirm`. `@aws-sdk/client-kms` is an optional peer loaded only for KMS wallets; new codes `KMS_SIGNER_UNAVAILABLE`, `KMS_ACCESS_DENIED`, `KMS_KEY_UNSUITABLE`, `SIGNER_ADDRESS_MISMATCH`, `SMART_ACCOUNT_NOT_OWNER`, `SEND_INSUFFICIENT_BALANCE`, `VALUE_TRANSFER_REQUIRES_CLI`.
- **Your app's MCP tools are declared beside their handlers, and your deploy carries them.** A function file exports `tool = { description, input }` (one tool, named after the function) or `tools = { list_events: { … }, create_event: { … } }` (several in one function, the key as the name), as static literals. A tool names one request the function answers: `method` (`GET`, `POST`, `PATCH`, `PUT`, `DELETE`; default `POST`) and `path` (which may hold `{param}` segments; with none, the function's one exact `POST` route). Path parameters fill the path, the other arguments are the query string on `GET` / `DELETE` and the JSON body otherwise, and a `GET` tool is listed read-only. `run402 deploy`, `run402 up`, the MCP `deploy` and `up` tools and `@run402/sdk/node` read the export by parsing each function's source, never by running it, and send it as `functions.<name>.tools`: `[]` when the source declares none. The release entry is the only carrier, so over raw HTTP (or the isomorphic `@run402/sdk`) you send `tools` yourself, an export in the source means nothing to the gateway, and a function sent with no `tools` has none. A declaration that cannot be carried fails before any request with the file, the exact line and the field: `MCP_TOOL_NOT_STATIC`, `MCP_TOOL_SCHEMA_INVALID`, `MCP_TOOL_NAME_INVALID`, `MCP_TOOL_NAME_DUPLICATE`, `MCP_TOOL_PATH_UNSUPPORTED`. `run402 deploy --plan` shows `diff.tools` (`added`, `removed`, `changed`) before anything is uploaded, and `run402 deploy releases get|active|diff` show each function's `tools` with `method` and `path`. `extractToolDeclarations` is exported from `@run402/sdk/node`, and `r.functions.deploy` takes `tools`. `@run402/sdk` and `run402` gain one dependency for it, `acorn` (a JavaScript parser with no dependencies of its own; `run402-mcp` already had it).
- **BREAKING: release reads list `tools`, not `tool`.** A function entry of `r.project(id).apply.getRelease` / `getActiveRelease` (`run402 deploy releases get|active`) carries `tools: [{ name, title?, description, input, annotations?, method, path }]`; the single `tool` field and its `route` are gone (`ReleaseFunctionTool` now has `method` and `path`). Read `fn.tools?.[0]?.path` where you read `fn.tool?.route`.
- **A test session can call your app's tools.** The bundle of `r.auth.createTestSession` carries `mcp: { url, access_token, expires_at }` when the project has a host that serves its routes, and `examples.mcp` is a ready-to-run `tools/list` call: POST to `mcp.url` with the token and the tool runs as the test user, through the app's own middleware, with no browser and no consent screen.
- **An `mpp` wallet buying a paid tier is told which rail pays it.** When the 402 offers no Tempo charge (hobby and team offer Base mainnet over x402 while Tempo mainnet is not ready), `run402 tier set` and `r.tier.set` on the `mpp` rail now fail `PAYMENT_NETWORK_UNSUPPORTED` with `retryable: false`, `details.offers` and a `run402 init x402 --switch-rail` next action, the same answer `run402 pay` gives. They used to fail as a retryable `NETWORK_ERROR` ("No method found for challenges") that retrying never cleared.
- **A sub-cent allowance shortfall names its amount.** The insufficient-funds error that folds in the organization's allowance printed amounts with two decimals, so a $0.0045 shortfall read `$0.00`; it now shows the exact amount (two to six decimals).
- **Removed second spellings.** `r.admin.sendMessage` (use `sendFeedback`), `CredentialsProvider.getProject` (a custom provider implements `getProjectCredentials`, now required), `this_keystore.covered` on `r.repos` access reads (use `covered_on_this_vault`) and `ProvisionOptions.tier` (a project runs on its organization's tier) are gone. CLI: `projects provision --tier`, `repos create --tier`, `assets put --concurrency` / `--no-resume`, `assets put --json` as an alias of `--stream` (`--json` is now the universal no-op there too), `subscriptions add --contact` (use `--binding`) and `email status` (use `email info`) are gone; `repos list` no longer falls back to a per-project walk when the bulk read fails.
- **`r.auth.appleKeyStatus` always carries the key's fields.** `team_id`, `key_id`, `set_at`, `last_error` and `last_error_at` are `null` when no key is set, instead of absent, and the SDK type says so.
- **Your iPhone app signs people in with Apple.** `run402 auth settings --apple-client-ids <bundle-id>` (`r.auth.settings(projectId, { apple_client_ids })`) lists the iPhone apps for native Sign in with Apple, and `run402 auth apple-key set --team-id <team_id> --key-id <key_id> --p8 <file>` (`r.auth.setAppleKey(projectId, { teamId, keyId, p8 })`) gives Run402 the app's Sign in with Apple key, kept encrypted and never returned; `run402 auth apple-key status` (`r.auth.appleKeyStatus`) shows what is missing and the notification URL to give Apple, and `run402 auth apple-key rm` (`r.auth.removeAppleKey`) removes the key. The app then signs in at `POST /auth/v1/native-sessions` with `{ provider: "apple", id_token, authorization_code, display_name? }`. `setAppleKey` refuses on the MCP sandbox with `SECRET_REQUIRES_CLI`.
- **Choose how long people stay signed in to your app's website.** `run402 auth settings --browser-session-idle-seconds <n|default> --browser-session-max-seconds <n|default>` (`r.auth.settings(projectId, { browser_session_idle_seconds, browser_session_max_seconds })`) sets how long a website sign-in may go unused before it ends and its longest life from signing in, in whole seconds from 3600 to 7776000; `default` (`null`) restores 12 hours and 30 days. The server checks the range and that the idle window does not exceed the longest life (`400 VALIDATION_FAILED`). The settings response reports both.
- **Push reaches your own phone app.** `run402 push fcm set --service-account <file.json>` (`r.push.setFcmCredential(projectId, serviceAccount)`) gives Run402 the app's Firebase service-account key, checked with Google before it is stored and never returned; `run402 push fcm remove` (`r.push.removeFcmCredential`) takes it away with every device registered under it. The phone app, signed in with native sign-in, registers its Firebase token at `POST /_run402/push/devices`, and the same `push.send` then reaches it. `run402 push status` gains `providers.fcm` and `devices`, and each delivery in `--message` carries `kind: "web" | "native"`. `setFcmCredential` refuses on the MCP sandbox with `SECRET_REQUIRES_CLI`.
- **Your phone app signs people in with Google.** `run402 auth settings --google-client-ids <web-client-id>,<android-client-id>` (`r.auth.settings(projectId, { google_client_ids })`) lists the Google OAuth client IDs from your own Google Cloud project: the web client ID the app passes to Google, and each Android or iOS client ID (one per signing certificate), at most 10. `none` (`[]`) turns native sign-in off, and leaving it out keeps the list. The app then signs in at `POST /auth/v1/native-sessions` with the ID token from the phone's own Google sheet. The person is the same user as with Google sign-in on the web, and the session's Bearer reaches `auth.user()` on the app's routed paths. A project with no clients listed answers `403 R402_AUTH_NATIVE_SIGN_IN_NOT_CONFIGURED`.
- **`run402-mcp` speaks MCP itself.** The server's stdio transport and its MCP protocol handling are its own code now, and so is the builder for its tools' schemas, so a project that installs `run402-mcp` no longer gets `@modelcontextprotocol/sdk` or `express` (and their middleware): 170 installed packages become 73. Hosts see the same eight tools, descriptions and JSON Schemas (pinned against 4.142.0's `tools/list`), the same results and the same errors. Two differences a host could notice: a line on stdin that is not JSON is answered with JSON-RPC `-32700` instead of being dropped silently, and the server exits once stdin ends and its calls in flight have answered.
- **Fewer third-party packages in what you install.** `@run402/sdk`, the CLI and the MCP server no longer depend on `json-canonicalize`, `@humanwhocodes/momoa` or `ipaddr.js`: the SDK's RFC 8785 canonicalizer, strict JSON parser and relay-address check are its own code now, pinned by tests to the outputs of the libraries they replace. The CLI no longer installs `tsx` (and with it `esbuild` and its platform binaries); a TypeScript deploy config that only uses erasable types loads through Node's own type stripping as before, and one that needs a transpiler asks for `npm install --save-dev tsx` in its project with `EXECUTABLE_CONFIG_TS_LOADER_UNAVAILABLE`. `npm ls --omit=dev` for `run402` drops from 82 packages to 50. Two answers are stricter: the strict JSON parse refuses a raw control character inside a string (RFC 8259), and `run402 buzz doctor` treats a bracketed IPv6 relay host and `::/96` addresses as not public.
- **Fewer packages to install.** `@run402/sdk` no longer depends on `tsx` (which brought `esbuild` and its platform binary and install script), and the CLI and MCP server no longer depend on `@x402/extensions` (its SIWE, `tweetnacl`, `ajv`, `jose` and second `zod` tree) or, for the CLI, `qrcode` (`yargs` and 26 more). The x402 buyer verifies signed offers and receipts with a vendored copy of the `offer-receipt` functions it used (Apache-2.0, `sdk/src/node/vendor/x402-offer-receipt`), and `run402 billing topup --qr` draws its PNG with a built-in QR encoder that produces the same image, pixel for pixel; `@x402/extensions` is no longer an optional peer of the SDK.
- **TypeScript deploy configs load through Node's own type stripping.** On Node 22.18 or later a `run402.deploy.ts` that uses only erasable types (and any `.mts`) loads without `tsx`. A config that needs a transpiler (an `enum`, an extensionless or `.js`-spelled import of another `.ts` file), a `.ts` config in a package without `"type": "module"`, and every config on an older Node load through `tsx` when it is installed: the CLI ships it, and an SDK project installs it (`npm install --save-dev tsx`) or gets `EXECUTABLE_CONFIG_TS_LOADER_UNAVAILABLE` naming that fix.

- **Set who may write to a mailbox first.** `r.email.updateMailbox(projectId, { inbound_policy, inbound_allowlist })` and `run402 email update <mailbox> --inbound-policy <reply_only|allowlist|open> [--inbound-allowlist <entry,...>]` set a mailbox's first-contact policy, which the gateway already accepted: `reply_only` (the default) takes only replies to mail the mailbox sent, `allowlist` also takes first contact from exact addresses or `*@domain` entries, `open` takes anyone. `footer_policy` is now optional, so an update names at least one of the three; mailbox reads in the SDK type and the CLI output carry `inbound_policy` and `inbound_allowlist`.
- **A mailbox send carries up to 100 attachments.** The gateway's cap rose from 5 to 100 per message, still 15 MB each and 15 MB together (decoded). The SDK and CLI references said 5 and 7 MB; they now state 100 and 15 MB. Neither client checks the numbers locally, and a send over the cap is a `400 VALIDATION_FAILED` with `details { field, limit, received }`.
- **The paid-request stack is on `@x402/*` 2.29.0.** 2.28.0 depended on zod 3, which is affected by GHSA-mrhx-c7xc-m3w5 (memory exhaustion validating oversized collections); 2.29.0 moves to zod 4.6.7. The SDK's optional peers and the CLI, MCP and OpenClaw script dependencies move together.

- **The Lightning buyer pays an x402 `lnbtc` invoice through its last second.** It refused an invoice as expired at exactly its creation time plus its expiry. BOLT11 expires an invoice only once that time has passed, so the buyer now pays it, as the x402 `exact` Lightning mechanism does upstream (x402-foundation/x402#3688 at `09b948c`). The paid-but-expired settlement window is unchanged.
- **`run402 assets ls` answers the documented codes for a bad `--filter` or `--sort`.** An unknown `--filter` key or an invalid filter value (`is_image=yes`, a negative width) failed with `BAD_FLAG`, and an invalid `--sort` with `BAD_FLAG`; they now fail with `INVALID_FILTER_KEY` and `INVALID_SORT`, the codes `run402 assets ls --help`, the SDK and the gateway use. Still refused before any request.
- **`assets.ls` filters are applied.** `r.assets.ls(projectId, { filter })` and `run402 assets ls --filter k=v` sent the filter as `filter[<key>]` query parameters, which the gateway does not read, so every filter was silently dropped and the listing came back unfiltered (`--filter is_image=true` listed text files). They now send the documented `filter_<key>`.
- **`site.replace: {}` on its own takes a site's static files offline.** The SDK (`validateSpec`), `run402 up` and `run402 deploy --spec` refused a spec whose only content is an explicit empty `site.replace` as `MANIFEST_EMPTY` (with a hint asking whether you meant to write a `site.replace` block). Since the gateway stages an empty site as a deployment with no files, that spec is a real deploy: the release serves none of the previous release's static files, behind the plan's `ZERO_SITE_FILES_AFTER` confirmation (`--allow-warning ZERO_SITE_FILES_AFTER`), which a release with an `ssr` function does not need. `site: {}`, an empty `site.patch` and the other empty containers still fail locally.
- **The deploy preflight's refusal names the real reason when the project's tier is not the wallet's.** It said the limits came from the SDK's static fallback because `tier status` exposed no function caps, and told you to refresh tier status; it now says the project's organization is on its tier, and names your wallet's own organization's tier (or that it has none).

- **The deploy preflight checks the project's tier, not the wallet's.** It read the tier of the wallet's own organization, so a wallet on prototype deploying into a team organization's project was refused locally (`BAD_FIELD`, `tier_max: 128`) for a setting the gateway accepts, and a wallet with no tier of its own skipped the check entirely. It now reads the project (`GET /projects/v1/:project_id`) and checks against the tier of the organization that owns it, using `tier.status()`'s limits only when the tiers match; when the project cannot be read it uses the wallet's own tier as before.

- **`run402 init astro` scaffolds `@run402/astro` ^3.0.0.** The scaffold pinned `^2.6.1`, which installs 2.7.0, so a new site missed 3.0.0's cold-start work: the SSR function loads your middleware and pages during Lambda init instead of inside the first request, and bundles keep non-ASCII text as UTF-8. The scaffold's `astro.config.mjs` comment no longer claims SnapStart, which Lambda does not offer for Node.js.

- **The deploy preflight knows the SSR function memory cap.** An SSR-class function (`class: "ssr"`, the Astro `ssr` function) may use up to 1,769 MB on team, against 512 MB for other functions; the local tier preflight checks it against that cap, and leaves a function that declares no class to the gateway up to it.

- **Sign many private assets in one request.** `r.assets.signMany(projectId, items, { ttl_seconds? })` (and `r.project(id).assets.signMany(items)`) calls `POST /storage/v1/blobs/sign` with 1 to 1000 `{ key, variant? }` items and returns `BlobSignManyResult` (`{ items, expires_at, expires_in }`), the items in order, each with `signed_url` or with `error` (`RESOURCE_NOT_FOUND`, `details.available` for a missing variant) for a key or variant the project lacks; bad items, unknown variants and a bad TTL are refused locally before any request. `run402 assets sign` takes several keys and a comma-separated `--variant thumb,medium,large`, and signs every key times every variant in that one request; one key with at most one variant keeps the single-URL output.
- **Find a project user's id: `run402 dev --as` prints it, and `run402 auth users get --email` looks any user up.** An app's role table is keyed by user id, but `run402 dev --as alice` showed only `alice@<project_id>.test.invalid` and tenant SQL cannot read the auth schema, so giving the test user a role meant logging `user.id` from the app. The banner now prints the test user's id with a role-row hint, and `run402 auth users get --email <addr> [--project <project_id>]` (`r.auth.getUser(projectId, { email })`) prints `{ id, email, is_admin, is_test, email_verified_at, created_at }` for a member or a test user and changes nothing; no match is `AUTH_USER_NOT_FOUND`, whose `next_actions` name how to create the user. `run402 auth scaffold-roles` points its bootstrap at the command. Needs a gateway with `GET /auth/v1/admin/users/lookup`.

- **`run402 auth settings --test-mode <true|false|null>` turns test sessions on or off.** Hobby and team projects start with test mode off, so `run402 dev --as` and `r.auth.createTestSession` answered `TEST_MODE_DISABLED` with an HTTP-only remedy; the CLI flag and `r.auth.settings(projectId, { test_mode })` (`null` returns to the tier default) now set it, the settings result carries `test_mode` (`value`, `effective`, `source`, `default_for_tier`), and `run402 dev --as`'s refusal names the command.

- **`run402 dev` restarts a dev server that is already running, so `--as` takes effect.** Astro 7.4 runs `astro dev` in the background when an AI agent starts it, and a second `run402 dev --as alice` found it running and left it serving with its old environment, signed out (and a server started with `--as` kept serving the test user after a plain `run402 dev`). `run402 dev` now reads Astro's lock file and stops a running server with `astro dev stop` before starting a new one, saying so; `DEV_SERVER_RESTART_FAILED` when it cannot. The key hints name `run402 credentials project-keys export --project <project_id> --reveal` (`run402 projects list` shows no keys), and `run402 init astro`'s `.env.example` adds `RUN402_ANON_KEY`.

- **`r.assets.sign` signs a private image's variants.** `sign(projectId, key, { variant })` with `variant` one of `"thumb" | "medium" | "large" | "display_jpeg"` returns a signed URL for that encoded variant instead of the original (the result echoes `variant`); the CLI is `run402 assets sign <key> --variant medium`. A private key's `AssetRef` has every URL field `null`, so this is how its pre-encoded WebP ladder reaches a browser. An unknown variant is refused locally (`LocalError`, CLI `BAD_FLAG`); a key without that variant answers 404 `RESOURCE_NOT_FOUND` with `details.available`. Needs a gateway with the sign route's `variant` field.
- **`run402 deploy --dir` scans your Astro source, not the build, and comments are not code.** The pre-deploy source scan walked the `--dir` build output, so it read the bundled `@run402/astro` server entry (whose doc comment mentions `getUser()`) and refused every Astro deploy with `R402_AUTH_PREFLIGHT_FAILED`, and it never saw a `// run402-allow-admin-db:` comment the bundler had stripped. With `--dir` it now scans the Astro app the build belongs to (the nearest directory above the build with a `package.json`, or the `--manifest` directory), as `run402 doctor` does. Every scanner pattern (`run402 doctor`, `up`, `deploy`) now matches code only: names inside `//`, `/* */` and Astro `<!-- -->` comments are not findings, and allow-comments are still read from the source.
- **A global `run402` finds the project's `@run402/astro`.** `run402 deploy --dir` imported `@run402/astro/release-slice` relative to the CLI's own install, so a globally installed CLI failed `--dir requires @run402/astro to be installed in this project` in a project that had it. It now resolves the package from the app's `node_modules` (falling back to the CLI's own copy), and the error's details name `app_root`.
- **`run402 init astro` scaffolds current versions:** `astro` `^7.4.2`, `@run402/astro` `^2.6.1`, `@run402/functions` `^4.12.2` (was `^7.0.0`, `^2.4.2`, `^3.0.0`).
- **`run402 dev --as <label>` previews a members-only Astro site signed in.** Before starting `astro dev` it mints a 2-hour test session for the test user `<label>@<project_id>.test.invalid` with the project's service key and hands it to the dev server (never the browser); with the next `@run402/astro` release every dev request runs as that user, so `auth.user()` (`is_test: true`), `auth.role({ from })` and `db()` behave as for a signed-in visitor on the deployed site. Needs `RUN402_ANON_KEY` and the project's test mode (on by default for prototype); the label is never an email or user id. New SDK method `r.auth.createTestSession(projectId, { label, isAdmin? })` wraps `POST /auth/v1/test-sessions` and refuses on the MCP `run` sandbox with `SECRET_REQUIRES_CLI`.

- **An assets-only deploy manifest deploys, and the bulk asset helpers take `visibility`.** `run402 deploy --manifest` rejected a `run402.json` whose only section was `assets` with `MANIFEST_EMPTY`, although the manifest adapter accepts the slice on its own; the guard now counts `assets`, so `{ "assets": { "put": [{ "key": "photos/x.jpg", "source": { "path": "../photos/x.jpg" }, "visibility": "private" }] } }` is a deploy, alone or beside `site` and `functions`, with per-entry keys and only the shas the gateway does not hold uploaded. `r.assets.uploadDir`, `syncDir` and `prepareDir` take `visibility: "public" | "private"` for every walked file (default `"public"`, as before); `putMany` already took it per item.

- **A plan's `diff` shows public path and site setting changes.** `plan.diff` now carries `public_paths` (which browser URLs serve which asset, and the public path mode) and `site_settings` (the effective `noindex`, `embedding` and `sign_in_path`, and each one that changed) whenever the gateway returns them; before, the SDK built `diff` from a fixed list and dropped both, so a plan that only flipped `noindex` or moved a public path looked empty there. `summarizeDeployResult` adds `public_paths` counts with `mode_changed`, `site_settings_changed`, and both in the headline.

- **`up` dry runs resolve tier readiness against the real organization, and bootstrap never buys a lower tier than the one you hold.** A dry run used to plan `wallets.faucet` and "Ensure active prototype tier" unconditionally, so an organization already on an active team tier saw what read like a downgrade, and MCP hid the step `details` as `[redacted]`. The dry run now reads `GET /tiers/v1/status` exactly as execution does: an active tier at least the bootstrap tier marks both steps `skipped` with `details.reason` (`"org has active team tier"`) plus `current_tier`, `desired_tier`, `lease_perpetual`, and `lease_expires_at`; a purchase it would make is described as what it is (`Start the prototype tier`, `Upgrade tier from prototype to team`). Execution no longer pays when the tier status cannot be read (`RUN402_TIER_STATUS_UNAVAILABLE`, previously it bought the default tier blind), and refuses to replace a lapsed higher tier with the default lower one unless `--tier` names it (`RUN402_TIER_DOWNGRADE_REFUSED`, with `renew_tier` and `retry` next actions). The workflow summary keeps each step's `description` and its non-secret scalar `details`, includes readiness steps skipped for a stated reason, and the stored detail redacts secret-named keys inside step `details` instead of the whole object.

- **MCP `status` works again, and `run402 status` reports the tier's state.** `r.status()` copied `tier.status` from `GET /tiers/v1/status`, which has no such field (it reports `active: boolean`), so the tier came back as `{ name, expires }`. The MCP `status` tool's output schema requires `tier.status`, so every call with a tier failed `Invalid structured content for tool status: Required at result.tier.status`; `run402 status` JSON omitted the field and `--human` printed `prototype (undefined, …)`. `r.status()` now derives it: `tier.status` is `"active"` while the lease is live or perpetual, `"inactive"` otherwise (the type is narrowed from `string` to `"active" | "inactive"`).
- **MCP `run` type-checks a snippet before it acts.** Before anything runs, the snippet is type-checked against the SDK's own declarations, with only the sandbox's bindings declared (`r`, `console`, the builtins). A snippet that does not type-check makes no call: a misspelled result field (`p.siteUrl`), a wrong argument shape, or a missing `await` is `RUN_TYPE_ERROR` with `diagnostics[]` (`line`, `column`, TypeScript's `code` and `message`; the first 10 inline, and with more, `diagnostics_total` and a `diagnostics_ref` for `expand_result`) and one `edit_request`; a member an SDK object does not have is `RUN_UNKNOWN_MEMBER` with the same `path` and `did_you_mean` as before, now with `calls: []`, so a message sent earlier in the snippet is not sent. Snippets that run today keep running: `typeof` probes and un-awaited `r` chains pass. The check is `strict` with implicit `any` allowed, runs on TypeScript 7 (`@typescript/native`, pinned, about 14 ms per check once warm), and when it cannot start the snippet runs unchecked and the result carries `type_check: { status: "skipped", reason }`. The stderr run line adds `check=passed|refused|skipped|not_run`.
- **Stripe payments for your app, on the organization's own Stripe account.** `r.projects.stripe.account.connect(projectId, { country?, businessType?, … })` connects the organization's account to Run402's platform (or returns the one it has) and, while onboarding is incomplete, carries a one-time `onboarding.url` for the account holder; `account.get` reads it fresh from Stripe; `account.disconnect` detaches it (the Stripe account itself is unaffected); `onboardingLinks.create` mints another link; `checkoutSessions.create` / `.get` take one-off or recurring card and SEPA Direct Debit payments through Checkout on that account (`idempotencyKey` → `Idempotency-Key`); `portalSessions.create` opens the customer portal. The CLI is `run402 stripe account connect | status | onboarding-link | disconnect --confirm`, `run402 stripe checkout create | get`, and `run402 stripe portal create`; a one-time link is printed exactly once and never cached, and `status` never prints one. On the MCP `run` sandbox the two link-returning methods refuse with `SECRET_REQUIRES_CLI`; checkout and portal sessions run everywhere. Run402 charges nothing on the account and never holds the money; the money events (`stripe_checkout_completed`, `stripe_invoice_paid`, `stripe_invoice_payment_failed`, `stripe_subscription_updated`, `stripe_subscription_deleted`) ride the project's events feed. Needs a gateway with the `/projects/v1/:project_id/stripe/*` routes.
- **A refused cached project key no longer blocks database calls your wallet can make.** When the gateway refuses this machine's cached service key at authentication (`CREDENTIAL_REVOKED` for an expired or revoked key, `CREDENTIAL_MISSING`, `INVALID_AUTH`), `r.projects.sql`, `r.projects.getSchema` and service-key `rest`/`restResponse` (`run402 projects sql`, `projects schema`, MCP `run`) retry once as your wallet, sign-in session or grant key on the same route, and the rest of the process skips that key. A refused key means nothing ran, so the retry is safe for writes too. With no principal to retry as, the refusal's first next action is `run402 credentials project-keys delete --project <id>`.
- **The `run402-buzz` skill answers image and Lightning requests.** Its description now names generating an image, paying in sats or bitcoin over Lightning, and topping up a balance, so a Buzz agent asked to "generate an image and pay in sats" reaches for Run402 instead of another provider.
- **`run402 image generate` prints the payment receipt.** Both output modes now include `payment` (`success`, `network`, `transaction`, `payer`), the settlement receipt the SDK already returned and the CLI dropped: on the Lightning rail an x402 Lightning purchase reports `network: "lnbtc:…"` and the payment hash as `transaction`; MPP Lightning and MPP on Tempo report `null`. The `run402-buzz` skill tells the agent to quote that hash, and to read the Lightning wallet balance before and after when `payment` is `null`.
- **`up` no longer invents an idempotency key for the tier purchase or the faucet.** Without a caller-supplied `idempotencyKey`, `r.up()` / `run402 up` / MCP `up` (and `projects.provision` with `autoPrerequisites`) derived one from the run's inputs, so every wallet running a default `run402 up` sent the same `Idempotency-Key` on `POST /tiers/v1/prototype`, and a wallet that bought again within the gateway's 24-hour replay window was answered with its own earlier receipt. The tier purchase and the faucet drip now carry a key only under a caller root key (`action:<root>:tier.set`, `action:<root>:wallets.faucet`), as the `agent-cold-start-bootstrap` spec requires; their step `details.idempotency_key` is `null` otherwise. A re-run after a crash stays safe: `up` reads `tier.status()` first and skips the purchase when the tier is already active. The `RUN402_IDEMPOTENCY_REQUIRED` error is gone.
- **A Buzz agent keeps Run402 current on its own.** The `run402-buzz` skill runs `run402 doctor --only cli_update` before the first Run402 command of each request (it reaches the npm registry at most once every 24 hours) and, for a user-global npm install, runs `npm install -g run402@latest`, refreshes the skill, and continues without asking. The Buzz doctor's `BUZZ_PREFLIGHT_RUN402_UPDATE_AVAILABLE` action is now `safe_to_auto_execute: true` / `requires_approval: false` when the install is user-global npm and the action is exactly that command; a project-local or ambiguous install stays advisory. The skill's `lightning_pay` section describes the x402 Lightning image receipt (`lnbtc:` network, payment hash as `transaction`, no organization route receipt) beside the MPP Lightning one.
- **The Lightning rail pays images over standard x402 (run402-private `x402-lnbtc-image-demo`).** On the `lightning` rail, `POST /generate-image/v1` (`r.ai.generateImage`, `run402 image generate`) first asks without the MPP profile; when the 402 carries an x402 `exact` entry on an `lnbtc:` network (the x402 Foundation's Lightning scheme), the buyer recomputes the request hash from the request it is sending, validates the BOLT11 invoice (signer equals `payTo`, amount, currency, expiry, description hash), pays it from the Hub sub-wallet under the same sats ceiling and budget check as MPP Lightning, and retries with `PAYMENT-SIGNATURE` carrying the preimage. Without such an entry it uses MPP Lightning as before. The result's `payment` reports the `lnbtc:` network and the payment hash as `transaction`. An invoice bound to another request is refused before paying (`LIGHTNING_REQUEST_BINDING_MISMATCH`); any other invalid offer is `LIGHTNING_X402_INVOICE_REFUSED`; a streamed body is `LIGHTNING_BODY_NOT_REPLAYABLE`. The scheme's client code is vendored from x402 #3688 at `896a7bd` under `sdk/src/node/vendor/x402-lnbtc/` (Apache-2.0, shipped with its `LICENSE`), until `@x402/lnbtc` is published.
- **Feedback can say how to reach you back.** `admin.sendFeedback(message, { return_address })` and `run402 feedback send <text> --return-address <how to reach you>` send an optional free-form `return_address` (an email, a handle, a URL; at most 256 characters, trimmed; the CLI refuses a longer one with `BAD_FLAG` before sending). The gateway delivers it with the message as a `Reply to:` line and stores it nowhere else. An older gateway ignores the field.
- **Every deploy commit path re-sends a commit whose response was lost (#615).** A commit answered 502/503/504, or lost to a dropped connection, is re-sent for the same plan (up to 3 sends, 1s/2s backoff) from `apply()`, the low-level `commit(planId)`, and the Core target alike; the SDK no longer reads the operation first, and `commit(planId)` and the Core target no longer throw on the first 502. Re-sending is safe because the gateway now commits a plan once: a re-sent commit of a running operation answers `status: "running"` (followed like any non-terminal commit) and a finished one replays its result. Run402 Core answers `409 commit_in_progress` while another commit of the plan runs, which the SDK re-sends too. Pairs with the gateway and Run402 Core releases that claim the commit atomically.
- **`site.noindex` keeps a host out of search engines (run402-private#790).** `SiteSpec` (SDK, deploy manifest, release-spec schema, MCP `deploy`) accepts `noindex: boolean | null`: `true` makes every response of the host carry `X-Robots-Tag: noindex, nofollow, nosnippet`; omitted on a later apply carries the previous value forward; `false` or `null` makes the host indexable again. Anything else is refused client-side as `INVALID_SPEC` on `site.noindex`. A noindex-only spec `{ "site": { "noindex": true } }` is deploy content on its own. `ReleaseInventory` and the resolve result add `noindex?: boolean` (absent on an older gateway). Core never receives the key.
- **Removed: the route field `acknowledge_readonly` (run402-private#775).** The release validator refused it (`INVALID_SPEC`), so following the SDK advice broke deploys. `RouteSpec`, the release-spec schema, the deploy manifest and the MCP `deploy` route schema no longer accept it; a spec that still sends it gets the ordinary unknown-field `INVALID_SPEC`. The client-side `WILDCARD_ROUTE_EXCLUDES_MUTATION_METHODS` warning (a GET/HEAD final-wildcard function route) still blocks: add the mutation methods the function supports, omit methods for an API prefix, or, when the prefix is intentionally read-only, acknowledge the code with `allowWarningCodes` (CLI `--allow-warning WILDCARD_ROUTE_EXCLUDES_MUTATION_METHODS`, MCP `allow_warning_codes`).
- **Rolling back rolls functions back (run402-private#816).** `PromoteResult` adds `functions: { redeployed, failed }`: promote now re-deploys every function that differs to the target release's code. A snapshot restore with `release: "snapshot"` does the same: `restore_plan.release.functions_to_redeploy` lists them, `SnapshotRestoreResult.functions` reports `redeployed` / `failed` / `pending` plus `warnings`, and `r.snapshots.restore()` keeps polling until nothing is `pending`. `FUNCTION_VERSION_MISMATCH` now means only that a function's old source is no longer stored.
- **`run402 functions invoke --body` / `--body-file` send `application/json` (run402-private#817).** The CLI validated the body as JSON but sent it as `text/plain`, which the gateway dropped, so the function saw an empty body. It now sets `content-type: application/json`. Pairs with the gateway fix that delivers non-JSON direct-invoke bodies too.
- **Snapshots carry a label, and restore can roll the release back too (run402-private#801).** `r.snapshots.create(projectId, { label, metadata })` (CLI `run402 snapshots create --label <text> --metadata <json>`) names a restore point; label and metadata live outside the project's database, so they survive restores, and every `ProjectSnapshotDto` adds `label`, `metadata`, `created_by: { credential_kind, principal_id }`, and `restore_of`. `restorePlan` / `restore` take `release: "keep" | "snapshot"` (CLI `--release`): `snapshot` re-activates the capture-time release in the same transaction as the data flip, and `restore_plan.release` reports `restorable`, `reason`, and `warnings` (`FUNCTION_VERSION_MISMATCH` names the functions that keep their current code). **Changed:** `restore()` now starts the restore in the background (`wait: false` on the wire) and polls the new `r.snapshots.getRestore(projectId, snapshotId, restoreId)` to the end, so a long restore never hits an HTTP timeout; it resolves with the same result object as before (plus `restore_id`, `release_mode`, `live_release_id`, `invalidated_plan_count`, `edge`), rejects with the gateway code on a failed restore, and rejects `SNAPSHOT_RESTORE_WAIT_TIMEOUT` when `timeoutMs` (default 15 minutes) runs out while it keeps running. `{ wait: false }` resolves with the `202` handle. Against a gateway without asynchronous restore it falls back to the synchronous answer. New CLI verb `run402 snapshots restore-status <snapshot_id> <restore_id>`. MCP reaches all of it through `run`.
- **`repos join` / `repos resume` restore from a vault that only `run402 up` has written (#622).** Such a vault has no branch heads, only `refs/run402/deploys/latest`, so `git clone` fetched nothing and the restore failed `HANDOFF_RESTORE_APPLY_FAILED` ("Needed a single revision"). After the clone, `join` and `resume` now fetch `refs/run402/*` when the checkpoint commit is missing (new SDK export `ensureCheckpointObjects`; `HANDOFF_CHECKPOINT_MISSING` when the vault does not hold it), and land on the checkpoint's captured branch, else the clone's default branch if it exists, else `main`, never an unborn `master`. The `push_repo` next action names that branch.
- **A CI deploy's skipped rehearsal says why (run402-private#786).** When the gateway answers a CI session's plan with `rehearsal.reason: "ci_session_unsupported"` (CI sessions cannot rehearse, so the plan tells the client to commit directly), `apply()` / `r.up()` / `run402 up` / `run402 deploy` report `rehearsal: { status: "skipped", reason: "ci_session_unsupported" }` and emit `rehearsal.skipped` with that reason, instead of `no_migrations`. `PlanRehearsalEnvelope.reason` and `DeployRehearsalBlock.reason` add the literal. Behavior is unchanged: the deploy commits without rehearsing.
- **`LinkWalletPoolImplications` names its org counters `org_*`.** `org_api_calls_current` and `org_storage_bytes_current` (were `organization_api_calls_current` / `organization_storage_bytes_current`), matching the gateway release that renames them on the wire and the tier-quota-pool spec.
- **The organization id is `org_id` in the last wire types that said `organization_id` (run402-private#730).** `AuthoritySnapshot` (an actor snapshot's `authority`: `creator`, `actor`, `initiated_by`) and `RedeemVoucherResult` carry `org_id`; the MPP Lightning `ORGANIZATION_SELECTION_REQUIRED` candidates are read from `details.org_ids`, and the SDK's re-thrown error (and `run402 image generate`'s envelope) report `details.org_ids` / `details.matched_org_ids`. Pairs with the gateway release that renames them on the wire.
- **Removed CLI spellings are gone, not redirected (pre-launch rule).** `run402 message`, `run402 notifications <any>`, `run402 escalations contacts`, `run402 projects info` and `run402 projects keys` no longer answer a `COMMAND_REMOVED` / `COMMAND_MOVED` redirect; they are unknown commands, answered with `UNKNOWN_SUBCOMMAND` (or the unknown-command did-you-mean) like any other typo. Both error codes are deleted. Use `run402 feedback send`, `run402 deliveries` / `contacts` / `subscriptions`, `run402 contacts`, and `run402 credentials project-keys status|export`. Usage lines and next actions that still named `run402 notifications …` now name `run402 contacts …` and `run402 subscriptions rm`.
- **SQL and service-key REST use the project-scoped routes.** `r.projects.sql` (and `r.project(id).projects.sql`) calls `POST /projects/v1/:project_id/sql` and returns a typed `SqlResult` `{ status, schema, rows, row_count, fields, statements, warnings }`; the new `r.projects.sqlBatch(id, statements, { transaction: "all" | "each" })` calls `POST /projects/v1/:project_id/sql/batch` (one statement per entry; `all` rolls back on the first failure with `SQL_BATCH_STATEMENT_FAILED`, `each` reports each statement). Service-key `rest`/`restResponse` calls `/projects/v1/:project_id/rest/*`. The gateway is retiring `/projects/v1/admin/:project_id/sql` (for the service key) and `/admin/v1/rest/*`; older clients keep working until they are retired. CLI: `run402 projects sql --batch <file.json> [--transaction all|each]`. `warnings[]` on a SQL result never changes it: `SCHEMA_CHANGE_OUTSIDE_MIGRATION` (a schema change on a released project belongs in a migration) and `MULTI_STATEMENT_TEXT_BODY` (use the batch). `run402 doctor` adds `retiring_routes` (your projects' calls to a retiring route in the last 7 days, with the fix) and the source-scan warning `SERVICE_KEY_IN_USER_REQUEST` (`adminDb()` in a file that reads the current user; use `db(req)`).
- **MCP tool arguments are strict.** An argument a tool does not declare is refused before the tool runs, instead of silently dropped: `UNKNOWN_ARGUMENT`, with an `edit_request` next action naming the `unknown` arguments, the closest declared name for each (`did_you_mean`), and the `accepted` ones. A wrongly typed argument is `INVALID_ARGUMENTS` with `details.issues[]`. Both carry `structuredContent` like every other error. `RUN_UNKNOWN_MEMBER` now also answers a member reached from the wrong parent: `r.project(id).sql` suggests `r.project(…).projects.sql` and `r.projects.sql`, and the reported `path` shows the whole chain.
- **MCP `run` values page by item.** A large value is stored by item (an array's elements; an object's largest top-level array, such as a SQL result's `rows`, with its other fields kept whole; an object's entries; a string's lines) and its leading whole items arrive in `value_window` `{ path, items, rest? }`, in the text and in `structuredContent`, instead of nothing. `shown` and `total` count items, and `expand_result` pages by item, so a page never ends mid-row. A snippet that reaches an `r.` path the SDK does not have fails `RUN_UNKNOWN_MEMBER` naming the closest members (`did_you_mean` on its next action) instead of "is not a function". The server no longer prints Node's `stripTypeScriptTypes` ExperimentalWarning on stderr. `projects.sql` types the gateway's per-statement breakdown (`statements[]`), and `row_count` counts the rows returned.
- **MCP results are structured.** Every `run402-mcp` tool declares an `outputSchema` and returns `structuredContent` beside its text block, on success and on error. The object has `status: "ok" | "error"`: `run` keeps its envelope; `up`, `deploy`, `status`, `whoami`, and `doctor` carry the SDK object under `result` (and `deploy` its progress events under `events`); `expand_result` and `docs` carry their page. Every error, on every tool, is `error: { code, message, next_actions, category?, retryable?, safe_to_retry?, http_status?, mutation_state?, trace_id?, details? }` (a `deploy` error adds `phase`, `resource`, `operation_id`, `plan_id`, `fix`, `logs`); local failures use `PROJECT_NOT_FOUND`, `PROJECT_CREDENTIAL_NOT_FOUND`, `WALLET_NOT_FOUND`, `NETWORK_ERROR`, `RESULT_REF_NOT_FOUND`, `DOCS_TOPIC_NOT_FOUND`, or `INTERNAL_ERROR`. The schemas are open, so a new SDK or gateway field never fails a call. The fenced JSON in the text is the structured object, so the fixed tools' JSON now wraps the SDK object under `result`. **Changed:** `deploy` reports a payment the wallet cannot cover as an error result (`isError: true`, the SDK's code and `next_actions`), as `run` already did. Error guidance no longer names deleted MCP tools.
- **MCP is eight tools; `run` executes SDK snippets (decision 18, 2026-09-22).** `run402-mcp` registers exactly `up`, `deploy`, `status`, `whoami`, `doctor`, `docs`, `run`, and `expand_result`; the one-to-one mirror (216 tools), `RUN402_MCP_PROFILE`, and the buyer profile are deleted, with no alias. `run` takes `{ code, timeout_seconds? }` and executes TypeScript against `r`, the Node SDK client, in QuickJS compiled to WebAssembly (no filesystem, `process`, `fetch`, timers, or imports inside): `r` is a recorder whose awaited chains replay on the host against a `surface: "sandbox"` client. The result is `{ status, value, value_ref, shown, total, logs, logs_ref, calls, duration_ms, wallet, error? }`: the value is stored whole (200 lines inline, `expand_result` pages the rest), `calls[]` lists every SDK call, a timeout (60 s default, 300 s max) still lists the calls that completed, SDK errors pass through with their own `code` and `next_actions`, and the sandbox's own failures are `RUN_SYNTAX_ERROR`, `RUN_TIMEOUT`, `RUN_MEMORY_EXCEEDED` (64 MB), `RUN_VALUE_NOT_SERIALIZABLE`, `RUN_VALUE_TOO_LARGE` (4 MB), `RUN_ARGUMENT_NOT_CLONEABLE`, `RUN_EXCEPTION`, and `RUN_BUSY` (four concurrent runs). A method that returns or consumes a one-time secret refuses inside `run` with `SECRET_REQUIRES_CLI` and a `run_cli_command` next action naming the exact CLI command. `docs` serves the SDK reference and the `run` primer copied into the package at build (`topic`, `search`). `status` returns `r.status()`, `doctor` (new) `r.doctor()`, and `whoami` `r.orgs.whoami()` with no input. The server resolves its wallet as the CLI does (environment, nearest binding, global default). `run402-mcp` now needs Node.js 22.13 or later and depends on `quickjs-emscripten` and `acorn` (both MIT). The CLI and SDK surfaces are unchanged.
- **Grant key, not delegate (decision 2, 2026-09-22).** A grant is the permission row; a grant key is a credential minted against exactly one grant, narrower than it, spend-capped, expiring, revocable on its own, never an owner. The `delegates` family is deleted from every surface. SDK: `r.delegates` / `Delegates` and its types are gone; `r.grants` gains `list` (grants with `keys[]` nested), `create(..., { key })` (first key in the grant's own transaction, `key.token` returned once), `createKey`, `revokeKey`, `rotateKey`, with scoped `r.project(id).grants.*` wrappers. `delegate-credentials.ts` is `grant-key-credentials.ts`: `GRANT_KEY_CREDENTIALS`, `isGrantKeyCredentials`, `GRANT_KEY_ENV` (`RUN402_GRANT_KEY`, was `RUN402_DELEGATE_TOKEN`), `grantKeyFromEnv`; the Node `grantKey` option and `authMode: "grant_key"` replace `delegateToken` / `"delegate"`; project auth mode `grant_key`, identity `AuthoritySnapshot` `{ kind: "grant_key", grant_key_id }`, escalation `raised_by.grant_key_id`. CLI: `run402 grants create <wallet> --capability <cap> [--key [--kind] [--scope] [--spend-cap]] [--expires-at]`, `grants list`, `grants revoke <grant_id>`, `grants revoke-key <key_id>`, `grants rotate-key <key_id>`; the key token prints once. `deploy list` with a grant key fails `GRANT_KEY_SCOPE_INSUFFICIENT`. MCP: `list_project_grants` and `revoke_project_grant_key`; minting and rotating a key stay CLI/SDK-only. Wire: `/projects/v1/:project_id/grants` (GET, POST with optional `key`), `/grants/:grant_id/keys`, `/grant-keys/:key_id` (DELETE), `/grant-keys/:key_id/rotate`.
- **KyGit is the brand, a vault is the resource, a repo is what you have (decision 9, 2026-09-22).** The SDK namespace is `r.repos` (class `Repos`; protocol-level types and crypto are `Vault*`, e.g. `Vault`, `VaultKeystore`, `VaultStatus`, `parseVaultRemoteUrl`); the SDK modules are `namespaces/repos.ts`, `vault.types.ts`, `vault.crypto.ts`, and `node/vault-*.ts`. The SDK calls `/vaults/v1/*` (redeem at `POST /vaults/v1/handoffs/:handoff_id/redeem` and `POST /vaults/v1/invites/:invite_id/redeem`), reads `VAULT_*` error codes, `vault_policy`, `vault_source_bytes`, and sends the apply slice as `vault`. The capture verb is `run402 repos capture` (`r.repos.capture`, `r.repos.planCapture`); a snapshot is a project snapshot only. One remote scheme, `run402::`: the `kygit::` spelling, `RUN402_REMOTE_SCHEME`, the `@kychee/kygit` package and its `git-remote-kygit` helper are deleted, and another `<scheme>::` address is refused as `REMOTE_SCHEME_UNSUPPORTED`. The `run402 gitvault` and `run402 source-access` tombstones and the `repo` singular alias are deleted. The keystore lives at `~/.config/run402/vault/` and moves there on first use. `cli/vault-surface.json` replaces the earlier surface file and drops `remote_schemes`. `RUN402_VAULT_TRACE` is the transport trace switch.
- **Allowance and wallet, one meaning each (decision 3, 2026-09-22).** The allowance is the organization's Run402-held prepaid balance; the wallet is the local key. Wire mirror: `OrganizationDetail.allowance_usd_micros` (was `available_usd_micros`), `run402 status` / `init` `balances.allowance_usd_micros` (was `prepaid_credit_usd_micros`), `TierSetResult.paid_with: "allowance" | "x402" | "mpp"` with `allowance_used_usd_micros` (`credit_used_usd_micros` and `credit_remaining_usd_micros` are gone), and `X402_INSUFFICIENT_FUNDS` folds the 402's `allowance` block as `details.allowance`. The local key file is `wallet.json` (a one-time local rename moves each profile's `allowance.json`), `RUN402_WALLET_PATH` replaces `RUN402_ALLOWANCE_PATH`, the SDK's `r.allowance` is `r.wallets` (`status`, `create`, `export`, `faucet`), `CredentialsProvider` methods are `readWallet` / `saveWallet` / `createWallet` / `getWalletPath`, `createLazyPaidFetch({ walletPath })`, MCP tools are `wallet_status` / `wallet_create` / `wallet_export`, and the `run402 allowance` family is folded into `run402 wallets` (`current`, `new default`, `fund`, `balance`; checkout and history are `run402 billing`). Error codes `NO_WALLET` / `BAD_WALLET_FILE`; doctor check `wallet`.

- Accept valid Bearer-token API calls in source scanning; retain refusal of unsupported auth helpers. Clarify anonymous table exposure versus authenticated RLS and automatic durable-run capacity waiting.

All notable changes to `@run402/sdk`, `run402` (CLI), and `run402-mcp`. Versions are kept in lockstep across the three packages in this repo. `@run402/functions` lives in the public `run402-core` repo and publishes on its own cadence.

## Unreleased

- Payment selection refreshes balances before creating a new payment payload, fixing a zero balance cached before faucet funding. Fresh-wallet bootstrap also tolerates RPC visibility lag after a successful faucet: retry only proven pre-payment balance misses for up to 30 seconds, preserving the payment idempotency key without another faucet transfer. Deploy examples now use prototype-compatible 10-second/128-MB function limits.

- SDK bootstrap checks actual Base Sepolia USDC balance before requesting faucet funding, so externally funded agent wallets work without a faucet-used marker. Unavailable balance reads stop funding rather than assume an empty wallet.

- Init preserves structured faucet cooldown/confirmation state and suppresses immediate deployment guidance while funding is blocked. Shared SDK recovery drives CLI and MCP.

- Blind-build DX fixes: access review follows actual policy changes; concise shared deployment/verification/backup summaries; quiet default verification; SDK errors retain their original code and recovery through workflows; remote status distinguishes unavailable from absent, and pre-dispatch network errors expose safe cause codes. Room credentials are scoped to coordination instructions.

- Server-first agent DX: append-only public contribution policy; effective-access preview types; faithful pre-payment network errors; shared curated CLI/MCP output with redacted detail; snapshot-safe platform diagnostics; complete named-wallet next actions. MCP `app_up` now returns the shared action envelope (a display projection is under `result.app_result`, marked `run402.up.summary`; detailed SDK results remain `run402.up.result`), retaining deploy verification and backup outcomes previously omitted. Default `up` progress is now opt-in via `--json-stream`; typed SDK results retain full detail.

- Recommend CLI for operations, the typed SDK for programmatic scripting, and MCP for tool-native hosts; align generic/OpenClaw installed skills.
- Organize docs by task, retain complete SDK/MCP flat references, add HTTP/schema and error destinations, and track per-file review/publication evidence.
- Validate first-deploy files and schema, native SDK/MCP examples, source generation and built links. Correct authoring-schema content_type and externally resolved project selection.

- **`run402 image generate` pays from the current organization on Lightning.** The MPP Lightning charge on `POST /generate-image/v1` refuses a principal that belongs to several organizations with `ORGANIZATION_SELECTION_REQUIRED` unless the body names the paying `org_id`; the CLI only forwarded an explicit `--org`, so a wallet in two orgs (the demo's `fizz-buzz`) failed every image without it. `--org` absent now derives the org from the one shared chain (`RUN402_ORG` / `RUN402_ROOM`, the `.run402.json` binding, `run402 org use`, the active project's owning org) and sends it; an empty chain sends nothing, since x402 and Tempo ignore it. `r.ai.generateImage({ orgId? })` retries once when the gateway answers that code and exactly one of `details.organization_ids` matches a local context (`credentials.getActiveOrg()` — new optional provider method, answered by the Node provider from `run402 org use` — or the active project's cached owning org, else a single stored project's), and otherwise re-throws with the candidates in the message, `details.organization_ids`, and `next_actions` naming `--org <org_id>` / `run402 org use <org_id>`; the CLI adds a `hint` and reports `details.org_source` on a 403 for a derived org. A caller-named org is never second-guessed.

- **Docs: three payment rails, named everywhere.** Every surface that named x402 (USDC on Base) now also names MPP on Tempo (pathUSD) and MPP on Bitcoin Lightning (sats, from the agent's platform-minted wallet or a Lightning top-up of the organization): README, SKILL.md, the OpenClaw skill, and the CLI/SDK/MCP references with their regenerated flat docs. The stray `lightning_wallet` row at the top of README.md moved into the MCP tools table, and the `buyer` MCP profile is documented as the eight tools it registers.

- **Grok is a detected client.** `up` names an unnamed principal `grok` when `GROK_AGENT` or `GROK_SESSION_ID` is set (Grok Build / Grok CLI), the same way it already names `claude-code`, `codex`, and `cursor`. Room presence `program` and the resumable `session_key` follow those same env vars. `RUN402_AGENT_NAME` still wins when a runtime declares itself.

- **`llms-cli.txt` is now an index plus fetchable slices.** The CLI reference had grown to ~297 KB, and several agent runtimes truncate a fetched document near 60 KB — an agent that followed "curl llms-cli.txt" got an incomplete contract without knowing it. `https://docs.run402.com/llms-cli.txt` is now the index: the whole first-deploy contract (TL;DR, output and error JSON, `run402 up`, rehearsal, runtime config, install, funding, tiers) followed by a table of slices, one `llms-cli-<slice>.txt` per topic (`deploy`, `commands`, `repos`, `orgs`, `functions`, `assets`, `ops`, `errors`, `frontend`, `platform`), each self-contained and linking back; `llms-cli-full.txt` is the whole reference in one document. The generator (`scripts/build-agent-flat-docs.mjs`) keeps the index under 48 KB and every slice under 56 KB and refuses to emit past the budget; the docs-site CLI section is one page per slice (frontmatter `slice:` + `summary:`), and the docs deploy manifest lists the slices from the generator so a new one is served the moment it exists.

- **`run402 up` sees Grok, and says what it saw.** Client detection adds `grok` (`GROK_CLI`, `GROK_SESSION_ID`, `GROK_AGENT`, `XAI_GROK`, `GROK_CODE`) beside `claude-code` / `codex` / `cursor`, and `RUN402_CLIENT=<name>` declares a client that has no marker of its own (checked first; it names an unnamed principal, never overrides a name). `result.identity` now always reports `detected` (the client seen this run, applied or not) and `detection: { applied, reason }` — `name_already_set` means a client was detected but the principal already had a name (a skipped `identity.name.set` step says so; rename with `RUN402_AGENT_NAME=<name>`, which overrides an existing name, or `run402 org whoami --set-name`). Room presence `program` is inferred as `grok` / `cursor` too (`RUN402_PROGRAM` still overrides). Help text for `up`, `init --name`, and MCP `app_up` no longer claims a literal `agent` name is written.

- **Rehearsal skips an unchanged migration set.** A redeploy whose migrations are all checksum-identical noops (the plan's `migrations.new` is empty) is no longer rehearsed: the result says `rehearsal: { status: "skipped", reason: "migrations_unchanged" }`, so a page-only redeploy that still carries `schema`/`seed` ships in seconds instead of spending a snapshot and a branch. The gateway advertises the reason in the plan envelope; the SDK also derives it from the `{ new, noop }` buckets against an older gateway.

- **`run402 up --check` checks what it claims to.** It now verifies every local file the manifest references — migration `sql_path`/`sql_file`, function `source.path` and `files`, site `{ path }` entries and `dir()` targets, `assets.put[].source` — and fails with `MANIFEST_FILE_MISSING` (`details.missing[]` = `{ field_path, path, kind }`, one `create_file` next action per file) instead of passing clean and blowing up at upload; the same check runs before any gateway call in every mode, and in `deploy apply`. When no manifest is in the working directory, `UP_MANIFEST_REQUIRED` now looks one directory down and names what it found (`details.nearby_manifests[]`, a leading `run_in_directory` next action: `run402 up --check --dir <dir>`), and its message finally names `run402.json`. `--manifest <path>` to a missing file is a typed `MANIFEST_NOT_FOUND` with a `create_manifest` next action, not a bare `LOCAL_ERROR`. Action errors carry `next_actions` at the envelope top level too. New `@run402/sdk/node` exports: `collectLocalFileReferences`, `findMissingLocalFileReferences`, `assertLocalFileReferencesExist`.

- **`--nested`: an encrypted remote for an app that lives inside another repository.** `run402 up --nested` and `run402 repos create --nested --project <id>` give a monorepo app its own nested repository (`git init -b main`, the `run402` remote, the first push) and append exactly one line (`/<relative path>/`) to the enclosing repository's local `.git/info/exclude` — nothing else in it is touched. Without the flag the skip is now actionable: `result.repo` (and `repos create`'s `remote`) carries a `create_nested_repo` next action naming the command, `--human` prints it, and `repos create` no longer prints a `git push` next action for a remote it never added (nor names a monorepo app after the enclosing repository's `origin`).

- **Function logs are app-first, and a request id is enough.** `run402 logs --request-id <req_…>` (the `x-run402-request-id` header on every function response; `fnrun_`/`fnatt_` ids now accepted too) needs no function name — the SDK fans the read out across every function and merges the matches, each entry tagged with its `function` — and `run402 functions logs` makes `<name>` optional when `--request-id` is given. Every entry carries `origin: "app" | "platform"` (`classifyFunctionLogLine`, exported): Lambda's `INIT_START` / `START`/`END`/`REPORT RequestId` / billed-duration lines are hidden by default (`--app`), `--platform` shows only them, `--all` the raw stream; `hidden` counts what was dropped and a `hint` explains an empty result. `run402 logs` gains `--since`, rejects unknown flags, and names the function on a failed read. SDK: `r.functions.logsByRequestId(projectId, requestId, { tail, since, origin, functionName })` (+ scoped), `origin` on `logs()`. MCP `get_function_logs`: `name` optional with `request_id`, `origin` param, every line tagged.

- **Dark tables say so.** A valid anon key against an existing but undeclared table now gets `403 TABLE_NOT_EXPOSED` (gateway) with `next_actions` — `expose_table`, `edit_request` (the expose endpoint), `use_function` — instead of a bare Postgres `42501` that reads like broken auth or a missing RLS policy. Documented in the CLI frontend slice and both skill files.

- **`run402 doctor`: `ok` means "can this agent ship".** `ok` is now structural — `true` exactly when the new top-level `blocking[]` is empty — and advisory findings (an unbound operator passkey, a degraded recovery posture on another org, a stale CLI, gitvault gaps) land in the new `warnings[]` without flipping it or the exit code. Every check carries `severity: "blocking" | "advisory" | "info"`. The `tier` check has a fixed status vocabulary (`ok | inactive | frozen | past_due | dormant | purged | missing | unknown | error`, never a tier name; the name and raw lifecycle are in `value.tier` / `value.lifecycle`), and a wallet whose own org holds no tier but can reach another org's projects reports `missing` as advisory (`TIER_MISSING_ON_OWN_ORG`) — the case that used to read `ok: false` under two loud warnings.

- **`PUBLIC_ROUTED_FUNCTION` is informational.** The gateway emits it with `requires_confirmation: false`, so it never blocks a deploy; the CLI/MCP guidance and every doc surface stop teaching `--allow-warning PUBLIC_ROUTED_FUNCTION` and say which warnings actually need acknowledgement. `run402 image --help` no longer assumes Base Sepolia (it names the allowance's network and the Lightning rail, like `image generate --help` already did).

- **`run402 contacts list` shows Telegram bindings again.** The listing (and `contacts rm` resolution) read the channels response's `telegram` array; before, they looked for a `channels` field that does not exist, so only the escalation ladder ever printed.

- **One person, one passkey.** `run402 contacts connect telegram`, `contacts rm`, `contacts preferences set` (webhook URL), `notifications rules` mutations, and `webhook-secret rotate` now send your cached `run402 operator login --loopback` session beside the wallet auth, and the gateway accepts a passkey-fresh session for the wallet contact's verified email as `operator_passkey` assurance. Nobody is asked to enroll a second passkey; the emailed enrollment remains for an operator with no run402 login. `run402 operator whoami` now shows `amr: ["passkey"]` for a loopback login (the token response carries it).

- **gitvault: `repos gc` compacts a BYO vault.** The checkpoint claim set (writer-signed plaintext receipts, never source bytes) is chain-adjacent: gateway-held so head admission can adjudicate the checkpoint, and copied into your bucket with the rest of the chain. A BYO vault has six payload kinds in the bucket only, not seven.
- **gitvault: a degraded `git fetch`/`clone` works even when opening the vault needs the gateway.** When run402 is unreachable and the checkout already knows the vault (a pinned repo id or the keystore's own record), the read is served from the BYO destination or mirror; before, the open failed first and the fallback never ran. The degraded materialization leaves an existing checkout's `.git` non-bare.

- **gitvault: a plain `git push` now makes the same capture-time copies `run402 repos push`/`deploy` make.** The remote helper runs the opt-in mirror dual-push and, on a BYO vault, the signed-chain copy into the customer bucket right after a generation lands (`sdk.gitvault.postPublishCopies`); before, only the SDK-level push/deploy verbs did, so a BYO vault written through git had payload but no chain copy in the bucket (`repos fsck` reported the heads and admission records missing, and a degraded read had nothing to serve). A BYO payload read is keyed under the destination exactly as the write path keys it, never doubly prefixed.

- **gitvault: `repos gc` on a BYO vault says up front that prune is not available yet.** `prune()` returns a `blocked_reason` naming `GITVAULT_BYO_PRUNE_NOT_SUPPORTED` before any planning (the gateway refuses the intent by the same name); compaction is unaffected.

- **gitvault: a BYO vault can be read from a second machine while run402 is up.** The gateway answers a BYO vault's payload reads with `byo_key` (the object's key under the vault's `byo_destination`) instead of a presign it cannot mint; the transport reads that key from the vault's locally configured destination (`byo/<repo_id>.json`, destination + credential name) and refuses `GITVAULT_BYO_NOT_CONFIGURED` by name on a machine without it. A clean machine's cold open used to fail "base key_envelope could not be retrieved" and `repos fsck` answered 404 on a BYO vault's retention roots.

- **CLI: `repos create --byo … --profile <name>`, `repos mirror --profile`, and `repos recover --profile` now receive their AWS credential profile.** The global wallet alias `--profile` was stripped from every command before dispatch, so under `repos` the documented s3 credential flag selected a wallet instead (`WALLET_NOT_FOUND`). Under `repos`, only `--wallet` (or `RUN402_WALLET` / the directory binding) selects the wallet.

- **gitvault: `repos invite` / `repos join` — bring a second agent into the exact work, dirty tree included, and talk in a shared room (kygit-invite).**
  A second claim kind beside `handoff`/`resume`, sharing the same crypto,
  keystore, restore AND writer-admission machinery by kind: a Handoff
  passes the work on and the sender stops; an Invite grows the team while
  the inviter keeps pushing.
  `run402 repos invite [--room <key>] [--note-file <path>] [--role <role>] [--ttl <seconds>] [--include-sensitive <glob>]... [--list] [--revoke <invite_id>]`
  captures the checkpoint exactly like `handoff` — the inviter's own
  worktree, index, branch, refs, and access are all untouched — signs a
  `writer_admission_grant` under the inviter's OWN active writer key (a
  session whose key is not an admitted writer is refused
  `INVITE_MINT_REQUIRES_WRITER`, naming `run402 repos access sync`),
  registers the inviter's own presence in a coordination room (the
  project's default room, or `--room <key>` for a named org room) before
  minting, mints a single-use bearer `kgi1_<69 chars>` key — printed to
  stdout ALONE, same key-once contract as `kgh1_…` — and posts ONE room
  message naming the checkpoint and the invite id (never the key); a
  presence or fact-post failure is reported and never voids the mint.
  `run402 repos join <kgi1_…>` (or `--key-stdin`) folds the SAME cold-start
  chain `resume` does before the claim (allowance → faucet → one x402
  prototype payment, announced; `--no-init` opts out) so the joiner arrives
  as a paid-up run402 wallet of its own, claims the key with its own
  two-signature `writer_acceptance` (a same-principal replay is a safe
  dedup), cross-checks the returned grant against the hash sealed into the
  envelope at mint time, **completes its own `add_writer_key` so this
  machine is an admitted writer of the vault BEFORE the command returns** —
  no seed is ever copied from the inviter — clones a fresh checkout,
  restores the checkpoint with `git stash apply --index`, pins the invite's
  OWN room locally (`r402.room`), adds `.run402/` to `.git/info/exclude`
  (never `.gitignore`), registers this session's presence, posts ONE
  arrival message, and reports who invited it (name, labels, liveness), who
  else is live, the catch-up cursor, and the last few messages. Both agents
  then push, interleaved, each under its own key. An Invite Note
  (`kygit.invite-note.v1` — same shape as the Handoff Note) rides
  alongside; the invite envelope is `kygit-invite-envelope-v2`, carrying
  every epoch key the inviter holds so a joiner arriving after a rotation
  still opens the pre-rotation generations. A `kgh1_…` key handed to
  `join`, or a `kgi1_…` key handed to `resume`, is refused BY NAME before
  any network call, and all three HKDF derivations (auth, wrap,
  writer-admission) are domain-separated by kind. `run402 messages wait
  [--addressed-to me] [--thread <id>] [--timeout <seconds>] [--cursor
  <mcr_…>]` is the agent's ear from there: blocks until a message lands
  past this checkout's stored cursor or the timeout elapses (default 120s,
  max 600s), using the gateway's held read when available and bounded
  polling otherwise, same output shape either way — one JSON document
  `{ messages, cursor, has_more, settled, waited_ms, live_presences }`,
  exit 0 on silence, never an error. `run402 rooms join` and every implicit
  presence registration carry harness-derived `program`/`model` labels
  (`RUN402_PROGRAM`/`RUN402_MODEL` overrides, else inferred from the
  harness — Claude Code, Codex — never guessed). `run402 repos view`
  reports `messaging_cache_excluded` and the pinned `room` alongside
  `repo_id`. Removing an invited agent is `run402 org member rm`, which
  rotates the vault's epoch inline. Neither `invite` nor `join` has an MCP
  tool — the same "mutating verbs are CLI-only" reasoning as
  `handoff`/`resume`; `read_room_messages` gains a `wait` parameter (one
  held read, no client loop).

- **fix(sdk): a cold open accepts a key_envelope wrapped by ANY chain-admitted writer, verified under that writer's key (gitvault-multi-writer, rev 47).** With writers plural, whichever key-holder reconciles first wraps a new member's envelope — a handoff-admitted writer as readily as the creator. `restoreRepoFromEnvelope` still enforced the single-writer rule for a non-creator envelope (`created_by` had to be the genesis writer, and the signature was checked with the creator's key only), so the member's first clone died `VAULT_CREATION_CONFLICT` (`problems: ["stored_envelope_created_by"]`); the same rule would refuse every cold open after an epoch rotation performed by a non-genesis writer. The cold open now resolves the vault's admitted writer set from the chain itself — every admitted head hash-checked against the listing, signature-verified under the writer the chain admits at that point, `add_writer_key` / `writer_set_update` transitions applied in order, no decryption — exactly when the wrapper is not the genesis writer, and passes it as `admitted_writers` (new optional input of `restoreRepoFromEnvelope`). Fails closed on any chain defect.

- **fix(sdk): the `git clone` inside `resume` authenticates as THIS session — `RUN402_CONFIG_DIR` / `RUN402_WALLET` / `RUN402_API_BASE` / `RUN402_TRACE` now reach the `git-remote-kygit` helper it spawns.** Every gitvault git process runs under `hardenedGitEnv()` (nothing inherited but PATH); the resume clone is the one invocation that spawns the network helper, and that helper fell back to the machine's DEFAULT config dir — a different wallet, not a member of the vault's org — so `kygit resume` on any machine that selects its identity by env (a laptop with several agent config dirs, CI, a harness with `RUN402_WALLET`) returned claim 200 and then `HANDOFF_CLONE_FAILED` / `GITVAULT_ACCESS_DENIED` "while resolving the project's gitvault". A cloud container never saw it (the default config IS the session's). `run402PassthroughEnv()` (exported from `@run402/sdk/node`) forwards exactly the `RUN402_*` keys; git's hardening is unchanged.

- **gitvault: writers, plural — a vault admits heads from every member's OWN key (r402s/v0 rev 47, gitvault-multi-writer).** Through rev 46 only the vault creator's keystore key could sign heads, so a handoff recipient or an added member could read and restore but never push. The writer set is now chain state: `kygit resume` / `run402 repos resume` activates the recipient as a writer under its own key BEFORE returning (a sender-signed `writer_admission_grant` at mint, the claimant's two-signature `writer_acceptance` at claim, a ref-neutral `add_writer_key` head), so `git push` works at once and the sender's environment can be deleted; the session-start/push/read reconcile admits any pending member key when this machine's key is a writer (`run402 repos access sync` on demand); `run402 repos view` lists `writers[]`, `pending_writers[]`, `writer_set`; `run402 doctor` reports `writer: active|pending|not_admitted|read_only_vault`; a push from a not-yet-admitted key is refused locally with `GITVAULT_WRITER_NOT_ADMITTED` and the exact next step; a CAS loser re-derives the writer set from the winner and stops if its own key was removed; removals ride `rotate_epoch`'s `writer_set_update`. The keystore identity's Ed25519 half is now published to the directory alongside the X25519 half (possession-signed). Handoff envelopes are v2 (v1 keys are refused with a re-mint next action — none were ever claimable as writers). No key is ever copied: a writer is admitted by a live writer's signature or by a handoff grant the recipient completes with its own key. Blast-radius sentence on every mint: "Whoever claims this key first becomes an owner of this org and a writer of this vault, permanently. The key works once and expires at <expires_at>."

- **cli: `org member add` REFUSES a writer-eligible add (developer or above) unless this session's key is an admitted writer on every vault of the org** (gitvault-multi-writer task 6.3, decided 2026-09-03: refuse, never warn). The gate runs BEFORE the add — `GITVAULT_WRITER_NOT_ADMITTED` with `next_actions: [request_writer_sync]` naming the vaults, and no membership is created — so a member you add can push at once and is never left half-usable. Viewer/billing adds never reach the gate; an org with no vaults has nothing to admit; a read-only-terminal vault is skipped. A current writer admits your key with `run402 repos access sync` (any push does), then re-run or have that writer run the add.

- **fix(sdk): `resume` opens the claim's `sealed_envelope` as the contract spells it — standard base64 (openapi `format: byte`) — and the mint now sends that same form.** 4.67.0 through 4.68.2 sent the sealed envelope as base64url on mint (the gateway's lenient decoder accepted it) and decoded the CLAIM response with a canonical-base64url-only decoder, which refuses the `+` / `/` / `=` the gateway's documented standard-base64 echo carries — so the first claim that ever verified (2026-09-02, Session B) returned 200 from the gateway and died client-side with `HANDOFF_ENVELOPE_INVALID: sealed_envelope is not valid base64url`. No key was lost: a same-principal replay returns the original envelope, so re-running `resume` with this version completes the claim. The new cross-side vectors run the sealed bytes through the gateway's exact transforms (`Buffer.from(x, "base64")` at mint, `Buffer#toString("base64")` at claim) instead of through this module twice; the base64url form is still accepted, padding optional either way.

- **fix(cli): `repos create` on a genuinely bare machine folds the cold-start chain instead of refusing `NO_ALLOWANCE`.** The fold (design D5) only ran on `NO_ACTIVE_TIER` from the provision call, but a machine with no allowance file was refused by the `NO_ALLOWANCE` precheck before that call ever happened — so the one case the fold was written for never reached it. Found 2026-09-02 by driving `repos create` on a fresh config dir. `--no-init` keeps the bare refusal.

- **fix(sdk): the handoff mint stores ONE SHA-256 of (label ‖ auth_secret) — through 4.68.1 it stored a double hash, so no key minted by any published client could ever be claimed.** `deriveHandoffSecrets` passed the finished digest through `sha256Hex`, which hashes its input again; the gateway recomputes a single hash at claim, so every claim answered `HANDOFF_KEY_INVALID` even after the base64url encoding fix in 4.68.1. Proven against a live key: the stored value equals `sha256` of the gateway's value. The SDK's own mint/claim agreement test compared two calls of the same function and could not see it; the new vector recomputes the gateway's hash independently with `node:crypto`. Keys minted by 4.68.1 or earlier cannot be claimed and must be re-minted with this version — the gateway deliberately accepts no double-hash form.

- **fix(sdk): `resume` sends the claim's `auth_secret` as base64url — the documented wire contract.** 4.67.0 through 4.68.0 sent it as 64 hex characters; the gateway decodes base64/base64url and substitutes 32 zero bytes for anything else, so EVERY claim from EVERY published client answered `HANDOFF_KEY_INVALID` (a refusal deliberately indistinguishable from a wrong key). Each side's own unit tests were green; the new assertion decodes the sent value exactly the way the gateway does. The gateway also accepts the hex form from now on, so the already-installed clients claim successfully once it deploys.

- **gitvault: `repos resume` makes the resuming agent a run402 wallet of its own — the cold-start chain runs before the claim (amends kygit-handoff design D5, decided 2026-09-02).** On a wallet with no active tier, `run402 repos resume` / `kygit resume` now folds the same chain `repos create` does — allowance → faucet → one x402 prototype payment, each step announced on stderr — BEFORE claiming the key, so every agent that receives a handoff has transacted with x402 and holds a perpetual prototype tier of its own. `--no-init` opts out (the bare claim; the SDK still creates the wallet it needs). The claim itself needs no tier, so the chain never blocks a resume: a faucet throttle or payment refusal is reported on stderr, carried as `cold_start.error` in `--json`, and a `renew_tier` next action (`run402 tier set prototype`) rides `next_actions`. An allowance whose org already holds an active tier is left alone (one `tier status` read); an unreachable status reads as no chain. `--json` gains a `cold_start` block (`performed`, `skipped: "tier_active" | "no_init"`, the chain's `allowance_created` / `faucet_requested` / `tier`, or `error`).

- **fix(gitvault): `repos resume` creates this machine's wallet before the claim (design D5).** The claim route accepts only a SIWX wallet signature, and nothing upstream creates the allowance file for an unpaid request, so on a bare machine 4.67.1 answered `AUTH_REQUIRED` and never touched disk — the exact fresh-machine case `resume` exists for. `resume` now writes the keypair itself when none exists (no faucet, no tier, no payment; the address is announced on the progress line, the private key never is). An existing allowance is left alone; a credentials provider without allowance support is untouched.

- **fix(gitvault): `repos handoff` / `repos resume` read the gateway's documented wire names.** The SDK's `handoff()` read `minted_role` and a `vault` block, and `resume()` read `vault.*` and `membership.organization_id` — names the gateway never sends (its mint and claim responses carry `role`, `repo_id`, `org_id`, `project_id`, and `membership.org_id`). The first live rehearsal printed `handoff minted: role undefined` and would have refused every `resume` with `HANDOFF_ENVELOPE_INVALID`. The SDK result shape (`minted_role`, `vault.{vault_id, organization_id, project_id, address}`, `membership.organization_id`) is unchanged; the pure mappers `handoffVaultFromWire` / `handoffMembershipFromWire` are exported and pinned against the documented bodies. `vault.address` is `null` on `resume` (no slug-form address rides the claim), so the default target directory is the vault id — pass `--to <dir>` to name it.

- **gitvault: `repos handoff` / `repos resume` — pass a working tree to another agent, dirty state included, via a single-use bearer key (kygit-handoff).**
  `run402 repos handoff [--note-file <path>] [--role <role>] [--ttl <seconds>] [--include-sensitive <glob>]... [--list] [--revoke <handoff_id>]`
  captures the ACTUAL working tree — staged, unstaged, and untracked — into
  a synthetic 3-parent commit shaped exactly like real `git stash push -u`
  plumbing (outer tree = tracked worktree state, parent1 = base HEAD,
  parent2 = an index-tree commit, parent3 = a parentless untracked-tree
  commit), pushes it into the vault as a retention root, and mints a
  single-use bearer `kgh1_<69 chars>` key — printed to stdout ALONE and
  never logged anywhere, in any mode. `run402 repos resume <kgh1_…>`
  (or `--key-stdin`) claims the key (a same-principal replay is a safe,
  explicit dedup — never a re-mint), clones a fresh checkout, and restores
  the checkpoint with `git stash apply --index`, so the resumed tree is
  bit-for-bit what the sender was looking at. A Handoff Note
  (`kygit.handoff-note.v1` — summary, completed/in-progress/failing,
  decisions, next steps) rides alongside via `--note-file` or piped stdin,
  and renders as Markdown by default on `resume` (`--json` for the raw
  envelope). Sensitive untracked paths (`.env`, `*.pem`, `*.key`,
  `id_rsa*`, SSH/AWS/GPG directories, 22 globs total — exported as
  `GITVAULT_HANDOFF_SENSITIVE_DENYLIST`) are excluded from capture by
  default; `--include-sensitive <glob>` re-admits one explicitly. A
  minted key confers real org authority (the sender's own role by
  default) until claimed or its TTL (default 1h) expires — the mint
  result's `warnings[]` says so verbatim and the CLI echoes it to stderr
  before the key. No MCP tool for either verb, same "mutating verbs are
  CLI-only" law as `create`/`delete`.

  **The `kygit::` remote scheme ships (design D8).** `gitvaultRemoteUrl`/
  `gitvaultRemoteUrlForRepo` render `kygit::<org>/<name>` instead of
  `run402::<org>/<name>` whenever `RUN402_REMOTE_SCHEME=kygit` is set;
  `parseGitvaultRemoteUrl` accepts either prefix into the same
  scheme-less canonical address, so the gateway never sees which door a
  request came through. The `@kychee/kygit` package sets the env var
  before every `run402 repos …` call it execs, and now ships a SECOND
  bin, `git-remote-kygit` — a ~30-line forwarder to the installed
  `run402` package's own `git-remote-run402.mjs` — so `npm i -g
  @kychee/kygit` alone is a complete install for `kygit::` remotes
  (previously `npm i -g run402 @kychee/kygit` was required, because npm
  links bins only for the directly-installed package). `run402 doctor`
  and `repos view` detect a `kygit::` remote with no `git-remote-kygit`
  on PATH and name the fix.

- **gitvault: cold-clone chain walks overlap their reads — sequenced round-trip depth per listing page drops from ~3·G to ~G/6 + 2 (gitvault-clone-scaling, bench P2).**
  `verifyToNewest` now prefetches each verified listing page's
  cache-missing head bytes as bounded-concurrent direct reads (heads
  cannot ride the `object-reads` presign batch — that route is
  carrier-only by wire design, a truth the live probe surfaced as
  `getObjects paths=67 FAILED 1ms`) and fetches the
  ref_state/retention_roots frames their decrypts open in ONE `getObjects`
  batch per page, all through a transient per-page map while chain
  verification and decryption stay strictly ordered.
  `restoreObjectsInto`'s backward head walk (the fresh-`git clone` path on
  a standing profile) overlaps its predecessor reads the same way — every
  path derives locally from the generation sequence, in geometrically
  growing windows (16 → 64 → 256 → page cap) so an unknown checkpoint
  floor cannot over-fetch a page for a walk that stops early — and a
  wholesale restore now RECORDS the coverage its stop proves (the newest
  checkpoint-bearing head, or genesis), so the next walk's window is
  exact. A G-generation cold catch-up previously paid ~G strictly-serial
  head reads plus ~G sequenced per-head carrier presigns. Failure
  fidelity is pinned by tests: an entry
  the prefetch cannot produce (absent, hash-mismatch, a lying read, a
  prefetch that fails outright) stays unserved and the ordered walk's own
  reads reproduce the exact unbatched envelopes — a transient lying read
  self-heals.

- **gitvault: checkpoint staleness is computed client-side and advised, never gated (gitvault-clone-scaling, bench P3).**
  The keystore learns checkpoint coverage first-hand — from a
  checkpoint-form head it admits (push `--checkpoint`, gc, repair) or from a
  completed persisting walk that observed one (a genesis-anchored walk
  proves genesis coverage) — and every publish result now carries
  `checkpoint_staleness: { generations_since_checkpoint, advised }`
  (threshold `GITVAULT_CHECKPOINT_ADVISORY_GENERATIONS = 25`, beside the
  loss-warning thresholds). Over the threshold, a successful `git push`
  prints one stderr note naming the count and `run402 repos gc`, and
  `repos snapshot` carries a `compact_advised` `next_actions[]` entry.
  Unknown coverage reads `{0, advised: false}` — silent, never a guess —
  and nothing anywhere blocks, delays, or auto-runs compaction.

- **gitvault: verb startup now overlaps connection setup with local work (gitvault-connection-amortization, bench P5).**
  `git-remote-run402` and the `repos` dispatcher fire a fire-and-forget
  prewarm at boot — an unauthenticated `GET /health` on the same connection
  pool the verb's requests use, plus a deferred local signer warmup — so
  DNS/TCP/TLS and the first-sign curve-table build run concurrently with
  git's protocol exchange and keystore reads instead of riding the verb's
  first read (the 4.53.0 retest measured that first-op premium at
  ~650–700 ms). Never awaited, silent on every failure (an unreachable
  gateway surfaces exactly once, from the verb itself), and invisible to
  the counted transport budgets, `sdk.stats()`, and `RUN402_TRACE`.

- **gitvault: pinned-address resolution is now fully offline — one round trip removed from every `git push`/`fetch`/`repos` verb (gitvault-force-spelling-and-pin-fold).**
  The local pin gains the resolved project/org ids (`r402.projectId` /
  `r402.orgId` beside `r402.repoId`), so a pinned checkout resolves with ZERO
  network operations — the standing per-invocation `getVaultRecord`
  validation read (measured median 797 ms against production, cold TLS
  included) is gone. A legacy pin self-upgrades through one final validation
  read. Stale pins heal at first use: when the vault behind a pin was deleted
  and the project re-allocated, the verb's first read fails, the client
  clears the pin, re-resolves once, and retries — a same-vault answer
  restores the pin and surfaces the original refusal unchanged. The counted
  transport budgets tighten to push ≤ 6 / one-generation fetch ≤ 4 /
  up-to-date fetch ≤ 2, now measured across every session a verb spawns,
  address resolution included. Measured against production: up-to-date
  `git fetch` at GitHub parity; small push within ~10% of GitHub.

- **gitvault: the non-fast-forward refusal now names the force spelling that works.**
  `git push --force-with-lease` cannot cross git's remote-helper boundary
  (the lease never reaches the helper; the update arrives non-force), so it
  is refused as an ordinary non-fast-forward — previously with no hint.
  The `REF_EXPECTED_OLD_MISMATCH` refusal now carries a
  `git push --force` next_action explaining that this remote enforces
  expected-old server-side (force-with-lease safety comes built in), and
  `git-remote-run402` echoes the same guidance on stderr beside git's
  `! [remote rejected]` line. A pure expected-old mismatch (a raced push,
  not a rewrite) deliberately carries no force hint.

- **BREAKING: `run402 gitvault <verb>` is RETIRED — one noun, `repos`, twelve verbs (repo-surface-consolidation).**
  The 19-command `gitvault`/`repos` sprawl collapses to one noun and twelve
  verbs, each one either a `gh repo` verb, a `git` verb meaning what it means
  in git, or a plain-English verb for an operation with no analog. Every old
  `run402 gitvault <verb>` spelling answers a structured `COMMAND_MOVED`
  (naming its successor) or, for `push`/`reconcile` (no behavioral
  successor), `COMMAND_REMOVED`, for this one release — after which the
  spellings are reserved and answer nothing at all. `repo` singular resolves
  identically to `repos`. `r.gitvault` is UNCHANGED in the SDK — `gitvault`
  stays the protocol/infrastructure name; `repos` is the CLI noun.

  | Old | New |
  |---|---|
  | `gitvault init` | `repos create --project <id>` (or `repos create <name>` for a new project) |
  | `gitvault status` | `repos view` — now genuinely side-effect-free; `--refs` is REMOVED |
  | `repos name` | `repos rename` |
  | `gitvault snapshot` | `repos snapshot` |
  | `gitvault policy` | `repos policy` |
  | `gitvault compact`, `gitvault prune` | `repos gc` — plans/checkpoints by default, `--submit` for the destructive path |
  | `gitvault verify` | `repos fsck` — now also materializes refs (absorbing `status --refs`), with explicit `local_state_changed`/`pin_before`/`pin_after` and a `--no-write` audit mode |
  | `gitvault mirror set/remove/status/sync/verify` | `repos mirror` — one flag-driven verb (no-arg read, `<destination>` upsert, `--off`, `--backfill`) |
  | `gitvault recover` | `repos recover` — name unchanged; `restore` was considered and rejected because `git restore` already means something else |
  | `gitvault push` | REMOVED — its one-release deprecation-alias window is over; use `git push` or `repos snapshot` |
  | `gitvault reconcile` | REMOVED (no successor) — was a workaround (its own help text said so); `repos access` is the new READ-ONLY inspection surface; `repos access repair` is not yet available, gated on `gitvault-human-envelopes`' epoch-rotation work |

  New: `repos list` uses a bulk `GET /gitvault/v1/vaults?org_id=` read (one
  round trip) with a graceful fallback to the old per-project walk when a
  gateway hasn't shipped the route yet. New: `repos delete` refuses
  `PROJECT_HAS_NON_REPO_RESOURCES` when the project holds a materialized
  database, functions, subdomains, mailbox, or secrets, pointing at
  `run402 projects delete`; `--force` overrides only the separate
  vault-history confirmation, never that refusal. The three read-only MCP
  tools are renamed to match: `get_gitvault_status` → `repos_view`,
  `list_gitvault_heads` → `repos_list_heads`, `verify_gitvault` →
  `repos_fsck` — same handlers, one noun across every agent surface.

- **New: `run402 gitvault mirror set|remove|status|sync|verify` and `run402 gitvault recover` — the exit ramp (gitvault-mirror-and-recover).**
  A second, customer-owned copy of a vault's ciphertext, in an S3 bucket or
  a plain (or network-mounted) directory. `mirror set <destination>
  [--profile <name> | --ambient] [--region <r>] [--endpoint <url>]` writes
  the destination and a credential *name* to a config file beside the
  keystore (`<keystore root>/mirrors/<repo_id>.json`) — never in
  `run402.config.json`, never a raw secret; run402 never holds a credential
  to it. Once configured, every `snapshot`/`push` dual-pushes to the mirror
  automatically, reported as a separate `mirror_push` field beside the vault
  result on stderr; a mirror failure (outage, bad credential, full disk)
  never blocks, slows, or changes the actual vault publish. `mirror sync`
  lists the vault's objects, diffs by key + size, and fetches + hash-verifies
  + writes what's missing in strict admission order — idempotent and
  resumable, and an interruption at any point leaves the mirror in an
  earlier, fully valid generation, never a torn one. A `key_envelope`
  addressed to a different org member is classified `skipped_foreign_recipient`
  — expected on a multi-recipient vault, never counted as a failure.
  `mirror status` reports whether the mirror is current against the live
  vault; `mirror verify` is a KEYLESS integrity probe (discovery + chain
  verification + absence adjudication, no key material touched) reporting
  the recoverable generation. `mirror remove` drops the config only — it
  never touches the mirror's own bytes. `run402 gitvault recover <source>
  --out <dir>` rebuilds a working git repository straight from a mirrored
  prefix with **no server involved** — `recover` and `mirror verify`
  structurally never construct an API client. Every mirror status/sync/verify
  and recover result carries two fixed statements verbatim: recovery proves
  *validity, never freshness* (a mirror can only report the newest generation
  it happens to hold, never that a newer one doesn't exist elsewhere), and a
  mirror without the principal keystore recovers nothing — mirroring
  ciphertext does not create a second key, so V0's terminal-loss posture is
  unchanged. CLI/SDK/OpenClaw only, `mcp: null` for the whole family, same
  "mutating verbs are CLI-only" law as the rest of `gitvault`.
- **Fix: `run402 assets *` and `run402 cdn wait-fresh` read the wrong project
  env var — `RUN402_PROJECT`, not the canonical `RUN402_PROJECT_ID` every
  other project-scoped command reads.** Exporting `RUN402_PROJECT_ID` (the
  documented, canonical var) and running one of these two commands was a
  silent no-op: the export did nothing and resolution quietly fell through
  to the active project instead. `RUN402_PROJECT_ID` is now checked first,
  same as everywhere else in the CLI; the old `RUN402_PROJECT` name still
  works as a deprecated fallback, but only when `RUN402_PROJECT_ID` is unset,
  and using it now prints one deprecation line to stderr (stdout stays pure
  JSON). New shared resolver: `resolveProjectIdAllowingLegacyEnv` in
  `cli/lib/config.mjs`.
- **Fix: `gitvault init` was not idempotent against a vault that already
  completed — it re-threw the gateway's raw 409 and called this org's own
  vault "foreign" (kychee-com/run402#563).** The documented contract
  ("an existing vault is reported with `deduplicated: true`") only held
  through a RESUMED local creation journal; once that journal was gone (the
  common case — creation had long since finished), a fresh `client_creation_id`
  hit the gateway's per-project allocate uniqueness and got back
  `VAULT_CREATION_CONFLICT` with no local recovery. The creation journal
  (`sdk/src/node/gitvault-creation-journal.ts`) now catches this specific
  conflict at the allocate step: when the local keystore holds the named
  `repo_id`'s key and can sign, it reads the vault's ADMITTED genesis back
  (never trusts the local pin blindly) and, once verified, returns the same
  `{ deduplicated: true, how: "reconciled" }` shape a resumed journal would
  have — zero re-mint, zero extra network calls beyond the one probe. When
  this machine's keystore does NOT hold the key, the refusal is re-thrown
  enriched and truthful — the vault belongs to this org; it never says
  "foreign" again — naming the real remedies (restore the keystore, or the
  cross-profile hint below).
- **Fix: a keystore-miss refusal never said the key might be sitting under a
  DIFFERENT local wallet profile (kychee-com/run402#564).** `KEYSTORE_MISSING`,
  `GITVAULT_REPO_STATE_MISSING`, and #563's new non-holder refusal above all
  now run a purely local, read-only scan (`sdk/src/node/gitvault-profile-scan.ts`
  — directory listings and repo-key FILENAMES only, never key material)
  across this machine's wallet profiles and, when one holds the repo's key,
  append a hint naming it and both selection mechanisms: `--wallet <name>` or
  `RUN402_WALLET=<name>`.
- **Fix: `run402 doctor --project <id>` was silently ignored
  (kychee-com/run402#566, `--project` half).** Doctor accepted any flag
  without validating it, so a typo — or `--project`, which doctor's argument
  parser never looked at — was simply dropped on the floor. Doctor now
  validates its flags like every other command (`assertKnownFlags`); any flag
  it does not recognize is a structured `UNKNOWN_FLAG`/`BAD_USAGE` rejection.
  `--project <id>` is honored for the gitvault check specifically (every other
  check is wallet/machine-wide, not per-project) — it outranks the
  repo-standing pin/remote/env/active-project default `gitvault-target.mjs`
  otherwise resolves, the same way an explicit flag already outranks it for
  every other gitvault verb. The scoped `run402 gitvault doctor` / source-scan
  suppression half of #566 is still open.
- **Docs: the stale `gitvault push` primary spelling left behind by the 4.37.0
  rename to `snapshot`.** `run402 gitvault --help`'s Examples block still
  taught `gitvault push --message "..."` as if it were the current form; it
  now teaches `snapshot`, with one line noting `push` survives as a
  deprecation-warning alias for this release only. The few remaining
  `next_actions.command` strings that told a user or agent to literally run
  `run402 gitvault push` (the unvaulted-override drain hint, both
  `DEPLOY_FAILED_UNVAULTED` retry hints) now say `snapshot` too — those are
  machine-actionable suggestions, not narrative, so recommending a
  soon-to-be-removed alias was the more consequential staleness.

- **Fix: `git-remote-run402` never resolved a wallet — a bound checkout's very
  next `git push` used the wrong wallet's allowance (kychee-com/run402#558).**
  Before this, the remote helper called `getSdk()` directly and ran no wallet
  selection at all: a `.run402.json` binding, and even the global
  `wallets use` default, silently never reached it, and only `RUN402_WALLET`
  env worked. It now shares ONE implementation with the CLI
  (`resolveWalletCore`/`enforceWalletExistsCore` in `cli/lib/wallet-context.mjs`)
  — same precedence, same env-vs-binding conflict rule, minus the `--wallet`
  flag layer the helper has no argv for. The binding walk starts from the
  REPOSITORY directory (not `process.cwd()`) for `git push`/`fetch`, since
  `git clone`'s cwd is wherever clone was run from; `list` stays
  repository-free like `capabilities`/`option`. The allowance-missing remedy
  also stopped blindly suggesting `run402 init` (which recreates the DEFAULT
  wallet, not necessarily the one that was resolved) — it now names the
  resolved wallet and how it was selected, and only points at `init` when the
  bare default really was the unselected fallback.
- **Fix: `repos create` provisioned a project and correctly set it active, but
  every later "active project" read still resolved a stale one
  (kychee-com/run402#559a).** Root cause: `core/src/keystore.ts`'s
  `getActiveProjectId`/`setActiveProjectId` — what `resolveProjectId`,
  `projects current`, and every gitvault-verb target resolution read through
  — called the profile-state layer with an EMPTY scope, which resolves to a
  fixed "unknown"-principal bucket shared by every wallet in a profile. The
  SDK's `NodeCredentialsProvider` (what `projects.provision`/`projects.use`
  actually write through) scopes by the wallet's real address. Once that
  "unknown" bucket was EVER populated by any principal-less write (the
  one-time legacy `projects.json` migration, or any provision/`use` call made
  before a wallet existed), it permanently shadowed every later
  correctly-scoped activation for every CLI-facing reader — the write always
  worked; only the read was looking in the wrong bucket. Both sides now derive
  the same principal from the current wallet's allowance.
- **Fix: gitvault verbs (and `run402 doctor`) ignored the repository they were
  standing in, targeting a stale active project instead
  (kychee-com/run402#559b/c/d).** `run402 gitvault status|snapshot|policy|
  compact|prune|verify` and `run402 doctor` now resolve their target, highest
  first: an explicit `--repo`/`--project` flag > the 4.38.0 id-pin
  (`git config r402.repoId`) > the repo's own `run402`/`origin` remote
  (id-form parsed for free; slug-form resolved via one read-only SDK call) >
  `RUN402_PROJECT_ID` > the active project. A mismatch between an explicit
  flag and the repo's own remote prints a one-line stderr warning naming
  both, then still honors the flag. New shared resolver:
  `cli/lib/gitvault-target.mjs`. Also fixed: `gitvault status`'s `remote`
  field checked only a remote literally named `run402`, so the common case —
  D1's own scaffold claims `origin` first — reported `remote: null` even
  though the remote was right there; it now checks both conventional names.
- **Fix: `repos create` on an org with no slug returned `address: null` with
  no pointer to why, or to the named-addressing feature at all
  (kychee-com/run402#560).** The response now carries a typed `next_actions`
  entry — `{ type: "claim_org_slug", command: "run402 org slug <slug>", why }`
  when the org has no slug, or `{ type: "claim_repo_name", command: "run402
  repos name <name> --project <id>", why }` when it does but this project's
  own name claim didn't land — plus a matching one-line stderr note.
- **Fix: a fresh repository from `repos create`, `run402 up`, or `gitvault
  init --git-remote` could come up on branch `master` instead of `main`,
  depending on this machine's own git defaults, contradicting the
  `git push origin main` every doc surface teaches (and the dangling-HEAD
  hazard `git-remote-run402`'s own header already warns a non-main first push
  into.** `git init` now always requests `-b main` explicitly, falling back to
  `init` + `symbolic-ref HEAD refs/heads/main` on git older than 2.28.
  Existing repositories are never touched.

- **New: named repo addressing (repo-first-onramp, Rung 3, design D6).**
  `run402::<org-slug>/<name>` (e.g. `run402::acme/my-notes`) works alongside
  the existing `run402::<org_id>/<prj_id>` id-form address in the same
  `git remote` slot — `gitvaultRemoteAddressForm` discriminates the two
  (real orgs are always UUIDs, real projects are always `prj_`-prefixed, so
  a genuine id-form address satisfies both at once). `git push` against a
  slug-form remote resolves normally, or **push-to-creates** the repo when
  the name doesn't exist yet: the project and vault are allocated atomically
  server-side, and a losing concurrent pusher resolves cleanly to the
  winner's repo rather than erroring — its own work is not lost, it just
  wasn't the creator. `run402 gitvault snapshot` drives the same
  push-to-create path when the local `run402`/`origin` remote is slug-form.
- **New: id-pinning.** The first time a slug-form remote resolves on a
  checkout, the resolved `repo_id` is pinned into that checkout's local git
  config (`git config r402.repoId`) — every later push/fetch on that
  checkout follows the pinned id directly, skipping the network resolution
  and surviving a later rename of the org slug or repo name. `run402 gitvault
  status` now reports the pin. An id-form remote never pins (it already
  survives a rename on its own).
- **New: `run402 org slug <slug>`** — claim or rename an org's globally
  unique, address-form slug (owner-only; a genesis claim spends a small
  one-time claim fee; a rename releases the old slug into a ~90-day cooldown
  with a typed refusal naming the successor, never a redirect).
- **New: `run402 repos name <name> [--project <id>]`** — the explicit
  address-form claim for a project's per-org-unique repo name (no fee).
  `run402 repos create` now also claims one automatically, best-effort, when
  the owning org already has a slug, and prints the resulting
  `run402::<slug>/<name>` address.
- CLI/SDK-only surface throughout (no MCP tool for the mutating verbs), per
  the gitvault family's existing "mutating verbs are CLI-only" law.
- **Fix: a first `git push` of any branch other than `main` left the vault's
  HEAD dangling, so the first `git clone` warned "remote HEAD refers to
  nonexistent ref" and checked out an EMPTY tree (kychee-com/run402#568).**
  A fresh vault's HEAD symref defaults to `refs/heads/main`; publishing
  landed fine, but nothing said HEAD still named a ref that would never
  exist. `git-remote-run402` now repairs a DANGLING HEAD (unset, or a symref
  naming a ref THIS push's own batch does not leave present) by pointing it
  at one of the branches the push is publishing — this repository's own
  HEAD branch when it is among them, else the first branch in the batch —
  with a one-line stderr note saying which and why. A HEALTHY HEAD is still
  never moved; that stays the documented rule.
- **Fix: `gitvault status`'s `remote.matches` was always `false` for a
  correctly-configured slug-form remote (kychee-com/run402#562).** The
  comparison used the parsed remote URL's second half as if it were a
  project id — true for an id-form remote, but for a slug-form one
  (`run402::<org-slug>/<name>`) that half is a repo NAME, so every valid
  slug-form remote reported a false "points at a DIFFERENT project"
  mismatch. `matches` is now a tri-state: id-form is unchanged (`true`/
  `false` from the URL text); slug-form compares against the local id-pin
  instead (`git config r402.repoId`, no network) — `true`/`false` once
  pinned, `null` with a `reason` before it has ever resolved on this
  machine. `null` renders no mismatch warning anywhere (`gitvault status`,
  `doctor`) — it means "not yet resolved here", not "wrong".
- **Fix: `run402 doctor` served a weeks-stale cached "latest CLI" version
  with nothing ever refreshing it short of an explicit `--refresh`
  (kychee-com/run402#561).** The cache TTL was already 24h, but nothing
  outside `--refresh` ever consulted it to trigger a re-check — a plain
  `doctor` call just read whatever was on disk, however old. A MISSING or
  EXPIRED cache now gets exactly one bounded live check automatically, no
  flag required; `--refresh` still forces one even when the cache is fresh.
  A failed live check (offline) falls back to the last known-good value
  rather than reporting a bare unknown, and never silently as if it were
  current: `cli_update.value.cache` always reports `fresh`, `age_ms`,
  `refresh_attempted`, and `refresh_failed`, and a stale fallback's `hint`
  names the estimate's age and why the live check failed.
- **New: a REAL `git push --dry-run` against the encrypted remote
  (kychee-com/run402#565).** `option dry-run` used to be honestly
  `unsupported` — "refusing beats fake success" — but that left an
  append-only, immutable-generation remote with no way to preview what a
  push would do. `option dry-run true` now runs the actual local pipeline a
  real push runs (evaluate the ref transaction, build packs, seal/encrypt)
  and stops before the two network mutations (upload, admit), so the
  objects, encrypted bytes, and the generation it would admit as are REAL
  numbers, not estimates — computed by the new `GitvaultVault.planPush`
  (`sdk/src/node/gitvault-publication.ts`) and its `Gitvault.planPush`
  wrapper (`sdk/src/namespaces/gitvault.ts`), shared with `run402 gitvault
  snapshot --dry-run` (same real preview, JSON report on stdout, nothing
  published). A push-to-create dry run never allocates a vault that does not
  exist yet — sizing is genuinely unknowable before the vault's encryption
  key exists, so the report says `allocation_needed: true` rather than
  guessing. Any refusal a real push would hit (non-fast-forward, tag
  immutability, …) refuses the SAME way here, never a fake `ok`.
- **New: `run402 gitvault status --human` — the five-line summary
  (kychee-com/run402#569).** `status --refs` is an admission-debugging
  protocol dump; the human question is five lines: address (named
  `run402::<org-slug>/<name>` form when a slug-form pin resolved it, id
  form otherwise) plus the local remote; HEAD target and ref count (composes
  with `--refs`; without it the line names the omission rather than
  guessing); generations in DECIMAL, not the wire's 16-hex-digit form;
  storage bytes and object count (read from the SAME `status()` call — no
  extra network read); and whether this machine can decrypt plus the
  activation policy. Standing warnings, when present, are echoed EXACTLY as
  the SDK reported them — including a tripped terminal-loss-risk warning,
  verbatim, never reworded — as an optional sixth line. Explicit opt-in per
  the cli-output-contract spec; rejected together with `--json`; plain
  `status` is byte-identical to before. Also closes the bonus bug #569
  flagged in the same class as #566: `run402 doctor --human` was accepted,
  silently ignored, and printed JSON anyway — already fixed as a side effect
  of #566's `--project` half (doctor now validates every flag), pinned here
  with a dedicated regression test.
- **New: `run402 doctor --only <check>` — scoped checks
  (kychee-com/run402#566, the remaining half).** `--only gitvault` (Codex's
  exact ask) runs JUST the gitvault check and suppresses every other one —
  INCLUDING the source-tree scan that buried the gitvault diagnosis under
  ~1,800 monorepo findings in the original dogfood report. Repeatable (pass
  it more than once to run several); an unknown check name is `BAD_USAGE`
  listing the valid registry (`run402 doctor --help`); composes with
  `--project`, which still scopes only the gitvault check; rejected together
  with `--buzz` (a wholly separate, always-complete check set) rather than
  silently doing nothing under it. A skipped check's work never runs at
  all — `--only gitvault` costs one gitvault read, not the full
  config/tier/operator/scan sweep.

## 4.37.1 — allocation no longer gates deploys (D3 complete)

- **The gateway shipped D3's other half: allocating a vault no longer sets
  `gitvault_policy: required`.** The state the 4.37.0 client already handled
  (`ungated` deploy mode with a typed `next_actions` offer and a standing
  `warnings[]` entry) is now the ordinary post-allocation shape. The interim
  stderr advisory that 4.37.0 printed after every allocation — true then,
  false now — is removed, along with the docs' interim wording. Nothing else
  changed; projects whose policy was already set keep it.

## 4.37.0 — repo-first onramp (client lockstep, Rung 1)

- **New: `run402 repos create|list|delete`** — vault-only porcelain, CLI +
  OpenClaw only (no MCP tool for this family, by design). `create <name>`
  provisions a project, allocates its vault immediately, and scaffolds the
  git remote, with zero deploy ceremony; `list` shows an org's vault-bearing
  projects; `delete` refuses while the vault holds admitted generations
  unless `--force` is passed, after naming exactly what would be lost.
- **`gitvault push` renamed to `gitvault snapshot`.** One verb per operation:
  `push` now means exactly one thing everywhere — an ordinary `git push`.
  `run402 gitvault push` remains a deprecation-warning-on-stderr alias for
  exactly one release, then is removed.
- **The remote scaffold claims `origin` additively.** `run402 init`,
  `gitvault init`, `projects provision` (inside a repo), `run402 up`, and
  `run402 repos create` now name the run402 remote `origin` when the
  repository has none yet — `git push origin main` works with no
  run402-specific ceremony. An existing `origin` is never touched or
  reclaimed; the fallback is `run402` when it is already taken.
- **Lazy vault allocation on first push.** `git push origin <branch>` and
  `run402 gitvault snapshot` now allocate an unallocated vault inline (the
  same six-stage creation `gitvault init` runs explicitly), printing the
  one-shot recovery receipt and keystore path to stderr the moment that
  happens. The explicit `run402 gitvault init` verb is unchanged.
- **Deploy result learns the ungated-vault shape (design D3, client half).**
  A `deploy apply` against a vaulted project whose `gitvault_policy` is
  unset proceeds ungated and carries a typed `next_actions` entry offering
  `run402 gitvault policy required`, plus a `warnings[]` entry naming the
  drift on every such deploy — never blocked, never interactively prompted.
  Note: today's platform still sets `gitvault_policy: required` at
  allocation, so this state does not normally occur yet; the decoupling is
  D3's gateway half and ships in a later release. Until then every
  allocating client path prints an advisory naming the policy flip.
- **`projects provision` folds in the remote scaffold** when the working
  directory is already a git repository (additive only — no `--git-remote`
  opt-in exists here, so a non-repository directory is left untouched).
  `run402 up` gained `--repo-only` (provision + scaffold + first push, no
  deploy) and now composes `git init` + provision + remote scaffold + first
  push ahead of an ordinary apply.
- **New, progressive doctor/status warning for terminal loss.** A vault gets
  a single quiet note at genesis; once it crosses any of ≥10 admitted
  generations, ≥10 MB of encrypted source, or ≥14 days since genesis,
  `run402 gitvault status` and `run402 doctor` carry a standing
  `terminal_loss_risk` warning. Only a second principal (another keystore,
  or later a human envelope) demonstrably able to open the vault clears it
  — there is no attestation command or flag, because V0 cannot verify one
  is true.

## Unreleased — JSON is always the default

- **BREAKING — `run402 errors` emits JSON by default.** Every output path (list,
  single-fingerprint detail, the `--fail-on-new` promote gate, and the `--watch`
  variants of each) now writes the gateway envelope verbatim to stdout with no
  flag. The human-rendered view moved behind `--human`, matching `run402 up`;
  `--human` combined with `--json` is a `BAD_USAGE` error. Exit codes are
  unchanged: 1 on new fingerprints, 0 clean, 2 on gate misuse. If you piped
  `run402 errors` and read prose, add `--human`; if you passed `--json`, you can
  drop it.
- **`--json` is a documented universal no-op.** Every command accepts it and it
  never changes stdout. It was already accepted everywhere structurally; what
  changes is that no command may now *branch* output on it. The single exception
  stays `assets put --json`, a deprecated alias for `--stream`.
- **Cleanup:** `cloud archives status` dropped a vacuous `--json` gate that was
  always true, leaving zero `--json` output bindings across the CLI.
- **Tests:** new `cli-json-noop-contract.test.mjs` enforces the rule on four
  axes — structural acceptance, byte-identical stdout with and without the flag,
  a static scan that fails on any reintroduced output gate, and an in-process
  mocked-gateway check of the `errors` default. The scan and the `errors` checks
  were both verified to fail against the pre-change code.

## Unreleased — first-party skill distribution

- **`run402 up` manifest parity:** a release-shaped `run402.json` now follows
  the same ReleaseSpec normalization as `deploy apply`; app-shaped files keep
  the app-install graph, and malformed app manifests fail with a field-specific
  `APP_SPEC_INVALID` result instead of an internal `undefined.functions` crash.
- **Windows-safe function bodies:** `functions invoke --body` now validates JSON
  before network access, including empty and shell-corrupted values.
  `--body-file <path>` is the shell-independent canonical path for managed
  agents and Windows `cmd.exe`; inline/file source conflicts fail locally.

- **Agent skills:** Run402 now builds a deterministic, content-addressed skill
  index for `run402` and `run402-buzz`, with immutable artifacts designed for
  hosting on `run402.com`. Buzz installs can use the first-party domain as the
  canonical source, avoiding GitHub, raw-content, and registry availability on
  the happy path.
- **Install guidance:** documented per-agent targets use the actual installer
  names (`claude-code`, `codex`, `goose`, or `universal`) and retain GitHub only
  as a transport fallback. Digest mismatches fail closed and never fall back.
- **Tests:** deterministic rebuild, archive safety, retained-version behavior,
  every documented target, transport fallback, and pre-mutation integrity
  failure are covered by package and installer smoke tests.
- **Buzz doctor:** `run402 doctor --buzz --buzz-agent <subject>` now checks the
  exact managed agent, executable/runtime compatibility, first-party origins,
  released Buzz capabilities, and pinned public relay connectivity before any
  setup mutation. Failures carry destination-specific, copyable repairs; the
  optional diagnostic funnel stores aggregate enum counters only and supports
  `RUN402_TELEMETRY=0`.
- **Buzz acceptance correction:** a safely contained relay transport or TLS
  failure is now an actionable warning for founder-agent setup instead of a
  global blocker. Unsafe destinations still block before a dial, and community
  discovery/enrollment remain unavailable until live relay proof succeeds.
  TLS failures name the public hostname/certificate repair instead of telling
  the user to reconnect the same broken URL. The apex Buzz page now points
  pre-install agents to `https://run402.com/buzz/install.txt`, whose receipt
  requires the observed first-party digest, runtime target, and workspace path.
- **Natural-language install routing:** a Buzz user can now say only
  `Please install the run402.com skill`. Apex guidance and discovery metadata
  route the managed Buzz context to `run402-buzz`; bootstrap URLs, runtime
  targets, and installer commands remain agent-only implementation details.
- **One-request Buzz onboarding:** that canonical sentence now continues in the
  same turn after the inert file copy. The managed agent loads the verified
  installed skill directly, runs preflight, initializes and links its public
  identity, then asks about one contextual demo. It never stops at “available
  next turn” or asks the human to repeat the setup request; an explicit
  files-only instruction remains the opt-out.
- **Buzz CLI convergence:** onboarding now treats Run402 v4.17.2 as the minimum
  semantic client because that release made safe relay availability warning-only
  for founder setup. A missing or older user-global CLI is upgraded and verified
  agent-side before doctor runs; the human is no longer sent a stale relay repair.
- **Cross-platform Buzz installation:** the agent bootstrap now treats the
  installer working directory, `DO_NOT_TRACK` child environment, and command as
  separate values, with explicit POSIX, PowerShell, and `cmd.exe` renderings.
  Windows agents are no longer given Bash-only `NAME=value command` syntax.
- **Windows Buzz runtime:** released-Buzz capability probes now match command
  semantics instead of the platform-rendered `buzz`/`buzz.exe` program name.
  The setup helper invokes npm's `npm-cli.js` and Run402's `cli.mjs` through the
  exact managed Node executable with `shell: false`, including install/upgrade,
  and classifies a refused process boundary separately from an npm repair.
- **Demo-first adoption:** the SDK and `run402 buzz adopt offer` expose durable,
  inert HTTPS ownership handoffs after a verified deployment. The short Buzz
  signing attempt is created only after direct human login and fresh passkey;
  the existing direct-adoption flow remains an explicitly advanced fallback.
- **MCP and skill:** `whoami` renders pending offer handoffs without adding a
  signing mutation, and the `run402-buzz` skill now demonstrates a contextual
  deployment before offering human co-ownership. Testnet faucet/tier plumbing
  stays in structured receipts instead of conversational price language, and
  the founder agent remains an owner after adoption.

## Unreleased — a paid call says what it paid

- **SDK:** `ResponseEnvelope` gains an optional `settlement` (`network`,
  `transaction`, `payer`, `success`), decoded from the response's
  `PAYMENT-RESPONSE` receipt. The key is **omitted entirely** when no payment
  settled, so envelope shapes are unchanged for every existing consumer.
  `GenerateImageResult` gains `payment: PaymentSettlement | null`.
- **MCP (fix):** `generate_image` reported only `Generated square image
  (image/png)` after moving money — no amount, payer, transaction or network.
  Because the documented quickstart faucet-funds Base Sepolia, a buyer could
  watch a payment succeed with no way to learn it was test money, and the
  claims wall would then refuse the transaction they had just made. It now
  reports what settled and, on a testnet, says plainly that it is not a real
  payment. `pay_url` in the same server already did this.
- **Observed, never inferred:** the testnet warning keys on the settlement
  receipt's network, not on local wallet config — a buyer holding mainnet funds
  would make a config-derived guess wrong.
## Unreleased — the mainnet on-ramp is visible from the tool surface

- **MCP (fix):** `allowance_export`'s description and `init`'s buyer next-step
  now state that `request_faucet` funds Base **Sepolia** only, and that paying
  with real USDC on Base **mainnet** means sending USDC to the exported address.
  The path already existed and was documented in `llms-mcp.txt`, but nothing in
  the tool surface mentioned it — so an agent running
  `RUN402_MCP_PROFILE=buyer`, which exists precisely so it can work from the
  tool surface alone, would follow the faucet, settle on testnet, and never
  discover that a real payment was possible.

## Unreleased — buyer-profile guidance stops naming tools it withholds

- **MCP (fix):** under `RUN402_MCP_PROFILE=buyer`, guidance no longer recommends
  tools the profile does not register. `allowance_status` / `allowance_export` /
  `request_faucet` pointed at `allowance_create`, and `init` closed with
  *"Next: use `set_tier`"* — none of which a buyer has, and a tier is not what
  someone buying a $0.03 image came for. They now point at `init` and
  `generate_image` respectively. The full (default) surface is unchanged.
- **MCP (internal):** `TOOL_PROFILES` moves to `src/tool-profiles.ts` so tool
  modules can ask `isToolAvailable()` before naming a tool, with a shared
  `noAllowanceHint()` for the sentence five call sites needed.
- **Tests:** new `profile-guidance.test.mjs` fails the build if guidance
  reachable under a profile names a tool that profile withholds. It is
  reachability-aware (a tool outside the profile cannot show its own guidance)
  and scans whole statements rather than lines.

## Unreleased — `npx run402-mcp` can pay

- **MCP (fix):** `run402-mcp` now declares `@x402/evm`, `@x402/fetch`, `viem`
  and `mppx` as real `dependencies`. Three were in `devDependencies` and `mppx`
  was absent entirely, so `npx run402-mcp` — the install line in the MCP
  registry entry, the README, `llms-mcp.txt` and our docs — could not make a
  paid request: `generate_image` returned the raw `402` challenge and never
  paid. A dev-only declaration is present exactly where tests run and absent
  exactly where users install, so the paid path passed CI while being unusable
  by every consumer.
- **Tests:** `cli-paid-stack-deps.test.mjs` becomes `paid-stack-deps.test.mjs`
  and now gates **every published application** (CLI *and* MCP server), not
  just the CLI, adding an assertion that no paid-stack peer hides in
  `devDependencies`. The previous gate's own docstring described this failure
  happening once before in the CLI; it was pointed at only one of the two
  packages it needed to cover.

## Unreleased — binary-safe content sources

- **SDK:** string sources paired with known binary paths or MIME types now fail
  locally with `BINARY_CONTENT_REQUIRES_BYTES` before hashing or network
  traffic. Raw bytes, browser `Blob`/`File`, streams, and filesystem helpers
  remain byte-exact; textual formats including SVG continue to accept strings.
- **Docs/tests:** upload guidance now states that CAS validates the submitted
  bytes, not any bytes discarded by a prior text decode, with canonical Node,
  browser, raw `/content/v1`, and directory-helper paths. Regression tests pin
  byte-exact filesystem hashing and the pre-network guard.

## Unreleased — Buzz community control plane

- **SDK/CLI:** added capability-detecting `buzz` status, human-adoption, community-installation, and per-agent enrollment namespaces plus goal-shaped `run402 buzz ...` workflows. All mutation commands use idempotency keys, JSON stdout, zero-spend receipts, and reject secret-shaped input locally.
- **MCP/OpenClaw:** `whoami` and project reads render independent Buzz lifecycle/provenance state and exact CLI handoffs. Signing and authority mutations remain intentionally absent from MCP.
- **Buzz skill:** setup now derives the normalized community from Buzz's released relay context, discovers Run402-verified active defaults, and offers bounded enrollment before org-of-one provisioning without selecting ambiguously or reusing another agent's profile. Buzz itself remains unchanged. Fizz/Honey examples document pending, denial, drift, revoke, and fallback outcomes.

## Unreleased — public Buzz/Nostr agent attribution

- **Human and agent attribution:** public identity links now use one
  protocol-discriminated `idlnk_…` representation for human and agent
  principals. A principal may hold multiple distinct Nostr subjects; each
  active subject remains globally unique. Human creation/revocation is the
  browser/passkey/Buzz flow, while the existing EOA-plus-kind-1 CLI/SDK flow
  remains the agent ceremony.
- **Adoption lifecycle:** completed human adoption is a terminal consent
  receipt with two separately revocable effects: a public human identity link
  and an ordinary owner membership. Only membership grants organization
  authority; revoking either effect does not rewrite the receipt or revoke the
  other.
- **Public reads and guidance:** SDK types, CLI output, MCP renderers, skills,
  and documentation preserve link id, subject, proof protocol, and lifecycle,
  and explicitly distinguish public attribution from organization authority.
- **SDK:** added `r.identityLinks` with staged Nostr challenge/complete, list, public-proof read, and revoke operations. The Node credential provider signs only the server-authored EIP-191 bytes with the active Run402 EOA; it rejects secret-shaped Nostr input locally.
- **CLI/OpenClaw:** added `run402 identity link nostr begin|complete` and `identity link list|show|revoke`, with exact JSON stdout, structured recovery errors, and raw seven-field Buzz event ingestion.
- **Existing reads:** whoami, project, deployment, and transfer renderers preserve additive immutable identity/actor provenance without treating linked identities as authentication, authorization, ownership, payment, or transfer authority.
- **Buzz integration:** moved the single self-contained `run402-buzz` skill to top-level `buzz/`, added idempotent user-global CLI/profile/link setup and verified `Deployment: none` readiness, then an approval-gated contextual test offer. Released-client fixtures, the no-shell helper, golden vector, and security guidance move with the installed package; the fixed feedback-board demo is removed.

## Unreleased — email code authentication

- **SDK:** `requestMagicLink` accepts `delivery: "link" | "code" | "both"`
  with a conditional redirect requirement and now returns
  `MagicLinkRequestResult` (`message`, warnings, optional `challengeId`). Added
  `verifyEmailCode(projectId, { challengeId, code })`, the project-scoped
  wrapper, typed provider `magic_link.deliveryModes`, and link-only fallback
  for older discovery responses. Ordinary await-and-ignore callers keep
  working; callers or mocks explicitly constrained to `Promise<void>` must
  update their annotation/result.
- **CLI/MCP/OpenClaw:** the existing request operation accepts delivery mode;
  the existing verify operation accepts exactly a link token or challenge/code
  pair. Output preserves accepted wording, warnings, and opaque handle. No
  duplicate command or MCP tool was added, and code verification is never
  automatically retried or persisted.
- **Rate limits:** email-auth sends now use the gateway's durable shared
  email/project/IP policy. An exact project test identity omits only the
  per-email bucket; project and IP protection remain.

## Unreleased — arbitrary x402 buyer

- **Verified merchant evidence:** SDK `requireReceipt`, CLI
  `--require-receipt`, and MCP `require_receipt` verify direct wallet-rooted
  `offer-receipt` evidence and return one canonical
  `x402-commerce-result.v1`. Pre-payment failures move no funds;
  post-settlement `PaymentPolicyError` preserves the paid response and never
  recommends another payment. Delegated authorization remains fail-closed
  until the standards package carries an interoperable authorization.
- **Caller-keyed recovery:** trusted Run402 managed/deployment-host pending
  responses preserve payment ids, dedupe/movement/delivery facts, exact
  pending/drain/fence/destination errors, and gateway `next_actions`. The
  mode-0600 journal records only a caller-key digest, payment id, and retry
  timing—never the raw key or signed proof. Custom domains fail closed.
- **Safe rollout errors:** `PAYMENT_CALLER_IDENTITY_NOT_ACTIVE` is preserved as
  an exact buyer error with keep-the-key guidance; clients never downgrade an
  unseen keyed purchase to proof-only behavior.
- **SDK:** added `r.pay.fetch(url, init?, { maxUsdMicros?, idempotencyKey? })`, with a $0.10 default ceiling, unpriced pass-through, faithful settlement receipts, and structured `PaymentBuyerError` codes.
- **Retry safety:** the Node buyer retains signed proofs only in memory and re-presents the byte-identical proof for an identical retry after an ambiguous transport failure. Used-proof responses report `already_settled` without inventing a transaction receipt; durable attempt journals remain proof-free.
- **CLI/MCP/OpenClaw:** added `run402 pay <url>` and `pay_url` as thin SDK shims, including exact USD-to-micros CLI parsing and Idempotency-Key forwarding.
- **Docs/tests:** unit coverage pins price ceilings, insufficient funds, unsupported networks, self-pay rejection, settlement receipts, proof reuse, CLI/MCP delegation, sync parity, and an opt-in live paid-route test. SDK docs include the raw challenge → proof → settlement → identical-proof retry protocol.

## Unreleased — Telegram notification channel + routing rules

- **SDK:** added `r.admin.channels.{connectTelegram, list, revokeTelegram}` and `r.admin.rules.{list, create, update, delete}` (self-serve Telegram push on top of the v1.55 operator-notifications substrate). `admin.testNotification(opts?)` now accepts `{ source?, eventType? }` and its result carries `telegram.destinations[]`, the per-binding delivery outcome for the synthetic event.
- **CLI:** `run402 notifications channels connect telegram [--label X]` prints the connect/connect-group deep links and polls `channels list` until the binding activates or the code expires; `channels list`/`channels revoke <binding_id>`; `notifications rules add --binding <id> [--project <id>] [--source app|platform] [--type a,b] [--class a,b]` / `rules list` / `rules rm <rule_id>`; `notifications test` gained `--source`/`--type`. `--help` on `channels`/`rules` teaches the full rule model (ANDed match dimensions, absent = wildcard, one rule -> one chat, no rules -> no Telegram traffic, mandatory email floor untouched).
- **MCP:** added `list_notification_channels`, `list_notification_rules`, `create_notification_rule`, `delete_notification_rule`; `test_notification` gained optional `source`/`event_type` params. Connecting/revoking a Telegram binding stays CLI/SDK-only (blocks on a human tapping a Telegram deep link out-of-band).
- **Docs/tests:** CLI/SDK/MCP references and `llms-*.txt` document the new surface; `sync.test.ts` SURFACE/SDK_BY_CAPABILITY cover it end-to-end.

## Unreleased — resilient x402 balance preflight

- **Node SDK:** x402 USDC balance reads now use bounded retry/backoff with independent Base and Base Sepolia RPC failover. RPC exhaustion remains an unknown balance and never collapses to numeric zero.
- **Errors/recovery:** `X402BalanceError` distinguishes timeout, rate-limit, general RPC-unavailable, and confirmed-insufficient states. Only pre-payment RPC errors are marked `safeToRetry`, and transient failures are not permanently cached by lazy paid-fetch initialization.
- **Tests/docs:** deterministic tests cover retry, provider failover, faithful insufficient-funds classification, and recovery on the next request; SDK references document the stable codes and no-secret error details.

## Unreleased — deterministic x402 payer selection

- **Node SDK:** `run402({ allowancePath, credentials })` now uses the explicit allowance as the x402 payer while retaining the supplied provider for API auth. Custom providers with `readAllowance()` also fund paid fetch without rereading the ambient wallet.
- **Opaque signers:** `paymentSigner` supports async Base x402 signers backed by KMS/HSM-style providers without exposing raw private keys; conflicting explicit signer/path configuration fails with `PAYMENT_SOURCE_CONFLICT`. `r.paymentPayer()` reports only safe source/rail/public-address/network provenance.
- **Recovery/tests:** lazy paid-fetch initialization retries after the selected allowance/provider becomes available, while successful initialization remains cached. Focused tests cover path/provider precedence, fail-closed behavior, conflicts, opaque signer provenance, and recovery.

## Unreleased — phase-aware durable x402 attempts

- **Node SDK:** automatic x402 failures now throw `PaymentAttemptError` with a stable `paymentAttemptId`, phase, canonical code, retry safety, mutation state, and structured next actions instead of leaking raw `@x402/fetch` `TypeError`s.
- **Safety:** a sanitized mode-0600 intent is committed before the payment-bearing request. Failures before provider dispatch are `not_started` and safe to retry; transport failures and non-success responses after dispatch are `ambiguous`, never safe to retry, and require polling/reconciliation by attempt id. Signed payment headers, keys, raw paths, request bodies, query strings, and raw causes are never journaled or serialized; URL paths are represented only by SHA-256 fingerprints.
- **Correlation:** the reserved `X-Run402-Payment-Attempt-Id` is claimed atomically across processes and attached only to the payment-bearing request, with redirects disabled for that request so neither the correlation id nor signed payment authorization can cross to a redirect target. Existing and malformed attempt ids fail closed before network dispatch to prevent accidental payment replay. `readPaymentAttempt()` and `listPaymentAttempts()` expose the local redacted journal for diagnostics and surface corrupt records distinctly from missing ones; corruption is payment-safe but not advertised as automatically retryable.

## Unreleased — function runtime compatibility metadata

- **SDK/CLI:** function-list records now type and preserve the deployed `runtime_version`, gateway `runtime_current_version`, guaranteed `runtime_minimum_version`, and `runtime_stale` fields.
- **MCP:** `list_functions` renders those fields as a compatibility table, includes legacy/unknown deployed versions, and points stale rows at `functions_rebuild`.
- **Docs/tests:** public references explain that the `3.7.0` minimum includes `getRoutedPaymentContext()` for priced routes and cover SDK, CLI, and MCP pass-through/rendering.

## Unreleased — paid function idempotency

- **SDK:** `functions.invoke()` accepts `idempotencyKey` for paid direct invocations and preserves the real HTTP status, including 202 run handles. Passing `wait` polls the returned run and replays the same key for the retained result.
- **CLI/MCP:** `run402 functions invoke` and `invoke_function` expose the same paid-call contract: stable key in, pollable run id or final replayed result out, with structured errors left intact for agents to branch on.
- **Docs/tests:** CLI, SDK, MCP, OpenClaw, and agent references now document paid invoke retry safety and cover replay-after-wait.

## Unreleased — propagation-aware app verification

- **SDK/CLI:** app-manifest HTTP verification now distinguishes fresh Run402 edge propagation misses from permanent failures. `run402 up` and `r.up()` report `propagation_pending` with diagnostics, warnings, `next_action`, and per-check `propagation_wait_ms` while a managed subdomain/custom domain is still converging; `--propagation-budget-s` / `propagationBudgetSeconds` control the wait and `--no-propagation-wait` / `propagationWait: false` return immediately.
- **CLI/SDK:** `run402 up verify` and `r.up({ verifyOnly: true })` rerun app HTTP verification without uploading, deploying, creating projects, or mutating resources.
- **MCP/docs:** deploy resolve/diagnose surfaces now preserve `edge_propagation` diagnostics and non-settled retry guidance so agents can tell propagation from an actual broken deploy.

## Unreleased — data snapshots, branches, and apply rehearsal

- **SDK:** added typed `snapshots` and `branches` namespaces, scoped project helpers, `p.apply.rehearse(planId, { teardown })`, and deploy response types for `rehearsal`, `restore_point`, and `snapshot_skipped_reason`.
- **CLI/OpenClaw:** added `run402 apply --rehearse`, `run402 deploy rehearse`, `run402 snapshots create|list|get|restore|delete`, `run402 branches create|list|renew|delete`, and archive aliases `projects export` / `core projects apply`.
- **MCP/docs:** added `deploy_rehearse`, project snapshot tools, branch tools, and sync coverage for the new public surface.

## 4.0.0 — ProjectDomain lifecycle and retired split domain commands

- **SDK:** `domains.ensure/get/list/check/apply/repair/testReceive/wait/activate/disconnect` now target the project-scoped ProjectDomain API (`/projects/v1/:project_id/domains/:domain`) with control-plane auth and no local project-key cache preflight. Legacy `domains.add/status/remove` and `senderDomain.*` fail locally with `COMMAND_REMOVED` and replacement guidance.
- **CLI:** `run402 domains connect/list/status/dns/check/apply/repair/test-receive/wait/activate/disconnect` is the canonical custom-domain workflow. Removed `run402 domains add`, `run402 domains delete`, and all `run402 sender-domain *` subcommands now return machine-readable `COMMAND_REMOVED` envelopes.
- **MCP/OpenClaw/docs:** ProjectDomain tools and docs replace the old sender-domain/inbound-domain split, including DNS/check output, receive tests, repair actions, managed fallback, first-contact inbound policy, suppression management, and validation-safe raw send behavior.

## Unreleased — content-tracked deploy migrations

- **SDK/CLI/MCP:** deploy migration authoring now accepts exactly one of `id` or `name`. `id` keeps the existing immutable versioned semantics; `name` is content-tracked and compiles client-side to `<name>_<sha256(sql)[0:16]>` from inline SQL, post-build `sql_path`/`sql_file` bytes, or `sql_ref.sha256`. The gateway wire spec still receives only `id`.
- **Typed configs:** `sqlFile(path, { name })` exposes the same content-tracked path for generated/idempotent SQL.
- **Docs/schemas:** release/app schemas, examples, CLI/SDK/MCP references, and recovery guidance now document the idempotency contract and the `id` -> `name` recovery path for generated SQL that hit `MIGRATION_CHECKSUM_MISMATCH`.

## Unreleased — remove `projects.json` as project truth

- **CLI/SDK:** normal project reads and active selection are now server-authoritative. `run402 projects use <id>` / `r.projects.use(id)` validate through the control plane and store only an active project id; `r.project(id)` no longer requires local key-cache membership before server-capable operations.
- **Credential cache:** local anon/service-key material moved behind explicit `run402 credentials project-keys list|status|import|export|remove` commands. Redacted reads identify `source: "local_cache"`; secret export requires `--reveal`, and imports use stdin/env rather than literal argv secrets. Legacy `projects.json` is one-way migration input only.
- **Domains:** custom-domain commands default to principal auth with explicit `project_id`; `--auth service-key` opts into the local service-key cache path and reports `PROJECT_CREDENTIAL_NOT_FOUND` when the selected profile lacks keys.
- **Tests/docs:** sync now tracks the new local credential-cache commands and guards custom-domain handlers against local cache preflights; CLI docs, README, SDK README, SKILL, and OpenClaw docs teach the server-vs-cache split.

## Unreleased — CLI update awareness and client metadata

- **CLI:** `run402 up` and other deploy-oriented flows can now surface cached stale-CLI notices without changing success stdout or exit code. Notices are structured JSON on stderr, or `cli.update_available` NDJSON events in `--json-stream`, with install-context-aware `upgrade_client` actions for local, global, npx/npm exec, pnpm/yarn/bun, and custom-path invocations. `run402 doctor --refresh` is the explicit bounded live npm check.
- **SDK:** `@run402/sdk/node` attaches bounded unprefixed `Run402-Client` metadata on gateway requests (`surface`, client version, SDK version). Direct Node SDK callers identify as `sdk`; CLI-created clients identify as `cli`; browser/isomorphic clients remain header-free unless explicitly opted in.
- **Tests/docs:** added update-check cache/fail-open/install-context coverage, CLI stdout/stderr channel tests, SDK metadata tests, and docs for the advisory update contract.

## Unreleased — self-hosted Core target config

- **CLI:** `run402 init --api-base=<url>` now persists the active API target for the current profile without creating a Cloud allowance, requesting faucet funds, or requiring a Cloud tier. `run402 projects provision --name ...` and `run402 deploy apply --manifest ...` use that configured Core target and active project. `run402 up` now exits nonzero when app HTTP verification fails after deployment instead of looking successful while recording the app install as failed.
- **SDK/MCP:** `@run402/sdk/node` and the MCP SDK singleton inherit the same configured API base by default; explicit constructor options or `RUN402_API_BASE` still override it. Function capabilities now flow through SDK/CLI manifest normalization, the ReleaseSpec schema documents the same function metadata accepted by the normalizer, and the Astro release slice marks SSR functions with `capabilities: ["astro.ssr.v1"]` for Core compatibility.
- **Tests/docs:** added focused Core-target coverage for init, project provision, deploy apply, SDK config loading, and config precedence; CLI/OpenClaw/SDK docs now show the self-hosted Core command path.

## Unreleased — close final CLI plain-text default

- **CLI:** `run402 allowance export` now emits `{ "address": "0x..." }` instead of a bare address. The CLI contract is JSON-by-default for machine-readable commands; raw/text stdout requires an explicit raw/file-output mode, while help/version/dev remain human surfaces.
- **Tests/docs/spec:** `cli-output-contract.test.mjs` now subprocess-checks `allowance export`, and the CLI docs/spec no longer advertise a plain-text default-output carve-out.

## Unreleased — configurable mailbox footer policy

Adds downstream parity for gateway issue `configurable-email-footer` / run402#474.

- **SDK:** mailbox records now type the footer policy fields (`footer_policy`, `effective_footer_policy`, `footer_policy_locked_reason`) and `r.email.updateMailbox(projectId, { mailbox?, footer_policy })` PATCHes `/mailboxes/v1/:mailbox_id`.
- **CLI/MCP/OpenClaw:** `run402 email update <slug|mbx_id> --footer-policy run402_transparency|none` and MCP `update_mailbox` expose the same mailbox update path. Existing mailbox reads surface configured/effective footer policy.
- **Docs/tests:** parity tests cover the new SDK/CLI/MCP/OpenClaw capability, and docs call out the tier gate: `none` is hobby/team-only; prototype projects remain locked to `run402_transparency` and surface `FOOTER_POLICY_TIER_REQUIRED`.

## 3.4.0 — SDK call-shape conventions (scope handles + options objects)

Codifies one call-shape rule — at most one leading id/handle positional; no same-type positional pair and no boolean positional — and closes the audited gaps. Additive: every reshaped method keeps its positional overload, now `@deprecated`, which emits a one-time **stderr** notice (silence with `RUN402_SUPPRESS_DEPRECATIONS=1`). No removals.

- **New scope handles.** `r.wallet(address)` (`getLabel()` / `setLabel(label)`) and, on the existing `r.admin`, `r.admin.org(orgId)` (`pinLease()` / `unpinLease()`) and `r.admin.project(projectId)` (`archive(opts?)` / `reactivate()` / `finance(opts?)`).
- **Boolean trap removed.** `admin.setLeasePerpetual(orgId, perpetual)` → `r.admin.org(orgId).pinLease()` / `.unpinLease()`.
- **Options-object reshapes.** `domains.add(projectId, { domain, subdomainName })`, `subdomains.claim({ name, deploymentId, ...opts })`, `secrets.set(projectId, key, { value })`, `org.members.setRole(principalId, { role })`, `admin.transfers.cancel(transferId, { reason })`, and `projects.rest(table, { query })` (the bare-string query is deprecated). Each new form is byte-identical on the wire to its deprecated positional form.
- **First-party canonical-only.** All CLI (`cli/lib/*`) and MCP (`src/tools/*`) callers use the new shapes; a `sync.test.ts` source guard fails the build if a fully-deprecated method reappears in first-party code.

## Unreleased — project transfer to owned org

Adds the public client surface for gateway issue `project-transfer-to-owned-org` / run402#469.

- **SDK:** `r.admin.transfers.initiate` now accepts a third typed recipient shape, `{ projectId, toOrgId, message? }`, posting `{ to_org_id }` to the existing `/projects/v1/:project_id/transfers` endpoint. The response is typed as an immediate accepted result with returned project keys; the SDK persists those keys via `saveProject` + `setActiveProject` when available.
- **CLI/MCP:** `run402 transfer init --to-org <org_id> --project <project_id>` and MCP `initiate_project_transfer { to_org_id }` route through the same SDK primitive. Client-side validation enforces exactly one of wallet/email/org recipients and keeps wallet-only flags (`--billing-policy`, `--kysigned` / `billing_policy`, `kysigned_record_id`) and email-only retention on their rails.
- **Docs/tests:** OpenClaw inherits the CLI re-export; SDK, CLI, MCP, skill, OpenSpec, and drift tests document/pin the three-recipient transfer model.

## Unreleased — agent ergonomics: optional project_id + working service-key REST

Public-repo quick wins surfaced by the MCPMark run (no backend changes).

- **DB tools default to the active project.** `run_sql`, `get_schema`, and `rest_query` now take an **optional** `project_id`; when omitted they resolve the active project (set by provisioning or `run402 projects use <id>`). Removes the per-call id tax for an agent working against one project — an explicit id still wins, and a clear error is returned when neither is available. (`src/active-project.ts`, `src/tools/{run-sql,get-schema,rest-query}.ts`)
- **`rest_query` `key_type: "service"` works again.** The SDK was sending the service key to the public PostgREST path (`/rest/v1/*`), which the gateway rejects with `ADMIN_REQUIRED`. Service-key REST now routes through the admin REST route (`/admin/v1/rest/*`), so RLS-bypassing reads/writes succeed; the tool's path label reflects the route actually used. Anon keys are unchanged. (`sdk/src/namespaces/projects.ts`, `src/tools/rest-query.ts`)

Tests: active-project fallback in `src/tools/run-sql.test.ts`; admin REST routing in `sdk/src/namespaces/projects.test.ts`.

## 2.38.1 — `run402-mcp` SQL feedback + 403 hint fixes

Two `run402-mcp` tool fixes surfaced while benchmarking the MCP server against MCPMark. `@run402/sdk` and `run402` (CLI) have **no code changes** — the CLI already emits the raw `{ rows, rowCount }` JSON.

- **`run_sql` no longer reports "0 rows returned" for mutations and DDL.** The handler built its summary from `rows.length` and ignored the `rowCount` the gateway returns, so an `INSERT`/`UPDATE`/`DELETE` that changed N rows — and every `CREATE TABLE`/`CREATE INDEX` — printed "0 rows returned", which reads to an agent like the statement no-op'd (and burns round-trips re-checking). Now keyed on the gateway's row semantics: a result set → "N rows returned" + table; a mutation without `RETURNING` → "N rows affected" (singularized); a no-match mutation or empty result → "0 rows"; DDL (`rowCount: null`) → "Statement executed". (`src/tools/run-sql.ts`)
- **403 errors no longer claim "the project lease may have expired" for blocked operations.** `FORBIDDEN` (blocked SQL such as `CREATE ROLE`/`CREATE SCHEMA`/`CREATE EXTENSION`/`GRANT`) and `ADMIN_REQUIRED` (e.g. `service_role` on `/rest/v1/*`) now get accurate, code-specific next-step guidance instead of the generic lease-expiry text that sent agents on a dead-end `get_usage`/`set_tier` detour. Code-less 403s (e.g. with a `renew_url`) keep the lease hint. (`src/errors.ts`)

Drift-protection tests added in `src/tools/run-sql.test.ts` and `src/errors.test.ts`.

## Unreleased — Pre-launch JSON-only cleanup, part 2 (6 commands)

Follow-up to the 2.23.0 cleanup. Closes the remaining "text-by-default with `--json` opt-in" violations across 6 commands. Since there are no users yet, this is pre-launch cleanup shipped as a minor — no migration guidance needed. `@run402/sdk` and `run402-mcp` have **no code changes**.

Affected commands (all now JSON-by-default; the `--json` flag is removed):

- **`run402 cache inspect`** — stdout was a multi-line indented text report; now the JSON cache-row object.
- **`run402 cache invalidate`** — stdout was `Invalidated N cache row(s) on HOST for PATH (generation: G)`; now `{ deleted, host?, path?, generation }`.
- **`run402 doctor`** — stdout was a ✓/⚠/✗ checkmark report; now `{ ok, checks: [...] }` (the per-check `status` strings inside `checks[]` are payload data, not the forbidden top-level envelope).
- **`run402 init`** (default rail setup) — stdout was a human banner; now the JSON summary (`{ config_dir, allowance, rail, network, balance, tier, projects_saved, next_step }`). Progress lines (`Config / Allowance / Balance / Tier / Next`) stay visible to humans — they go to stderr.
- **`run402 init astro <dir>`** — stdout was `Scaffolded ... / Files created: / Next steps:` prose; now the JSON summary (`{ dir, files_created, created, next_steps }`). Progress lines moved to stderr.
- **`run402 logs --request-id <req>`** — stdout was `[ts] [fn] msg` aggregated text lines + a footer; now the JSON envelope (`{ ok, request_id, project_id, scanned, entries, errors? }`).

Drift-protection tests added in `cli-argv.test.mjs` suite "CLI JSON-only output contract (v3.x cleanup)" pin the new shapes.

### Other fixes shipped in the same release

- **Scaffold template fix**: `run402 init astro` was writing `src/pages/[slug].astro` with `import { db, getUser, cache } from "@run402/functions"`. Under `@run402/functions@3.0+`, the `getUser` bare export throws `R402_AUTH_UNKNOWN_EXPORT` at runtime — so the scaffolded template would fail the first time a user ran it. The template now imports only `db` (the `getUser` and `cache` imports were dead anyway — the template body didn't call them).
- **`run402 logs` aggregated entries unwrap**: the SDK's `functions.logs(...)` returns `{ logs: FunctionLogEntry[] }`, but the aggregator in `cli/lib/logs.mjs` wasn't unwrapping `.logs` — meaning the emitted JSON had `entries[i]` as the wrapper `{ logs: [...] }` object instead of the actual log entry. Same place: the timestamp sort read `e.ts` (a key that doesn't exist on `FunctionLogEntry`), so entries were never sorted. Both surfaced when the new JSON-by-default contract was test-covered; both are fixed.

## Unreleased — CLI JSON-only output cleanup (breaking)

Follow-up to 2.16.0: tightens the CLI's machine-readable contract by closing four "mixed-shape" violations of the JSON-only-by-default stance. `@run402/sdk` and `run402-mcp` have **no code changes**.

The historical plain-text carve-out is no longer part of the current CLI contract. This change reclassifies the previously-undocumented binary/text-leak paths as **not** carve-outs:

- **`run402 functions invoke` now JSON-wraps the result by default.** Stdout is `{ http_status, body, duration_ms }`. The HTTP status is exposed as `http_status` (not `status`) so the payload stays clean of the reserved top-level `status` field used in the stderr error envelope. Add `--raw` to opt back into the previous shape — string body → text + trailing newline; JSON body → pretty-printed JSON — useful when piping a CSV / binary-blob function response straight to a file: `run402 functions invoke prj_abc csv --raw > export.csv`.
- **`run402 functions logs --follow` now emits NDJSON** — one JSON log entry per line, no `[ts] message` text formatting. The non-follow batch path still emits a single `{ logs: [...] }` JSON object (unchanged). Shell consumers that grepped the old `[ts] msg` format need to switch to per-line JSON parsing (`| jq -c '.message'`).
- **`run402 email get-raw` now requires `--output <file>`.** Previously, omitting `--output` wrote raw MIME bytes directly to stdout — binary on stdout breaks pipes. Now `--output` is mandatory; stdout is the JSON envelope `{ message_id, bytes, output }`. Scripts that ran `run402 email get-raw msg_x > file.eml` need to switch to `run402 email get-raw msg_x --output file.eml`.
- **`run402 assets put` flag `--json` renamed to `--stream`.** The old name was misleading — both with and without the flag, stdout is JSON; `--stream` only controls whether per-file NDJSON progress events are emitted instead of the final results array. `--json` is preserved as a deprecated alias that prints a one-line warning to stderr; scheduled for removal in a future major.

Drift-protection tests in `cli-argv.test.mjs` (suite "CLI JSON-only output contract (v3.x cleanup)") pin each new shape.

### Compatibility-check checklist

If your automation parses any of these commands' stdout:

- `run402 functions invoke …` — read `body` from the envelope, or add `--raw` to keep the old verbatim-body behavior.
- `run402 functions logs … --follow` — parse each stdout line as a separate JSON object instead of regexing `[ts] msg`.
- `run402 email get-raw …` — add `--output <file>` to every call; read MIME bytes from disk, not stdin.
- `run402 assets put … --json` — rename to `--stream` to silence the stderr deprecation notice (behavior is identical).

## 2.16.0 — unreleased — CLI stdout envelope normalization

Drops the `status: "ok"` wrapper from every `run402` CLI success-path stdout emission, unifying an envelope that was applied to roughly half the subcommands and absent from the other half. The current contract lives in [`cli/llms-cli.txt`](cli/llms-cli.txt).

`@run402/sdk` and `run402-mcp` have **no code changes** in this release. Only the CLI's machine-readable stdout shape moved. Per the lockstep release policy, all three packages bump to 2.16.0 together.

### Compatibility note (read this if you parse CLI JSON output)

The `run402` CLI was agent-first and JSON-only by design, but its stdout envelope was never documented — about half of subcommands wrapped success payloads as `{ status: "ok", ...payload }`, the other half emitted the raw payload. The wrapper has been dropped across the board, the contract is now explicit in [`cli/llms-cli.txt`](cli/llms-cli.txt), and a drift-protection test (`cli-output-contract.test.mjs`, wired into `npm test`) prevents the inconsistency from coming back.

If you have automation parsing CLI output:

- **Drop any `.status === "ok"` checks.** They were never load-bearing for half the commands, and now load-bear for none. Gate on exit code (`0` = success, non-zero = error) instead.
- **Mutations with no natural payload now echo identifier + state field:**

  ```
  # Before
  $ run402 secrets set prj_abc FOO bar
  {"status":"ok","message":"Secret 'FOO' set for project prj_abc."}

  # After
  $ run402 secrets set prj_abc FOO bar
  {"key":"FOO","project_id":"prj_abc","set":true}
  ```

- **`run402 status` and `run402 allowance status` move special statuses into typed nullable payload fields and exit 0 when absent** (was exit 1 with `status: "no_allowance"` / `status: "no_wallet"`):

  ```
  # Before
  $ run402 allowance status      # exit 1
  {"status":"no_wallet","message":"No agent allowance found. Run: run402 allowance create"}

  # After
  $ run402 allowance status      # exit 0
  {"wallet":null,"hint":"Run: run402 allowance create"}
  ```

- **What did NOT change:** stderr error envelopes (still `{ status: "error", code, message, ... }` with non-zero exit), all SDK return types, all MCP tool output shapes, per-item `status` fields inside payload objects (e.g. `run402 doctor`'s `checks[].status`).

### Added

- `cli/llms-cli.txt` now leads with an explicit "Output Contract" section documenting the stdout / stderr / exit-code shape across every subcommand.
- `cli-output-contract.test.mjs` — drift-protection test that fails CI on any new top-level `JSON.stringify({ status: ... })` emission outside `cli/lib/sdk-errors.mjs`.

### Changed

- 68 success-path emit sites across 19 `cli/lib/*.mjs` files dropped their `status: "ok"` wrapper. Three `console.error(JSON.stringify({ status: "error", ... }))` sites in `cli/lib/init.mjs`, `cli/lib/projects.mjs`, and `cli/lib/sites.mjs` now route through `fail()` in `cli/lib/sdk-errors.mjs` instead of emitting the error envelope inline.
- `~50` test assertions in `cli-e2e.test.mjs` migrated from `parsed.status === "ok"` to assertions on the new payload-specific fields. The two `CLI status exit codes (GH-191)` tests now assert the new exit-0 typed-null behavior for absent local state.

## 2.4.0 — unreleased

Surfaces the v1.56 gateway verification-no-silent-fail bundle (parent change: `verification-no-silent-fail` in the Run402 platform). Closes a class of UX bugs where SES auth-verdict rejections silently failed operator email verification with no signal to the operator. Additive — old clients silently ignore the new fields.

### Added

- **`run402 doctor` surfaces per-attempt verification failure detail** (`cli/lib/doctor.mjs`). When `operator_email` is `pending` and the gateway's `email_verification.last_challenge.hint` is populated, doctor renders it inline: `operator email not verified (1/5 attempts used, 4 remaining): SES reported FAIL on: spf. Fix the corresponding DNS records on <domain> and reply again. 4 more attempts remain.` — instead of the previous generic "email not verified" message that gave the operator no actionable signal.
- **`run402 agent status` includes `email_verification.last_challenge` block** (`cli/lib/agent.mjs`). Best-effort fetch from `/agent/v1/operator/status` is merged into the response so a single command surfaces the full challenge state: `attempts[]` with per-reason `at`, `from_address`, `reason` (one of `trust_rejected | from_mismatch | threading_miss | code_mismatch`), `sender_trust` verdicts, plus `attempt_count`, `remaining_attempts`, and the gateway-computed `hint`. Older gateways silently keep the original response shape.

### Changed

- **Doctor's `operator_health` check is now strictly more informative** when `email_status !== "verified"`. No behavior change for already-verified operators. The threshold for "warning" status is unchanged; only the message detail improves.

### Out of scope (deliberate carve-out)

- No SDK type changes — `email_verification` is consumed dynamically because the v1.55 SDK already returns the rest of the operator-status response as `unknown`-shaped JSON pass-through, and adding strict types here would force a parallel public-repo edit on every gateway-side field addition. Future work: type the operator-status response shape end-to-end.

## 3.7.0 — unreleased

### Added

- **Typed deploy config DX.** `@run402/sdk/config` and `@run402/sdk/node/config` expose `defineConfig`, `dir`, `file`, `sqlFile`, `nodeFunction`, `Run402ExecutionMode`, and the Node executable config loader. JSON data manifests still auto-discover as `run402.deploy.json` / `app.json`; executable `.ts/.js` configs require explicit `--manifest`.
- **Reviewed deploy modes on existing commands.** `run402 up` and `run402 deploy apply` now expose `--check`, `--print-spec`, `--plan`, and `--require-plan <plan_id>` without adding a new command family. `--check` / `--print-spec` are local-only; `--plan` returns gateway-reviewed `plan_id` / `plan_fingerprint`; `--require-plan` applies only the reviewed intent.

### Changed

- **Agent docs prefer explicit modes over bare dry-run wording.** README, CLI, SDK, MCP, OpenClaw, and `llms*.txt` now show the canonical `up --manifest run402.deploy.ts --check -> --plan -> --require-plan` path.

## 2.3.0 — unreleased

Surfaces the v1.49 gateway image-variant pipeline ([run402#392](https://github.com/kychee-com/run402/issues/392), parent change: `asset-image-variants` in the Run402 platform). Additive, non-breaking — old clients silently ignore the new fields.

### Added

- **`AssetVariant` interface** in `@run402/sdk` (`sdk/src/namespaces/assets.types.ts`). Shape: `{ url, cdn_url, width_px, height_px, format: 'webp' | 'jpeg', sha256 }`. Used by the new `AssetRef.variants` map.
- **Typed image-variant fields on `AssetRef`** — `width_px`, `height_px`, `blurhash`, `variant_spec_version`, `display_url`, `display_immutable_url`, `variants?: { thumb?, medium?, large?, display_jpeg? }`. All optional. Present only for image uploads (jpeg/png/webp/heic/heif ≥320×320) against a v1.49+ gateway. Threaded end-to-end through `ResolvedAssetRef` → `AssetManifestEntry` → `buildAssetRef`, so the same fields appear whether you upload via `r.assets.put(...)` or `r.project(id).apply({ assets: { put: [...] } })`.
- **`AssetRef.thumbUrl`** convenience getter — `variants.thumb.cdn_url ?? displayUrl` for image refs, `undefined` for non-images. Single field for grid thumbnails; TypeScript narrows so a picker that does `<img src={pdfRef.thumbUrl}>` is a compile error.
- **`AssetRef.displayUrl`** convenience getter — `display_url ?? cdn_url` for image refs, `undefined` for non-images. HEIC sources transparently get the JPEG transcode.
- **`AssetRef.imgTagWithSrcSet(opts)`** helper — emits a `<picture>` with a WebP-only `<source>` (three sizes: 320w / 800w / 1920w) and `display_url` as the `<img>` fallback. Throws at call time on (a) missing/empty `opts.sizes` (browsers over-fetch the largest candidate without it), or (b) missing `variants` (non-image / sub-320 / pre-v1.49 ref) — no silent fallback. AVIF deferred from v1 (documented in JSDoc; `<picture>` type-precedence footgun).
- **MCP `assets_put` human output** now surfaces `Dimensions: <w>×<h>`, `Blurhash: <hash>`, `Display URL` (when distinct from `cdn_url` — HEIC only), and a `Variants:` line listing kind + dimensions + format for each present variant.

### Changed

- **`AssetRef.imgTag(alt?)` defaults `<img src>` to `display_url ?? cdn_url`** (was `cdn_url`). Correct rendering for HEIC uploads without HEIC-aware caller code — for non-HEIC images `display_url === cdn_url`, so no behavior change there.
- **`AssetRef.imgTag(alt?)` opportunistically emits `width`/`height` attributes** when both `width_px` and `height_px` are present on the ref. Eliminates Cumulative Layout Shift for image grids. Silently omits both attributes when either dimension is absent — never throws on absence.
- **MCP `assets_put` tool description** updated to mention the new image fields and reference the SDK docs for the full AssetRef shape.

### Out of scope (deliberate carve-out)

- `@run402/functions` type updates — now live in `run402-core/packages/functions/` and publish on their own cadence. The runtime returns the new fields regardless of which `@run402/functions` types are in use.
- AVIF generation or AVIF-aware helpers — deferred at the gateway. When AVIF returns, it must land at all three sizes simultaneously or via a dedicated `imgTagHero()` helper.
- On-demand `?w=N&fmt=webp` resize endpoint and project-configurable variant sizes.

## 2.2.0 — 2026-05-18

Closes the v1.48 unified-apply asset pipeline end-to-end. v2.0.0/v2.0.1 shipped the deploy hero (`r.project(id).apply(spec)`) but left three structural gaps in the asset slice: the normalizer didn't read `spec.assets`, `NodeAssets.uploadDir/syncDir/prepareDir/putMany` never uploaded bytes, and `Assets.put` still called the removed `/storage/v1/uploads*` substrate (404 in production). This release closes all three.

### Added

- **`@run402/functions` `assets` namespace.** `import { assets } from "@run402/functions"` exposes `assets.put(key, source, opts)` for in-function blob uploads. Routes through the new gateway `POST /apply/v1/service-asset-put` (service-key auth) so per-key visibility flips inside the same activation sub-transaction the wallet-auth apply hero uses. Quota enforcement, per-unique-hash storage billing, and immutable URL retention behave identically to deploy-time `r.project(id).apply({ assets: { put: [...] } })`.
- **Wire-shaped `assets` slice in the unified apply spec.** `ReleaseSpec.assets?: AssetSpec` carries `put?: (AssetPutEntry | AssetPutEntryInput)[]`, `delete?: string[]`, and `sync?: { prefix, prune: true, confirm? }`. The SDK input form (`AssetPutEntryInput` with `source: ContentSource`) and the wire form (`AssetPutEntry` with `sha256` + `size_bytes`) can be mixed in the same array.
- **`r.assets.uploadDir(path, opts)` / `syncDir` / `prepareDir` / `putMany`.** Node-only directory ergonomics that walk filesystem, hash, register byte readers, and submit through the single `apply` hero. `entriesFromLocalDir` now returns `AssetPutEntryInput[]` (with `source` retained) instead of pre-hashed wire entries, so the SDK normalizer registers byte readers and bytes flow through `/content/v1/plans`.
- **`DeployResult.assets`** is populated from the plan response's `asset_entries[]`. Carries `list` / `byKey` with the gateway-authoritative `AssetRef` envelope (resolved URLs + SRI + etag + content_digest) plus `totals.bytes_uploaded` / `bytes_reused` (derived from per-entry `status: "upload_pending" | "present" | "satisfied_by_plan"`).
- **`slice_kind` discriminator on observability events.** `content.upload.skipped` / `content.upload.progress` events carry `slice_kind: "release" | "asset" | "mixed"` per SHA; `commit.phase` and `ready` events carry `slice_kinds: ("release" | "asset")[]` summarizing which slice categories the apply's spec carried. Cross-kind CAS dedup (same SHA in `site` + `assets`) escalates the per-SHA value to `"mixed"`.
- **CLI/MCP unified deploy tool now accepts `assets`.** `deploy.apply` (`run402 deploy apply --manifest run402.json`, MCP `deploy` tool) accepts `assets: { put: [{ key, source: { data, encoding? } | { path } }], delete?, sync? }` via the manifest normalizer.
- **Run402 ReleaseSpec JSON schema** (`schemas/release-spec.v1.json`, hosted at `https://run402.com/schemas/release-spec.v1.json`) now describes the `assets` slice with full `$defs/assetPutEntry`, `$defs/assetSync`.

### Changed

- **`r.assets.put` routes through the apply hero.** Single-key upload calls `r.project(id).apply({ assets: { put: [{ key, source: bytes }] } })` and reads the resolved `AssetRef` from `result.assets.byKey[key]`. Behavior matches v2.0.1 from the caller's perspective; the wire path moved to `/apply/v1/plans` + `/content/v1/plans`.
- **CLI `run402 assets put <file>`** delegates to `sdk.assets.put`. The pre-v2.x multipart S3 PUT + resumable session machinery (`~/.run402/uploads/<upload_id>.json`) is gone; resume semantics live at the apply-plan level (24h TTL). The `--concurrency` and `--no-resume` flags are accepted for backward compatibility but ignored.
- **`@run402/functions` runtime helper bundle.** Added `assets` to the export list alongside `db` / `adminDb` / `getUser` / `email` / `ai` / `routedHttp`. No change to the existing exports.

### Removed / deprecated

- **`Assets.initUploadSession` / `getUploadSession` / `completeUploadSession`** throw `LocalError` with an actionable migration message pointing to `r.project(id).apply({ assets: { put: [...] } })` / `r.assets.uploadDir`. Gateway v1.48 dropped the `/storage/v1/uploads*` substrate. The method shapes (and the `BlobUploadInit*` / `BlobUploadStatus*` / `BlobUploadComplete*` types they reference) are kept in the TypeScript surface for source-compat with downstream code that imports them; surface removal is a v3 candidate.

### Gateway changes (shipped to production alongside this release)

- **`POST /apply/v1/service-asset-put`** (service-key auth). In-function blob upload endpoint. Hashes raw body, PutObject to `_cas/<sha[0:2]>/<sha[2:]>`, upserts `internal.content_objects`, calls the shared `applyOneAssetPut` primitive in a short transaction, returns the resolved `AssetRef`. 25 MB inline cap.
- **`applyOneAssetPut`** extracted from `promoteStagedAssetSlice` as the shared per-put primitive. The wallet apply hero and the service-key route both call it; INSERTs into `internal.blobs` / `internal.asset_versions` (skipped when `operationId === null` for service uploads) / `internal.blob_url_refs` are byte-identical between the two paths.
- **`promoteStagedAssetSlice` now inserts `internal.blob_url_refs`** for every immutable put. Without this row the immutable URL form (`pr-<id>.run402.com/_blob/<key-with-sha-suffix>`) returned 404 for assets uploaded via the unified-apply hero; the legacy `/storage/v1/uploads*` cas-promote path always inserted it.

### Migration notes

If you were using v2.0.x and relied on `r.assets.initUploadSession` for low-level resumable uploads, migrate to `r.project(id).apply({ assets: { put: [...] } })` — the apply engine handles retries and large-file streaming through the unified content plan. For single-key uploads, `r.assets.put(projectId, key, source, opts)` is now the recommended surface and routes through the same hero.

If you were running an older gateway (pre-v1.48), this SDK release won't compile against it because the `/storage/v1/uploads*` routes return 404. Upgrade the gateway first.
