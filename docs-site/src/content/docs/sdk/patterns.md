---
title: "The patterns"
description: "Native SDK reference — patterns."
order: 70
---

## The patterns

### Paste-and-go assets — content-addressed URLs with SRI

`r.assets.put` returns an `AssetRef`:

```ts
const logo = await (await r.project(projectId)).assets.put("logo.png", { bytes });

logo.cdnUrl        // → "https://pr-<public_id>.run402.com/_blob/logo-3a7fc02e.png"
logo.sri           // → "sha256-…" for <script integrity="…">
logo.etag          // → strong "sha256-<hex>" ETag
logo.cacheKind     // → "immutable" | "mutable" | "private"
```

The URL is content-addressed and served through CloudFront. No cache-invalidation choreography needed. The browser refuses execution on byte mismatch via SRI.

`immutable: true` is the default. The SDK always computes and sends the object SHA-256 because upload sessions require it; pass `false` only when you specifically need mutable URL/cache semantics (the returned `cdnUrl` and `sri` are then `null`).

**Binary files are bytes, never strings.** In Node, call `readFile(path)`
without an encoding; in a browser, read `File.arrayBuffer()`. Do not use
`readFile(path, "utf8")`, `Blob.text()`, or another text decoder for PNG,
WASM, fonts, audio, video, archives, or other binary formats and then hash or
re-encode that string. CAS verifies the submitted bytes against their hash; it
cannot reconstruct bytes discarded by an earlier UTF-8 decode. String sources
for known binary keys/MIME types fail locally before network traffic with
`BINARY_CONTENT_REQUIRES_BYTES`.

```ts
import { readFile } from "node:fs/promises";

const logoBytes = await readFile("./logo.png"); // Buffer is a Uint8Array
await (await r.project(projectId)).assets.put("logo.png", { bytes: logoBytes });
```

Raw `/content/v1` clients have the same obligation: compute `sha256` and
`size` from the original byte buffer, then PUT that exact buffer. The declared
`content_type` is metadata, not proof that the pre-hash bytes were decoded
correctly. Prefer `assets.put`, `fileSetFromDir`, `dir`, or `assets.uploadDir`
so the byte-safe path is automatic.

If you suspect cache staleness on a *mutable* URL, the SDK has helpers:

```ts
const blobUrl = "https://pr-….run402.com/_blob/avatar.png";
const diag = await (await r.project(projectId)).assets.diagnoseUrl( blobUrl);
//   diag.expectedSha256 / observedSha256 / cache.* / invalidation.* / hint

const fresh = await (await r.project(projectId)).assets.waitFresh( {
  url: blobUrl,
  sha256: expectedSha,
  timeoutMs: 60_000,
});
//   `fresh.fresh === false` on timeout — handle by switching to immutable
```

Don't call `waitFresh` on immutable URLs — they're correct from upload time.

### Unified apply — `r.project(id).apply`

The canonical primitive for any deploy (database + migrations + manifest + value-free secret declarations + functions + site + subdomain). Three layers:

```ts
// One-shot — most agents use this. Awaits to a terminal state.
const result = await (await r.project(spec.project_id)).apply(spec);

// Long-running with progress events. Events are a discriminated union on `type`.
const op = await (await r.project(spec.project_id)).apply.start(spec);
for await (const ev of op.events()) {
  console.log(ev.type, ev);
}
const final = await op.result();

// Resume by id (e.g. after an interrupted process or a 5xx).
const resumed = await (await r.project(projectId)).apply.resume(operationId);

// Lower-level steps for CLI debugging:
const pScoped = await r.project(spec.project_id);
const { plan: lowPlan, byteReaders } = await pScoped.apply.plan(spec);
await pScoped.apply.upload(lowPlan, { byteReaders });
if (!lowPlan.plan_id) throw new Error("Preview plans cannot be committed");
const committed = await pScoped.apply.commit(lowPlan.plan_id);

// Gateway-reviewed plan: no bytes uploaded and no release committed, but
// returns a require-able reviewed identity.
const { plan: reviewedPlan } = await pScoped.apply.plan(spec, { mode: "reviewedPlan" });
console.log(reviewedPlan.plan_id);          // plan_...
console.log(reviewedPlan.plan_fingerprint); // pfp_...

await pScoped.apply(spec, {
  requiredPlan: {
    planId: reviewedPlan.plan_id ?? "",
    planFingerprint: reviewedPlan.plan_fingerprint ?? undefined,
  },
});

// Legacy low-level debug preview remains available but is not require-able.
const { plan: debugPreview } = await pScoped.apply.plan(spec, { dryRun: true });
console.log(debugPreview.plan_id);       // null
console.log(debugPreview.operation_id);  // null
```

Release observability reads live on the scoped `deploy` namespace:

```ts
const p = await r.project(projectId);
const release = await p.apply.getRelease("rel_...", { siteLimit: 5000 });
const active = await p.apply.getActiveRelease();
const diff = await p.apply.diff({ from: "empty", to: "active", limit: 1000 });
```

`getRelease` / `getActiveRelease` return `ReleaseInventory` (`kind: "release_inventory"`, `state_kind: "current_live" | "effective" | "desired_manifest"`, site paths, `static_public_paths`, functions (each with the `tools` the app serves at `/_run402/mcp`: `{ name, title?, description, input, annotations?, method, path }[]`, present when it has any; the single-tool field is gone), secret keys, subdomains, materialized routes, applied migrations, `release_generation`, `static_manifest_sha256`, nullable `static_manifest_metadata`, `embedding` (the release's framing opt-in as catalog keys, or `null`; absent on an older gateway), `sign_in_path` (the app's own sign-in page for MCP authorization, or `null` for the hosted page; absent on an older gateway), `noindex` (`true` when every response of the host carries `X-Robots-Tag: noindex, nofollow, nosnippet`; absent on an older gateway), and inventory warnings when returned). `site.paths` is the release static asset inventory; `static_public_paths[]` is the browser reachability inventory with `public_path`, `asset_path`, `reachability_authority`, `direct`, `cache_class`, `content_type`, and optional route metadata. `reachability_authority` explains whether reachability came from implicit file-path mode, explicit `site.public_paths`, or a route-only static alias. `static_manifest_metadata: null` means unavailable, not zero; when present it includes `file_count`, `total_bytes`, `cache_classes`, `cache_class_sources`, and `spa_fallback`. `diff` returns `ReleaseToReleaseDiff` (`kind: "release_diff"`) with `migrations.applied_between_releases`; secret and subdomain diffs have only `added` / `removed`, never `changed`; route diffs expose `routes.added` / `removed` / `changed`; `tools` lists the app's tool names under `added` / `removed` / `changed` (a plan's `diff.tools` has the same shape, and a changed function names `tools` in `fields_changed`); `static_assets` exposes unchanged/changed/added/removed files, `newly_uploaded_cas_bytes`, `reused_cas_bytes`, `deployment_copy_bytes_eliminated`, `legacy_immutable_warnings`, `previous_immutable_failures`, and `cas_authorization_failures`.

#### `ReleaseSpec` shape

The full type is exported as `ReleaseSpec` from `@run402/sdk` and `@run402/sdk/node`. Sketch:

```
{
  $schema?: "https://run402.com/schemas/release-spec.v1.json", // editor metadata; stripped before planning
  project_id: "prj_…",                     // the one spelling: manifest, typed spec, and wire
  base?: { release: "current" | "empty" } | { release_id: "rel_…" },
  database?: {
    migrations?: MigrationSpec[],          // each has exactly one of id or name, plus sql? | sql_ref?, checksum?, transaction?
    expose?: ExposeManifest,               // dark-by-default authorization manifest
    zero_downtime?: boolean,
  },
  secrets?: SecretsSpec,                   // { require?: string[], delete?: string[] }
  functions?: FunctionsSpec,               // { replace? } | { patch?: { set?, delete? } }
  site?: SiteSpec,                         // replace/patch, public_paths, embedding: { frame_ancestors: EmbeddingKey[] } | null, sign_in_path: string | null, noindex: boolean | null
  subdomains?: SubdomainsSpec,             // { set? } | { add? } | { remove? }
  routes?: ReleaseRoutesSpec,              // null or { replace: RouteSpec[] }
  checks?: SmokeCheck[],
}
```

- Replace vs patch semantics per resource. `site.replace` = "this is the whole site" (files absent are removed). `site.patch.put` / `patch.delete` = surgical updates. `site.public_paths` is the browser reachability table and is separate from release asset paths: `{ mode: "explicit", replace: { "/events": { asset: "events.html", cache_class: "html" } } }` serves public `/events` from release asset `events.html`; in explicit mode `/events.html` is not public unless separately declared. `{ mode: "implicit" }` restores filename-derived public reachability and can widen access. Public-path-only site specs are deployable. Known static `cache_class` inputs are `html`, `immutable_versioned`, and `revalidating_asset`; preserve unknown strings returned by observability APIs. `functions` has the same replace/patch split. Secrets are declaration-only: use `r.project(id).secrets.set(key, { value })` for values, then `secrets.require[]` to assert keys exist and `secrets.delete[]` to remove keys at activation. `subdomains` supports exactly one mode per spec: `set` replaces the release's managed subdomain list, `add` appends without removing existing entries, and `remove` deletes named entries. Today `subdomains.set` accepts at most one subdomain per project; multi-subdomain `set` is rejected locally with `SUBDOMAIN_MULTI_NOT_SUPPORTED`. Top-level absence = leave untouched.
- FunctionSpec. `functions.replace` is the complete desired function map; `functions.patch.set` updates only listed functions, and `functions.patch.delete` removes listed names. Each function accepts `runtime?: "node22"`, exactly one code source (`source` for a single bundled module, or `files` plus `entrypoint` for multi-file functions), optional `config.timeoutSeconds`, optional `config.memoryMb`, optional `triggers[]`, optional `tools[]` (the function's MCP tools; see "MCP tools" below), and the auth-gate fields `requireAuth` and `requireRole`. A schedule is a schedule trigger, and `{ type: "schedule", cron: "0 9 * * *" }` is a complete one: the gateway derives its `id` from the cron and timezone (`sched_` + 12 hex; name it with `id` to keep its identity across cron edits), defaults `timezone` to `UTC`, and defaults `run` to `{ event_type: "<function_name>.schedule", payload: {} }` (`run` may also carry `retry` and `expires_after_seconds`); the plan's `schedule_triggers` shows every default. Each scheduled tick creates a durable function run. A `functions.patch.set` entry without `source` keeps the deployed function and replaces only the fields it names, which is how `r.functions.schedule(projectId, name, cron, { timezone?, id? })` and `r.functions.unschedule(projectId, name, { id? })` change a schedule without code. Email and app-repo triggers need an `id`. Email triggers use `{ id, type: "email", mailbox, events, run }`, where `mailbox` is a mailbox slug/id and `events` is any of `reply_received`, `delivery`, `bounced`, `complained`, `mailbox_suspended`, `sender_suspended`; each matching email event creates a durable function run with the canonical event payload under `payload.event`. A `mailbox_suspended` trigger fires when the mailbox is abuse-suspended (payload event carries `suspended_reason`, `suspended_at`, `evidence`, `recovery_actions`) and executes independently of the suspended mailbox's send capability — the app observes its own outage without polling or a public webhook URL. A `sender_suspended` trigger fires when one sending address of a catch-all mailbox is suspended (payload event carries `address`, `suspended_reason`, `suspended_at`, `evidence`, `recovery_actions`). A `reply_received` payload carries `delivered_to`. In typed deploy configs, prefer `scheduleTrigger(...)` and `emailTrigger(...)`. `FunctionSpec` also accepts `deps?: string[]` (npm specs) under capability `apply-v1-function-deps`; the gateway installs and bundles them. `r.functions.deploy(..., { deps })` builds a one-function `functions.patch.set` and rides this same unified-apply path.
- MCP tools (`FunctionSpec.tools`). Every app is an MCP server at `https://<host>/_run402/mcp`, and a function's tools ride its release entry: `tools?: FunctionToolSpec[]`, each `{ name?, title?, description, input, annotations?, method?, path? }`. A tool names one request its function answers (`method`, default `POST`, and `path`, which may hold `{param}` segments; with no `path`, the function's one exact `POST` route), and calling the tool is that request: path parameters fill the path, the other arguments are the query string on `GET` / `DELETE` and the JSON body on `POST` / `PATCH` / `PUT`. A `GET` tool is listed read-only unless `annotations.readOnlyHint` is `false`. The release entry is the only carrier, exactly like `triggers`: the gateway never reads function source for tools, an entry sent with no `tools` has none, and a function the spec does not name keeps the ones it has.
  - **You normally never write the field.** A function file declares its tools beside the handler, as static literals: `export const tool = { description, input }` (one tool, named after the function unless it states `name`) or `export const tools = { list_events: { … }, create_event: { … } }` (several, the key as the name; never both exports). `@run402/sdk/node` reads that export from the entry source of every function a deploy reads (`apply`, `r.up`, `r.functions.deploy` and a spec from the manifest adapter all pass through it), by parsing and never by running it, and sends `tools`: one entry as written for `tool`, one per key for `tools`, `[]` when the source declares none. A stated `tools`, even `[]`, is sent as written and the source is not read for it; `@run402/astro` relies on that to carry the tools of a project's endpoint files on the `ssr` function. A `patch.set` entry with no `source` sends no `tools` and keeps the function's tools (a schedule or config edit). A source the SDK does not read (a pre-resolved `ContentRef`, or a `files` entrypoint given as a `ReadableStream`, which can be read only once) gets no `tools` from it, and the function deploys with none unless you state `tools`; the plan's `diff.tools.removed` shows it.
  - **The isomorphic entry carries `tools` as data.** `@run402/sdk` has no parser, so it forwards `tools` when you pass it and reads no source. Over raw HTTP it is the same: send `functions.<name>.tools` yourself; an export in the source means nothing to the gateway.
  - **A declaration read from a source file is refused before any request,** because only the SDK knows its file and line, as `Run402DeployError` with the gateway's code for the same condition, `resource` `functions.<function>.tools[.<tool>]`, `details: { function, tool?, file, line?, field_path }` (`line` only when it is exact) and an `edit_request` next action: `MCP_TOOL_NOT_STATIC` (a variable, call, spread, computed key or `${…}` template; a reassigned or re-exported binding; an unparseable file), `MCP_TOOL_SCHEMA_INVALID` (shape), `MCP_TOOL_NAME_INVALID`, `MCP_TOOL_NAME_DUPLICATE` (two tools of one spec), `MCP_TOOL_PATH_UNSUPPORTED` (a wildcard or rest segment). `tools` passed as data are not checked by the SDK: the gateway raises the same codes at the plan (HTTP 422), plus `MCP_TOOL_ROUTE_MISSING`, `MCP_TOOL_ROUTE_AMBIGUOUS` and `MCP_TOOL_ROUTE_ELSEWHERE` for the binding. The plan's `diff.tools` (`{ added, removed, changed }`, tool names) shows what a deploy would do before anything is uploaded.
  - **The reader is exported.** `extractToolDeclarations(source, { file?, endpoint? })` from `@run402/sdk/node` returns `{ ok: true, tools }` or `{ ok: false, problem: { code, message, file, line?, field_path, tool? } }`. It tries the source as JavaScript, then erases types with Node's `module.stripTypeScriptTypes` (lines stay exact), then transforms syntax that cannot be erased, such as an `enum` (no line is reported); it follows a local binding through an `export { }` clause, so it reads an esbuild bundle, minified or not. With `endpoint: { route, base?, trailingSlash?, prerendered? }` it reads an Astro endpoint file: every tool carries `name`, `method` (the one handler the file exports unless stated) and `path` (the route, `[param]` as `{param}`).

  ```ts
  import { extractToolDeclarations } from "@run402/sdk/node";

  const read = extractToolDeclarations(
    `export const tools = { list_events: { method: "GET", path: "/api/events", description: "List events.", input: { type: "object" } } };`,
    { file: "functions/portal.ts" },
  );
  if (read.ok) console.log(read.tools); // [{ name: "list_events", description: "List events.", input: { type: "object" }, method: "GET", path: "/api/events" }]
  else console.error(read.problem.code, read.problem.file, read.problem.line, read.problem.field_path);
  ```
- Function-level auth gates. Each `FunctionSpec` carries two optional declarative fields enforced by the gateway before invocation:
  - `requireAuth?: boolean` — when `true`, gateway rejects callers without a valid project user JWT with `Run402DeployError`-shaped envelope or `401` at request time. No DB lookup. Independent from `requireRole`.
  - `requireRole?: RequireRoleSpec | null` — gateway resolves the caller's role from the project-schema table and rejects callers whose role is not in `allowed` with `403`. Implies authentication (no JWT → 401). Pass `null` in patch mode to remove an existing gate. `RequireRoleSpec` is `{ table: string; idColumn: string; roleColumn: string; allowed: string[]; cacheTtl?: number }`. All identifiers are unqualified; `cacheTtl` is seconds (default 60, max 600, 0 disables caching for instant-revocation paths).
  When a gate passes, the gateway injects `x-run402-user-id` (always when any gate ran) and `x-run402-user-role` (only when `requireRole` ran) into the request. A gate stated alone (the same source, or a `functions.patch.set` entry without source such as `{ gated: { requireRole: null } }`) is a change: the plan names the function under `functions.changed` with `require_auth` / `require_role` in `fields_changed`, and the commit applies it; a gate left out is kept. `class` and `capabilities` work the same way. In-function code reads them directly from `req.headers.get("x-run402-user-id")` / `req.headers.get("x-run402-user-role")`. The bare `getUserId(req)` / `getRole(req)` exports throw `R402_AUTH_UNKNOWN_EXPORT`. For the canonical cookie-session flow, use the `auth.*` namespace (see below). All `requireRole` blocks in a single release must share the same `(table, idColumn, roleColumn)` triple; mixed-table specs are rejected at plan time with `Run402DeployError.code === "INVALID_SPEC"`. The SDK does not validate gate shape — the gateway is authoritative. Missing table or column at activation throws `Run402DeployError.code === "DEPLOY_INVALID_ROLE_GATE"` (HTTP 422) before flipping the live release.
- Routes. `ReleaseRoutesSpec` is `undefined | null | { replace: RouteSpec[] }`. Omitted and `null` carry forward base routes; `{ replace: [] }` clears dynamic routes; `{ replace: [...] }` replaces the route table. `RouteSpec` is one entry: `{ pattern: string, methods?: RouteHttpMethod[], target: RouteTarget }`. Function targets are `{ type: "function", name: string }`; static route targets are `{ type: "static", file: string }` for exact method-aware static aliases, not ordinary clean URLs, rewrites, or redirects. Prefer `site.public_paths` for clean static URLs e.g. `/events -> events.html`; use static routes for cases like static `GET /login` plus function `POST /login`. Static targets require exact patterns only, methods `["GET"]` or `["GET","HEAD"]`, and a relative deployed asset path with no leading slash, wildcard, directory shorthand, query, or fragment. `methods` omitted means all supported methods for function routes; `methods: []` is invalid. Supported methods are exported as `ROUTE_HTTP_METHODS` and `RouteHttpMethod` (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`). Function target names are materialized release function names.
- Strict validation is SDK-owned. `apply.plan/start/apply` reject unknown raw `ReleaseSpec` fields before normalization can drop them; only top-level `$schema` metadata is tolerated and stripped before the plan request. `project_id`, `subdomain`, `site.replcae`, `functions.replace.api.deps`, `functions.replace.api.config.schedule`, and similar typos are `Run402DeployError.code === "INVALID_SPEC"` before any hash/upload/plan request. Use `loadDeployManifest` / `normalizeDeployManifest` for CLI/MCP JSON that legitimately uses `project_id`, `{ path }`, base64 file entries, or migration `sql_path`.
- No-op specs fail locally. A spec with only `project` / `base`, or empty containers e.g. `site: {}`, `functions.patch.delete: []`, `secrets.require: []`, or `subdomains.set: []`, throws `Run402DeployError.code === "MANIFEST_EMPTY"` before any network call. Delete-only patches with non-empty `delete` arrays still count as deployable, and so does an explicit `site.replace: {}`: it takes the site's static files offline (the plan asks to confirm `ZERO_SITE_FILES_AFTER`, except for a release whose `ssr` function renders every path).
- Tier limits are the gateway's answer. `apply.plan/start/apply` hold no tier cap and read no tier before the plan: `POST /apply/v1/plans` checks `config.timeoutSeconds` (by class), `config.memoryMb` (by class), each schedule trigger's cron interval, the scheduled-trigger count (the organization's other projects' schedule triggers plus the release's; a plan that adds none is never refused over it) and the code size, before anything is uploaded. A refusal throws `Run402DeployError` with `code === "TIER_LIMIT_EXCEEDED"`, `status: 403`, `fix` naming the tier, the cap that applied (`max_function_timeout_sec`, `max_function_memory_mb`, `min_schedule_interval_minutes`, `max_scheduled_functions`, `max_code_bytes`) and the value sent, and `nextActions`: an `edit_request` naming the field, then `renew_tier` below team. Current caps: prototype 10s / 128 MB / 1 scheduled trigger / 15 min, hobby 30s / 256 MB / 3 / 5 min, team 60s / 512 MB / 10 / 1 min; a run function (`class: "run"`) may take 300 s on team and an SSR function (`class: "ssr"`) 1,769 MB (prototype 128 MB, hobby 256 MB). The caps are those of the organization that owns the project.
- Plan warnings are structured. `PlanResponse.warnings` and `DeployResult.warnings` are `WarningEntry[]`; `apply()` emits `plan.warnings` and aborts before upload/commit when a warning requires confirmation unless broad `allowWarnings` is set or every blocking warning code is listed in `allowWarningCodes`. `MISSING_REQUIRED_SECRET` means set the affected keys with `r.secrets.set`, then retry. For `WILDCARD_ROUTE_EXCLUDES_MUTATION_METHODS`, add the mutation methods the function supports or omit methods for an API prefix; when the GET/HEAD final-wildcard function route is intentionally read-only, list the code in `allowWarningCodes` after inspecting all affected entries. `DESTRUCTIVE_SITE_BULK_REMOVAL` lists the counted removals in `affected`, and the SDK adds `details.removed_paths_summary` (heuristic: `pages`, `page_paths`, `content_hashed_build_assets`, `other`, `only_content_hashed_build_assets`, plus `by_top_level_dir` unless the gateway sends `counted_removed_by_dir`) so removals of pages are distinguishable from removed hashed bundles. The gateway already leaves out fingerprinted bundles the build replaces in the same directory (`details.replaced_fingerprinted`).
- A migration's undo is on the result. When a commit runs a new migration, `DeployResult.restore_point` is `{ snapshot_id, restore_url }`, the pre-migration snapshot to restore (`run402 snapshots restore <project_id> <snapshot_id>`); when the commit went on without one, `DeployResult.snapshot_skipped_reason` says why: `explicit_skip_requested`, `capture_size_limit_exceeded` (with an `AUTO_SNAPSHOT_SKIPPED_OVERSIZED` warning in `warnings`), or `migrations_unchanged` (every migration was already applied, so no migration SQL ran). The operation snapshot (`apply.status(operationId)`) repeats both once the snapshot phase has finished, so every path that ends in a ready operation carries them: a ready commit, a deferred or `running` one the SDK polls to ready, and `apply.resume(operationId)`. When the snapshot states the outcome, the SDK takes it over the one carried from the commit.
- Deploy summaries are derived SDK helpers. `summarizeDeployResult(result: DeployResult): DeploySummary` is exported from `@run402/sdk` and `@run402/sdk/node`. It makes no gateway calls and summarizes only current reliable `DeployResult.diff` / `DeployResult.warnings` data: site path counts, CAS new/reused bytes, functions, migrations, routes, secrets, subdomains, and warning counts. Missing buckets are omitted, not zero-filled. It intentionally has no timings, client-side duration estimates, server phase estimates, or function old/new code hash fields.
- Safe release-race retries are automatic. For omitted/current-base specs, `apply()` re-plans and retries `BASE_RELEASE_CONFLICT` only when the gateway marks the error `safe_to_retry: true`. Pinned `base.release_id` and `{ release: "empty" }` stay caller-owned. Transient platform conditions the gateway marks `safe_to_retry: true` (`OPERATION_INTERRUPTED` when a gateway rollout replaced the task running the commit, `IMAGE_ENCODE_TIMEOUT` / `TOO_MANY_ENCODES_QUEUED` under encoder load, `PROJECT_WRITES_PAUSED` while a snapshot or archive export holds the write pause, `PROJECT_DATABASE_BUSY` when the commit gets no database connection in time) are retried the same way for any base, with a longer backoff (2s, 4s, … capped at 15s); nothing was activated, and content is content-addressed, so the re-apply uploads nothing twice. Content plans and operation polls lost to a 502/503/504 or a dropped connection are repeated in place. Static activation/spec failures inside `activation_pending` throw immediately with gateway metadata preserved instead of polling until timeout. Pass `maxRetries: 0` to opt out.
- Plan envelopes are normalized. New gateways return `kind: "plan_response"` with `is_noop`, `summary`, `warnings`, `expected_events`, and resource buckets at top level. The SDK preserves those fields and also folds them into `PlanResponse.diff` for compatibility, including `public_paths` (`mode_old`, `mode_new`, `added`, `removed`, `changed`: which browser URLs serve which asset) and `site_settings` (`effective` and `changed` for `noindex`, `embedding`, `sign_in_path`) when the gateway returns them; a change to either alone is not a noop. `summarizeDeployResult` counts `public_paths` and lists `site_settings_changed`. Dry-run plans return `plan_id: null` and `operation_id: null` and cannot be uploaded or committed.
- Modern plan/diff types are split. Deploy plans may expose `PlanDiffEnvelope` with migration buckets `{ new, noop }`; release-to-release diffs expose `{ applied_between_releases }`. Migration checksum mismatch is a hard deploy error (`Run402DeployError`), not a normal successful diff bucket. Legacy flag-off plan arrays remain represented by `DeployDiff` for compatibility.

`WarningEntry` is a compatibility union. Legacy plan warnings used low/medium/high severity; deploy-observability warnings use info/warn/high severity with heuristic confidence. Shared fields:

```
{
  code: string,
  severity: "low" | "medium" | "high" | "info" | "warn",
  requires_confirmation: boolean,
  message: string,
  affected?: string[],
  details?: Record<string, unknown>,
  confidence?: "low" | "medium" | "high" | "heuristic",
}
```
- All bytes ride through CAS. Plan request bodies never carry inline bytes — only `ContentRef` objects. When the spec exceeds 5 MB JSON, the SDK uploads the manifest itself as a CAS object and references it (`manifest_ref` escape hatch — no body-size cliff).
- Server-authoritative manifest digest. The gateway returns the canonical digest; the SDK does not require byte-for-byte canonicalize agreement.

The Node entry adds `fileSetFromDir(path)` for filesystem byte sources:

```ts
import { run402, fileSetFromDir } from "@run402/sdk/node";

const r = run402();
const p = await r.project(projectId);
const result = await p.apply({
  site: { replace: await fileSetFromDir("./dist") },
  subdomains: { set: ["my-app"] },
});
```

`fileSetFromDir` walks the directory and returns an `FsFileSource`-backed `FileSet`. The deploy normalizer hashes and uploads each file lazily during `apply`, so collection does not load the tree into memory. Skips `.git/`, `node_modules/`, `.DS_Store`, dotenv/npmrc files, and private-key-like filenames by default. Pass `{ includeSensitive: true }` only when those files are intentional deploy artifacts. Symlinks throw.

The Node entry also owns the typed manifest adapter used by CLI/MCP:

```ts
import { loadDeployManifest, normalizeDeployManifest, run402 } from "@run402/sdk/node";

const r = run402();

const loaded = await loadDeployManifest("./run402.deploy.json");
await (await r.project(loaded.spec.project_id)).apply(loaded.spec, { idempotencyKey: loaded.idempotencyKey });

const inMemory = await normalizeDeployManifest({
  project_id: projectId,
  site: { patch: { put: { "index.html": { data: "<h1>hi</h1>" } } } },
});
await (await r.project(inMemory.spec.project_id)).apply(inMemory.spec, { idempotencyKey: inMemory.idempotencyKey });
```

`DeployManifestInput` is the agent-facing JSON shape: `project_id` becomes SDK `project`, `idempotency_key` is returned separately for deploy options, `{ data, encoding: "base64", content_type? }` decodes to bytes, `{ path, content_type? }` becomes a lazy `FsFileSource`, and `database.migrations[].sql_path` / `sql_file` are read as UTF-8 SQL. Each migration declares exactly one of `id` or `name`: use `id` for immutable versioned migrations, and `name` for generated/idempotent SQL whose compiled id should track content changes. Snake manifest fields such as `config.timeout_seconds`, `require_auth`, `require_role.id_column`, and `i18n.default_locale` normalize to the SDK's camelCase `ReleaseSpec`. `loadDeployManifest(path)` resolves relative paths against the manifest file's directory; `normalizeDeployManifest(input, { baseDir? })` defaults relative paths to `process.cwd()`. Manifest normalization is strict too: unknown fields are rejected instead of dropped, so a valid site deploy plus typoed `subdomain` cannot become a partial site-only deploy.

Route manifest example:

```ts
import { run402, type ReleaseSpec, type RouteSpec } from "@run402/sdk/node";

const r = run402();
const routes: RouteSpec[] = [
  { pattern: "/api/*", methods: ["GET", "POST", "OPTIONS"], target: { type: "function", name: "api" } },
  { pattern: "/admin", target: { type: "function", name: "admin" } },
  { pattern: "/admin/*", target: { type: "function", name: "admin" } },
  { pattern: "/login", methods: ["POST"], target: { type: "function", name: "auth" } },
];
const specWithRoutes: ReleaseSpec = {
  project_id: projectId,
  site: { replace: {
    "index.html": "<!doctype html><main id='app'></main>",
    "events.html": "<!doctype html><h1>Events</h1>",
  }, public_paths: { mode: "explicit", replace: { "/events": { asset: "events.html", cache_class: "html" } } } },
  functions: {
    replace: {
      api: { source: "export default async function handler(req) { const url = new URL(req.url); return Response.json({ ok: true, path: url.pathname }); }" },
      admin: { source: "export default async () => new Response('admin')" },
      auth: { source: "export default async () => new Response('login')" },
    },
  },
  routes: { replace: routes },
};
await (await r.project(specWithRoutes.project_id)).apply(specWithRoutes);
```

Route matching and routed HTTP contract:
- Release static asset paths and public browser paths are distinct. In the example, `events.html` is a release asset and `/events` is the public static URL declared by `site.public_paths`. In explicit mode, `/events.html` is not public unless separately declared. `{ mode: "implicit" }` restores filename-derived public reachability and can widen access.
- Exact patterns look like `/admin`; prefix wildcard patterns use a final `/*`, e.g. `/admin/*`.
- `/admin/*` does not match `/admin`, `/admin/`, `/admin.css`, or `/administrator`; deploy both `/admin` and `/admin/*` for a dynamic section root. `/admin` and `/admin/` are trailing-slash equivalents for exact matching.
- Prefer `site.public_paths` for ordinary clean static URLs e.g. `/events -> events.html`. Static route targets are exact, method-aware route-table aliases e.g. `{ pattern: "/events", methods: ["GET", "HEAD"], target: { type: "static", file: "events.html" } }`; `target.file` is a release asset path, not a public path, URL, CAS hash, rewrite, or redirect. In explicit public path mode, a route-only static alias can serve a private asset without making `/events.html` directly reachable.
- Avoid routing ordinary static files, wildcard static targets, leading-slash files, directory shorthand, broad method lists by default, and one-static-route-target-per-page route-table exhaustion.
- Query strings are ignored for matching and preserved in the handler's full public `req.url`.
- Exact routes beat prefix routes, longest prefix wins among prefixes, and method-compatible dynamic routes beat static assets.
- A method-specific `POST /login` route can coexist with static `GET /login` HTML. Unsafe method mismatch returns `405`, not SPA HTML.
- Matched dynamic routes fail closed: function/platform errors are returned and Run402 does not continue to static lookup.
- Routed browser ingress uses Node 22 Fetch Request -> Response. The handler receives `req.method` and full public `req.url` on managed subdomains, hosts, and verified custom domains. The raw `run402.routed_http.v1` envelope is internal; do not write browser route handlers against it. Direct `/functions/v1/:name` remains API-key protected.
- Request/response bodies are capped at 6 MiB. Run402 adds no wildcard CORS, does not store routed dynamic responses in a shared cache, and adds `Cache-Control: private, no-store` plus `x-run402-cache: dynamic-bypass` when the function sets no cache header.
- The function owns application auth, CSRF for cookie-authenticated unsafe methods, CORS/`OPTIONS`, cookies, redirects, and not trusting spoofable forwarding headers.

Recipe — static home page + SPA shell. A SPA site ships `index.html` as the shell serving every unmatched route (match `spa_fallback`), so by default `GET /` serves the shell too. To serve a real static home page at `/` — real bytes under curl and without JavaScript — while keeping the shell for app routes, ship `home.html` at the site root alongside `index.html` and add an exact root static route alias:

```ts
const spaWithStaticHome: ReleaseSpec = {
  project_id: projectId,
  site: { replace: {
    "index.html": "<!doctype html><main id='app'></main><script src='/app.js'></script>",
    "home.html": "<!doctype html><h1>Welcome</h1><a href='/dashboard'>Open the app</a>",
    "app.js": "/* SPA bootstrap */",
  } },
  routes: { replace: [
    { pattern: "/", target: { type: "static", file: "home.html" } },
  ] },
};
await (await r.project(spaWithStaticHome.project_id)).apply(spaWithStaticHome);
```

- Route matching runs before all static resolution — including the implicit `/` -> `index.html` root mapping — and SPA-fallback derivation is independent of the route table. So `GET /` serves `home.html` (match `route_static_alias`), unmatched app routes e.g. `/dashboard` still serve the `index.html` shell (match `spa_fallback`), and named static pages keep serving unchanged (match `static_exact`).
- Root placement of `home.html` keeps its relative asset URLs resolving identically to the direct file and avoids the `STATIC_ALIAS_RELATIVE_ASSET_RISK` warning.
- Expected non-blocking plan lints: `STATIC_ALIAS_SHADOWS_STATIC_PATH` (warn — the alias overrides what `/` would otherwise serve; for this recipe that is accurate and expected, and the commit proceeds) and `STATIC_ALIAS_DUPLICATE_CANONICAL_URL` (info — `/home.html` stays directly reachable in implicit public-path mode; add `<link rel="canonical" href="https://<your-site>/">` to `home.html` if duplicate-content SEO matters).
- Omitting `routes` on later deploys carries the alias forward (informational `ROUTE_TARGET_CARRIED_FORWARD`); a pipeline that sends `routes.replace` must include the alias every time because replace is total.
- Verify with `p.apply.resolve({ url: "https://<your-site>/", method: "GET" })` (below) and confirm `match: "route_static_alias"` with `target_file: "home.html"`.

URL-first public diagnostics:

```ts
import {
  buildDeployResolveSummary,
  normalizeDeployResolveRequest,
  run402,
  type DeployResolveAuthorizationResult,
  type DeployResolveCasObject,
  type DeployResolveResponse,
  type DeployResolveResponseVariant,
} from "@run402/sdk/node";

const r = run402();
const request = normalizeDeployResolveRequest({
  project: projectId,
  url: "https://example.com/events?utm=x#hero",
  method: "GET",
});
const p = await r.project(projectId);
const resolution: DeployResolveResponse = await p.apply.resolve(request);
const summary = buildDeployResolveSummary(resolution, request);
const auth: DeployResolveAuthorizationResult | undefined = resolution.authorization_result ?? undefined;
const cas: DeployResolveCasObject | undefined = resolution.cas_object ?? undefined;
const variant: DeployResolveResponseVariant | undefined = resolution.response_variant ?? undefined;
console.log(summary.would_serve, summary.diagnostic_status, summary.match, request.ignored);
void auth; void cas; void variant;
```

`r.project(id).apply.resolve({ url, method })` also accepts lower-level `{ host, path?, method? }`. URL query strings/fragments are ignored for lookup and surfaced in `request.ignored`. When returned, `asset_path`, `reachability_authority`, and `direct` explain which release asset backs the public URL and whether reachability came from implicit file-path mode, explicit `site.public_paths`, or a route-only static alias. Stable-host diagnostics may also include `authorization_result`, `cas_object` (`sha256`, `exists`, `expected_size`, `actual_size`), hostname-specific `response_variant`, route/static fields e.g. `allow`, `route_pattern`, `target_type`, `target_name`, and `target_file`, plus `edge_propagation` (`status`, `claimed_at`, `kvs_synced_at`, `expected_visible_by`, `hint`). Current known `edge_propagation.status` literals are `settled`, `propagating`, and `sync_pending`; non-settled statuses add `edge_propagating` / `edge_sync_pending` warnings and next steps such as `retry_after_edge_propagation` or `retry_after_edge_sync`. Current known `match` literals are `host_missing`, `manifest_missing`, `active_release_missing`, `unsupported_manifest_version`, `path_error`, `none`, `static_exact`, `static_index`, `spa_fallback`, `spa_fallback_missing`, `route_function`, `route_static_alias`, `route_method_miss`, `deployment_host`, and `deployment_retired` (a `dpl-*.sites.run402.com` host no release names, or a retired one, reported per host with `path_evaluated: false`; otherwise a deployment host's path resolves like any host and adds `deployment_status` `live` / `retained` / `retired`, `origin_available_until`, `routes_active`, and `path_evaluated: true`); preserve unknown future strings. A matched function route reports `authorized: true`, since the host dispatches it, and lists in `route_gates` what stands before its response (`require_auth`, `require_role`, `priced`); the summary names them. Known `authorization_result` values include `authorized`, `not_public`, `not_applicable`, `manifest_missing`, `target_missing`, `active_release_missing`, `unsupported_manifest_version`, `path_error`, `missing_cas_object`, `unfinalized_or_deleting_cas_object`, `size_mismatch`, `unauthorized_cas_object`, and `route_inactive` (a replaced deployment's route, which no longer runs). Known `fallback_state` values include `active_release_missing`, `unsupported_manifest_version`, and `negative_cache_hit`; preserve unknown future strings. `result` is diagnostic body status, not SDK HTTP transport status, so host misses can be successful calls with `would_serve: false`. Do not use resolve as a fetch, cache purge, or cache-policy oracle; branch on structured fields e.g. `cache_class`, `allow`, `cas_object`, and `edge_propagation`, and preserve unknown cache classes.

For post-deploy convergence checks, `DeployResult.edge` carries the gateway's edge block when returned by apply/commit polling. Call `p.apply.edgeCoherence(operationId)` to fetch the canonical report (`coherent`, pointer updates, probed paths, stale-release evidence, and `next_actions`), or `p.apply.waitEdgeCoherent(operationId, { timeoutMs, intervalMs, onPoll })` to poll until coherent or the timeout elapses. A non-coherent report is not a transport error; branch on `report.coherent` / `result.coherent` and inspect `report.paths[]`, `pending_count`, and `pointer_updates`.

Known route warning codes and recovery:

| Code | Meaning | Recovery |
|---|---|---|
| `PUBLIC_ROUTED_FUNCTION` | A route makes the target function public same-origin browser ingress. | Informational (`requires_confirmation: false`): it never blocks `apply` and needs no `allowWarningCodes` entry. Review app auth, CSRF, CORS/`OPTIONS`, and cookies; direct `/functions/v1/:name` remains API-key protected. Only warnings with `requires_confirmation: true` need `allowWarningCodes`. |
| `ROUTE_TARGET_CARRIED_FORWARD` | A carried-forward route still points at a base-release function target. | Inspect active routes with release observability and deploy `routes.replace` if the target should change. |
| `ROUTE_SHADOWS_STATIC_PATH` | A dynamic route shadows one static path. | Inspect warning details and active release routes; confirm only when intentional. |
| `WILDCARD_ROUTE_SHADOWS_STATIC_PATHS` | A prefix route shadows static paths. | Review affected paths, split exact routes if needed, and confirm only when intentional. |
| `WILDCARD_ROUTE_EXCLUDES_MUTATION_METHODS` | A wildcard function route only allows `GET`/`HEAD`. | Add mutation methods e.g. `POST`, omit methods for an API prefix, or, when the GET/HEAD final-wildcard function route is intentionally read-only, acknowledge with `allowWarningCodes: ["WILDCARD_ROUTE_EXCLUDES_MUTATION_METHODS"]`; broad `allowWarnings` is last resort. |
| `ROUTE_TABLE_NEAR_LIMIT` | The route table is near the gateway/project limit. | Consolidate or remove routes before adding more. |
| `ROUTES_NOT_ENABLED` | Routes are not enabled for this project/environment. | Deploy without `routes` or request enablement; direct function invoke is not a browser-route substitute. |
| `STATIC_ALIAS_SHADOWS_STATIC_PATH` / `STATIC_ALIAS_RELATIVE_ASSET_RISK` | Route-only static alias conflicts with a direct public static path or has relative-asset risk. | Inspect active routes, `static_public_paths`, and the backing `asset_path`; prefer `site.public_paths` for ordinary clean URLs and confirm only when intentional. |
| `STATIC_ALIAS_DUPLICATE_CANONICAL_URL` / `STATIC_ALIAS_EXTENSIONLESS_NON_HTML` | Route-only static alias may duplicate another direct public path or expose extensionless non-HTML. | Use one canonical public path per page and reserve exact static route targets for method-aware aliases. |
| `STATIC_ALIAS_TABLE_NEAR_LIMIT` | Static route targets are near route-table limits. | Avoid one-static-route-target-per-page tables; consolidate. |

Runtime route failure codes to branch on: `ROUTE_MANIFEST_LOAD_FAILED` (manifest/propagation), `ROUTED_INVOKE_WORKER_SECRET_MISSING` (custom-domain Worker secret), `ROUTED_INVOKE_AUTH_FAILED` (internal invoke signature), `ROUTED_ROUTE_STALE` (selected route failed release revalidation), `ROUTE_METHOD_NOT_ALLOWED` (method mismatch), and `ROUTED_RESPONSE_TOO_LARGE` (body over 6 MiB).

#### Node deploy convenience

- `r.sites.deployDir(...)` — Node-only thin wrapper that uses `fileSetFromDir(dir)`, hands off to `apply`, and emits unified `DeployEvent` shapes.

### GitHub Actions OIDC — CI credentials + the same deploy primitive

CI/OIDC federation is deliberately credential-driven. Link a GitHub repository or environment once, then keep using `r.project(id).apply(...)`; the deploy namespace detects SDK-marked CI credentials internally. Do not invent an `r.ci.deployApply(...)` path and do not pass a public `ci` deploy flag.

The setup side is `r.ci` plus the Node-only signing helper. Use the SDK builders exactly; the gateway validates the SIWX Statement and Resource URI against golden vectors.

```ts
import {
  CI_GITHUB_ACTIONS_PROVIDER,
  V1_CI_ALLOWED_ACTIONS,
  V1_CI_ALLOWED_EVENTS_DEFAULT,
  run402,
  signCiDelegation,
} from "@run402/sdk/node";

const values = {
  project_id: projectId,
  subject_match: "repo:owner/name:ref:refs/heads/main",
  allowed_actions: V1_CI_ALLOWED_ACTIONS,
  allowed_events: V1_CI_ALLOWED_EVENTS_DEFAULT,
  // Optional: omit or [] for no CI route authority.
  // Use exact paths and/or final wildcard prefixes for route declarations.
  route_scopes: ["/admin", "/api/*"],
  github_repository_id: "123456789",
  expires_at: null,
  nonce: "0123456789abcdef0123456789abcdef",
};

const r = run402({ disablePaidFetch: true });
await r.ci.createBinding({
  ...values,
  provider: CI_GITHUB_ACTIONS_PROVIDER,
  signed_delegation: await signCiDelegation(values),
});
```

Inside GitHub Actions, prefer `githubActionsCredentials({ projectId })`. It:
- Requires `permissions: id-token: write`
- Requests a GitHub OIDC token for `CI_AUDIENCE` (`https://api.run402.com`) unless overridden
- Calls `/ci/v1/token-exchange` without local auth
- Caches the Run402 session token until `expires_in - refreshBeforeSeconds` (default refresh cushion: 60 seconds)
- Marks the credential provider so deploy uses CI Bearer auth and never local `apikey` headers

```ts
import { githubActionsCredentials, run402, type ReleaseSpec } from "@run402/sdk/node";

const r = run402({
  credentials: githubActionsCredentials({ projectId }),
  disablePaidFetch: true,
});

const ciSpec: ReleaseSpec = {
  project_id: projectId,
  base: { release: "current" },
  site: { patch: { put: { "index.html": "<h1>ship</h1>" } } },
};

await (await r.project(ciSpec.project_id)).apply(ciSpec);
```

CI deploy restrictions are part of the client contract: allowed top-level fields are only `project_id`, `database`, `functions`, `site`, absent/current `base`, and `routes` authorized by the binding's `route_scopes`. Omitted or empty `route_scopes` preserves the original no-routes CI posture. `spec.secrets`, `spec.subdomains`, `spec.checks`, unknown future fields, non-current `base`, and oversized specs that would require `manifest_ref` are rejected before any upload or plan call. Non-CI deploy behavior is unchanged. Gateway planning enforces route diffs and returns `CI_ROUTE_SCOPE_DENIED` when a route declaration falls outside the delegated exact paths or final wildcard prefixes.

### Dark-by-default tables + the expose manifest

Tables you create are not readable by anonymous callers via `/rest/v1/*` until your manifest declares them with `expose: true`. The manifest is convergent — applying it twice is a no-op; items removed between applies have their policies, grants, triggers, and views dropped.

Anonymous REST access requires manifest exposure. Authenticated callers have separate table privileges and remain subject to RLS: an enabled table with no applicable SELECT policy returns `200 []`. Omitting a table from the manifest is not a universal server-only boundary for authenticated users. Enable RLS and define the intended policies for private data; never infer privacy solely from an empty query result.


The manifest itself is a JSON object:

```json
{
  "$schema": "https://run402.com/schemas/manifest.v1.json",
  "version": "1",
  "tables": [
    { "name": "items", "expose": true, "policy": "user_owns_rows",
      "owner_column": "user_id", "force_owner_on_insert": true },
    { "name": "audit", "expose": false }
  ],
  "views": [
    { "name": "leaderboard", "base": "items", "select": ["user_id", "score"], "expose": true }
  ],
  "rpcs": [
    { "name": "compute_streak", "signature": "(user_id uuid)", "grant_to": ["authenticated"] }
  ]
}
```

Built-in policies: `user_owns_rows` (rows where `owner_column = auth.uid()`), `group_owns_rows` (rows whose `group_column` is one of the groups the user belongs to, read from `membership: { table, group_column, user_column }`; the membership table is declared in the same manifest either as `user_owns_rows` on its `user_column`, so a member sees only their own memberships, or as `group_owns_rows` on the same `group_column` naming itself, so members of a group see each other; a request's `Run402-Group` header narrows to one group and never widens; `member_writes: false` makes the table read-only for members, so only the service key writes it; `private_column` names a uuid column whose user id makes a row that member's alone within the group), `public_read_authenticated_write` (anyone reads, any auth user writes), `public_read_append_only` (anyone reads and inserts; update/delete denied), `public_read_write_UNRESTRICTED` (fully open; requires `i_understand_this_is_unrestricted: true`), `custom` (provide `custom_sql`).

A `group_owns_rows` table compiles four permissive policies (SELECT, INSERT `WITH CHECK`, UPDATE, DELETE) over one predicate. With a `user_owns_rows` membership table the caller's groups are a subselect read as the caller (it sees only the caller's own membership rows, so no privileged helper is involved):

```sql
"<group_column>" = ANY (ARRAY(SELECT m."<membership.group_column>" FROM "<membership.table>" m WHERE m."<membership.user_column>" = (SELECT auth.uid())))
AND ((SELECT (NULLIF(current_setting('request.headers', true), '')::json->>'run402-group')) IS NULL
     OR "<group_column>"::text = (SELECT (NULLIF(current_setting('request.headers', true), '')::json->>'run402-group')))
```

A membership table may instead be declared `group_owns_rows` on its own `group_column` with `membership` naming itself, so members of a group see each other's memberships (the member list a group app shows on every page). A policy whose subselect read the table it protects would recurse, so the deploy creates a helper beside the table and the table's own policies, and every table naming it, read through it:

```sql
CREATE OR REPLACE FUNCTION "<table>_groups_of"("<user_column>" uuid) RETURNS SETOF <group column type>
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = "<project schema>", pg_temp
AS $body$ SELECT "<group_column>" FROM "<table>" WHERE "<user_column>" = $1 $body$;
REVOKE ALL ON FUNCTION "<table>_groups_of"(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "<table>_groups_of"(uuid) TO anon, authenticated;
-- the predicate's membership half becomes:
"<group_column>" = ANY (ARRAY(SELECT "<table>_groups_of"((SELECT auth.uid()))))
```

Everything in the predicate that depends on the caller alone (the groups, `auth.uid()`, the header) sits in an uncorrelated subselect, so the database evaluates it once per statement, never once per row; `= ANY` over the array admits exactly the rows `IN` would and still uses the index on `group_column`. The helper is owned by the project's own database role, is dropped when the table leaves the manifest or changes policy, and its grants are re-issued on every deploy. A member of a self-owned membership table reads every member of their groups and may insert, update or delete memberships of groups they already belong to (inviting a relative); the first membership of a new group is a service-key write, where a group is created anyway.

A `group_owns_rows` table may instead be read-only for members with `member_writes: false` (boolean, default `true`). The deploy then compiles only the SELECT policy, over the same predicate, with the same index and (on a self-owned membership table) the same helper; with row-level security forced and no permissive write policy, a member's `INSERT` is refused by the database (`42501`, `403 REST_PERMISSION_DENIED` naming `INSERT` and the table) and a member's `UPDATE` or `DELETE` touches no row, while the service key writes as always. This is the shape for a group's constitution: its membership table and the group's own row, which every member reads and only the app, acting for an admin behind `auth.requireRole` on the service key, changes:

```json
{ "name": "members", "expose": true, "policy": "group_owns_rows", "group_column": "circle_id",
  "membership": { "table": "members", "group_column": "circle_id", "user_column": "user_id" },
  "member_writes": false }
```

`member_writes` is refused with any other policy, and `member_writes: false` is refused beside `force_group_on_insert: true` (the trigger fills a group for an insert members may not make; a service-key insert sets the group column explicitly). `run402 projects get-expose <project_id>` reads `member_writes: false` back from a group table holding only the SELECT policy.

A row a member holds alone inside a group (their own conversation in a family's circle) is declared with `private_column`, a `uuid` column of the table: a row whose column holds a user id is that member's alone, and a row whose column is NULL is the group's. Every policy the table compiles adds `AND (<private_column> IS NULL OR <private_column> = (SELECT auth.uid()))`, in USING and WITH CHECK, so another member of the group neither reads, updates nor deletes such a row and cannot insert one private to someone else (`42501`); the service key reads and writes every row, and setting the column to NULL hands the row to the group. A live table's hints for a private row reach only that member and the service role; a change of private owner is a `delete` to the old audience and an `insert` to the new one. The check compares a column of the row already read, so it needs no index.

```json
{ "name": "messages", "expose": true, "policy": "group_owns_rows", "group_column": "circle_id",
  "membership": { "table": "members", "group_column": "circle_id", "user_column": "user_id" },
  "private_column": "private_to", "live": true }
```

`private_column` is refused with any other policy and when it names `group_column` (`private-column-pairing`), and a column the table does not have is `missing-column`. `run402 projects get-expose <project_id>` returns it from the applied manifest; a manifest introspected from the database does not carry it.

A `Run402-Group` the caller is not a member of yields no rows. The two group columns are introspected like `owner_column` (equality when their types agree, a text cast with a warning otherwise) and `group_column` is indexed. Validation refuses a `membership.table` that is declared neither `user_owns_rows` on `membership.user_column` nor `group_owns_rows` on itself (`membership-not-user-owned`, whose `fix` names both declarations), and a `group_owns_rows` membership table naming another table; `force_group_on_insert` with any other policy, and `force_owner_on_insert` with `group_owns_rows`, are errors. The service role bypasses the policy as it bypasses every policy.

For `user_owns_rows`, `force_owner_on_insert: true` creates an idempotent per-table trigger named `<table>_set_owner` backed by `<table>_set_owner_fn`. The generated shape is:

```sql
CREATE OR REPLACE FUNCTION "<table>_set_owner_fn"() RETURNS trigger
LANGUAGE plpgsql AS $body$
BEGIN
  IF NEW."<owner_column>" IS NULL THEN
    NEW."<owner_column>" := auth.uid();
  END IF;
  RETURN NEW;
END;
$body$;

CREATE TRIGGER "<table>_set_owner"
  BEFORE INSERT ON "<table>"
  FOR EACH ROW EXECUTE FUNCTION "<table>_set_owner_fn"();
```

The trigger only fills omitted or explicit `null` owner values; it does not overwrite a non-null owner. Ordinary authenticated inserts still pass through the `WITH CHECK (owner_column = auth.uid())` policy, so an explicit different owner is rejected. `service_key` / service-role writes bypass RLS, but the trigger still runs; if the request has no JWT subject, `auth.uid()` is null, so admin writes should set `owner_column` explicitly when the row needs an owner.

For `group_owns_rows`, `force_group_on_insert: true` creates the sibling trigger `<table>_set_group` backed by `<table>_set_group_fn`:

```sql
CREATE OR REPLACE FUNCTION "<table>_set_group_fn"() RETURNS trigger
LANGUAGE plpgsql AS $body$
DECLARE
  current_group text;
BEGIN
  IF NEW."<group_column>" IS NULL THEN
    current_group := (NULLIF(current_setting('request.headers', true), '')::json->>'run402-group');
    IF current_group IS NULL THEN
      RAISE EXCEPTION 'Run402-Group header required: this insert into % names no group (column %)', TG_TABLE_NAME, '<group_column>'
        USING ERRCODE = 'P0001',
              HINT = 'Send Run402-Group: <group> naming a group you belong to, or set the column explicitly.';
    END IF;
    NEW."<group_column>" := current_group;
  END IF;
  RETURN NEW;
END;
$body$;

CREATE TRIGGER "<table>_set_group"
  BEFORE INSERT ON "<table>"
  FOR EACH ROW EXECUTE FUNCTION "<table>_set_group_fn"();
```

It fills only a NULL group, from the request's `Run402-Group` (the body's `group` on the SQL route); an explicit value is kept and still faces the policy's `WITH CHECK`, so a group the user is not a member of is refused. When the group is NULL and no group is named, the insert raises an error naming the `Run402-Group` header and nothing is written, instead of failing later in `WITH CHECK` or a `NOT NULL` with a message that does not say what to send. A service-role write bypasses the policy but the trigger still runs: a service-key insert with a NULL group and no `Run402-Group` raises the same error, so platform writes set the group column explicitly.

**Preferred path: put the manifest object under `database.expose` in a v2 `ReleaseSpec`.** The gateway validates it against migration SQL and applies it atomically with the rest of the release.

**Non-mutating validation:** `r.projects.validateExpose(manifestOrJsonString, { project?, project_id?, migrationSql? })` validates the auth/expose manifest used by `database.expose` and `r.projects.applyExpose`. With `project` / `project_id`, validation uses the live project schema through a server-authoritative endpoint; without it, validation is projectless. Invalid JSON strings return `{ hasErrors: true, errors, warnings }` instead of throwing. `migrationSql` is reference context only and is not executed as a PostgreSQL dry run. This is not deploy-manifest validation.

**Imperative path:** `r.projects.applyExpose(projectId, manifest)` POSTs the same JSON shape to `/projects/v1/admin/:id/expose`; `r.projects.getExpose(projectId)` reads the currently-applied manifest. Prefer `r.project(id).apply` for production deploys so schema migrations and expose policy land together, but the direct methods are useful for round-tripping an existing manifest.

### In-function helpers — `@run402/functions`

A separate package. Imported _inside_ a deployed serverless function, not by the SDK. Auto-bundled at deploy time (don't list `@run402/functions` in `--deps`). See <https://www.npmjs.com/package/@run402/functions> for full details.

```ts
import { db, adminDb, auth, email, ai, assets, getRoutedPaymentContext } from "@run402/functions";

export default async (req: Request) => {
  const user = await auth.requireUser();

  // No .eq("user_id", user.id) — RLS already binds the visitor's rows via run402.current_user_id();
  // the redundant filter is a deploy-fail (R402_AUTH_REDUNDANT_USER_FILTER).
  const mine = await db().from("items").select("*");
  await adminDb().from("audit").insert({ event: "items_read", user_id: user.id });
  return Response.json(mine);
};
```

- `db(req)` — caller-context. Forwards Authorization header. RLS applies. `db(opts)` with `opts.request` / `opts.group` is the option form: `group` names the request's current group for `group_owns_rows` tables (`Run402-Group` on `from()`, the body's `group` on `sql()`).
- `db().sql(query, params?)` — SQL as the request's end user: posts the service key with `as_actor: true` and the forwarded actor token to `/projects/v1/:project_id/sql`; the gateway runs the statement under row-level security as that user (`role: "authenticated"`), or as `anon` with no actor (a scheduled function), never silently as the service key. Answers the same envelope as `adminDb().sql()` plus `actor: { user_id } | null` and `role`; a write a policy refuses is `R402DbError` with `status: 403`, `remote_code: "REST_PERMISSION_DENIED"`.
- `db().sqlBatch(statements, opts?)` / `adminDb().sqlBatch(statements, opts?)` — 1 to 100 `{ sql, params? }` statements (each exactly one statement) in one request to `/projects/v1/:project_id/sql/batch`: one database connection and one transaction where a `Promise.all` of `sql()` calls takes one of each per statement. Returns `{ status: "ok" | "partial", schema, transaction, results, warnings }`, one `results[i]` per statement (`{ index, status: "ok", command, rows, row_count, fields }` or `{ index, status: "error", code?, message }`). `opts.transaction` is `"all"` (default; a failing statement rolls back the batch and throws `R402DbError` with `remote_code: "SQL_BATCH_STATEMENT_FAILED"` and `err.body.details.index`) or `"each"` (each commits on its own; `status: "partial"` when any failed). `db().sqlBatch()` runs as the request's end user like `db().sql()`. Use it for statements that do not depend on each other; reads that depend on each other are one statement (a join or a CTE); a read several screens share is a SQL function in a migration. The whole batch gets the time one statement gets (300 s on `adminDb()`, 15 s on `db()`), then `SQL_BATCH_TIME_LIMIT`. Another statement count or `transaction` is the gateway's 400, thrown as `R402DbError` with `details.field`.
- `adminDb()` — bypass RLS. Routes to `/projects/v1/:project_id/rest/*` (and `adminDb().sql()` to `/projects/v1/:project_id/sql`). For platform work (audit logs, cron, webhooks), not a visitor's request.
- `adminDb().sql(query, params?)` — raw parameterized SQL, always bypass RLS.
- `auth.user()` / `auth.requireUser()` — read the verified actor from the SSR runtime context. `auth.user()` returns `Actor | null`; `auth.requireUser()` returns `Actor` and throws (303 redirect for HTML / 401 envelope for JSON, decided by the gateway from the `Accept` header). `Actor` has `id`, `projectId`, `sessionId`, `email`, `emailVerified`, `authTime`, `amr`, `amrTimes`, and `is_test: true` only for a test-session user (absent for a real one). Calling either taints the SSR ISR cache (the response now depends on per-request actor state). Do NOT catch the throw from `auth.requireUser()` — the platform decides response shape. Bare `getUser` / `getUserId` / `getRole` / `getSession` / `currentUser` / `getCurrentUser` / `getServerSession` exports throw `R402_AUTH_UNKNOWN_EXPORT` at runtime AND fail `run402 doctor` source scan at deploy.
- For per-user gating in functions OUTSIDE the cookie-session flow (a `requireAuth` / `requireRole` deploy-spec gate, not the SSR auth namespace), read the gateway-injected headers directly: `req.headers.get("x-run402-user-id")` / `req.headers.get("x-run402-user-role")`. The gateway strips inbound `x-run402-*` headers before injection, so the values are trustworthy. Returns `null` when no corresponding gate ran (function has no gate, only `requireAuth` declared without `requireRole`, or local-invoke outside the gateway).
- `getRoutedPaymentContext(req)` (`@run402/functions` 3.7+) — confirmed x402 payment context for priced routed function requests. Returns `{ scheme, paymentId, amountUsdMicros, amountMsat?, payer, network, asset, payTo, transaction, settledAt }` or `null` for unpriced/direct/malformed calls. Use `payment.paymentId` for app-side idempotency. A Lightning payment (`network` `lnbtc:…`, `@run402/functions` 4.10+) carries `amountMsat`, the invoice amount in millisatoshis, and a `null` `payer`.
- `ai.generateImage({ prompt, aspect? })` — project-billed runtime image generation for deployed functions. `aspect` is `"square" | "landscape" | "portrait"`; result is `{ image, content_type, aspect }` with base64 image bytes. Calls `POST /generate-image/v1` with the function's `RUN402_SERVICE_KEY`, so each image debits the allowance of the project's organization ($0.03) and the function holds no wallet and signs no payment; a short allowance is a 403 `ALLOWANCE_INSUFFICIENT`. Gateway rate limits and spend caps are project-owned; public routed functions should add app auth or their own rate limiting before calling it.
- `assets.put(key, source, opts?)` — runtime asset upload through `/apply/v1/service-asset-put`. Uses `RUN402_SERVICE_KEY`, shares the deploy-time CAS/activation substrate, and returns an SDK-compatible `AssetRef`.

The helper makes raw `fetch()` calls to the project's own gateway endpoints using ambient request context (`RUN402_PROJECT_ID` / `RUN402_SERVICE_KEY` baked at deploy time). It does NOT use `@run402/sdk`. It sends values as given and checks no gateway rule itself: a refusal reaches the function as the gateway's own error, `Run402ApiError` (`status`, `code`, `details` with `field` on a 400, `next_actions`, `body`) or a namespace class carrying the same fields (`R402DbError`, `Run402UploadError`, …).
