/**
 * `functions` namespace — serverless function lifecycle.
 *
 * `deploy` routes through the unified apply engine (`/apply/v1`, a
 * `functions.patch.set` release) — the legacy `POST /projects/v1/admin/:id/
 * functions` route was removed gateway-side. invoke/logs/list/delete/update
 * cover `/projects/v1/admin/:id/functions*` and `/functions/v1/:name`, plus
 * the client-side `logsByRequestId` fan-out (no project-wide logs route
 * exists) and the `origin` tagging/filter on every log entry, plus
 * the opt-in runtime rebuild/rebuildAll against `/projects/v1/:id/functions*`
 * (wallet-authed, capability `function-runtime-rebuild`).
 */

import type { Client } from "../kernel.js";
import { LocalError } from "../errors.js";
import { requireProjectCredentials } from "../project-credentials.js";
import { Deploy } from "./deploy.js";
import type { FunctionScheduleTriggerSpec, FunctionSpec, FunctionTriggerSpec, ReleaseSpec, WarningEntry } from "./deploy.types.js";
import type {
  DeleteFunctionResult,
  FunctionDeployOptions,
  FunctionDeployResult,
  FunctionInvokeOptions,
  FunctionInvokeResult,
  FunctionListResult,
  FunctionLogEntry,
  FunctionLogOrigin,
  FunctionLogOriginFilter,
  FunctionLogSearchEntry,
  FunctionLogSearchError,
  FunctionLogsByRequestIdOptions,
  FunctionLogsByRequestIdResult,
  FunctionLogsHiddenCounts,
  FunctionLogsOptions,
  FunctionLogsResult,
  FunctionRunCreateOptions,
  FunctionRunHandle,
  FunctionRunListOptions,
  FunctionRunListResult,
  FunctionRunLogsOptions,
  FunctionRunRedriveOptions,
  FunctionRunRetryPolicy,
  FunctionRunStatus,
  FunctionRunWaitOptions,
  FunctionRebuildBatchResult,
  FunctionRebuildResult,
  FunctionScheduleOptions,
  FunctionScheduleResult,
  FunctionTriggerRecord,
  FunctionUnscheduleOptions,
  FunctionUpdateOptions,
  FunctionUpdateResult,
} from "./functions.types.js";

const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Lambda runtime control lines. Every pattern anchors at the start of the
 * (trimmed) CloudWatch message; nothing a function writes through `console.*`
 * can start this way because the Node runtime's text log format prefixes app
 * output with `<iso-timestamp>\t<request-uuid>\t<LEVEL>\t`.
 *
 *   INIT_START / INIT_REPORT       cold-start init phase
 *   RESTORE_START / RESTORE_REPORT SnapStart restore phase (`class: "ssr"`)
 *   START / END / REPORT RequestId per-invocation bookends (billed duration…)
 *   EXTENSION / LOGS / TELEMETRY   extension registration banners
 *
 * Deliberately NOT platform: `Task timed out after …`, `RequestId: … Error:
 * Runtime exited …`, and the wrapper's own `{"event":"function.error",…}`
 * diagnostics — those describe what happened to the app code and stay `app`.
 */
const PLATFORM_LOG_LINE_RE = /^(?:INIT_START\b|INIT_REPORT\b|RESTORE_START\b|RESTORE_REPORT\b|START RequestId:|END RequestId:|REPORT RequestId:|EXTENSION\t|LOGS\t|TELEMETRY\t)/;

/**
 * Classify one CloudWatch log line as a Lambda runtime control line
 * (`platform`) or function output (`app`). Pure; safe on any string.
 */
export function classifyFunctionLogLine(message: string): FunctionLogOrigin {
  const line = typeof message === "string" ? message.trimStart() : "";
  return PLATFORM_LOG_LINE_RE.test(line) ? "platform" : "app";
}

const FUNCTION_LOG_ORIGIN_FILTERS: ReadonlySet<string> = new Set(["app", "platform", "all"]);

function validateFunctionLogOriginFilter(value: unknown, context: string): FunctionLogOriginFilter {
  if (value === undefined) return "all";
  if (typeof value !== "string" || !FUNCTION_LOG_ORIGIN_FILTERS.has(value)) {
    // local-check: sdk_normalization — origin also drives the SDK's client-side log filter
    throw new LocalError(
      `Invalid functions.logs origin: ${String(value)} (expected "app", "platform", or "all")`,
      context,
    );
  }
  return value as FunctionLogOriginFilter;
}

/**
 * Tag every entry with its origin and apply the client-side filter. The wire
 * response never carries `origin`; it is computed here so CLI/MCP never
 * re-derive it.
 */
function applyFunctionLogOrigin(
  logs: FunctionLogEntry[] | undefined,
  origin: FunctionLogOriginFilter,
): { logs: FunctionLogEntry[]; hidden?: FunctionLogsHiddenCounts } {
  const tagged: FunctionLogEntry[] = (Array.isArray(logs) ? logs : []).map((entry) => ({
    ...entry,
    origin: classifyFunctionLogLine(entry?.message ?? ""),
  }));
  if (origin === "all") return { logs: tagged };
  const hidden: FunctionLogsHiddenCounts = { platform: 0, app: 0 };
  const kept: FunctionLogEntry[] = [];
  for (const entry of tagged) {
    if (entry.origin === origin) kept.push(entry);
    else hidden[entry.origin] += 1;
  }
  return { logs: kept, hidden };
}

// How many functions `logsByRequestId` reads at once (D-function-diagnostics-19).
const LOGS_BY_REQUEST_ID_CONCURRENCY = 3;

/** `Promise.allSettled` over `items`, with at most `limit` running at once; results keep the items' order. */
async function settleWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await run(items[index]!) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function compareFunctionLogEntries(a: FunctionLogEntry, b: FunctionLogEntry): number {
  const ta = a.timestamp ? Date.parse(a.timestamp) : 0;
  const tb = b.timestamp ? Date.parse(b.timestamp) : 0;
  return (Number.isNaN(ta) ? 0 : ta) - (Number.isNaN(tb) ? 0 : tb);
}

export class FunctionRunTerminalError extends Error {
  readonly run: FunctionRunHandle;
  readonly code?: string;

  constructor(run: FunctionRunHandle) {
    const message = run.last_error?.message ?? `Function run ${run.run_id} reached terminal status ${run.status}`;
    super(message);
    this.name = "FunctionRunTerminalError";
    this.run = run;
    this.code = run.last_error?.code;
  }
}

export class Functions {
  readonly runs: FunctionRuns;
  readonly retry = {
    standard: (opts: { maxAttempts?: number; minDelaySeconds?: number; maxDelaySeconds?: number } = {}): FunctionRunRetryPolicy => ({
      preset: "standard",
      ...(opts.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
      ...(opts.minDelaySeconds !== undefined ? { minDelaySeconds: opts.minDelaySeconds } : {}),
      ...(opts.maxDelaySeconds !== undefined ? { maxDelaySeconds: opts.maxDelaySeconds } : {}),
    }),
  };

  constructor(private readonly client: Client) {
    this.runs = new FunctionRuns(client);
  }

  /**
   * Deploy a serverless function through the unified apply engine. Builds a
   * one-function `functions.patch.set` {@link ReleaseSpec} (additive — never
   * touches coexisting functions) and runs it through the same `/apply/v1`
   * state machine as `r.project(id).apply`. The legacy
   * `POST /projects/v1/admin/:id/functions` route was removed gateway-side.
   *
   * Deployed functions can `import { db, adminDb, email, ai } from
   * "@run402/functions"` — the in-function helper library is auto-bundled by
   * the platform.
   *
   * `opts.deps` lists additional npm packages to install and bundle (capability
   * `apply-v1-function-deps`). Bare names resolve to the latest published
   * version at deploy time; pinned or range specs (`"lodash@4.17.21"`,
   * `"date-fns@^3.0.0"`) are honored verbatim. `@run402/functions` and native
   * binary modules are rejected by the gateway. The actually-installed concrete
   * versions land on the function record; the deploy reads that record back
   * after the apply and returns them as
   * {@link FunctionDeployResult.deps_resolved} and `runtime_version` (`null`
   * when the record does not carry the field).
   *
   * Authorizes through the standard apply credential — a SIWX wallet, or the
   * write-approval `project.deploy` gate for a wallet-less person — NOT the
   * project service key. Non-fatal deploy issues (bundle size warnings, esbuild
   * advisories) surface in {@link FunctionDeployResult.warnings}.
   *
   * @throws {ProjectNotFound} when the project is absent from the local keystore.
   * @throws {Run402DeployError} on any apply state-machine failure.
   * @throws {PaymentRequired} when the project lease has expired.
   */
  async deploy(projectId: string, opts: FunctionDeployOptions): Promise<FunctionDeployResult> {
    validateNonEmptyString(opts.name, "name", "deploying function");
    validateFunctionCode(opts.code, "code", "deploying function");
    validateFunctionConfig(opts.config, "config", "deploying function");
    validateFunctionDeps(opts.deps, "deps", "deploying function");
    validateFunctionSchedule(opts.schedule, "schedule", "deploying function");
    validateScheduleTimezone(opts.timezone, opts.schedule, "deploying function");

    // Fast-fail on an unknown project id before planning (and the spec needs
    // the id). The deploy authorizes via the apply credential, not the
    // service key — the legacy service-key route no longer exists.
    const project = await requireProjectCredentials(this.client, projectId, "deploying function");

    const fn: FunctionSpec = {
      runtime: "node22",
      source: { data: opts.code, contentType: "text/javascript; charset=utf-8" },
    };
    if (opts.config !== undefined) {
      fn.config = { timeoutSeconds: opts.config.timeout, memoryMb: opts.config.memory };
    }
    if (opts.deps !== undefined) fn.deps = opts.deps;
    // Tools passed as data are sent as written; otherwise the Node entry's
    // reader fills them from `code` when the deploy normalizes this spec.
    if (opts.tools !== undefined) fn.tools = opts.tools;
    // A deploy replaces the function, triggers included: keep the ones it
    // has, and declare `schedule` as a schedule trigger beside them.
    const current = await currentTriggers(this, projectId, opts.name);
    const triggers = opts.schedule === undefined
      ? current.map(toTriggerSpec)
      : withSchedule(current, opts.schedule === null || opts.schedule === "" ? null : opts.schedule, { timezone: opts.timezone }).triggers;
    if (triggers.length > 0) fn.triggers = triggers;

    const spec: ReleaseSpec = {
      project_id: projectId,
      functions: { patch: { set: { [opts.name]: fn } } },
    };

    const result = await new Deploy(this.client).apply(spec, {});
    // The apply result carries urls + warnings, not per-function build
    // metadata; the function record does, so read it back once.
    const { functions } = await this.list(projectId);
    const record = (functions ?? []).find((f) => f.name === opts.name);

    // Map the release-level `DeployResult` back to the stable
    // `FunctionDeployResult`. Triggers, `runtime_version` and
    // `deps_resolved` come from the record (`null` when it does not carry
    // them). `runtime` / `timeout` / `memory` echo the request (or the
    // documented defaults).
    const warnings = result.warnings.map((w: WarningEntry) => w.message);
    return {
      name: opts.name,
      url: result.urls[opts.name] ?? `${this.client.apiBase}/functions/v1/${opts.name}`,
      status: "deployed",
      runtime: "node22",
      timeout: opts.config?.timeout ?? 15,
      memory: opts.config?.memory ?? 128,
      triggers: record?.triggers ?? [],
      created_at: new Date().toISOString(),
      runtime_version: record?.runtime_version ?? null,
      deps_resolved: record?.deps_resolved ?? null,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /**
   * Invoke a deployed function via HTTP. Uses the project's service key as
   * the API key. The returned `body` is parsed JSON when the response was
   * JSON, otherwise the raw text.
   */
  async invoke(
    projectId: string,
    name: string,
    opts: FunctionInvokeOptions = {},
  ): Promise<FunctionInvokeResult> {
    const project = await requireProjectCredentials(this.client, projectId, "invoking function");

    const method = opts.method ?? "POST";
    const headers: Record<string, string> = {
      apikey: project.service_key,
      ...(opts.headers ?? {}),
    };
    if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;

    const requestOpts: Parameters<Client["request"]>[1] = {
      method,
      headers,
      context: "invoking function",
    };
    if (method !== "GET" && method !== "HEAD" && opts.body !== undefined) {
      if (typeof opts.body === "string") {
        requestOpts.rawBody = opts.body;
      } else {
        requestOpts.body = opts.body;
      }
    }

    const start = Date.now();
    let response = await this.client.requestWithResponse<unknown>(`/functions/v1/${name}`, requestOpts);
    const runId = paidFacadeRunId(response.body);
    if (opts.wait && response.status === 202 && runId) {
      await this.runs.wait(projectId, runId, opts.wait);
      if (opts.idempotencyKey) {
        response = await this.client.requestWithResponse<unknown>(`/functions/v1/${name}`, requestOpts);
      }
    }
    return {
      status: response.status,
      body: response.body,
      duration_ms: Date.now() - start,
    };
  }

  /**
   * Get recent logs for a function. Default tail 50; `since` accepts an ISO
   * 8601 timestamp or epoch milliseconds for incremental polling. Pass
   * `requestId` to retrieve logs correlated to a routed request failure.
   */
  async logs(
    projectId: string,
    name: string,
    opts: FunctionLogsOptions = {},
  ): Promise<FunctionLogsResult> {
    // The project's own service key when cached; otherwise the client's
    // principal credential (SIWX / session / grant key), which the gateway
    // authorizes with project.read — the agent a Buzz page addresses runs
    // the logs drill-down an error fingerprint hands it without a key. A
    // provider that names the project with no service key (a CI session)
    // reads on its own credential too, never an empty bearer.
    const project = await this.client.getProjectCredentials(projectId);

    const tail = opts.tail ?? 50;
    const origin = validateFunctionLogOriginFilter(opts.origin, "fetching function logs");
    const search = new URLSearchParams({ tail: String(tail) });
    const sinceMs = opts.since !== undefined ? parseLogSince(opts.since) : undefined;
    if (sinceMs !== undefined) search.set("since", String(sinceMs));
    if (opts.until !== undefined) {
      const untilMs = parseLogSince(opts.until, "until");
      search.set("until", String(untilMs));
    }
    if (opts.requestId !== undefined) {
      search.set("request_id", opts.requestId);
    }
    // The gateway filters while it reads, so `tail` counts the lines kept; the client filter below is then a no-op
    if (origin !== "all") search.set("origin", origin);
    const path = `/projects/v1/admin/${projectId}/functions/${encodeURIComponent(name)}/logs?${search.toString()}`;

    const wire = await this.client.request<{ logs?: FunctionLogEntry[]; hidden?: FunctionLogsHiddenCounts; truncated?: boolean }>(path, {
      ...(project?.service_key ? { headers: { Authorization: `Bearer ${project.service_key}` }, withAuth: false } : { withAuth: true }),
      context: "fetching function logs",
    });
    const filtered = applyFunctionLogOrigin(wire?.logs, origin);
    const hidden = filtered.hidden && wire?.hidden
      ? { platform: filtered.hidden.platform + wire.hidden.platform, app: filtered.hidden.app + wire.hidden.app }
      : filtered.hidden;
    return {
      logs: filtered.logs,
      origin,
      ...(hidden ? { hidden } : {}),
      ...(wire?.truncated === true ? { truncated: true as const } : {}),
    };
  }

  /**
   * Project-wide request-id search. The gateway has no cross-function logs
   * route, so this fans `logs()` out across every function in the project
   * (or just `functionName`) and merges the matches oldest-first. A function
   * whose read failed lands in `errors[]` by name; the others still answer.
   * Accepts `req_…` (the `x-run402-request-id` response header), `fnrun_…`,
   * and `fnatt_…` ids.
   */
  async logsByRequestId(
    projectId: string,
    requestId: string,
    opts: FunctionLogsByRequestIdOptions = {},
  ): Promise<FunctionLogsByRequestIdResult> {
    const context = "searching function logs by request id";
    validateNonEmptyString(requestId, "requestId", context);
    const tail = opts.tail ?? 100;
    const origin = validateFunctionLogOriginFilter(opts.origin, context);
    if (opts.since !== undefined) parseLogSince(opts.since);
    if (opts.until !== undefined) parseLogSince(opts.until, "until");

    let names: string[];
    if (opts.functionName !== undefined) {
      validateNonEmptyString(opts.functionName, "functionName", context);
      names = [opts.functionName];
    } else {
      const list = await this.list(projectId);
      names = (list?.functions ?? []).map((fn) => fn.name).filter((n): n is string => typeof n === "string" && n.length > 0);
    }

    // A few at a time: every read spends the same account-wide CloudWatch quota, so a project's whole fan-out at once
    // throttles it for everyone.
    const results = await settleWithConcurrency(names, LOGS_BY_REQUEST_ID_CONCURRENCY, (name) =>
      this.logs(projectId, name, { tail, since: opts.since, until: opts.until, requestId, origin }).then((result) => ({ name, result })),
    );

    const scanned: string[] = [];
    const entries: FunctionLogSearchEntry[] = [];
    const errors: FunctionLogSearchError[] = [];
    const hidden: FunctionLogsHiddenCounts = { platform: 0, app: 0 };
    const truncatedFunctions: string[] = [];
    results.forEach((settled, index) => {
      const name = names[index]!;
      if (settled.status === "fulfilled") {
        scanned.push(name);
        if (settled.value.result.truncated) truncatedFunctions.push(name);
        for (const entry of settled.value.result.logs) entries.push({ function: name, ...entry });
        if (settled.value.result.hidden) {
          hidden.platform += settled.value.result.hidden.platform;
          hidden.app += settled.value.result.hidden.app;
        }
        return;
      }
      const reason: unknown = settled.reason;
      const message = reason instanceof Error ? reason.message : String(reason);
      const code = reason && typeof reason === "object" && typeof (reason as { code?: unknown }).code === "string"
        ? (reason as { code: string }).code
        : undefined;
      errors.push({ function: name, message, ...(code ? { code } : {}) });
    });
    entries.sort(compareFunctionLogEntries);

    return {
      request_id: requestId,
      scanned,
      entries,
      errors,
      origin,
      ...(origin !== "all" ? { hidden } : {}),
      ...(truncatedFunctions.length > 0 ? { truncated_functions: truncatedFunctions } : {}),
    };
  }

  /** List deployed functions for a project. */
  async list(projectId: string): Promise<FunctionListResult> {
    const project = await requireProjectCredentials(this.client, projectId, "listing functions");

    return this.client.request<FunctionListResult>(
      `/projects/v1/admin/${projectId}/functions`,
      {
        headers: { Authorization: `Bearer ${project.service_key}` },
        context: "listing functions",
      },
    );
  }

  /** Delete a deployed function. */
  async delete(projectId: string, name: string): Promise<DeleteFunctionResult> {
    const project = await requireProjectCredentials(this.client, projectId, "deleting function");

    return this.client.request<DeleteFunctionResult>(
      `/projects/v1/admin/${projectId}/functions/${encodeURIComponent(name)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${project.service_key}` },
        context: "deleting function",
      },
    );
  }

  /**
   * Update a function's timeout / memory without re-deploying. A schedule is
   * a trigger in the release: use {@link Functions.schedule} /
   * {@link Functions.unschedule}.
   */
  async update(
    projectId: string,
    name: string,
    opts: FunctionUpdateOptions,
  ): Promise<FunctionUpdateResult> {
    if (Object.prototype.hasOwnProperty.call(opts, "schedule")) {
      // local-check: argument — removed SDK option the SDK would otherwise drop
      throw new LocalError(
        "functions.update no longer takes schedule: use functions.schedule(projectId, name, cron) or functions.unschedule(projectId, name)",
        "updating function",
      );
    }

    const project = await requireProjectCredentials(this.client, projectId, "updating function");

    const body: Record<string, unknown> = {};
    if (opts.timeout !== undefined || opts.memory !== undefined) {
      const config: Record<string, number> = {};
      if (opts.timeout !== undefined) config.timeout = opts.timeout;
      if (opts.memory !== undefined) config.memory = opts.memory;
      body.config = config;
    }

    return this.client.request<FunctionUpdateResult>(
      `/projects/v1/admin/${projectId}/functions/${encodeURIComponent(name)}`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${project.service_key}` },
        body,
        context: "updating function",
      },
    );
  }

  /**
   * Schedule a deployed function: declare a schedule trigger
   * (`{ type: "schedule", cron, timezone?, id? }`) and apply it as a
   * `functions.patch.set` entry without source, which keeps the function's
   * code, settings and other triggers (the gateway carries them forward).
   * Each tick creates a durable function run (`X-Run402-Trigger:
   * function_run`, `source.type: "schedule"`).
   *
   * Without `id`, this schedule replaces every schedule trigger the function
   * has and the gateway derives its id from the cron and timezone; with `id`,
   * only that trigger is added or replaced. Returns the function's schedule
   * triggers as stored after the change.
   *
   * @throws {LocalError} on a cron that is not a non-empty string.
   * @throws {Run402DeployError} when the function is not deployed, or the
   *   gateway refuses the trigger (cron, id, tier interval, invalid timezone).
   */
  async schedule(
    projectId: string,
    name: string,
    cron: string,
    opts: FunctionScheduleOptions = {},
  ): Promise<FunctionScheduleResult> {
    validateNonEmptyString(name, "name", "scheduling function");
    validateFunctionSchedule(cron, "cron", "scheduling function");
    if (typeof cron !== "string" || cron.trim() === "") {
      // local-check: argument — cron wrong type or empty
      throw new LocalError("cron must be a 5-field cron string", "scheduling function");
    }
    if (opts.timezone !== undefined && (typeof opts.timezone !== "string" || opts.timezone.trim() === "")) {
      // local-check: argument — timezone wrong type or empty
      throw new LocalError("timezone must be an IANA time zone name such as \"UTC\"", "scheduling function");
    }
    const current = await currentTriggers(this, projectId, name);
    const next = withSchedule(current, cron, { timezone: opts.timezone, id: opts.id });
    return applyTriggers(this.client, this, projectId, name, next.triggers, current);
  }

  /**
   * Remove a function's schedule: every schedule trigger, or only the one
   * named by `id`. The function's code, settings and other triggers stay.
   * Removing a schedule the function does not have changes nothing and
   * returns `removed: []`.
   */
  async unschedule(
    projectId: string,
    name: string,
    opts: FunctionUnscheduleOptions = {},
  ): Promise<FunctionScheduleResult> {
    validateNonEmptyString(name, "name", "unscheduling function");
    const current = await currentTriggers(this, projectId, name);
    const next = withSchedule(current, null, { id: opts.id });
    if (next.removed.length === 0) {
      return {
        name,
        schedule_triggers: current.filter(isScheduleRecord),
        removed: [],
        release_id: "",
        operation_id: "",
      };
    }
    return applyTriggers(this.client, this, projectId, name, next.triggers, current);
  }

  /**
   * Refresh a single runtime-stale function onto the gateway's current entry
   * wrapper + bundled runtime, WITHOUT changing its source (capability
   * `function-runtime-rebuild`, gateway v1.69+).
   *
   * A gateway-side fix to the function entry wrapper (e.g. the SSR `auth.*`
   * fixes) only reaches a deployed function when it is re-bundled — a plain
   * redeploy with unchanged source skips it (apply's release diff keys on the
   * source `code_hash`, not the wrapper). This re-bundles from the function's
   * STORED source with dependencies pinned to the recorded `deps_resolved`
   * exact versions, so the only change is the wrapper/runtime: `code_hash` is
   * unchanged and no new release is created. Strictly opt-in — the platform
   * never auto-rebuilds.
   *
   * Wallet-authed (the caller must own the project) and allowed during billing
   * grace (`past_due` / `frozen` / `dormant`); it adds no capacity. No service
   * key is required — the gateway derives it from the wallet-owned project.
   *
   * @throws {ApiError} HTTP 404 when the function does not exist; HTTP 403 when
   *   the wallet does not own the project; HTTP 409 with code
   *   `CANNOT_REBUILD_UNLOCKED_DEPS` for functions deployed before dependency
   *   locking (`deps_resolved` is NULL) — redeploy from source to refresh.
   */
  async rebuild(projectId: string, name: string): Promise<FunctionRebuildResult> {
    validateNonEmptyString(name, "name", "rebuilding function");

    return this.client.request<FunctionRebuildResult>(
      `/projects/v1/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(name)}/rebuild`,
      {
        method: "POST",
        context: "rebuilding function",
      },
    );
  }

  /**
   * Refresh ALL of a project's functions onto the gateway's current entry
   * wrapper + bundled runtime (capability `function-runtime-rebuild`). Same
   * deterministic, deps-locked, release-agnostic semantics as
   * {@link Functions.rebuild} applied per function.
   *
   * Per-function failures are isolated and never abort the batch: a function
   * that fails to rebuild (bundle/upload error, or the
   * `CANNOT_REBUILD_UNLOCKED_DEPS` refusal) keeps its previously-deployed
   * artifact and is reported as `{ rebuilt: false, error, code? }` in
   * `results`. Wallet-authed (project ownership) and allowed during billing
   * grace.
   */
  async rebuildAll(projectId: string): Promise<FunctionRebuildBatchResult> {
    return this.client.request<FunctionRebuildBatchResult>(
      `/projects/v1/${encodeURIComponent(projectId)}/functions/rebuild`,
      {
        method: "POST",
        context: "rebuilding functions",
      },
    );
  }
}

function paidFacadeRunId(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const runId = (body as Record<string, unknown>).run_id;
  return typeof runId === "string" && /^fnrun_[A-Za-z0-9_-]+$/.test(runId) ? runId : null;
}

export class FunctionRuns {
  constructor(private readonly client: Client) {}

  async create(
    projectId: string,
    functionName: string,
    opts: FunctionRunCreateOptions,
  ): Promise<FunctionRunHandle> {
    validateNonEmptyString(functionName, "functionName", "creating function run");
    const project = await requireProjectCredentials(this.client, projectId, "creating function run");
    const body = normalizeFunctionRunCreate(opts, "creating function run");
    return this.client.request<FunctionRunHandle>(
      `/functions/v1/${encodeURIComponent(functionName)}/runs`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${project.service_key}`,
          "Idempotency-Key": body.idempotency_key,
        },
        body,
        context: "creating function run",
      },
    );
  }

  async list(
    projectId: string,
    functionName: string,
    opts: FunctionRunListOptions = {},
  ): Promise<FunctionRunListResult> {
    validateNonEmptyString(functionName, "functionName", "listing function runs");
    const project = await requireProjectCredentials(this.client, projectId, "listing function runs");
    const search = new URLSearchParams();
    if (opts.status !== undefined) search.set("status", opts.status);
    if (opts.eventType !== undefined) {
      validateNonEmptyString(opts.eventType, "eventType", "listing function runs");
      search.set("event_type", opts.eventType);
    }
    if (opts.since !== undefined) search.set("since", String(opts.since));
    if (opts.until !== undefined) search.set("until", String(opts.until));
    if (opts.limit !== undefined) search.set("limit", String(opts.limit));
    if (opts.cursor !== undefined) {
      validateNonEmptyString(opts.cursor, "cursor", "listing function runs");
      search.set("cursor", opts.cursor);
    }
    const qs = search.toString();
    return this.client.request<FunctionRunListResult>(
      `/functions/v1/${encodeURIComponent(functionName)}/runs${qs ? `?${qs}` : ""}`,
      {
        headers: { Authorization: `Bearer ${project.service_key}` },
        context: "listing function runs",
      },
    );
  }

  async get(projectId: string, runId: string): Promise<FunctionRunHandle> {
    const project = await requireProjectCredentials(this.client, projectId, "fetching function run");
    validateNonEmptyString(runId, "runId", "fetching function run");
    return this.client.request<FunctionRunHandle>(
      `/functions/v1/runs/${encodeURIComponent(runId)}`,
      {
        headers: { Authorization: `Bearer ${project.service_key}` },
        context: "fetching function run",
      },
    );
  }

  async logs(
    projectId: string,
    runId: string,
    opts: FunctionRunLogsOptions = {},
  ): Promise<FunctionLogsResult> {
    const project = await requireProjectCredentials(this.client, projectId, "fetching function run logs");
    validateNonEmptyString(runId, "runId", "fetching function run logs");
    const tail = opts.tail ?? 50;
    const search = new URLSearchParams({ tail: String(tail) });
    if (opts.since !== undefined) search.set("since", String(opts.since));
    const wire = await this.client.request<{ logs?: FunctionLogEntry[]; truncated?: boolean }>(
      `/functions/v1/runs/${encodeURIComponent(runId)}/logs?${search.toString()}`,
      {
        headers: { Authorization: `Bearer ${project.service_key}` },
        context: "fetching function run logs",
      },
    );
    return {
      logs: applyFunctionLogOrigin(wire?.logs, "all").logs,
      origin: "all",
      ...(wire?.truncated === true ? { truncated: true as const } : {}),
    };
  }

  async cancel(projectId: string, runId: string): Promise<FunctionRunHandle> {
    const project = await requireProjectCredentials(this.client, projectId, "cancelling function run");
    validateNonEmptyString(runId, "runId", "cancelling function run");
    return this.client.request<FunctionRunHandle>(
      `/functions/v1/runs/${encodeURIComponent(runId)}/cancel`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${project.service_key}` },
        context: "cancelling function run",
      },
    );
  }

  async redrive(
    projectId: string,
    runId: string,
    opts: FunctionRunRedriveOptions = {},
  ): Promise<FunctionRunHandle> {
    const project = await requireProjectCredentials(this.client, projectId, "redriving function run");
    validateNonEmptyString(runId, "runId", "redriving function run");
    const body: Record<string, unknown> = {};
    if (opts.retry !== undefined) body.retry = normalizeRetry(opts.retry);
    return this.client.request<FunctionRunHandle>(
      `/functions/v1/runs/${encodeURIComponent(runId)}/redrive`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${project.service_key}` },
        body,
        context: "redriving function run",
      },
    );
  }

  async wait(
    projectId: string,
    runId: string,
    opts: FunctionRunWaitOptions = {},
  ): Promise<FunctionRunHandle> {
    const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
    const intervalMs = opts.intervalMs ?? 1000;
    const throwOnFailure = opts.throwOnFailure ?? true;
    for (;;) {
      const run = await this.get(projectId, runId);
      if (run.terminal) {
        if (throwOnFailure && run.status !== "succeeded") {
          throw new FunctionRunTerminalError(run);
        }
        return run;
      }
      if (Date.now() >= deadline) {
        // local-check: sdk_normalization — the SDK's own polling deadline
        throw new LocalError(`Timed out waiting for function run ${runId}`, "waiting for function run");
      }
      await sleep(Math.max(0, intervalMs));
    }
  }
}

function parseLogSince(since: string, field: "since" | "until" = "since"): number {
  const raw = String(since).trim();
  const ms = /^\d+$/.test(raw)
    ? Number(raw)
    : ISO_DATE_TIME_RE.test(raw)
      ? Date.parse(raw)
      : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms < 0) {
    // local-check: sdk_normalization — SDK converts since/until to epoch ms
    throw new LocalError(
      `Invalid functions.logs ${field} timestamp: ${since}`,
      "fetching function logs",
    );
  }
  return ms;
}

function normalizeFunctionRunCreate(
  opts: FunctionRunCreateOptions,
  context: string,
): Record<string, unknown> & { idempotency_key: string } {
  if (!opts || typeof opts !== "object") {
    // local-check: argument — missing options object
    throw new LocalError("function run options must be an object", context);
  }
  validateNonEmptyString(opts.eventType, "eventType", context);
  if (typeof opts.idempotencyKey !== "string" || opts.idempotencyKey.trim() === "") {
    // local-check: argument — missing required idempotencyKey
    throw new LocalError("idempotencyKey is required for function run creation", context);
  }
  if (opts.delay !== undefined && opts.delaySeconds !== undefined) {
    // local-check: argument — two SDK aliases for one wire field
    throw new LocalError("delay and delaySeconds are mutually exclusive for function run creation", context);
  }
  const body: Record<string, unknown> & { idempotency_key: string } = {
    event_type: opts.eventType,
    idempotency_key: opts.idempotencyKey,
  };
  if (opts.payload !== undefined) body.payload = validateJsonObject(opts.payload, "payload", context);
  if (opts.runAt !== undefined) body.run_at = isoFromDateInput(opts.runAt, "runAt", context);
  if (opts.delay !== undefined) body.delay_seconds = parseDurationSeconds(opts.delay, "delay", context);
  if (opts.delaySeconds !== undefined) body.delay_seconds = parseDurationSeconds(opts.delaySeconds, "delaySeconds", context);
  if (opts.expiresAt !== undefined) body.expires_at = isoFromDateInput(opts.expiresAt, "expiresAt", context);
  if (opts.expiresAfter !== undefined) {
    const seconds = parseDurationSeconds(opts.expiresAfter, "expiresAfter", context);
    body.expires_at = new Date(Date.now() + seconds * 1000).toISOString();
  }
  if (opts.retry !== undefined) body.retry = normalizeRetry(opts.retry);
  if (opts.priority !== undefined) body.priority = opts.priority;
  return body;
}

function normalizeRetry(retry: FunctionRunRetryPolicy): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries({
      ...retry,
      ...(retry.maxAttempts !== undefined ? { max_attempts: retry.maxAttempts } : {}),
      ...(retry.minDelaySeconds !== undefined ? { min_delay_seconds: retry.minDelaySeconds } : {}),
      ...(retry.maxDelaySeconds !== undefined ? { max_delay_seconds: retry.maxDelaySeconds } : {}),
    }).filter(([key]) => key !== "maxAttempts" && key !== "minDelaySeconds" && key !== "maxDelaySeconds"),
  );
}

function validateJsonObject(value: unknown, resource: string, context: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    // local-check: argument — value is not a JSON object
    throw new LocalError(`${resource} must be a JSON object`, context);
  }
  return value as Record<string, unknown>;
}

function validateNonEmptyString(value: unknown, resource: string, context: string): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") {
    // local-check: argument — value wrong type or empty
    throw new LocalError(`${resource} must be a non-empty string`, context);
  }
}

function isoFromDateInput(value: string | Date, resource: string, context: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    // local-check: sdk_normalization — SDK converts the date input to ISO
    throw new LocalError(`${resource} must be an ISO-8601 timestamp`, context);
  }
  return date.toISOString();
}

function parseDurationSeconds(value: string | number, resource: string, context: string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      // local-check: sdk_normalization — SDK converts the duration to seconds
      throw new LocalError(`${resource} must be a non-negative duration`, context);
    }
    return Math.ceil(value);
  }
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/i);
  if (!match) {
    // local-check: sdk_normalization — SDK parses the duration string
    throw new LocalError(`${resource} must be a duration such as "10m", "1h", or "3d"`, context);
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier =
    unit.startsWith("ms") ? 0.001 :
    unit.startsWith("s") ? 1 :
    unit.startsWith("m") ? 60 :
    unit.startsWith("h") ? 3600 :
    86400;
  return Math.ceil(amount * multiplier);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateFunctionConfig(config: unknown, resource: string, context: string): void {
  if (config === undefined) return;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    // local-check: argument — config wrong type
    throw new LocalError(`${resource} must be an object`, context);
  }
}

function validateFunctionCode(value: unknown, resource: string, context: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    // local-check: argument — code wrong type or empty
    throw new LocalError(`${resource} must be a non-empty source string`, context);
  }
}

function validateFunctionDeps(value: unknown, resource: string, context: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    // local-check: argument — deps wrong type
    throw new LocalError(`${resource} must be an array of npm package specs`, context);
  }
  for (const [index, dep] of value.entries()) {
    const entry = `${resource}[${index}]`;
    if (typeof dep !== "string" || dep.trim() === "") {
      // local-check: argument — dep entry wrong type or empty
      throw new LocalError(`${entry} must be a non-empty npm package spec`, context);
    }
  }
}

/** The function's deployed triggers from the service-key list; `[]` when it is not deployed. */
async function currentTriggers(fns: Functions, projectId: string, name: string): Promise<FunctionTriggerRecord[]> {
  const { functions } = await fns.list(projectId);
  return (functions ?? []).find((fn) => fn.name === name)?.triggers ?? [];
}

/** Apply one function's triggers as a source-less patch entry (D-unified-apply-15) and read back what was stored. */
async function applyTriggers(
  client: Client,
  fns: Functions,
  projectId: string,
  name: string,
  triggers: FunctionTriggerSpec[],
  before: FunctionTriggerRecord[],
): Promise<FunctionScheduleResult> {
  await requireProjectCredentials(client, projectId, "scheduling function");
  const spec: ReleaseSpec = {
    project_id: projectId,
    functions: { patch: { set: { [name]: { triggers } } } },
  };
  const result = await new Deploy(client).apply(spec, {});
  const stored = await currentTriggers(fns, projectId, name);
  const storedIds = new Set(stored.map((trigger) => trigger.id));
  const warnings = result.warnings.map((w: WarningEntry) => w.message);
  return {
    name,
    schedule_triggers: stored.filter(isScheduleRecord),
    removed: before.filter((trigger) => isScheduleRecord(trigger) && !storedIds.has(trigger.id)).map((trigger) => trigger.id),
    release_id: result.release_id,
    operation_id: result.operation_id,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function validateScheduleTimezone(timezone: unknown, schedule: unknown, context: string): void {
  if (timezone === undefined) return;
  if (typeof timezone !== "string" || timezone.trim() === "") {
    // local-check: argument — timezone wrong type or empty
    throw new LocalError("timezone must be an IANA time zone name such as \"UTC\"", context);
  }
  if (typeof schedule !== "string" || schedule === "") {
    // local-check: argument — SDK only builds a schedule trigger when given a schedule
    throw new LocalError("timezone is only accepted with a schedule", context);
  }
}

function isScheduleRecord(
  trigger: FunctionTriggerRecord,
): trigger is Extract<FunctionTriggerRecord, { type: "schedule" }> {
  return trigger.type === "schedule";
}

/** A listed trigger as a release-spec entry: the list's read-only `schedule_meta` dropped. */
function toTriggerSpec(trigger: FunctionTriggerRecord): FunctionTriggerSpec {
  const { schedule_meta: _meta, ...spec } = trigger as FunctionTriggerRecord & { schedule_meta?: unknown };
  return spec as FunctionTriggerSpec;
}

/**
 * The function's triggers with its schedule set (`cron`) or removed (`null`).
 * Without `id` every schedule trigger is replaced or removed; with `id` only
 * that one. Non-schedule triggers are always kept.
 */
function withSchedule(
  current: FunctionTriggerRecord[],
  cron: string | null,
  opts: { timezone?: string; id?: string },
): { triggers: FunctionTriggerSpec[]; removed: string[] } {
  const replaced = (trigger: FunctionTriggerRecord): boolean =>
    trigger.type === "schedule" && (opts.id === undefined || trigger.id === opts.id);
  const kept = current.filter((trigger) => !replaced(trigger)).map(toTriggerSpec);
  const removed = current.filter(replaced).map((trigger) => trigger.id);
  if (cron === null) return { triggers: kept, removed };
  const schedule: FunctionScheduleTriggerSpec = {
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    type: "schedule",
    cron,
    ...(opts.timezone !== undefined ? { timezone: opts.timezone } : {}),
  };
  return { triggers: [...kept, schedule], removed };
}

function validateFunctionSchedule(value: unknown, resource: string, context: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "string") {
    // local-check: argument — schedule wrong type
    throw new LocalError(`${resource} must be a 5-field cron string, null, or undefined`, context);
  }
}

