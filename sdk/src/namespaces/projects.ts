/**
 * `projects` namespace — project lifecycle, introspection, and admin.
 *
 * Covers:
 *   - remote: provision, delete, list, getUsage, getSchema, getQuote
 *   - local:  info, keys, use (require provider support for persistence methods)
 *
 * Staff-only project actions live on the {@link Admin} namespace:
 *   - `admin.archiveProject` / `admin.reactivateProject` — moderate-archive
 *   - `admin.setLeasePerpetual` — organization-level escape hatch (replaces the
 *     v1.56 `projects.pin` removed in v1.57)
 */

import { gateSecret } from "../secret-gate.js";
import { ProjectStripe } from "./stripe.js";
import { restDiagnostic } from "../rest-diagnostics.js";
import type { Client } from "../kernel.js";
import type { ProjectKeys } from "../credentials.js";
import { LocalError, isRun402Error } from "../errors.js";
import { projectIdPathSegment } from "../project-id.js";
import { requireProjectCredentials } from "../project-credentials.js";
import type { ExposeManifest } from "./deploy.types.js";
import type {
  SqlBatchOptions,
  SqlBatchResult,
  SqlBatchStatement,
  SqlOptions,
  SqlResult,
  SqlRetryInfo,
  ExposeManifestValidationInput,
  ExposeManifestValidationIssue,
  ExposeManifestValidationResult,
  ListProjectsOptions,
  ListProjectsResult,
  ProjectDetail,
  ProjectInfo,
  ProjectSummary,
  ProjectRestOptions,
  ProjectRestResponse,
  ProvisionOptions,
  ProvisionResult,
  QuoteResult,
  RenameProjectResult,
  SetRepoNameResult,
  SchemaReport,
  ListTenantPaymentsOptions,
  TenantPaymentListResult,
  UsageReport,
  ValidateExposeOptions,
} from "./projects.types.js";

/** How long one `sql` / `sqlBatch` call may take, attempts and waits together,
 *  while it waits out a retryable refusal (no database connection in time):
 *  project-sql-endpoint "First-party SQL clients wait out a retryable refusal". */
const SQL_WAIT_BUDGET_MS = 20_000;

/** Each attempt tells the gateway how long it may wait for a database
 *  connection: what is left of the budget, less this allowance for the
 *  statement and the round trip. The gateway answers
 *  `503 PROJECT_DATABASE_BUSY` when that wait runs out, so no attempt's
 *  connection wait carries the call past the budget. */
const CONNECTION_WAIT_HEADER = "Run402-Connection-Wait-Ms";
const SQL_STATEMENT_ALLOWANCE_MS = 1_000;

/** The wait an attempt offers the gateway for a database connection. It ends
 *  inside the budget, so the retry here covers only a 503 that still comes
 *  back. A snapshot or a deploy never pauses a SQL call. */
function sqlWaitHeaders(waitMs: number): Record<string, string> {
  return { [CONNECTION_WAIT_HEADER]: String(waitMs) };
}
/** A retry starts only when at least this much budget is left after its wait. */
const SQL_MIN_ATTEMPT_MS = 1_500;

/** The wait before attempt `attempt + 1`: the gateway's hint, at least 0.5 s growing to 2 s. */
function sqlRetryWaitMs(details: unknown, attempt: number): number {
  const hint = details && typeof details === "object" ? (details as { retry_after_seconds?: unknown }).retry_after_seconds : undefined;
  const hintMs = typeof hint === "number" && Number.isFinite(hint) && hint > 0 ? hint * 1000 : 0;
  return Math.max(hintMs, Math.min(500 * attempt, 2_000));
}

/**
 * Send, repeating while the gateway marks the refusal retryable and safe to
 * retry and the budget still covers the wait plus a useful attempt. `send`
 * gets the connection wait to offer the gateway (`Run402-Connection-Wait-Ms`),
 * what the budget has left. A retryable refusal the budget ends is thrown with
 * `attempts` and `waitedMs` (1 and 0 when there was no time to repeat it).
 */
async function sendWaitingOutRetryable<T>(send: (connectionWaitMs: number) => Promise<T>, onRetry: ((info: SqlRetryInfo) => void) | undefined): Promise<T> {
  const startedAt = Date.now();
  const remaining = (): number => SQL_WAIT_BUDGET_MS - (Date.now() - startedAt);
  let waitedMs = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await send(Math.max(0, remaining() - SQL_STATEMENT_ALLOWANCE_MS));
    } catch (err) {
      if (!isRun402Error(err) || err.retryable !== true || err.safeToRetry !== true) throw err;
      const waitMs = sqlRetryWaitMs(err.details, attempt);
      if (remaining() - waitMs < SQL_MIN_ATTEMPT_MS) {
        Object.assign(err, { attempts: attempt, waitedMs });
        throw err;
      }
      onRetry?.({ code: err.code, attempt, waitMs, details: err.details });
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      waitedMs += waitMs;
    }
  }
}

type WireProjectSummary = Omit<ProjectSummary, "id"> & {
  project_id?: string;
  id?: string;
  [key: string]: unknown;
};

function normalizeListProjectsResult(result: ListProjectsResult | { projects?: WireProjectSummary[] }): ListProjectsResult {
  const rows = Array.isArray(result.projects) ? result.projects : [];
  return {
    ...(result as ListProjectsResult),
    projects: rows.map((row) => {
      const raw = row as WireProjectSummary;
      const { project_id: projectId, id, ...rest } = raw;
      return { id: id ?? projectId ?? "", ...rest } as ProjectSummary;
    }),
  };
}

// The SQL response is returned VERBATIM in the wire shape:
// { status, schema, rows, row_count, fields, statements, warnings } (snake_case, docs/style.md).
// A former normalization here renamed row_count -> rowCount, which made the
// SDK the odd layer out — the gateway, the in-function `adminDb().sql()`
// runtime, and the CLI all speak row_count. One logical operation, one shape.

function normalizeExposeValidationResult(value: ExposeManifestValidationResult | { has_errors?: boolean; errors?: ExposeManifestValidationIssue[]; warnings?: ExposeManifestValidationIssue[]; effective_access?: ExposeManifestValidationResult["effective_access"] }): ExposeManifestValidationResult {
  if ("hasErrors" in value) return value as ExposeManifestValidationResult;
  return {
    ...(value.effective_access ? { effective_access: value.effective_access } : {}),
    hasErrors: value.has_errors === true,
    errors: Array.isArray(value.errors) ? value.errors : [],
    warnings: Array.isArray(value.warnings) ? value.warnings : [],
  };
}

export class Projects {
  readonly schema: (id: string) => Promise<SchemaReport>;
  readonly usage: (id: string) => Promise<UsageReport>;
  readonly quote: () => Promise<QuoteResult>;
  readonly promoteUser: (id: string, email: string) => Promise<void>;
  readonly demoteUser: (id: string, email: string) => Promise<void>;
  /** The organization's Stripe account and Checkout / portal sessions for a project's app. */
  readonly stripe: ProjectStripe;

  constructor(private readonly client: Client) {
    this.stripe = new ProjectStripe(client);
    this.schema = this.getSchema.bind(this);
    this.usage = this.getUsage.bind(this);
    this.quote = this.getQuote.bind(this);
    const role = async (id: string, email: string, action: "promote-user" | "demote-user", context: string) => {
      const method = action === "promote-user" ? "promoteUser" : "demoteUser";
      const segment = projectIdPathSegment(id, {
        method: `projects.${method}`,
        argument: "id",
        usage: `r.projects.${method}("prj_…", email)`,
        context,
      });
      const keys = await requireProjectCredentials(this.client, id, context);
      await this.client.request<unknown>(`/projects/v1/admin/${segment}/${action}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${keys.service_key}` },
        body: { email },
        context,
      });
    };
    this.promoteUser = (id, email) => role(id, email, "promote-user", "promoting user");
    this.demoteUser = (id, email) => role(id, email, "demote-user", "demoting user");
  }

  /**
   * Provision a new Postgres project. Requires SIWX auth; payment
   * flows through the configured fetch wrapper (x402 in Node, session
   * budget in sandbox). Returned keys are persisted to the local store
   * when the credential provider supports it.
   *
   * @throws {PaymentRequired} when the wallet has insufficient balance and
   *   the fetch wrapper cannot sign the 402 retry.
   */
  async provision(opts: ProvisionOptions = {}): Promise<ProvisionResult> {
    gateSecret(this.client, "projects.provision", opts);
    const body: Record<string, unknown> = {};
    if (opts.name !== undefined) body.name = opts.name;
    if (opts.orgId !== undefined) body.org_id = opts.orgId;

    const result = await this.client.request<ProvisionResult>("/projects/v1", {
      method: "POST",
      body,
      // Retry-safety: a caller-supplied key collapses a re-run (the agent's
      // natural mode after a crash) onto the same project instead of duplicating.
      ...(opts.idempotencyKey ? { headers: { "Idempotency-Key": opts.idempotencyKey } } : {}),
      // Write-approval scope: creating a project in an org is `org.project.create`
      // targeting that org. Only meaningful when provisioning into an existing org.
      ...(opts.orgId
        ? {
            authMeta: {
              method: "projects.provision",
              capability: "org.project.create" as const,
              target: { org_id: opts.orgId },
            },
          }
        : {}),
      context: "provisioning project",
    });

    // Persist the new project and set it active, if the provider supports it.
    const creds = this.client.credentials;
    if (creds.saveProject) {
      await creds.saveProject(result.project_id, {
        anon_key: result.anon_key,
        service_key: result.service_key,
        ...(result.endpoints?.static_base_url ? { site_url: result.endpoints.static_base_url } : {}),
      });
    }
    if (creds.setActiveProject) {
      await creds.setActiveProject(result.project_id);
    }
    return result;
  }

  /**
   * Immediately and irreversibly delete a project. Triggers the full
   * destructive cascade (drop tenant schema, delete Lambda functions,
   * release subdomains, tombstone mailbox, wipe secrets). Local keystore
   * is cleaned via the credential provider when supported.
   *
   * Goes as you (wallet or sign-in session), which the gateway authorizes as
   * the owner-only `project.delete`; the cached service key is used only when
   * this machine has no principal, or when the client was built with
   * `projectAuth: "service_key"`.
   */
  async delete(id: string): Promise<void> {
    const segment = projectIdPathSegment(id, {
      method: "projects.delete",
      argument: "id",
      usage: 'r.projects.delete("prj_…")',
      context: "deleting project",
    });
    // Owner-only: always the caller's principal, never a project key, which
    // the gateway refuses for an owner action.
    await this.client.request<unknown>(`/projects/v1/${segment}`, {
      method: "DELETE",
      context: "deleting project",
    });

    const creds = this.client.credentials;
    if (creds.removeProject) await creds.removeProject(id);
  }

  /**
   * List projects in the named, domain-aware inventory (gateway
   * `project-findability`). Each row carries `name`, `site_url`,
   * `custom_domains`, `org_id` (the owning org), `status`, and
   * `created_at`.
   *
   * Membership-scoped by default (`GET /projects/v1`): returns every project
   * owned by an org the caller's principal is an active member of. This is the
   * cold-start lone-agent path — `list()` with no options, authenticated with
   * SIWX wallet auth from the credential provider.
   *
   * - `{ org }` narrows to one owning org (authorize-before-reveal: a non-member
   *   or guessed id is a 403, a non-UUID id a 400).
   * - `{ all: true }` reads every project the caller can reach across all its
   *   organizations (`GET /agent/v1/me/projects`). Pass `{ all: true, token }`
   *   with a sign-in session token for the person's account; without `token`,
   *   `all` uses the credential provider (a SIWX wallet reads its own slice).
   *   The response echoes the resolved `scope` (`"principal"` or `"wallet"`)
   *   and is unpaged.
   * - `{ limit, cursor }` paginate the membership-scoped read (server default
   *   50, max 200).
   *
   * @throws {Run402Error} with `context: "listing projects"` on the usual
   *   auth/network failures (e.g. `Unauthorized` when no local wallet is
   *   configured and the gateway rejects the missing SIWX header).
   */
  async list(opts: ListProjectsOptions = {}): Promise<ListProjectsResult> {
    gateSecret(this.client, "projects.list", opts);
    if (opts.all && opts.org !== undefined) {
      // local-check: argument — all picks a different URL that cannot take org
      throw new LocalError(
        "projects.list({ all, org }): `all` (every organization) and `org` (single-org filter) are mutually exclusive.",
        "listing projects",
      );
    }

    if (opts.all) {
      // Account-wide inventory (`--all`). With a sign-in session token the
      // gateway returns every project the person can reach; without one, the
      // credential provider's wallet reads its own slice (same row shape).
      const headers = opts.token ? { Authorization: `Bearer ${opts.token}` } : undefined;
      const result = await this.client.request<ListProjectsResult>("/agent/v1/me/projects", {
        context: "listing projects",
        ...(headers ? { headers, withAuth: false } : {}),
      });
      return normalizeListProjectsResult(result);
    }

    // Membership-scoped named inventory (`GET /projects/v1`). SIWX wallet auth
    // is mandatory server-side; the credential provider supplies the header.
    const qs = new URLSearchParams();
    if (opts.org !== undefined) qs.set("org_id", opts.org);
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts.cursor !== undefined) qs.set("after", opts.cursor);
    const query = qs.toString();
    const result = await this.client.request<ListProjectsResult>(`/projects/v1${query ? `?${query}` : ""}`, {
      context: "listing projects",
    });
    return normalizeListProjectsResult(result);
  }

  /**
   * Rename a project (gateway `project-findability`, `PATCH /projects/v1/:id`).
   * Surfaces the project's `name` so a human can fix an auto-generated label.
   *
   * Authorization is org-membership based (`admin`+ on the owning org, or a
   * `project:write` grant) and authorize-before-reveal — an unauthorized caller
   * (including a guessed id) gets the same `NotAuthorizedError` as a real-but-
   * unauthorized project, never a not-found oracle. The server validates the
   * name (non-empty, ≤ 200 chars, no control characters).
   *
   * Uses the caller's SIWX wallet auth (or a control-plane session) from the
   * credential provider — not a project service key — so it works without the
   * project being in the local keystore.
   *
   * @throws {NotAuthorizedError} when the caller lacks the role or grant.
   * @throws {ApiError} (HTTP 400) when the new name is invalid.
   */
  async rename(projectId: string, name: string): Promise<RenameProjectResult> {
    const segment = projectIdPathSegment(projectId, {
      method: "projects.rename",
      argument: "projectId",
      usage: 'r.projects.rename("prj_…", name)',
      context: "renaming project",
    });
    return this.client.request<RenameProjectResult>(`/projects/v1/${segment}`, {
      method: "PATCH",
      body: { name },
      context: "renaming project",
    });
  }

  /**
   * Claim or rename this project's per-org-unique, address-form name
   * (`POST /projects/v1/:id/repo-name`) — the
   * `<name>` half of `run402::<org-slug>/<name>`. Distinct from
   * {@link rename} (the free-text display name, unchanged): the address-form
   * name is charset-restricted (`[a-z0-9-]`, ≤63 chars) and per-org-unique.
   * No fee, unlike the org-slug namespace. Same authority as `rename`
   * (`project.rename`).
   */
  async setRepoName(projectId: string, name: string): Promise<SetRepoNameResult> {
    const segment = projectIdPathSegment(projectId, {
      method: "projects.setRepoName",
      argument: "projectId",
      usage: 'r.projects.setRepoName("prj_…", name)',
      context: "setting the project's repo name",
    });
    return this.client.request<SetRepoNameResult>(`/projects/v1/${segment}/repo-name`, {
      method: "POST",
      body: { name },
      context: "setting the project's repo name",
    });
  }

  /**
   * List redacted tenant x402 payment records for priced function web routes
   * (`GET /projects/v1/:project_id/tenant-payments`). Requires
   * project.tenant_payments.read server-side: org developer+ or read-scoped
   * project grant or grant key.
   */
  async listTenantPayments(projectId: string, opts: ListTenantPaymentsOptions = {}): Promise<TenantPaymentListResult> {
    const segment = projectIdPathSegment(projectId, {
      method: "projects.listTenantPayments",
      argument: "projectId",
      usage: 'r.projects.listTenantPayments("prj_…", opts?)',
      context: "listing tenant payments",
    });
    const qs = new URLSearchParams();
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts.after !== undefined) qs.set("after", opts.after);
    if (opts.status !== undefined) qs.set("status", opts.status);
    const query = qs.toString();
    return this.client.request<TenantPaymentListResult>(
      `/projects/v1/${segment}/tenant-payments${query ? `?${query}` : ""}`,
      { context: "listing tenant payments" },
    );
  }

  /**
   * Get usage metrics for a project — API calls, storage, tier limits,
   * lease expiry.
   */
  async getUsage(id: string): Promise<UsageReport> {
    const segment = projectIdPathSegment(id, {
      method: "projects.getUsage",
      argument: "id",
      usage: 'r.projects.getUsage("prj_…")',
      context: "fetching usage",
    });
    const keys = await requireProjectCredentials(this.client, id, "fetching usage");

    return this.client.request<UsageReport>(`/projects/v1/admin/${segment}/usage`, {
      headers: { Authorization: `Bearer ${keys.service_key}` },
      context: "fetching usage",
    });
  }

  /**
   * Introspect the project's database schema — tables, columns, types,
   * constraints, and RLS policies. Goes as you (`project.database.read`:
   * org role viewer or higher, or a `database:read` grant); the cached service
   * key is used only with no principal, or with `projectAuth: "service_key"`.
   */
  async getSchema(id: string): Promise<SchemaReport> {
    const segment = projectIdPathSegment(id, {
      method: "projects.getSchema",
      argument: "id",
      usage: 'r.projects.getSchema("prj_…")',
      context: "fetching schema",
    });
    return this.client.request<SchemaReport>(`/projects/v1/admin/${segment}/schema`, {
      projectKeyFallback: id,
      context: "fetching schema",
    });
  }

  /** Run SQL against the project's database (`POST /projects/v1/:project_id/sql`).
   *  Goes as you (wallet, sign-in session, or grant key) and the gateway
   *  authorizes it by your role: `project.database.read` (viewer or higher, or
   *  `database:read`) runs read-only, enforced by PostgreSQL;
   *  `project.database.write` (developer or higher, or `database:write`) can
   *  write. The cached service key is used only when this machine has no
   *  principal, or when the client was built with `projectAuth: "service_key"`
   *  (the CLI's `--use-service-key`); a refused credential is surfaced, never
   *  retried as another. `{ readOnly: true }` runs the call read-only for any caller (one
   *  statement, a write answers `DATABASE_READ_ONLY`). A statement stopped at its
   *  time limit (300 s, 15 s read-only) throws `SQL_STATEMENT_TIME_LIMIT` with
   *  `details.limit_ms`. Returns the gateway envelope
   *  verbatim: `{ status, schema, rows, row_count, fields, statements,
   *  warnings }`. `rows` and `fields` come from the last statement and
   *  `row_count` is that statement's count; `statements[]` carries each
   *  statement's `{ command, row_count }` for a multi-statement text.
   *  `warnings[]` never changes the result: `SCHEMA_CHANGE_OUTSIDE_MIGRATION`
   *  means a schema change on a released project belongs in a migration, and
   *  `MULTI_STATEMENT_TEXT_BODY` points at {@link sqlBatch}. A snapshot or a
   *  deploy never pauses a read or a write here. A retryable, safe-to-retry
   *  refusal (`PROJECT_DATABASE_BUSY`: no database connection in time) is
   *  waited out within a 20 s budget (`opts.onRetry` is told before each
   *  wait), then thrown with `attempts` and `waitedMs`. */
  async sql(id: string, sql: string, params?: unknown[], opts: SqlOptions = {}): Promise<SqlResult> {
    const segment = projectIdPathSegment(id, {
      method: "projects.sql",
      argument: "id",
      usage: 'r.projects.sql("prj_…", sql, params?, opts?) (or r.project("prj_…").sql(sql))',
      context: "running SQL",
    });
    const useParams = Array.isArray(params) && params.length > 0;
    const readOnly = opts.readOnly === true;
    const json = useParams || readOnly;
    return sendWaitingOutRetryable((connectionWaitMs) =>
      this.client.request<SqlResult>(`/projects/v1/${segment}/sql`, {
        method: "POST",
        headers: {
          "Content-Type": json ? "application/json" : "text/plain",
          ...sqlWaitHeaders(connectionWaitMs),
        },
        body: json ? { sql, ...(useParams ? { params } : {}), ...(readOnly ? { read_only: true } : {}) } : undefined,
        rawBody: json ? undefined : sql,
        projectKeyFallback: id,
        context: "running SQL",
      }), opts.onRetry);
  }

  /** Run several statements (1 to 100, one statement each) with an explicit
   *  transaction (`POST /projects/v1/:project_id/sql/batch`). Goes as you, as
   *  {@link sql} does: with `project.database.write` (developer or higher, or
   *  `database:write`) the batch writes and commits; with only
   *  `project.database.read` (viewer, `database:read`, or a device-grade
   *  sign-in session) every statement runs read-only, enforced by PostgreSQL,
   *  and a write answers `DATABASE_READ_ONLY`. The cached service key is used
   *  only when this machine has no principal, or with
   *  `projectAuth: "service_key"`; a refused credential is surfaced, never
   *  retried as another. With
   *  `transaction: "all"` (default) the first failure rolls back the batch and
   *  throws `SQL_BATCH_STATEMENT_FAILED` naming the statement's index; with
   *  `"each"` every statement commits on its own and `results[i].status` says
   *  how each went. The whole batch gets the time one statement gets
   *  (300 s; 15 s when it runs read-only): past it the gateway answers
   *  `SQL_BATCH_TIME_LIMIT`. Waits out a retryable refusal for up to 20 s, as
   *  {@link sql} does. */
  async sqlBatch(id: string, statements: SqlBatchStatement[], opts: SqlBatchOptions = {}): Promise<SqlBatchResult> {
    const segment = projectIdPathSegment(id, {
      method: "projects.sqlBatch",
      argument: "id",
      usage: 'r.projects.sqlBatch("prj_…", statements, opts?)',
      context: "running a SQL batch",
    });
    return sendWaitingOutRetryable((connectionWaitMs) => this.client.request<SqlBatchResult>(`/projects/v1/${segment}/sql/batch`, {
      method: "POST",
      headers: sqlWaitHeaders(connectionWaitMs),
      body: { statements, transaction: opts.transaction ?? "all" },
      projectKeyFallback: id,
      context: "running a SQL batch",
    }), opts.onRetry);
  }

  /** Query or mutate a project table through PostgREST. */
  async rest<T = unknown>(
    id: string,
    table: string,
    options?: ProjectRestOptions,
  ): Promise<T> {
    return (await this.#restResponse<T>("rest", id, table, options)).body;
  }

  /** Query or mutate a project table through PostgREST and preserve HTTP status. */
  async restResponse<T = unknown>(
    id: string,
    table: string,
    options?: ProjectRestOptions,
  ): Promise<ProjectRestResponse<T>> {
    return this.#restResponse<T>("restResponse", id, table, options);
  }

  async #restResponse<T>(
    method: "rest" | "restResponse",
    id: string,
    table: string,
    options?: ProjectRestOptions,
  ): Promise<ProjectRestResponse<T>> {
    const segment = projectIdPathSegment(id, {
      method: `projects.${method}`,
      argument: "id",
      usage: `r.projects.${method}("prj_…", table, options?)`,
      context: "querying REST",
    });
    const opts: ProjectRestOptions = options ?? {};
    const httpMethod = opts.method ?? "GET";
    const query = formatRestQuery(opts.query);
    const serviceRequested = opts.keyType === "service";
    // An explicit service read sends the cached service key (missing:
    // PROJECT_CREDENTIAL_NOT_FOUND). Otherwise the default stays the end-user
    // data plane: the cached anon key on /rest/v1 (row-level security as an
    // anonymous visitor), and with no cached key the caller's principal on the
    // project REST route.
    const keys = serviceRequested
      ? await requireProjectCredentials(this.client, id, "querying REST")
      : await this.client.getProjectCredentials(id);
    // No cached key and no explicit anon request: go as yourself on the
    // project REST route, authorized by your role (GET needs
    // project.database.read, other methods project.database.write) with
    // database authority, like keyType "service". An explicit anon read
    // needs the anon key.
    const resolved = keys ?? (opts.keyType !== "anon" ? null : await requireProjectCredentials(this.client, id, "querying REST"));

    const send = (k: ProjectKeys | null) => {
      const asPrincipal = !k && opts.keyType !== "anon";
      const useService = asPrincipal || serviceRequested;
      const headers: Record<string, string> = {};
      if (k) {
        const key = useService ? k.service_key : k.anon_key;
        headers.apikey = key;
        headers.Authorization = `Bearer ${key}`;
      }
      if (httpMethod !== "GET") headers.Prefer = "return=representation";

      // The gateway rejects the service_role on the public PostgREST path
      // (/rest/v1/*), so service-key REST is routed through the project's
      // service REST route (/projects/v1/:project_id/rest/*). Anon keys use the
      // public path.
      const path = useService
        ? `/projects/v1/${segment}/rest/${encodeURIComponent(table)}${query}`
        : `/rest/v1/${encodeURIComponent(table)}${query}`;
      return this.client.requestWithResponse<T>(path, {
        method: httpMethod, headers, body: opts.body, context: "querying REST", withAuth: asPrincipal,
      });
    };

    try {
      return await send(resolved);
    } catch (error) {
      throw restDiagnostic(error, httpMethod, table);
    }
  }

  /** Apply the project's declarative expose manifest. */
  async applyExpose(id: string, manifest: ExposeManifest): Promise<unknown> {
    const segment = projectIdPathSegment(id, {
      method: "projects.applyExpose",
      argument: "id",
      usage: 'r.projects.applyExpose("prj_…", manifest)',
      context: "applying expose manifest",
    });
    const keys = await requireProjectCredentials(this.client, id, "applying expose manifest");
    return this.client.request<unknown>(`/projects/v1/admin/${segment}/expose`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keys.service_key}` },
      body: manifest,
      context: "applying expose manifest",
    });
  }

  /**
   * Validate an authorization/expose manifest without applying it.
   *
   * When `opts.project` / `opts.project_id` is supplied, the gateway validates
   * against that project's live schema using its service key. Otherwise it
   * performs projectless wallet-auth validation. `migrationSql` is validation
   * context only and is never executed.
   */
  async validateExpose(
    manifest: ExposeManifestValidationInput,
    opts: ValidateExposeOptions = {},
  ): Promise<ExposeManifestValidationResult> {
    const project = normalizeValidationProject(opts);
    const parsed = parseExposeManifestValidationInput(manifest);
    if ("hasErrors" in parsed) return parsed;

    const body: Record<string, unknown> = { manifest: parsed.manifest };
    if (opts.migrationSql !== undefined) body.migration_sql = opts.migrationSql;

    if (project !== undefined) {
      const segment = projectIdPathSegment(project, {
        method: "projects.validateExpose",
        argument: "opts.project",
        usage: 'r.projects.validateExpose(manifest, { project: "prj_…" })',
        context: "validating expose manifest",
      });
      const keys = await requireProjectCredentials(this.client, project, "validating expose manifest");
      const result = await this.client.request<ExposeManifestValidationResult | { has_errors?: boolean; errors?: ExposeManifestValidationIssue[]; warnings?: ExposeManifestValidationIssue[] }>(
        `/projects/v1/admin/${segment}/expose/validate`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${keys.service_key}` },
          body,
          context: "validating expose manifest",
          withAuth: false,
        },
      );
      return normalizeExposeValidationResult(result);
    }

    const result = await this.client.request<ExposeManifestValidationResult | { has_errors?: boolean; errors?: ExposeManifestValidationIssue[]; warnings?: ExposeManifestValidationIssue[] }>("/projects/v1/expose/validate", {
      method: "POST",
      body,
      context: "validating expose manifest",
    });
    return normalizeExposeValidationResult(result);
  }

  /** Fetch the project's current expose manifest. */
  async getExpose(id: string): Promise<ExposeManifest> {
    const segment = projectIdPathSegment(id, {
      method: "projects.getExpose",
      argument: "id",
      usage: 'r.projects.getExpose("prj_…")',
      context: "getting expose manifest",
    });
    const keys = await requireProjectCredentials(this.client, id, "getting expose manifest");
    return this.client.request<ExposeManifest>(`/projects/v1/admin/${segment}/expose`, {
      headers: { Authorization: `Bearer ${keys.service_key}` },
      context: "getting expose manifest",
    });
  }

  /**
   * Get tier pricing — prices, lease durations, storage limits, API-call
   * limits. Public, no auth, no payment.
   */
  async getQuote(): Promise<QuoteResult> {
    return this.client.request<QuoteResult>("/tiers/v1", {
      context: "getting quote",
      withAuth: false,
    });
  }

  /**
   * Authoritative single-project read — `GET /projects/v1/:id` (gateway
   * `project.read`). Returns the server-side {@link ProjectDetail} (identity,
   * owning org, tier, lifecycle, site_url + custom domains, active-release
   * pointer, mailbox addresses, usage vs. tier limits). Carries no secrets.
   *
   * Uses the default credential (wallet SIWX or control-plane session) and does
   * NOT require the project to be in the local keystore — read a project you own
   * via org membership without provisioning it locally. Authorize-before-reveal:
   * a forbidden or absent project both surface as `NotAuthorizedError`, never a 404.
   * For the local anon/service keys use {@link Projects.keys} instead.
   */
  async get(id: string): Promise<ProjectDetail> {
    const segment = projectIdPathSegment(id, {
      method: "projects.get",
      argument: "id",
      usage: 'r.projects.get("prj_…")',
      context: "getting project",
    });
    return this.client.request<ProjectDetail>(`/projects/v1/${segment}`, {
      context: "getting project",
    });
  }

  /**
   * Inspect a project from local state. Combines the project id with the
   * stored keys. Does not make an API call.
   *
   * @throws {ProjectCredentialNotFound} if local project credentials are absent.
   */
  async info(id: string): Promise<ProjectInfo> {
    gateSecret(this.client, "projects.info", id);
    const keys = await requireProjectCredentials(this.client, id, "fetching project info");
    return { project_id: id, ...keys };
  }

  /**
   * Return the stored anon/service keys for a project from local state.
   * Does not make an API call.
   *
   * @throws {ProjectCredentialNotFound} if local project credentials are absent.
   */
  async keys(id: string): Promise<ProjectKeys> {
    gateSecret(this.client, "projects.keys", id);
    return requireProjectCredentials(this.client, id, "fetching project keys");
  }

  /**
   * Set the active/default project in local state. Requires the credential
   * provider to support `setActiveProject`.
   *
   * Returns `void`. To both persist the active project AND get a project-scoped
   * client in one call, use {@link Run402.useProject} instead:
   *
   *   const p = await r.useProject("prj_xxx");
   *   await p.apply.apply({ site: { ... } });
   *
   * @throws {Run402Error} if the authoritative project read is not allowed.
   * @throws {LocalError} if the provider does not support active-project state.
   */
  async use(id: string): Promise<void> {
    await this.get(id);

    const setter = this.client.credentials.setActiveProject;
    if (!setter) {
      // local-check: local_state — credential provider lacks setActiveProject
      throw new LocalError(
        "This credential provider does not support setActiveProject — `use` is only available with providers that track local active-project state.",
        "setting active project",
      );
    }
    await setter.call(this.client.credentials, id);
  }

  /**
   * Return the active/default project id in local state, or null when none
   * is set or the provider does not track active-project state.
   *
   * To resolve the active project AND build a scoped sub-client in one call,
   * use {@link Run402.project} (no arg):
   *
   *   const p = await r.project();   // throws if no active project is set
   *   await p.functions.list();
   */
  async active(): Promise<string | null> {
    const getter = this.client.credentials.getActiveProject;
    if (!getter) return null;
    return getter.call(this.client.credentials);
  }
}

function formatRestQuery(query: ProjectRestOptions["query"]): string {
  if (query === undefined) return "";
  if (typeof query === "string") {
    if (!query) return "";
    return query.startsWith("?") ? query : `?${query}`;
  }
  const sp = new URLSearchParams(query);
  const out = sp.toString();
  return out ? `?${out}` : "";
}

function normalizeValidationProject(opts: ValidateExposeOptions): string | undefined {
  if (
    opts.project !== undefined &&
    opts.project_id !== undefined &&
    opts.project !== opts.project_id
  ) {
    // local-check: sdk_normalization — the SDK's project/project_id aliases disagree
    throw new LocalError(
      "Pass only one project context to projects.validateExpose(): `project` and `project_id` differ.",
      "validating expose manifest",
    );
  }
  return opts.project ?? opts.project_id;
}

function parseExposeManifestValidationInput(
  manifest: ExposeManifestValidationInput,
): { manifest: unknown } | ExposeManifestValidationResult {
  if (typeof manifest !== "string") return { manifest };
  try {
    return { manifest: JSON.parse(manifest) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      hasErrors: true,
      errors: [
        {
          type: "schema-shape",
          severity: "error",
          detail: `Expose manifest JSON is invalid: ${message}`,
          fix: "Pass a JSON object matching the expose manifest v1 schema before running semantic validation.",
        },
      ],
      warnings: [],
    };
  }
}
