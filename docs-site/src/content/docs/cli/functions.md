---
title: "Functions, secrets, jobs, push, app repos"
description: "Command reference for serverless functions, secrets, managed jobs, web push notification status, and app repos."
order: 6
slice: functions
summary: "functions (deploy, invoke, runs, logs), secrets, jobs, push, app-repos"
---

### functions
Node 22 runtime. Must export `default async (req: Request) => Response`.
Built-in helper: `import { auth, db, adminDb, email, ai, assets, push, repo, repos, getRoutedPaymentContext } from '@run402/functions'`
- `auth.user()` — `Actor | null`; taints cache bypass. `Actor` = `{ id, projectId, sessionId, email, emailVerified, authTime, amr, amrTimes, is_test? }`; `id`, not `userId`; `is_test` is `true` only for a test-session user (`run402 dev --as`, `POST /auth/v1/test-sessions`) and absent otherwise. Hallucinated names (`getUser`, `getSession`, `currentUser`, `getServerSession`, `auth.protect`, `auth.signIn`, `auth.logout`, …) throw `R402_AUTH_UNKNOWN_EXPORT` and fail `run402 doctor` deploy scan.
- `auth.requireUser()` — `Actor`. 303 → `/auth/sign-in?returnTo=` (HTML) or 401 envelope (JSON) on anonymous. Don't catch — the platform handles redirect-vs-envelope automatically.
- `auth.requireRole<const R>(role: R)` / `auth.requireMembership<const M>(m: M)` — gate helpers; imply `requireUser`; return `{ user, role }` / `{ user, membership }`. Always read fresh server-side grant state (no positive cache, so revocation is instant across tasks).
- `auth.requireFresh({ maxAge, amr? })` — per-AMR step-up. Reads `Actor.amrTimes`; a recent password proof does NOT satisfy `{amr: ["passkey"]}`.
- `auth.fetch(input, init?)` — same-origin-only fetch with synchronous URL validation; `redirect: "manual"` default; never forwards cookies or actor headers across origin hops.
- `auth.csrfToken()` / `auth.csrfField()` — double-submit token for hosted forms (renders `<input type="hidden" name="_csrf" value="...">`).
- `auth.sessions.createResponseFromIdentity({ provider, subject, proof, amr, createUser? })` — custom identity proof bridge. Platform verifies the proof end-to-end; raw-userId session minting is NOT in the public API.
- `auth.sessions.endResponse()` — sign-out: revokes the active session row + returns Set-Cookie clear.
- `auth.grants.list()` / `auth.grants.revoke(id)` (`@run402/functions` 4.7+) — the signed-in person's connected AI assistants (MCP clients that went through the app's OAuth consent). `list()` → `[{ id, client_id, client_name, verified_host, created_at, last_used_at, expires_at, scopes }]` (`verified_host: null` means `client_name` is self-declared: label it unverified); `revoke(id)` → `{ revoked }`, false for an id that is not a live grant of this person. Only the caller's own grants in this project; `AuthRequiredError` when anonymous. A revoked client's next MCP call answers 401 with `WWW-Authenticate`. No page needed: link to the hosted `/_run402/account/connections`.
- `auth.identities.link({ provider, subject, proof })` — atomic nonce consumption + identity INSERT; 409 R402_AUTH_IDENTITY_LINK_CONFLICT on duplicate.
- `db(req?)`, or `db(opts)` with `opts.request` and `opts.group` — caller-context DB client. In SSR with verified actor, forwards the gateway-minted 60s actor JWT (`sub`, `project_id`, `session_id`, `authz_version`) so `run402.current_user_id()` works in RLS. `from()` routes `/rest/v1/*`; `sql(query, params?)` runs SQL as the same user (below). `group` names the request's current group for `group_owns_rows` tables: `Run402-Group` on `from()`, the body's `group` on `sql()`; it narrows and never widens. Default choice; RLS handles current-user filters. `.eq("user_id", user.id)` deploy-fails with `R402_AUTH_REDUNDANT_USER_FILTER` unless annotated `// run402-allow-user-filter:`.
- `adminDb()` — BYPASSRLS using `service_key`; routes `/projects/v1/:project_id/rest/*`, and `adminDb().sql()` routes `/projects/v1/:project_id/sql` (gateway rejects `role=service_role` on `/rest/v1/*`). In a handler that reads the current user, `run402 doctor` flags it (`SERVICE_KEY_IN_USER_REQUEST`): use `db(req).from()` or `db(req).sql()` there. Use only when function acts as platform: audit logs, webhooks, cron cleanup.
- `getUserId(req)` / `getRole(req)` — function-level gate header readers (`x-run402-user-id` / `x-run402-user-role`), distinct from `auth.*` cookie sessions. Not exported: importing either from `@run402/functions` throws `R402_AUTH_UNKNOWN_EXPORT`. Use `auth.*` or read headers manually.
- `getRoutedPaymentContext(req)` (`@run402/functions` 3.7+) — confirmed x402 payment context for priced routed function requests. Returns `{ scheme, paymentId, amountUsdMicros, amountMsat?, payer, network, asset, payTo, transaction, settledAt }` or `null`; key app-side idempotency by `payment.paymentId`. A Lightning payment (`network` `lnbtc:…`, `@run402/functions` 4.10+) carries `amountMsat`, the invoice amount in millisatoshis, and a `null` `payer`.
- `email.send(opts)` — send email from the project's mailbox (see email section below); `opts.bcc` (one address or up to 5) adds blind copies in raw and template mode, each counted as one send, never named in any header; `opts.attachments` (raw mode, `{ filename, content_base64, content_type?, content_id? }[]`) sends files, and an entry with `content_id` is an inline image shown where the html says `<img src="cid:<content_id>">`. The platform checks every rule and a mistake throws `Run402EmailPlatformError` with its `code`, `details` and `next_actions`
- `ai.generateImage({ prompt, aspect? })` — live image generation from deployed functions using project billing authority, not local wallet/x402 signing. Aspects: `square`, `landscape`, `portrait`; result: `{ image, content_type, aspect }`. The gateway judges `aspect` and the prompt (a blank one included) before it charges: a bad one throws `Run402ApiError` (400, `details.field`). Add app auth/rate limits before calling it from public routed functions.
- `assets.put(key, source, opts?)` — upload bytes to the project's asset store from inside a deployed function. (`opts.contentType` is a JS option and stays camelCase; every WIRE field — manifests, plan/commit bodies — is snake_case: `content_type`.) Uses the same CAS substrate as deploy-time assets. `source` is a string, `Uint8Array`, or `{ content | bytes }` object. Options: `contentType`, `visibility` (`"public"` | `"private"`, default `"public"`), `immutable` (default `true`). Returns an `AssetRef` with `url`, `immutableUrl`, `cdnUrl`, `sha256`, `size_bytes`, etc. (camelCase aliases included). Use for user-uploaded content, generated images, runtime-produced files.
- `assets.list(opts?)` — page through the project's blobs (`prefix`, `limit`, `cursor`, `sort`, `filter`). Each row carries the URL fields `put` returned (`url`, `cdn_url`, `immutable_url`, `cdn_immutable_url`, and for encoded images `display_url` and `variants.{thumb,medium,large}`), so a function can render a media grid; public URLs are `null` for private keys. Returns `{ blobs, next_cursor }`.
- `assets.delete(key)` — remove a key with the service key; revokes its immutable and variant URLs, queues a CDN invalidation for a public key, and revokes the key's unexpired signed URLs at the edge (they answer 403 within a minute). Returns `{ deleted, key, revoked_immutable_refs, cache_invalidation, signed_url_revocation }`; a missing key throws (404). Needs `@run402/functions` 4.8.
- `assets.sign(key, { variant?, index?, ttl_seconds? })` — a time-boxed signed GET URL for a key, the way to deliver a private key (its `AssetRef` URLs are `null`). `variant` (`thumb` | `medium` | `large` | `display_jpeg`) signs that encoded variant instead of the original, so a members-only page serves the pre-encoded WebP ladder; for a video uploaded through `assets.createUpload(key, { video: { transcript: true, stills: true } })`, `video_web` | `video_poster` | `video_transcript` sign the web copy, poster and timed transcript run402 prepared (listed in `AssetRef.video`), `video_stills` the manifest of its stills (`run402.stills.v1`: each moment the camera rested, with its times and size), and `video_still` with `index` (0 to `AssetRef.video.stills.count - 1`) one still, a JPEG stacked from about 24 frames of that moment, sharper than any one frame; `ttl_seconds` 60–604800, default 3600. Returns `{ signed_url, expires_at, expires_in, variant?, index? }`; a key without that variant or still throws (404 `RESOURCE_NOT_FOUND`). The options are sent as given: a `ttl_seconds`, `variant` or `index` outside these rules is the gateway's 400, thrown as `Run402ApiError` with `details.field`. `signed_url` is a CloudFront link signed for that one object: use it as is. Any origin can read it (`Access-Control-Allow-Origin: *`, so a WebGL texture or canvas can use a private photo), it answers `Range` with 206, members viewing the same key share the edge cache, and it answers 403 after `expires_at` or within a minute of the key being deleted or overwritten.
- `assets.signMany(items, { ttl_seconds? })` — many signed URLs in one request (`POST /projects/v1/:project_id/storage/blobs/sign`): `items` is 1 to 1000 `{ key, variant? }`. Returns `{ items, expires_at, expires_in }`, the items in order, each `{ key, variant?, signed_url }` or `{ key, variant?, error: { code, message, details } }` (`RESOURCE_NOT_FOUND`) for a key or variant the project lacks, so one stale row does not fail a page. The gateway judges the item count, each item and the TTL: a bad one throws `Run402ApiError` naming the field (`items[3].variant`). Use it for a srcset or a gallery of private photos; `signAssetRefs(refs, assets.signMany)` from `@run402/astro/manifest` signs whole AssetRefs with it.
- `assets.fromRef(raw)` — local rehydrate stored AssetRef JSONB into typed shape with camelCase aliases + variants. Store full `AssetRef` from `r.assets.put` in JSONB; variant SHAs/immutable URLs cannot be re-derived from `(source_sha,key)`. Tolerates partial legacy inputs; throws only on null/undefined/non-object.
- `push.send({ title, body?, url?, tag?, data?, to? })` — queue a push notification to the phones signed up to the project and the devices its phone app registered (`to: { user_id }` for one user's; omit to reach every one). `title` 1–100 characters (required unless `data` is given), `body` ≤ 1000, `tag` ≤ 64 (a newer message with the same tag replaces the older one on the phone), `url` a path on the app (default `/`), `data` string values ≤ 2,048 bytes for the phone app's own code (a device then gets only `data` plus `run402_message_id`, `run402_url`, `run402_tag`, never the title or body; browsers never get `data`). Returns `{ message_id, status: "queued" | "no_subscribers", devices, web_devices, native_devices }` (202 / 200). Throws `Run402PushError` with the gateway `code`: `VALIDATION_FAILED`, `QUOTA_EXCEEDED` (403, the organization's daily delivery cap: `details.resource: "push_deliveries_per_day"`, `used`, `limit`, `resets_at`), `RATE_LIMITED` (429), and `PUSH_UNSUPPORTED` on Run402 Core. Phones sign up from the app's page through `/_run402/push.js` (see [Push notifications](https://docs.run402.com/build/push/)); check delivery with `run402 push status`.
- `errors.report(err)` / `errors.markTest()` (`@run402/functions` 4.25+) — say why a request failed, and which requests are tests. A function that catches an error and answers 500 or above itself calls `errors.report(err)`: the error is filed under its own name, message and stack (`run402 errors list`), the response is unchanged, a report on a response below 500 files nothing, and the first report of a request wins. `errors.markTest()` marks the request as test traffic (a test account, a payment provider's test mode): a failure met only by test requests is announced on the feed as `error_fingerprints_observed_in_tests`, never to the owner. Requests made with a Run402 test session are marked already. Both return `{ noted }` / `{ marked }`, never throw, and do nothing outside a request.
- `repo` — the project's `default` app repo (a plain, unencrypted git repository the app owns; not a KyGit vault). `read(path)` / `readJson(path)` / `readBytes(path)` (`null` when absent), `list(dir?)`, `commit(files, { message?, author?, parent? })` (a string is text, a `Uint8Array` bytes, `null` deletes, any other value canonical JSON; lands on a newer head unless one of its paths changed, else `409 APP_REPO_CONFLICT` with `details.conflicting_paths`; `{ committed: false }` when nothing changed), `revert(commit)`, `repo.log({ path?, limit?, cursor? })`, `diff(from, to)`, `at(commit)`, `head()`. One request reads one commit and reads its own writes. The author is the signed-in end user (synthetic address, verified `Run402-Actor: <user_id>` trailer), the committer the app. Files are at most 4 MiB (`APP_REPO_FILE_TOO_LARGE`: put media in `assets.put`, commit the reference). Throws `R402AppRepoError`; `APP_REPOS_UNSUPPORTED` on Run402 Core. Guide: [App repos](https://docs.run402.com/build/app-repos/).
- `repo.createToken({ access, ttlSeconds? })` / `revokeToken(tokenId)` — a credential for that one repo, `read` or `write`, for 60 to 86400 seconds (the gateway refuses another `access` or `ttlSeconds`: `R402AppRepoError`, `VALIDATION_FAILED` with `details.field`): the git password and a Bearer on its read and commit routes, and no credential anywhere else. `token` is shown only in the answer; `repos.open(name)` handles have them too.
- `repos` — the project's other app repos: `repos.open(name)` (a handle like `repo`; no call), `repos.create(name, { from? })`, `repos.list()`, `repos.delete(name, { confirm: name })`. A name that does not exist is `APP_REPO_NOT_FOUND` with a `create_app_repo` next action; nothing creates a repo implicitly. Not the CLI's `run402 repos` (vaults).
- `snapshots.*` (`@run402/functions` 4.5+) — the function's OWN project's restore points, authorized by its service key (no project id or credential argument). `snapshots.create({ label?, metadata? })`, `snapshots.list({ limit?, after?, kind? })`, `snapshots.get(id)`, `snapshots.delete(id)` (manual snapshots only), `snapshots.restorePlan(id, { release? })`, `snapshots.restore(id, confirm, { release? })`, `snapshots.getRestore(snapshotId, restoreId)`. Labels and metadata live outside the project's database, so `list()` stays a complete ledger after a restore. `restore` always returns the `202` handle (`restore_id`, `status: "running"`) instead of waiting, because a restore can outlast a function's timeout; poll `getRestore`. It restores app data only: restoring auth identities (`include:["auth"]`) and deleting platform snapshots stay with org admins (`403 SNAPSHOT_AUTH_RESTORE_REQUIRES_PRINCIPAL`, `403 SNAPSHOT_KIND_NOT_DELETABLE_BY_SERVICE_KEY`). `release: "snapshot"` re-activates the capture-time release with the data and re-deploys differing functions to their capture-time code (the plan lists them in `release.functions_to_redeploy`). Errors are `R402SnapshotsError` with the gateway `code`, `details` and `next_actions` (a bad `label`, `metadata` or `release` is the gateway's `VALIDATION_FAILED` with `details.field`); a host without snapshots (Run402 Core) throws `SNAPSHOTS_UNSUPPORTED`. A restore is destructive: decide in your app who may call it, and never put secrets in metadata.
- `getRun402Context(req)` — reads `x-run402-*` context headers across `Request`/`Headers`/plain objects. Returns `{ requestId, projectId, releaseId, host, locale, defaultLocale }` (`string|null`), same as `Astro.locals.run402`; never throws.
- `Run402ApiError` — the gateway's refusal of a helper call with no namespace class of its own (`assets.*`, `ai.*`, `cache.invalidate*`, mailbox discovery, `auth` account calls): `status`, `code`, `details` (`field` and its rule on a 400), `next_actions`, `body`; `message` keeps the call's name and status (`Asset put failed (400): …`). The helper sends values as given and checks no gateway rule itself (TTL ranges, enums, metadata rules, counts, a prefix's leading `/`); it refuses before a request only a missing or wrongly typed argument, its own runtime state, or a value JSON cannot carry. The namespace classes (`R402DbError`, `Run402UploadError`, `R402SnapshotsError`, `R402AppRepoError`, `Run402PushError`, …) carry the same `details` and `next_actions`.

TypeScript types: `npm install @run402/functions@^4` to get full autocomplete for the `auth.*` namespace, `db(req?)`, `adminDb()`, `getRun402Context()`, `getRoutedPaymentContext()`, `email.send()`, `ai.translate()`, `ai.generateImage()`, `assets.put()`, `assets.list()`, `assets.delete()`, `assets.sign()`, `assets.signMany()`, `assets.fromRef()`, `push.send()`, and `repo.*` / `repos.*`. Works in any Node.js/TypeScript project (Astro, Next.js, plain TS). For static site generation, use `adminDb().from()` at build time with `RUN402_SERVICE_KEY` + `RUN402_PROJECT_ID` in your `.env`.

#### db(req).from(table) — caller-context, RLS applies

PostgREST-style queries scoped to the caller's JWT role. Returns a plain array of row objects. Unauthenticated callers resolve to `role=anon` and see only what anon policies allow.

Reads:
- `.select(cols?)` — columns to return (default `"*"`)
- `.eq(col, val)`, `.neq()`, `.gt()`, `.lt()`, `.gte()`, `.lte()` — filters
- `.like(col, pattern)`, `.ilike(col, pattern)` — pattern match
- `.in(col, [values])` — IN clause
- `.order(col, { ascending? })` — sort (default ascending)
- `.limit(n)`, `.offset(n)` — pagination

```
export default async (req: Request) => {
  // Runs with the caller's JWT — RLS decides what they see.
  const myItems = await db(req).from('items').select('title, done').limit(10);
  return new Response(JSON.stringify(myItems), { headers: { 'content-type': 'application/json' } });
};
```

Writes (also return an array of affected rows):
- `.insert(obj | obj[])` — insert one or many rows
- `.update(obj)` — update matched rows (combine with `.eq()`)
- `.delete()` — delete matched rows (combine with `.eq()`)

```
// All three run as the caller — RLS policies decide if the write is allowed.
const created = await db(req).from('items').insert({ title: 'New', done: false });
await db(req).from('items').update({ done: true }).eq('id', 1);
await db(req).from('items').delete().eq('id', 1);
```

Column narrowing works with writes: `.insert({...}).select('id, title')` returns only those columns.

#### adminDb().from(table) — BYPASSRLS, opt-in

Identical fluent surface to `db(req).from(...)` but uses the service_key. Returns all rows regardless of RLS. Use for server-side work where the function itself is the principal.

```
// Audit log — must capture every event regardless of who called the function.
await adminDb().from('audit_log').insert({ event: 'payment_succeeded', user_id: userId });

// Cron cleanup — no caller context.
await adminDb().from('sessions').delete().lt('expires_at', new Date().toISOString());
```

#### db(req).sql(query, params?) — SQL as the caller

Runs one statement as the request's end user, under the same row-level security `db(req).from()` gets: joins and aggregates a REST query cannot express, without the service key. It posts the project's service key with `as_actor: true` and the request's forwarded actor token (`x-run402-actor-token`) to `POST /projects/v1/:project_id/sql`; the gateway verifies the token and runs the statement as that user (role `authenticated`), or as `anon` when the request carries no actor (an anonymous visitor, a scheduled function), never silently as the service key.

```
const { rows, actor, role } = await db().sql(
  "SELECT t.*, count(r.id)::int AS replies FROM threads t LEFT JOIN replies r ON r.thread_id = t.id GROUP BY t.id",
);
// actor: { user_id: "…" }, role: "authenticated" — or actor: null, role: "anon" with no signed-in visitor
```

Same `AdminSqlResult` envelope as `adminDb().sql()` plus `actor: { user_id } | null` and `role: "authenticated" | "anon"`; same errors (`R402_DB_SQL_ERROR`, `R402_DB_SQL_RESULT_SHAPE`), so a call moves off `adminDb().sql()` by changing one identifier. Reads return only the rows the user's policies allow; a write a policy refuses throws `R402DbError` with `status: 403` and `remote_code: "REST_PERMISSION_DENIED"`. With the `group` option, `sql()` sends it as the body's `group`. Needs `RUN402_SERVICE_KEY` in the environment (the gateway injects it); without it the call throws before any request. `run402 dev --as <user>` runs it as that test user.

#### adminDb().sql(query, params?) — raw SQL, always BYPASSRLS

For a statement on behalf of the request's visitor, use `db(req).sql()` above; this one runs as the service role and sees every row.

Returns `{ status, schema, rows, row_count, fields, statements, warnings }` (typed as `AdminSqlResult` in `@run402/functions` 3.10+; `statements` lists each statement's command and count, `warnings` the gateway's result-preserving warnings). Field names are snake_case — the wire contract, NOT camelCase (`rowCount` was a docs error; it never existed at runtime).
- SELECT: `rows` = matching rows, `row_count` = row count
- INSERT/UPDATE/DELETE: `rows` = `[]`, `row_count` = affected rows
- INSERT/UPDATE/DELETE with `RETURNING`: `rows` = the returned rows
- `fields` = column metadata: `[{ name, type }]` (Postgres type names, e.g. `int4`, `timestamptz`)
- Parameterized: `adminDb().sql('SELECT * FROM t WHERE id = $1', [42])`
- During a deploy or a snapshot: nothing pauses the database. A deploy that runs a migration takes a snapshot first, and the snapshot reads the database as it was at one instant while `adminDb().sql()`, `db().sql()` and `/rest/v1` keep reading and writing as usual. A busy database (`503 PROJECT_DATABASE_BUSY`, no connection in time) is waited out before it is thrown as an `R402DbError` with `attempts` and `waited_ms`. The whole call, attempts and waits together, stays within 8 seconds: each attempt sends `Run402-Connection-Wait-Ms` with what is left of the budget, so the gateway answers in time and the wait never carries a prototype function past its 10-second timeout. Do not wrap it in a retry loop of your own.

```
const result = await adminDb().sql('SELECT * FROM users WHERE active = true');
// { status: "ok", schema: "p0001", rows: [{ id: 1, name: "Alice" }], row_count: 1,
//   fields: [{ name: "id", type: "int4" }, { name: "name", type: "text" }] }
const rows = result.rows;
```

`db` is a request-scoped function. Use `db(req).from(...)` / `db(req).sql(...)` for caller-context RLS or `adminDb().from(...)` / `adminDb().sql(...)` for service-key work.

#### Calling functions from the browser

Functions are accessible via HTTP at `https://api.run402.com/functions/v1/<name>`. This direct invoke path remains API-key protected even when apply-v1 web routes expose browser paths to the same function. Use the project's `anon_key` as the `apikey` header. For authenticated calls, also pass the user's `access_token`:

```javascript
const res = await fetch('https://api.run402.com/functions/v1/my-function', {
  method: 'POST',
  headers: {
    apikey: ANON_KEY,
    Authorization: 'Bearer ' + session.access_token,  // optional, for authenticated calls
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({ key: 'value' })
});
```

- `run402 functions deploy <project_id> <name> --file <file> [--deps "<spec,...>"] [--timeout <s>] [--memory <mb>] [--schedule <cron> [--timezone <iana>]]` — `--schedule` declares the function's schedule as a schedule trigger (`''` removes it); omitted, the function keeps the triggers it has. Each tick creates a durable function run. For email or app-repo triggers use `run402 deploy --manifest` with `functions.replace.<name>.triggers[]`.
- `run402 functions invoke <name> --project <project_id> [--body '<json>' | --body-file <path>] [--method <GET|POST|...>] [--idempotency-key <key>] [--wait] [--timeout-ms <ms>] [--poll-interval-ms <ms>] [--raw]` — inline and file bodies must contain valid JSON; invalid, empty, or shell-corrupted input fails locally before the function runs. Prefer `--body-file` for agents and Windows `cmd.exe` so the shell cannot rewrite JSON quotes. The legacy positional form `invoke <project_id> <name>` remains supported. Default output is `{ http_status, body, duration_ms }` (HTTP status surfaced as `http_status` to avoid colliding with the reserved top-level `status` sentinel on stderr). Paid functions require a stable `--idempotency-key`; reuse it for the same paid intent. Without `--wait`, an in-progress paid call returns `http_status: 202` with `run_id`/`operation_id` and `next_actions[]`. With `--wait`, the CLI polls that run and replays the same key for the retained result. `--raw` skips the envelope: string body → text + newline, JSON body → pretty-printed JSON.
- `run402 functions logs [<name>] [--project <project_id>] [--tail <n>] [--since <iso-timestamp>] [--until <iso-timestamp>] [--request-id <req_...|fnrun_...|fnatt_...>] [--app|--platform|--all] [--follow]` — `<name>` is optional when `--request-id` is given: the search then covers every function in the project (the output gains `request_id`, `scanned`, `errors?`, and each entry carries its `function`). App output only by default (`--app`); `--platform` shows only the Lambda runtime lines (`INIT_START`, `START`/`END`/`REPORT RequestId`), `--all` both. Every entry carries `origin: "app" | "platform"`; `hidden` counts what the filter dropped and `hint` explains an empty result that hid platform lines. `--tail` defaults to 50, is capped at 1000, and counts the lines the filter keeps (the gateway filters while it reads). `--until` reads an earlier window that newer lines push out of `--tail`; it cannot go with `--follow`. `--follow` still needs `<name>`. Non-follow mode emits a single `{ logs: [...] }` JSON object; `--follow` mode emits **NDJSON** (one log entry per line) so streaming consumers can parse incrementally without a wrapping envelope.
- `run402 functions runs create <project_id> <name> --event-type <type> --idempotency-key <key> [--payload-json <json-object>] [--delay <10m|1h|3d> | --run-at <iso>] [--expires-at <iso> | --expires-after <duration>] [--retry-preset standard] [--max-attempts <n>] [--priority <normal|background>] [--wait]` — creates a durable function request. The idempotency key is required; reuse it when retrying the same logical work item. `--priority background` is for work nobody is waiting for (a nightly batch, a routine pass): it starts only while the project has no normal run due, never stops a run under way, and is promised no start time, so give a run that is useless late an expiry.
- `run402 functions runs <list|get|logs|cancel|redrive> ...` — list runs by function, fetch one `fnrun_...`, fetch correlated logs, cancel queued/scheduled work, or redrive a terminal run. `redrive` accepts retry options and `--wait`. All outputs are JSON by default.
- `run402 functions update <project_id> <name> [--schedule <cron> [--timezone <iana>] | --schedule-remove] [--timeout <s>] [--memory <mb>]` — `--schedule` schedules the function without redeploying its code: it applies a schedule trigger `{ type: "schedule", cron, timezone? }` as a `functions.patch.set` entry without source, which keeps the code, settings and other triggers, and prints the stored `schedule_triggers` (the gateway derives an unnamed trigger's id from the cron and timezone). `--schedule-remove` removes the schedule. `--timeout` / `--memory` change config in place. A schedule tick is a durable function run (`X-Run402-Trigger: function_run`), with retries and run history.
- `run402 functions rebuild <project_id> <name>` / `run402 functions rebuild <project_id> --all` — opt-in refresh of a deployed function onto the platform's current runtime/entry-wrapper. Re-bundles from the **stored source** with deps pinned to the recorded exact versions, so the source `code_hash` is unchanged and no new release is created — only the platform wrapper/runtime changes. This is how a gateway-side wrapper fix (e.g. an SSR `auth.*` fix) reaches an already-deployed function: a plain redeploy with unchanged source does **not** pick it up. Single returns `{ name, rebuilt, old_fingerprint, new_fingerprint, runtime_version_before, runtime_version_after, code_hash }`; `--all` returns `{ rebuilt_count, total, results: [...] }` where each result is a rebuild record or `{ name, rebuilt: false, code?, error }`. Functions deployed before dependency locking return `CANNOT_REBUILD_UNLOCKED_DEPS` (HTTP 409 for single, a per-function entry for `--all`) — redeploy them from source instead. Wallet-authed; allowed during billing grace (`past_due` / `frozen` / `dormant`).
- `run402 functions <list|delete> <project_id> [<name>]`

`run402 doctor` surfaces a `runtime_staleness` check (warning) listing any deployed functions on an older platform runtime, with the `run402 functions rebuild --all` remediation. Staleness is read-only — observing it never mutates a function.

For routed browser 500s, copy `X-Run402-Request-Id` or the JSON `request_id` from the response and run `run402 functions logs <project> <function> --request-id req_...`. A request read returns the lines tagged with the id and every line of the Lambda invocation that served it, so a timeout that logged nothing still shows its `START`/`END`/`REPORT ... Status: timeout` under `--platform` or `--all` (with the default `--app`, `hidden.platform` counts them). `--since` is validated locally and should be supplied for incidents older than the default recent lookup window; a request with an error fingerprint sample is read in that sample's own window.
For durable runs, pass the run id or attempt id as the same filter: `--request-id fnrun_...` or `--request-id fnatt_...`.
`--tail` must be a positive safe integer no larger than 1000, and `--request-id` must match `req_...`, `fnrun_...`, or `fnatt_...`.

#### --deps semantics, runtime_version, deps_resolved

`--deps` is a comma-separated list of npm specs that the gateway installs and bundles into the function zip alongside the user code:
- Bare names (`lodash`) resolve to the latest published version at deploy time.
- Pinned (`lodash@4.17.21`) and range (`date-fns@^3.6.0`) specs are honored verbatim.
- Entries are trimmed; empty entries e.g. `--deps "lodash,,date-fns"` are rejected locally.
- `@run402/functions` (auto-bundled) and the legacy `run402-functions` name are rejected.
- Limits: max 30 entries, max 200 chars per spec.
- Native binary modules (sharp, canvas, native bcrypt, etc.) are rejected.

`run402 functions deploy` routes through the unified apply engine and reads the function record back after the deploy, so its **result** carries the same `runtime_version` and `deps_resolved` as `run402 functions list` (a value the record does not carry is `null`). Function-list JSON carries the recorded, current, and guaranteed-minimum injected-runtime versions so agents can decide whether a deployed function has the helper surface they need:
- `runtime_version` — the bundled `@run402/functions` version (e.g. `"1.48.0"`). Surface this as "Functions runtime version" — never bare "runtime", which already names the Node runtime (e.g. `node22`). `null` for legacy functions.
- `runtime_current_version` — the version the gateway injects into new releases; nullable only when the gateway cannot resolve its installed package version.
- `runtime_minimum_version` — the minimum injected helper version guaranteed by the platform. The current `3.7.0` floor includes `getRoutedPaymentContext()` for priced routes.
- `runtime_stale` — whether the deployed bundle predates the current gateway wrapper/runtime. Use `run402 functions rebuild <project_id> <name>` (or `--all`) to refresh it; a plain unchanged-source redeploy does not.
- `deps_resolved` — map of each `--deps` name to the -installed concrete version (e.g. `{"date-fns": "3.7.0"}` for a `^3.6.0` spec). Direct deps only; this is not a lockfile. `{}` for an empty `--deps`; `null` for legacy functions.

The deploy result still includes an optional top-level `warnings: string[]` (sibling to the function record, not inside it) for non-fatal deploy notes e.g. bundle-size advisories. Omitted or `[]` when there are no warnings.

#### Function authoring limits by tier

| | Prototype | Hobby | Team |
|---|---|---|---|
| Max timeout | 10s | 30s | 60s |
| Max timeout, run function (`class: "run"`) | 10s | 30s | 300s |
| Max memory | 128 MB | 256 MB | 512 MB |
| Max memory, SSR function (`class: "ssr"`) | 128 MB | 256 MB | 1,769 MB |
| Max memory, run function (`class: "run"`) | 128 MB | 256 MB | 1,769 MB |
| Max scheduled triggers | 1 | 3 | 10 |
| Min interval | 15 min | 5 min | 1 min |

The plan checks these caps before anything is uploaded and refuses a value above one with `TIER_LIMIT_EXCEEDED` (403): `fix` names the cap that applied and `next_actions` the edit. Scheduled triggers count across the organization's projects, and a deploy that adds none is never refused over the count.

Secrets available as `process.env` (see secrets below).

#### Make a function an MCP tool
Every app is an MCP server at `https://<host>/_run402/mcp`. A tool names one request its function answers, and calling the tool is that request (headers `x-run402-trigger: mcp_tool` and `x-run402-mcp-tool: <name>`), so `requireAuth` / `requireRole`, route prices, your own gate, and logs apply as for a browser. Declare tools beside the handler, as static literals. One tool, named after the function and bound to its one exact `POST` route:
```ts
import type { ToolDeclaration } from "@run402/functions";
export const tool = {
  description: "Cancel one of the caller's bookings.",
  input: { type: "object", properties: { booking_id: { type: "string" } }, required: ["booking_id"] },
} satisfies ToolDeclaration;
export default async (req: Request) => { /* req.json() is the tool arguments */ };
```
Several tools in one function, the key as the tool's name (a function can answer many without a function or a route per tool):
```ts
export const tools = {
  list_events: { method: "GET", path: "/api/events", description: "List upcoming events.",
    input: { type: "object", properties: { limit: { type: "integer" } } } },
  get_event: { method: "GET", path: "/api/events/{event_id}", description: "Read one event.",
    input: { type: "object", properties: { event_id: { type: "string" } }, required: ["event_id"] } },
  create_event: { description: "Create an event.",
    input: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
};
export default async (req: Request) => { /* req.headers.get("x-run402-mcp-tool") says which tool */ };
```
- `tool` (one declaration) or `tools` (an object whose keys are tool names), never both; a `name` field under `tools` is refused. A single `tool` may state `name`.
- `description` (1 to 1024 characters) and `input` (a JSON Schema whose root `type` is `"object"`) are required; `title` and `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) are optional.
- `method` is `GET`, `POST`, `PATCH`, `PUT` or `DELETE` (default `POST`). `path` may hold `{param}` segments, each a required `string` or `integer` property of `input`; omitted, the tool is bound to the function's one exact `POST` route. The request must reach the function through one of its routes (exact or prefix) for that method.
- Path parameters fill the path. On `GET` and `DELETE` the other arguments are the query string; on `POST`, `PATCH` and `PUT` they are the JSON body. A tool with no `path` sends all its arguments as the body.
- A `GET` tool is listed read-only (`readOnlyHint: true`), which an assistant's "allow read actions" setting acts on; set `annotations: { readOnlyHint: false }` on a `GET` that leaves a mark.
- A static literal: object, array, string, number, boolean and null literals only. No variable, call, spread, computed key or `${…}` template. `satisfies`, a type annotation and `as const` are fine.

**The release carries the tools, not the source.** `run402 deploy` and `run402 up` read the export by parsing each function's source (never running it) and send it as `functions.<name>.tools` on the release entry, `[]` when the source declares none. The gateway takes a function's tools only from that entry: over raw HTTP you send `functions.<name>.tools` yourself (`[{ name?, method?, path?, description, title?, input, annotations? }]`), and an export in the source means nothing to it. As with `triggers`, a function sent with no `tools` has none, and a function the deploy does not name keeps the ones it has. A manifest that writes `tools` on a function is sent as written and the source is not read. In an Astro app, declare tools in endpoint files instead (`src/pages/api/notes.ts` exporting `GET`/`POST` and `tools`); `astro build` reads them and `run402 deploy --dir dist` puts them on the `ssr` function (see `@run402/astro` "MCP tools").

`run402 deploy --plan` lists what a deploy would do under `diff.tools` (`added`, `removed`, `changed`, by name) before anything is uploaded, and `run402 deploy releases active` shows each function's `tools` with `method` and `path`. A declaration that cannot be carried fails before any request with the file, the line and the field: `MCP_TOOL_NOT_STATIC`, `MCP_TOOL_SCHEMA_INVALID`, `MCP_TOOL_NAME_INVALID`, `MCP_TOOL_NAME_DUPLICATE`, `MCP_TOOL_PATH_UNSUPPORTED`. The gateway checks the binding at the plan and refuses with HTTP 422, `resource` `functions.<function>.tools.<tool>` and an `edit_request` next action: the same codes, plus `MCP_TOOL_ROUTE_MISSING` (no `path` and no exact `POST` route, or nothing answers the request), `MCP_TOOL_ROUTE_AMBIGUOUS` (no `path` and several exact `POST` routes) and `MCP_TOOL_ROUTE_ELSEWHERE` (a static file, a repo target or another function answers it).

Tools behind `requireAuth` / `requireRole` sign the person in through the app's own hosted sign-in and a consent page; the call then runs as them (`auth.user()`, `db(req)`). For any other tool, an anonymous call that your code answers with `401` starts the same sign-in, and with a token a `401` or `403` from your code is the tool's result. After deploy, `urls.mcp` is the connector URL to hand the person. People see and disconnect their connected assistants at `https://<host>/_run402/account/connections` (signed-out visitors go through `site.sign_in_path`), or in your own page with `auth.grants.list()` / `auth.grants.revoke(id)`. To call your own tool from a shell as a test user, with no browser, mint a test session: its bundle carries `mcp: { url, access_token, expires_at }` and `examples.mcp`, a ready-to-run `tools/list` call (`r.auth.createTestSession` in the SDK; needs the project's test mode).

### secrets
Injected as `process.env` in functions. Values are write-only — `list` returns keys and timestamps only, never values or value-derived hashes. Prefer `--file` or `--stdin` for real values so they do not land in shell history. `--file -` and `--file /dev/stdin` read stdin too.

- `run402 secrets set <project_id> <KEY> [<VALUE>] [--file <path>|--stdin]`
- `run402 secrets <list|delete> <project_id> [<KEY>]`

### jobs
Platform-managed jobs. This is not arbitrary Docker execution: submit a gateway-shaped request for a run402-configured `job_type`, then inspect status/logs, cancel one run, or purge all project runs. The SDK supplies the required idempotency header; the CLI does not expose it.

- `run402 jobs submit --file job.json [--project <project_id>]`
- `run402 jobs submit --stdin [--project <project_id>]`
- `run402 jobs get <job_id> [--project <project_id>]`
- `run402 jobs logs <job_id> [--project <project_id>] [--tail <n>] [--since <iso-timestamp>]`
- `run402 jobs cancel <job_id> [--project <project_id>]`
- `run402 jobs purge [--project <project_id>]`
- `run402 jobs artifacts get <job_id> --file <name> --output <path> [--project <project_id>]`

Submit request shape:

```json
{
  "job_type": "example.managed_job.v1",
  "input": { "input_json": {} },
  "max_cost_usd_micros": 50000
}
```

Artifacts: when a job completes, `jobs get` returns an `artifacts` map keyed by
filename. Each value is an object — `{ "url", "content_type", "sha256",
"size_bytes" }` — not a bare ref string. `sha256`/`size_bytes` may be absent on older
jobs; the `url` still serves. Download the bytes
with `run402 jobs artifacts get <job_id> --file <name> --output <path>` (auth is the
project service key, same as the rest of the jobs API). Discover recorded
filenames from the `artifacts` map; a 404 means the job has not completed or
the filename was not recorded for that run.

Due durable runs wait automatically while project concurrency slots are occupied. Waiting does not consume an execution attempt or retry budget. Keep the original run ID and inspect its status; do not cancel and recreate work merely because capacity is busy. Lifecycle and exhausted-quota blocks still require recovery.

**Long background work: a run function.** A function declared `class: "run"` in the release spec (`functions.replace.<name>.class`) is reached only through function runs: `functions runs create`, its schedule, email and app-repo triggers. In exchange it may set `config.timeoutSeconds` up to its tier's run cap (300 s on team; prototype and hobby keep 10 s and 30 s) and `config.memoryMb` up to its run memory cap (1,769 MB on team, one vCPU; prototype and hobby keep 128 MB and 256 MB). With no memory declared it gets the ordinary cap (512 MB on team, 0.29 of a vCPU), so ask for 1,769 MB when the run computes rather than waits. A route to it, `tools` on it, or the class on `bootstrap` / `on-*` is refused at plan time (`INVALID_SPEC`), and a direct call (`/functions/v1/<name>`, `functions invoke`) answers `403 FUNCTION_RUN_ONLY` with a `create_function_run` next action. Long runs never take an ordinary run slot from other projects. The default retry policy retries a timeout, so set `--max-attempts` (or `retry.max_attempts`) to what a five-minute attempt is worth; a run cut off by a gateway restart is retried or failed by that policy while its function finishes on its own, so keep the handler idempotent on its `idempotency_key`.

### push
Push notifications: a deployed function sends with `push.send(...)` (above); a signed-in user signs a phone up from the app's page (`<script src="/_run402/push.js">`, then `Run402Push.subscribe({ accessToken })`), and the app's own phone app registers its device with its native session (`POST /_run402/push/devices`). `status` is the agent-side check; `fcm set` / `fcm remove` manage the Firebase key the phone app's devices are reached with. Auth: the project's service_key, your wallet, a sign-in session, or a grant key with `project.read` (status) or `secrets.write` (fcm). Guide: [Push notifications](https://docs.run402.com/build/push/).

- `run402 push status [--project <project_id>]` — `{ project_id, providers: { fcm: { configured, firebase_project_id, client_email, key_id, set_at, last_error, last_error_at } }, subscriptions: { total, users: [{ user_id, phones: [{ subscription_id, push_service, created_at, last_confirmed_at, last_accepted_at }] }], users_shown, users_total, has_more }, devices: { total, users: [{ user_id, devices: [{ device_id, provider, created_at, last_confirmed_at, last_accepted_at }] }], users_shown, users_total, has_more }, usage: { deliveries_today, limit, resets_at, scope: "organization", org_id }, messages }`. `messages` is the latest 10, each `{ message_id, created_at, status, devices, outcomes: { queued, retrying, accepted, removed, failed } }`; a message's `status` is `no_subscribers | queued | sending | completed`. `--project` defaults to the active project.
- `run402 push status --message <message_id> [--project <project_id>]` — one message: `title`, `body`, `url`, `tag`, `data`, `to` (`{ user_id }` or `null` for everyone), `status`, `devices`, `outcomes`, and `deliveries[]` (`{ kind: "web" | "native", subscription_id (web) or device_id and provider (native), user_id, push_service, status, attempts, last_status, last_error, updated_at }`, `deliveries_shown`, `has_more`). A delivery's `status` is `queued | retrying | accepted | removed | failed`; `removed` means the push service said the phone or device is gone (or the device's session ended) and the platform deleted it. An unknown message id, or another project's, is a 404.
- `run402 push fcm set --service-account <file.json> [--project <project_id>]` — give Run402 the app's Firebase service-account key (the file Firebase downloads). Checked with Google first: `422 VALIDATION_FAILED` with `details.reason: "provider_rejected"` when Google refuses it. Prints `{ provider: "fcm", firebase_project_id, client_email, key_id, set_at, last_error, last_error_at, devices_removed }`, never the key; a key for another Firebase project removes the devices registered under the old one.
- `run402 push fcm remove [--project <project_id>]` — remove the key and every device registered under it: `{ provider: "fcm", status: "removed", devices_removed }`; 404 when none is set.

The daily cap counts deliveries per organization per UTC day: 100 on prototype, 1,000 on hobby, 10,000 on team. A message that does not fit is refused whole: `403 QUOTA_EXCEEDED` with an upgrade next action, or on team, which has no higher tier, `429 RATE_LIMITED` with `Retry-After` until the UTC day resets. Push needs Run402 Cloud (`PUSH_UNSUPPORTED` on Run402 Core).

### app-repos
Plain git repositories a project owns and its app writes: a function commits through `repo` / `repos` (above), people and agents clone and push with git, and a `{ type: "repo", repo, path?, requireAuth?, requireRole? }` route target serves the latest commit with no deploy. A function with the trigger `{ id, type: "app_repo_push", repo }` checks each push before it lands and can refuse it with its own words ([Check a push before it lands](https://docs.run402.com/build/app-repos/#check-a-push-before-it-lands)). Not encrypted and not a KyGit vault (that is `run402 repos`). `<name>` defaults to `default`, the repo every project has without creating it; `--repo <name>` may replace an optional leading `<name>`. Auth: the project's service_key, your wallet, a sign-in session, or a grant key; reads need `project.app_repos.read` (viewer), create/delete/push need `project.app_repos.write` (developer, or a grant with `deploy`). Guide: [App repos](https://docs.run402.com/build/app-repos/).

- `run402 app-repos list [--project <project_id>]` — `{ app_repos: [{ repo_name, head, seq, commit_count, size_bytes, size, clone_url, created_at, updated_at }] }`; `default` is always listed (`head: null` before its first commit). `commit_count` is the number of commits `main` advanced over (its first-parent line, equal to `seq`); a merge's side commits are not counted.
- `run402 app-repos create <name> [--from <name>] [--project <project_id>]` — the new repo. `--from` starts it with another repo's files and history, sharing its objects. A taken name is `409 APP_REPO_EXISTS`.
- `run402 app-repos delete <name> --confirm <name> [--project <project_id>]` — `{ deleted: true, repo_name }`. `default` cannot be deleted (`403 APP_REPO_DEFAULT_UNDELETABLE`).
- `run402 app-repos log [<name>] [--path <path>] [--cursor <cursor>] [--limit <n>] [--project <project_id>]` — `{ commits: [{ commit, parent, seq, author, committer, message, committed_at, paths, paths_total, actor_user_id }], head, has_more, next_cursor }`, newest first; `--path` keeps the commits that changed that path; `--limit` 1–100 (default 50). `actor_user_id` is the end user the gateway verified for an app commit.
- `run402 app-repos cat [<name>] <path> [--at <commit>] [--project <project_id>]` — `{ repo_name, path, commit, oid, content_type, size_bytes, text }`, or `encoding: "base64"` and `base64` in place of `text` for bytes that are not UTF-8. A missing file (or any path of an empty repo) is `APP_REPO_PATH_NOT_FOUND`, exit 1.
- `run402 app-repos ls [<name>] [<dir>] [--path <dir>] [--at <commit>] [--project <project_id>]` — `{ commit, path, entries: [{ name, path, type: "file" | "dir", size, oid }] }`; `commit: null` and no entries for an empty repo.
- `run402 app-repos clone [<name>] [<dir>] [--dir <dir>] [--depth <n>] [--project <project_id>]` — runs `git clone` of `https://api.run402.com/projects/v1/<project_id>/app-repos/<name>.git` (on the configured API base) into `<dir>` (default `./<name>`) and prints `{ project_id, repo_name, dir, clone_url, credential_helper }`, with `depth` when `--depth <n>` was given: the clone then holds only the latest `<n>` commits (`--depth 1` is the files as they are now, without the history), and still commits, pushes and pulls, with `git fetch --unshallow` for the rest; a depth that is not a positive whole number is `BAD_USAGE`. Git gets the credential from `run402 app-repos credential`, a git credential helper scoped to that URL in the clone's config, which answers with `RUN402_GRANT_KEY` when set, else a fresh signature of your wallet (username `siwx`, so pushes are attributed to that wallet), else the project's service key from the local keystore, only when no wallet is configured or the clone was made with `--use-service-key`; no secret lands in the remote URL or `.git/config`. Later `git pull` / `git push` reuse it. `main` is the only branch, pushes must fast-forward (undo is a revert), each file is at most 4 MiB, and Git LFS is refused (`APP_REPO_LFS_UNSUPPORTED`). A push is live on the next read, with no deploy.

The SDK has the same reads plus `r.appRepos.get`, `diff`, `commit` and `revert` (MCP hosts reach them through `run`); `clone` is CLI-only.
