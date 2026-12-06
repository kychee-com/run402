---
title: "The patterns"
description: "Native MCP reference — patterns."
order: 30
---

## The patterns

Each pattern below is a `deploy` spec or a `run` snippet; `docs({ topic })` has the full SDK section for any method named here.

### Paste-and-go assets — content-addressed URLs with SRI

When a snippet uploads a file with `await r.assets.put(projectId, key, { content })` (or `r.project(id).assets.put(key, …)`), the result is an `AssetRef` with these fields:

| Field | Use it for |
|---|---|
| `cdn_url` | Drop straight into `src=` / `href=` in generated HTML. URL is content-addressed — never needs cache invalidation. |
| `sri` | `sha256-<base64>` for `<script integrity="…">` if you build tags by hand |
| `etag` | Strong `"sha256-<hex>"` ETag |
| `cache_kind` | `immutable` / `mutable` / `private` |

`immutable: true` is the default. Pass `false` only on very large uploads where you don't need a content-hashed URL or SRI.

If you suspect cache staleness, `await r.assets.diagnoseUrl(projectId, url)` returns expected vs observed SHA, cache headers, invalidation status, and an actionable `hint`. For mutable URLs only, `await r.assets.waitFresh(projectId, { … })` polls until the CDN serves the expected SHA. Don't wait on immutable URLs — they're correct from upload time.

### Dark-by-default tables + the expose manifest

**Tables you create are not readable by anonymous callers via `/rest/v1/*` until your manifest declares them with `expose: true`.** This prevents accidental anonymous reads. The manifest is the single source of truth.

Anonymous REST access requires manifest exposure. Authenticated callers have separate table privileges and remain subject to RLS: an enabled table with no applicable SELECT policy returns `200 []`. Omitting a table from the manifest is not a universal server-only boundary for authenticated users. Enable RLS and define the intended policies for private data; never infer privacy solely from an empty query result.


JSON Schema: <https://run402.com/schemas/manifest.v1.json>. Set `$schema` on your manifest object and any editor gives autocomplete.

**Preferred: declare `database.expose` in deploy.** When you call `deploy`, put this manifest object under `database.expose`. The gateway validates it against migration SQL and applies it atomically with the rest of the release.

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

If the manifest references a table the migration doesn't create, the deploy is rejected with HTTP 400 and a structured `errors` array listing every violation.

Non-mutating validation. `await r.projects.validateExpose(manifest, { project, migrationSql })` validates the auth/expose manifest used by `database.expose` and `r.projects.applyExpose` before you apply it. It accepts a manifest object or JSON string. The SQL is used only for reference checks; it is not executed as a PostgreSQL dry run. This is not deploy-manifest validation.

Imperative escape hatch. For ad-hoc changes outside a deploy: `await r.projects.applyExpose(projectId, manifest)`. `await r.projects.getExpose(projectId)` returns the live state, with `source: "applied"` (came from a prior apply) or `"introspected"` (no manifest applied; reconstructed from DB state).

Convergent: applying the same manifest twice is a no-op; items removed between applies have their policies, grants, triggers, and views dropped. Always include everything you want exposed.

#### Built-in policies

| Policy | Allows |
|---|---|
| `user_owns_rows` | Rows where `owner_column = auth.uid()`. With `force_owner_on_insert: true`, a BEFORE INSERT trigger sets it automatically. Default for user-scoped data. |
| `group_owns_rows` | Rows whose `group_column` is one of the groups the user belongs to, read from `membership: { table, group_column, user_column }` (declared in the same manifest as `user_owns_rows` on its `user_column`). A request's `Run402-Group` header narrows to that group and never widens; with `force_group_on_insert: true`, a BEFORE INSERT trigger fills a NULL group from the header and raises when none is named. For families, clubs, classrooms, teams. |
| `public_read_authenticated_write` | Anyone reads. Any authenticated user writes any row. For shared boards / collaborative content. |
| `public_read_append_only` | Anyone reads and inserts; update/delete denied. For guestbooks, waitlists and feedback forms. |
| `public_read_write_UNRESTRICTED` | Anyone can read, insert, update and delete. Requires `i_understand_this_is_unrestricted: true`. |
| `custom` | Escape hatch. Provide `custom_sql` with `CREATE POLICY` statements. |

Views always run with `security_invoker=true` — they inherit the underlying table's RLS. RPCs are not exposed unless listed in `rpcs[]` (a database event trigger revokes PUBLIC EXECUTE on every newly-created function).

### Slick Deploys

For a directory of static files, `await r.sites.deployDir({ project, dir })` in a `run` snippet walks the directory on the host, hashes each file client-side, asks the gateway _which_ bytes it doesn't already have, and only uploads those. Re-deploying an unchanged tree returns immediately with `bytes_uploaded: 0`.

The `deploy` tool's response includes a fenced `json` block of buffered unified `DeployEvent` objects you can `JSON.parse`.

For full-stack deploys (database + migrations + manifest + value-free secret declarations + functions + site + subdomain), use `deploy`; resume an interrupted one with `await r.project(projectId).apply.resume(operationId)`. Set secret values first with `await r.secrets.set(projectId, key, { value })`, then deploy with `secrets.require[]`; never put secret values in a deploy spec. Rehearsal is automatic: a migration-bearing `deploy` / `up` against a project with a live release is rehearsed on a contained branch and committed only on a passing report (the result's `rehearsal` block says `passed`, or `skipped` with a reason such as `no_live_release` on a first deploy or `migrations_unchanged` when every migration is already applied with an identical checksum — a page-only redeploy is not rehearsed); pass `no_rehearse` to `up` to skip it. ADVANCED: `await r.project(projectId).apply.rehearse(planId)` rehearses an already-persisted plan id without committing; it snapshots the source, creates a contained branch, applies migrations and checks there, and returns a report without mutating the source project.

The `deploy` tool also accepts `site.public_paths` for clean static browser URLs and apply-v1 web routes to functions or exact method-aware static aliases. Release static asset paths and public browser paths are distinct: `events.html` can be a private release asset while `/events` is the public static URL.

```json
{
  "project_id": "prj_...",
  "site": { "replace": {
    "index.html": { "data": "<!doctype html><main id='app'></main><script>fetch('/api/hello')</script>" },
    "events.html": { "data": "<!doctype html><h1>Events</h1>" }
  }, "public_paths": {
    "mode": "explicit",
    "replace": {
      "/events": { "asset": "events.html", "cache_class": "html" }
    }
  } },
  "functions": {
    "replace": {
      "api": {
        "runtime": "node22",
        "source": { "data": "export default async function handler(req) { const url = new URL(req.url); return Response.json({ ok: true, path: url.pathname }); }" }
      },
      "login": {
        "runtime": "node22",
        "source": { "data": "export default async function handler(req) { return Response.json({ ok: true }); }" }
      }
    }
  },
  "routes": {
    "replace": [
      { "pattern": "/api/*", "methods": ["GET", "POST", "OPTIONS"], "target": { "type": "function", "name": "api" } },
      { "pattern": "/login", "methods": ["POST"], "target": { "type": "function", "name": "login" } }
    ]
  }
}
```

`site.public_paths.mode: "explicit"` means only the complete `public_paths.replace` table is directly reachable as static URLs. In the example, `/events` serves release asset `events.html`, while `/events.html` is not public unless separately declared. `{ "mode": "implicit" }` restores filename-derived public reachability and can widen access; review gateway warnings before confirming that switch. Public-path-only site specs are meaningful deploy content.

`site.embedding.frame_ancestors` opts the site in to being framed by the named embedders, by platform catalog **key** (never a raw origin): `{ "site": { "embedding": { "frame_ancestors": ["localhost"] } } }` makes every response of the host carry `Content-Security-Policy: frame-ancestors http://localhost:* http://127.0.0.1:*` and no `X-Frame-Options`, so a local product (a Buzz desktop panel, a dev server on any port) can show the app in an iframe. Everything else keeps `frame-ancestors 'none'` + `X-Frame-Options: DENY`. Omit the field on a later deploy to carry the previous declaration forward; send `null` to return to deny. Unknown keys fail `INVALID_SPEC` on `site.embedding.frame_ancestors` naming the valid ones. Release inventories (`r.project(id).apply.getActiveRelease()`) report `embedding` as keys or `null`; the host's `/_run402/config.json` discloses the expanded policy cross-origin.

`site.sign_in_path` names the app's own same-origin sign-in page (e.g. `{ "site": { "sign_in_path": "/join" } }`): when a signed-out user reaches MCP authorization (`/_run402/oauth/authorize`), Run402 sends them there with `returnTo` appended instead of the hosted `/auth/sign-in`. It must start with a single `/`, carry no query or fragment, and stay off `/_run402/` and `/auth/` (`INVALID_SPEC` on `site.sign_in_path` otherwise). Omit it on a later deploy to carry the previous value forward; send `null` to return to the hosted page. Release inventories report `sign_in_path` as the path or `null`.

`site.noindex: true` keeps a host out of search engines (e.g. `{ "site": { "noindex": true } }`): every response of the host carries `X-Robots-Tag: noindex, nofollow, nosnippet`. Omit it on a later deploy to carry the previous value forward; send `false` or `null` to make the host indexable again (the default). Anything but a boolean or `null` is `INVALID_SPEC` on `site.noindex`. Release inventories and `resolve` report `noindex` as `true` or `false`.

Omit `routes` or pass `routes: null` to carry forward base routes. Use `routes: { "replace": [] }` to clear the route table. Route activation is atomic with the release. Function targets use `{ "type": "function", "name": "<materialized function name>" }`. Prefer `site.public_paths` for ordinary clean static URLs e.g. `/events -> events.html`. Static route targets use exact patterns only, methods `["GET"]` or `["GET","HEAD"]`, and `{ "pattern": "/events", "methods": ["GET", "HEAD"], "target": { "type": "static", "file": "events.html" } }` for route-only aliases; `file` is a release static asset path, not a public path, URL, CAS hash, rewrite, or redirect. Direct `/functions/v1/:name` invocation remains API-key protected; routed browser paths are public same-origin ingress, so function code owns application auth, CSRF for cookie-authenticated unsafe methods, CORS/`OPTIONS`, cookies, redirects, and spoofed forwarding-header hygiene.

Matching is exact or final `/*` prefix only. `/admin/*` does not match `/admin`, `/admin/`, `/admin.css`, or `/administrator`; use both `/admin` and `/admin/*` for a dynamic section root. Query strings are ignored for matching and preserved in the handler's full public `req.url`. Exact routes beat prefix routes, longest prefix wins, and method-compatible dynamic routes beat static assets. `POST /login` can route to a function while `GET /login` serves static HTML. Unsafe method mismatch returns `405`; matched dynamic route failures fail closed.

Routed functions use the Node 22 Fetch Request -> Response contract: `export default async function handler(req) { ... }`. `req.method` is the browser method, and `req.url` is the full public URL on managed subdomains, hosts, and verified custom domains. Derive OAuth callbacks from it, for example `new URL("/admin/oauth/google/callback", new URL(req.url).origin)`. Append multiple cookies with `headers.append("Set-Cookie", value)`; redirects, cookies, and query strings are preserved. The raw `run402.routed_http.v1` envelope is internal; do not write route handlers against it.

Resolve before mutating deploy state when the question is "what would this public URL serve?": `await r.project(projectId).apply.resolve({ url })` (or `{ host, path }`, with optional `method`); URL query strings/fragments are disclosed in `request.ignored` and `warnings`. It returns `would_serve`, `diagnostic_status`, `match`, normalized request data, deterministic summary, warnings, structured next steps, and the full structured response. When returned, `asset_path`, `reachability_authority`, and `direct` explain which release asset backs the public URL and whether reachability came from implicit file-path mode, explicit `site.public_paths`, or a route-only static alias. Stable-host diagnostics may also include `authorization_result`, `cas_object` (`sha256`, `exists`, `expected_size`, `actual_size`), hostname-specific `response_variant`, route/static fields e.g. `allow`, `route_pattern`, `target_type`, `target_name`, and `target_file`, plus `edge_propagation` (`status`, `claimed_at`, `kvs_synced_at`, `expected_visible_by`, `hint`). Known `edge_propagation.status` literals are `settled`, `propagating`, and `sync_pending`; non-settled statuses add warnings such as `edge_propagating` / `edge_sync_pending`, make app HTTP verification report `propagation_pending`, and next steps tell agents to retry or rerun app verification with `run402 up verify`. Known `match` literals are `host_missing`, `manifest_missing`, `active_release_missing`, `unsupported_manifest_version`, `path_error`, `none`, `static_exact`, `static_index`, `spa_fallback`, `spa_fallback_missing`, `route_function`, `route_static_alias`, `route_method_miss`, `deployment_host`, and `deployment_retired` (a `dpl-*.sites.run402.com` host no release names, or a retired one, reported per host with `path_evaluated: false`; otherwise a deployment host's path resolves like any host and adds `deployment_status` `live` / `retained` / `retired`, `origin_available_until`, `routes_active`, and `path_evaluated: true`); preserve unknown future strings. A matched function route reports `authorized: true`, since the host dispatches it, and lists in `route_gates` what stands before its response (`require_auth`, `require_role`, `priced`); the summary names them. Known `authorization_result` values include `authorized`, `not_public`, `not_applicable`, `manifest_missing`, `target_missing`, `active_release_missing`, `unsupported_manifest_version`, `path_error`, `missing_cas_object`, `unfinalized_or_deleting_cas_object`, `size_mismatch`, `unauthorized_cas_object`, and `route_inactive` (a replaced deployment's route, which no longer runs). Known `fallback_state` values include `active_release_missing`, `unsupported_manifest_version`, and `negative_cache_hit`; preserve unknown future strings. `result` is diagnostic body status, not transport status, so host misses are successful calls with `would_serve: false`. Do not treat diagnose as a fetch or cache purge, or hard-code `cache_policy` strings; branch on structured JSON e.g. `cache_class`, `allow`, `cas_object`, and `edge_propagation`, and preserve unknown cache classes.

Route warning recovery:

| Code | Meaning | Recover |
|---|---|---|
| `PUBLIC_ROUTED_FUNCTION` | Function becomes public same-origin browser ingress. | Informational (`requires_confirmation: false`): it never blocks a deploy and needs no `allow_warning_codes` entry. Review app auth, CSRF, CORS/`OPTIONS`, and cookies; direct `/functions/v1/:name` remains protected. Only warnings with `requires_confirmation: true` need `allow_warning_codes`. |
| `ROUTE_TARGET_CARRIED_FORWARD` | Carried-forward route still targets a base-release function. | Inspect `r.project(id).apply.getActiveRelease()` and deploy a replacement route table if needed. |
| `ROUTE_SHADOWS_STATIC_PATH` / `WILDCARD_ROUTE_SHADOWS_STATIC_PATHS` | Dynamic route shadows direct public static content. | Inspect warning details, active routes, `static_public_paths`, and resolve diagnostics; confirm only when intentional. |
| `WILDCARD_ROUTE_EXCLUDES_MUTATION_METHODS` | Wildcard function route only allows `GET`/`HEAD`. | Add mutation methods e.g. `POST`, omit methods for an API prefix, or, when the GET/HEAD final-wildcard function route is intentionally read-only, acknowledge with `allow_warning_codes: ["WILDCARD_ROUTE_EXCLUDES_MUTATION_METHODS"]`; broad `allow_warnings` is last resort. |
| `ROUTE_TABLE_NEAR_LIMIT` | Route table is near a limit. | Consolidate or remove routes. |
| `ROUTES_NOT_ENABLED` | Routes are disabled for the project/environment. | Deploy without `routes` or request enablement; direct function invoke is not a browser-route substitute. |
| `STATIC_ALIAS_SHADOWS_STATIC_PATH` / `STATIC_ALIAS_RELATIVE_ASSET_RISK` | Route-only static alias conflicts with a direct public static path or has relative-asset risk. | Inspect active routes, `static_public_paths`, and the backing `asset_path`; prefer `site.public_paths` for ordinary clean URLs and confirm only when intentional. |
| `STATIC_ALIAS_DUPLICATE_CANONICAL_URL` / `STATIC_ALIAS_EXTENSIONLESS_NON_HTML` | Route-only static alias may duplicate another direct public path or serve extensionless non-HTML content. | Use one canonical public path per page and reserve exact static route targets for method-aware aliases. |
| `STATIC_ALIAS_TABLE_NEAR_LIMIT` | Static route targets are near route-table limits. | Do not route every static file or create one route per page by default; consolidate. |

Runtime route failure codes to branch on: `ROUTE_MANIFEST_LOAD_FAILED` (manifest/propagation), `ROUTED_INVOKE_WORKER_SECRET_MISSING` (custom-domain Worker secret), `ROUTED_INVOKE_AUTH_FAILED` (internal invoke signature), `ROUTED_ROUTE_STALE` (selected route failed release revalidation), `ROUTE_METHOD_NOT_ALLOWED` (method mismatch), and `ROUTED_RESPONSE_TOO_LARGE` (body over 6 MiB).

#### Recipe: static home page + SPA shell

A SPA site ships `index.html` as the shell serving every unmatched route (match `spa_fallback`), so by default `GET /` serves the shell too. To serve a real static home page at `/` — real bytes under curl and without JavaScript — while keeping the shell for app routes, ship `home.html` at the site root alongside `index.html` and add an exact root static route alias in the same `deploy` manifest:

```json
{
  "project_id": "prj_...",
  "site": { "replace": {
    "index.html": { "data": "<!doctype html><main id='app'></main><script src='/app.js'></script>" },
    "home.html": { "data": "<!doctype html><h1>Welcome</h1><a href='/dashboard'>Open the app</a>" },
    "app.js": { "data": "/* SPA bootstrap */" }
  } },
  "routes": {
    "replace": [
      { "pattern": "/", "target": { "type": "static", "file": "home.html" } }
    ]
  }
}
```

Route matching runs before all static resolution — including the implicit `/` -> `index.html` root mapping — and SPA-fallback derivation is independent of the route table. So `GET /` serves `home.html` (match `route_static_alias`), unmatched app routes e.g. `/dashboard` still serve the `index.html` shell (match `spa_fallback`), and named static pages keep serving unchanged (match `static_exact`). Root placement of `home.html` keeps its relative asset URLs resolving identically to the direct file and avoids the `STATIC_ALIAS_RELATIVE_ASSET_RISK` warning.

Expect two non-blocking plan lints: `STATIC_ALIAS_SHADOWS_STATIC_PATH` (warn — the alias overrides what `/` would otherwise serve; for this recipe that is accurate and expected, and the commit proceeds) and `STATIC_ALIAS_DUPLICATE_CANONICAL_URL` (info — `/home.html` stays directly reachable in implicit public-path mode; add `<link rel="canonical" href="https://<your-site>/">` to `home.html` if duplicate-content SEO matters). Omitting `routes` on later deploys carries the alias forward (informational `ROUTE_TARGET_CARRIED_FORWARD`); a pipeline that sends `routes.replace` must include the alias every time because replace is total. Verify with `r.project(id).apply.resolve({ url })` on the site root URL and confirm `match: "route_static_alias"` with `target_file: "home.html"`.

### Release inventories and diffs

Every release is inspectable from a snippet on the scoped client:

```ts
const p = r.project("prj_…");
const active = await p.apply.getActiveRelease();
const diff = await p.apply.diff({ from: "empty", to: "active" });
({ release: active.release_id, routes: diff.routes, static_assets: diff.static_assets })
```

`p.apply.getRelease(releaseId)` and `p.apply.getActiveRelease()` return the release inventory: release metadata, site paths, `static_public_paths` browser reachability entries, functions (each with the `tools` the app serves at `/_run402/mcp`: `name`, `description`, `input`, `annotations`, `method`, `path`), secret keys, subdomains, materialized routes, applied migrations, `release_generation`, `static_manifest_sha256`, nullable `static_manifest_metadata` (`file_count`, `total_bytes`, `cache_classes`, `cache_class_sources`, `spa_fallback`), and warnings when returned. `p.apply.diff({ from, to })` takes `from` as `empty`, `active`, or a release id and `to` as `active` or a release id; it returns `migrations.applied_between_releases`, secret and subdomain diffs as `added` / `removed`, route diffs as `added` / `removed` / `changed`, `tools` as the app's tool names under the same three buckets, and `static_assets` with unchanged/changed/added/removed counts, newly uploaded and reused CAS bytes, and `legacy_immutable_warnings`, `previous_immutable_failures`, and `cas_authorization_failures`.

### Restore points

Take a named restore point before a risky change, and roll the site back to it if the change goes wrong:

```ts
const p = r.project("prj_…");
const point = await p.snapshots.create({ label: "before agent run", metadata: { task: "re-import" } });
// … the risky change …
const { restore_plan } = await p.snapshots.restorePlan(point.snapshot_id, { release: "snapshot" });
({ loss: restore_plan.data_loss_statement, release: restore_plan.release, token: restore_plan.confirm.token })
```

Show the plan to the human, then confirm in a second snippet with `await p.snapshots.restore(snapshotId, token, { release: "snapshot" })`; pass the same `release` you planned with. The restore runs in the background on the gateway and the SDK polls it to the end, so keep the `run` deadline generous, or pass `{ wait: false }` and read it later with `p.snapshots.getRestore(snapshotId, restoreId)`. `release: "snapshot"` re-activates the release that was live at capture together with the data, then re-deploys every function that differs to its capture-time code (`restore_plan.release.functions_to_redeploy` lists them; the result reports `functions`). Labels and metadata live outside the project's database, so `p.snapshots.list()` still shows every restore point after a restore.

### GitHub Actions OIDC deploys

Link a repository with `run402 ci link github`: it signs the canonical delegation locally, binds the GitHub repository id, and writes a workflow that runs `run402 deploy`. From a snippet, `r.ci.listBindings({ project: projectId })`, `r.ci.getBinding(bindingId)`, and `r.ci.revokeBinding(bindingId)` read and revoke bindings, and `r.ci.createBinding(...)` takes a delegation the CLI (or `signCiDelegation` in `@run402/sdk/node`) has signed; the signed delegation is the authority boundary. A binding's `route_scopes` are exact paths like `/admin` or final wildcard prefixes like `/api/*`; no `route_scopes` means no CI route-declaration authority. Gateway deploy planning returns `CI_ROUTE_SCOPE_DENIED` when CI tries to ship a route outside the delegated scopes; re-create the binding with covering scopes or run the route-changing deploy locally.

### In-function helpers — `db(req)` vs `adminDb()`

Inside a deployed function, import from `@run402/functions` (auto-bundled at deploy time):

```ts
import { db, adminDb, auth, email, ai, assets, getRoutedPaymentContext } from "@run402/functions";

export default async (req: Request) => {
  const user = await auth.user();
  if (!user) return new Response("unauthorized", { status: 401 });

  // Caller-context — Authorization header forwarded; RLS evaluates against the caller's role.
  // Do not add `.eq("user_id", user.id)`; RLS already binds the visitor's rows.
  const mine = await db(req).from("items").select("*");

  // Bypass RLS — only when the function acts on behalf of the platform.
  await adminDb().from("audit").insert({ event: "items_read", user_id: user.id });

  if (mine.length === 0) {
    await email.send({ to: user.email, subject: "Welcome", html: "<h1>Hi</h1>" });
  }

  return Response.json(mine);
};
```

- `db(req)` — caller-context. Default choice. The `group` option of `db()` names the request's current group for `group_owns_rows` tables.
- `db().sql(query, params?)` — SQL as the request's end user, under row-level security (`as_actor`); the answer carries `actor` and `role` (`anon` with no visitor, never silently the service key).
- `db().sqlBatch(statements, opts?)` / `adminDb().sqlBatch(statements, opts?)` — 1 to 100 `{ sql, params? }` statements in one request, one connection and one transaction; one `results[i]` per statement. For statements that do not depend on each other; reads that depend on each other are one statement (a join or a CTE). Another count is the gateway's 400 (`R402DbError`, `details.field: "statements"`).
- `adminDb()` — bypass RLS. Use only for audit logs, cron cleanup, webhook handlers, platform-authored writes.
- `adminDb().sql(query, params?)` — raw parameterized SQL, always bypass RLS.
- `ai.generateImage({ prompt, aspect? })` — live image generation from deployed functions, billed/rate-limited against the project organization through `RUN402_SERVICE_KEY`. Aspects: `square`, `landscape`, `portrait`; result: `{ image, content_type, aspect }`. For public routed functions, authenticate/rate-limit app users before calling it.
- `assets.put(key, source, opts?)` — upload runtime bytes through the same CAS-backed apply substrate as deploy-time assets. `source` is a string, `Uint8Array`, or `{ content | bytes }`; returns an SDK-compatible `AssetRef`.
- `auth.*` — canonical cookie/session auth namespace (`auth.user`, `auth.requireUser`, `auth.requireRole`, `auth.requireMembership`, `auth.fetch`, `auth.sessions.*`, `auth.identities.link`). Bare helpers such as `getUser`, `getUserId`, and `getRole` are not exported — they throw `R402_AUTH_UNKNOWN_EXPORT` and fail `run402 doctor`.
- Function-level gate headers — when `FunctionSpec.requireAuth` / `requireRole` passes, read `req.headers.get("x-run402-user-id")` and `req.headers.get("x-run402-user-role")` directly. Use these inside a gated function instead of re-decoding the JWT. See "Function-level auth gates" below for declaring the gate on the deploy spec.
- `getRoutedPaymentContext(req)` (`@run402/functions` 3.7+) — confirmed x402 payment context for priced routed function requests. Returns `{ scheme, paymentId, amountUsdMicros, amountMsat?, payer, network, asset, payTo, transaction, settledAt }` or `null`; key app-side idempotency by `payment.paymentId`. A Lightning payment (`network` `lnbtc:…`, `@run402/functions` 4.10+) carries `amountMsat`, the invoice amount in millisatoshis, and a `null` `payer`.

Fluent surface on both: `.select() / .eq() / .neq() / .gt() / .lt() / .gte() / .lte() / .like() / .ilike() / .in() / .order() / .limit() / .offset()` for reads; `.insert(obj | obj[]) / .update(obj) / .delete()` for writes (chain with `.eq()` to scope; return arrays of affected rows).

For TypeScript autocomplete, `npm install @run402/functions` in your editor's project. Same package also works at build time for static-site generation if you set `RUN402_SERVICE_KEY` + `RUN402_PROJECT_ID` in `.env`.

### The app's own MCP tools

The app you deploy is itself an MCP server, at `https://<host>/_run402/mcp`, for the assistants of the people who use it. (These are the app's tools, not this server's eight.) A function file declares them beside its handler, as static literals:

```ts
export const tools = {
  list_events: { method: "GET", path: "/api/events", description: "List upcoming events.", input: { type: "object", properties: { limit: { type: "integer" } } } },
  create_event: { description: "Create an event.", input: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
};
export default async (req: Request) => { /* req.headers.get("x-run402-mcp-tool") says which tool */ };
```

`export const tool = { description, input }` declares one, named after the function. `deploy` and `up` read the export by parsing each function's source (never running it) and send it as `functions.<name>.tools` on the release, `[]` when the source declares none. The release is the only carrier: the gateway never reads function source, so it is `deploy` and `up` reading the export that puts the tools in the release, and a function they send with no declaration has none. A declaration that holds a variable, a call, a spread or a template substitution fails before any request with `MCP_TOOL_NOT_STATIC`, the file and the line; a bad shape with `MCP_TOOL_SCHEMA_INVALID`. A tool names a request the function answers (`method`, default `POST`; `path`, default the function's one exact `POST` route), so the gateway refuses a tool nothing answers at the plan (`MCP_TOOL_ROUTE_MISSING`, HTTP 422, `edit_request`). The `deploy` result's `urls.mcp` is the URL to give the person, and a release's `diff.tools` shows what changed. In an Astro app the declarations go in endpoint files and `astro build` reads them.

### Run functions and SSR functions

`class` on a function entry picks its class. `"run"`: the function is reached only through function runs (`r.functions.runs.create` in a `run` snippet, and schedule, email and app-repo triggers), never a route, a tool or a direct call, and in exchange may set a longer `config.timeoutSeconds` (the run cap in Limits). `"ssr"`: the function renders the site's pages through the origin ISR cache and may set more `config.memoryMb`; `@run402/astro` sets it for an Astro app. Omitted, a new function is `standard` and an existing one keeps its class. A deploy above a cap is refused `TIER_LIMIT_EXCEEDED`, and when another class's cap is larger its `edit_request` names that class:

```json
{
  "project_id": "prj_...",
  "functions": {
    "replace": {
      "nightly-report": {
        "source": "export default async (req) => { /* … */ return new Response('done'); }",
        "class": "run",
        "config": { "timeoutSeconds": 240 }
      }
    }
  }
}
```

### Function-level auth gates

Declare auth requirements directly on each function spec — the gateway enforces them before invoking the function, so unauthorized callers get `401`/`403` without your code running, and the gateway injects the resolved identity into trustworthy request headers.

Two independent optional fields on each function entry inside `deploy`'s `functions.replace` / `functions.patch.set` (the SDK's `FunctionSpec.requireAuth` / `requireRole`, spelled in snake_case here as in a `run402.json`):

- `require_auth: true` — gateway rejects callers without a valid project user JWT with `401`. No DB lookup. Independent from `require_role`.
- `require_role: { table, id_column, role_column, allowed[], cache_ttl? } | null` — gateway resolves the caller's role from the project-schema table (RLS-bypass — the gateway is the trusted intermediary) and rejects callers whose role is not in `allowed` with `403`. Implies authentication. Pass `null` in patch mode to remove an existing gate. `cache_ttl` is seconds; default 60, max 600, 0 disables caching (use for instant-revocation paths).

Worked `deploy` arguments — three common shapes:

```json
{
  "project_id": "prj_...",
  "functions": {
    "patch": {
      "set": {
        "list-my-items": {
          "source": { "data": "/* … */", "encoding": "utf-8" },
          "require_auth": true
        },
        "delete-content": {
          "source": { "data": "/* … */", "encoding": "utf-8" },
          "require_role": {
            "table": "members",
            "id_column": "user_id",
            "role_column": "role",
            "allowed": ["admin"],
            "cache_ttl": 60
          }
        },
        "moderate-content": {
          "source": { "data": "/* … */", "encoding": "utf-8" },
          "require_role": {
            "table": "members",
            "id_column": "user_id",
            "role_column": "role",
            "allowed": ["admin", "moderator"]
          }
        }
      }
    }
  }
}
```

Validation rules (gateway-authoritative):

- One role table per release. All `require_role` blocks in a single release must share the same `(table, id_column, role_column)` triple. Different `allowed` sets are fine; different tables are rejected at plan time with the canonical `INVALID_SPEC` envelope.
- Unqualified identifiers only. Schema-qualified names (e.g. `"public.members"`) are rejected with `INVALID_SPEC`. The project schema is resolved server-side.
- `cache_ttl` range. `0 ≤ cache_ttl ≤ 600`. Out-of-range → `INVALID_SPEC`.
- Empty `allowed`. Rejected with `INVALID_SPEC`.
- Deploy-time validation. Missing table or column at activation fails with `DEPLOY_INVALID_ROLE_GATE` (HTTP 422) *before* flipping the live release. The `deploy` tool surfaces the structured envelope.

The gate applies to both routed (`/your/route`) and direct (`POST /functions/v1/:name` with API key plus user JWT) invocation. Direct invocation still requires the API key at the edge; the gate runs after API-key auth, against the user JWT.

A gate stated alone is a change: `{ "project_id": "prj_...", "functions": { "patch": { "set": { "delete-content": { "require_role": null } } } } }` (no source; the deployed code is kept) removes the gate, and the same source with a new `allowed` changes it. The plan names the function under `functions.changed` with `require_role` (or `require_auth`) in `fields_changed`, and the commit applies it. A gate left out of an entry is kept. `class` and `capabilities` work the same way.

`up` returns the shared workflow envelope, including verification and backup outcomes. Its `result.app_result` display projection is marked `run402.up.summary`; `expand_result` retrieves the same execution’s redacted detail through the returned `result_ref`. SDK callers retain the complete typed `run402.up.result`.
