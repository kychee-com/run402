/**
 * Request and response types for the `functions` namespace.
 * Maps to `/projects/v1/admin/:id/functions*` and `/functions/v1/:name`.
 */

import type { FunctionAppRepoTriggerSpec, FunctionEmailTriggerSpec, FunctionScheduleTriggerSpec, FunctionToolSpec, FunctionTriggerRunSpec } from "./deploy.types.js";

export interface FunctionConfig {
  /** Timeout in seconds. Tier limits apply. */
  timeout?: number;
  /** Memory in MB. Tier limits apply. */
  memory?: number;
}

export interface FunctionDeployOptions {
  /** Function name — URL-safe slug, used in the invoke path. */
  name: string;
  /** Source code. TypeScript or JavaScript. Must `export default async (req: Request) => Response`. */
  code: string;
  config?: FunctionConfig;
  /**
   * Additional npm packages to bundle with the function. Each entry is an
   * npm spec: a bare name (`"lodash"`) resolves to latest at deploy time;
   * a pinned spec (`"lodash@4.17.21"`) uses that exact version; a range
   * (`"date-fns@^3.0.0"`) is resolved by npm at deploy time.
   *
   * `@run402/functions` is auto-bundled and `run402-functions` is the
   * deprecated package name — both are rejected with HTTP 400. Native
   * binary modules (e.g. `sharp`, `canvas`) are rejected at install time.
   * Limits: max 30 entries, max 200 chars per spec.
   *
   * The actually-installed concrete versions land in
   * {@link FunctionDeployResult.deps_resolved}.
   */
  deps?: string[];
  /**
   * The function's schedule, a 5-field cron: declared as a schedule trigger
   * (`{ type: "schedule", cron }`) beside the function's other triggers.
   * `null` or `""` removes every schedule trigger. Omitted, the function keeps
   * the triggers it has (a deploy replaces the function, so the SDK re-sends
   * them).
   */
  schedule?: string | null;
  /** IANA time zone the schedule's cron is read in (default `UTC`). Only with `schedule`. */
  timezone?: string;
  /**
   * The function's MCP tools, as data. Leave it out with `@run402/sdk/node`:
   * the deploy reads `export const tool` / `export const tools` from `code`
   * and sends them. A deploy replaces the function, tools included, so with
   * neither a reader nor this option the function has none afterwards.
   */
  tools?: FunctionToolSpec[];
}

export interface FunctionDeployResult {
  name: string;
  url: string;
  status: string;
  runtime: string;
  timeout: number;
  memory: number;
  /** The function's triggers as stored after the deploy, schedule triggers with their resolved id. */
  triggers: FunctionTriggerRecord[];
  created_at: string;
  /**
   * The version of `@run402/functions` bundled into the function at deploy
   * time. Set when the function is deployed under the bundling-at-deploy
   * regime (see the companion `drop-functions-layer-and-fix-deps` change).
   * `null` (or omitted) for functions deployed before that change shipped.
   */
  runtime_version?: string | null;
  /**
   * Resolved direct user dependency versions from `--deps`. Map of dep
   * name → actually-installed concrete version (NOT the user's spec
   * string). `{}` when the function was deployed with empty `--deps` under
   * the new regime; `null` (or omitted) for legacy functions.
   *
   * Direct dependencies only — transitive deps, integrity hashes, and
   * peer-dep relationships are NOT included. This is "resolved direct
   * dependency versions," not a lockfile.
   */
  deps_resolved?: Record<string, string> | null;
  /**
   * Non-fatal warnings surfaced during the deploy (e.g. bundle size
   * exceeded the 10 MB recommended threshold but stayed under the 25 MB
   * hard limit; esbuild emitted a warning about a non-literal dynamic
   * import). Sibling to the function record at the top level of the
   * response, NOT inside it. Omitted (or `[]`) when there are no
   * warnings.
   */
  warnings?: string[];
}

export interface FunctionInvokeOptions {
  /** HTTP method. Default `POST`. */
  method?: string;
  /** Request body. Sent as JSON when an object, as-is when a string. */
  body?: string | Record<string, unknown>;
  /** Extra headers to forward. */
  headers?: Record<string, string>;
  /** Stable idempotency key required by paid function invocations. */
  idempotencyKey?: string;
  /** Optional paid-facade wait. On a 202 run handle, poll the run and replay the same key for the retained result. */
  wait?: FunctionRunWaitOptions;
}

export interface FunctionInvokeResult {
  /** HTTP status from the direct invocation facade. Paid calls may return 202 with a pollable run handle. */
  status: number;
  /** Parsed JSON body if the response was JSON, otherwise the raw text. */
  body: unknown;
  /** Wall-clock duration in milliseconds. */
  duration_ms: number;
}

/**
 * Where a log line came from. `platform` is a Lambda runtime control line
 * (`INIT_START`, `START RequestId`, `END RequestId`, `REPORT RequestId`,
 * `INIT_REPORT`, `RESTORE_START`, `RESTORE_REPORT`, extension banners);
 * `app` is everything the function itself wrote, including the wrapper's
 * `function.error` diagnostics and "Task timed out" lines. Computed
 * client-side by `classifyFunctionLogLine`; never part of the wire response.
 */
export type FunctionLogOrigin = "platform" | "app";

/** Origin filter for log reads. `all` (the SDK default) returns every line. */
export type FunctionLogOriginFilter = FunctionLogOrigin | "all";

export interface FunctionLogEntry {
  timestamp: string;
  message: string;
  /** CloudWatch event id, when available. Useful for follow-mode dedupe. */
  event_id?: string;
  /** CloudWatch log stream name, when available. */
  log_stream_name?: string;
  /** CloudWatch ingestion timestamp as ISO 8601, when available. */
  ingestion_time?: string;
  /** Best-effort routed/function request id extracted from structured logs. */
  request_id?: string;
  /** `platform` for Lambda runtime lines, `app` for function output. Set on every entry the SDK returns. */
  origin: FunctionLogOrigin;
}

/** Entries dropped by an origin filter, by origin. */
export interface FunctionLogsHiddenCounts {
  platform: number;
  app: number;
}

export interface FunctionLogsOptions {
  /** Number of log lines. Server clamps to 1000. Default 50. */
  tail?: number;
  /** Only return logs at or after this ISO 8601 timestamp or epoch ms. */
  since?: string;
  /**
   * Only return logs before this ISO 8601 timestamp or epoch ms (exclusive),
   * to read an earlier window that newer lines would push out of `tail`.
   */
  until?: string;
  /** Only return logs correlated to this routed request id, function run id, or attempt id. */
  requestId?: string;
  /**
   * Origin filter. Default `all`. `app` hides Lambda runtime lines
   * (`INIT_START` / `REPORT` …); `platform` shows only those. The gateway
   * applies it while reading, so `tail` counts the lines kept.
   */
  origin?: FunctionLogOriginFilter;
}

export interface FunctionLogsResult {
  logs: FunctionLogEntry[];
  /** The origin filter that was applied (`all` when unfiltered). */
  origin: FunctionLogOriginFilter;
  /** Entries the origin filter dropped. Absent when `origin` is `all`. */
  hidden?: FunctionLogsHiddenCounts;
  /**
   * The gateway stopped this read at its limit of CloudWatch calls and returned the newest lines it found; older
   * lines may be missing. Read a shorter window (a later `since`, or an `until`), or pass `requestId`. Absent when the
   * read finished.
   */
  truncated?: true;
}

export interface FunctionLogsByRequestIdOptions {
  /** Number of log lines PER FUNCTION. Server clamps to 1000. Default 100. */
  tail?: number;
  /** Only return logs at or after this ISO 8601 timestamp or epoch ms. */
  since?: string;
  /** Only return logs before this ISO 8601 timestamp or epoch ms (exclusive). */
  until?: string;
  /** Origin filter, applied by the gateway while reading. Default `all`. */
  origin?: FunctionLogOriginFilter;
  /** Limit the search to one function instead of every function in the project. */
  functionName?: string;
}

/** One log entry from a project-wide request-id search, tagged with its function. */
export interface FunctionLogSearchEntry extends FunctionLogEntry {
  function: string;
}

export interface FunctionLogSearchError {
  function: string;
  message: string;
  /** Gateway error code when the failure carried one. */
  code?: string;
}

export interface FunctionLogsByRequestIdResult {
  request_id: string;
  /** Functions whose logs were read successfully. */
  scanned: string[];
  /** Matching entries across every scanned function, oldest first. */
  entries: FunctionLogSearchEntry[];
  /** Functions whose log read failed; the search is partial when non-empty. */
  errors: FunctionLogSearchError[];
  /** The origin filter that was applied (`all` when unfiltered). */
  origin: FunctionLogOriginFilter;
  /** Entries the origin filter dropped across every scanned function. Absent when `origin` is `all`. */
  hidden?: FunctionLogsHiddenCounts;
  /** Functions whose read the gateway cut short (see `FunctionLogsResult.truncated`). Absent when none was. */
  truncated_functions?: string[];
}

export type FunctionRunStatus =
  | "scheduled"
  | "queued"
  | "running"
  | "retrying"
  | "blocked"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "expired";

/**
 * What orders a run against the other runs of its own project: a `"background"`
 * run waits while the project has a `"normal"` run due.
 */
export type FunctionRunPriority = "normal" | "background";

export interface FunctionRunErrorInfo {
  code: string;
  message: string;
  retryable: boolean;
}

export interface FunctionRunHandle {
  run_id: string;
  function_name: string;
  event_type: string;
  status: FunctionRunStatus;
  terminal: boolean;
  priority: FunctionRunPriority;
  generation: number;
  run_at: string;
  expires_at?: string;
  source: Record<string, unknown>;
  attempts: {
    current: number;
    max: number;
    total: number;
    next_attempt_at?: string;
  };
  last_attempt?: {
    attempt_id: string;
    number: number;
    started_at?: string;
    completed_at?: string;
    duration_ms?: number;
    response_status?: number;
    error?: FunctionRunErrorInfo;
  };
  last_error?: FunctionRunErrorInfo;
  created_at: string;
  updated_at: string;
  completed_at?: string;
  deduplicated?: boolean;
  next_actions: Array<Record<string, unknown>>;
}

export interface FunctionRunRetryPolicy {
  preset?: "standard" | string;
  maxAttempts?: number;
  max_attempts?: number;
  minDelaySeconds?: number;
  min_delay_seconds?: number;
  maxDelaySeconds?: number;
  max_delay_seconds?: number;
  [key: string]: unknown;
}

export interface FunctionRunCreateOptions {
  eventType: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
  runAt?: string;
  delay?: string | number;
  delaySeconds?: number;
  expiresAt?: string;
  expiresAfter?: string | number;
  retry?: FunctionRunRetryPolicy;
  /**
   * `"background"` for work nobody is waiting for (a nightly batch, a routine
   * pass): it starts only while the project has no `"normal"` run due.
   * `"normal"` when omitted.
   */
  priority?: FunctionRunPriority;
}

export interface FunctionRunListOptions {
  status?: FunctionRunStatus;
  eventType?: string;
  since?: string;
  until?: string;
  limit?: number;
  cursor?: string;
}

export interface FunctionRunListResult {
  runs: FunctionRunHandle[];
  next_cursor?: string;
}

export interface FunctionRunLogsOptions {
  tail?: number;
  since?: string;
}

export interface FunctionRunRedriveOptions {
  retry?: FunctionRunRetryPolicy;
}

export interface FunctionRunWaitOptions {
  /** Poll interval in milliseconds. Default 1000. */
  intervalMs?: number;
  /** Maximum wall-clock wait in milliseconds. Default 300000. */
  timeoutMs?: number;
  /** Throw on terminal failed/cancelled/expired. Default true. */
  throwOnFailure?: boolean;
}

/** A schedule trigger's run bookkeeping. */
export interface FunctionScheduleMeta {
  last_run_at?: string;
  /** The `fnrun_` id of the last run the schedule started. */
  last_run_id?: string | null;
  /** The last run's status (`queued`, `succeeded`, `failed`, `blocked`, `error`, …). */
  last_status?: string;
  next_run_at?: string | null;
  run_count?: number;
  last_error?: string | null;
}

/**
 * A deployed trigger as the function list reports it: the release-spec shape
 * (an email trigger names its mailbox by slug), a schedule trigger with every
 * default resolved and its `schedule_meta`.
 */
export type FunctionTriggerRecord =
  | (Required<Omit<FunctionScheduleTriggerSpec, "run">> & { run: FunctionTriggerRunSpec; schedule_meta?: FunctionScheduleMeta })
  | FunctionEmailTriggerSpec
  | FunctionAppRepoTriggerSpec;

export interface FunctionScheduleOptions {
  /** IANA time zone the cron is read in. Default `UTC`. */
  timezone?: string;
  /**
   * A stable trigger id. Omitted, the gateway derives one from the cron and
   * timezone (`sched_…`) and this schedule replaces every schedule trigger the
   * function has; given, only the trigger with that id is added or replaced,
   * and the id survives later cron edits.
   */
  id?: string;
}

export interface FunctionUnscheduleOptions {
  /** Remove only the schedule trigger with this id. Omitted, every schedule trigger is removed. */
  id?: string;
}

export interface FunctionScheduleResult {
  name: string;
  /** The function's schedule triggers as stored after the change. */
  schedule_triggers: Extract<FunctionTriggerRecord, { type: "schedule" }>[];
  /** Ids of the schedule triggers this call removed. */
  removed: string[];
  release_id: string;
  operation_id: string;
  warnings?: string[];
}

export interface FunctionSummary {
  name: string;
  url: string;
  runtime: string;
  timeout: number;
  memory: number;
  /** Every deployed trigger of the function, ordered by id; schedule triggers carry `schedule_meta`. */
  triggers?: FunctionTriggerRecord[];
  created_at: string;
  updated_at: string;
  /**
   * The version of `@run402/functions` bundled into the function at deploy
   * time. `null` for functions deployed before the bundling-at-deploy
   * regime (see the companion `drop-functions-layer-and-fix-deps` change).
   */
  runtime_version?: string | null;
  /**
   * The `@run402/functions` version the gateway injects into new function
   * deployments. `null` when the gateway cannot resolve its installed
   * package version; omitted by older gateways.
   */
  runtime_current_version?: string | null;
  /**
   * Minimum injected `@run402/functions` version guaranteed by the gateway.
   * Use this to determine whether a helper surface is platform-guaranteed,
   * independently of the version recorded on this deployed function.
   */
  runtime_minimum_version?: string;
  /**
   * Resolved direct user dependency versions from `--deps`. Map of dep
   * name → actually-installed concrete version. `{}` for empty-deps
   * deploys under the new regime; `null` for legacy functions.
   * Direct deps only, not a full lockfile.
   */
  deps_resolved?: Record<string, string> | null;
  /**
   * `true` when the deployed Lambda zip carries an older gateway entry
   * wrapper / bundled runtime than the gateway's current build — a plain
   * redeploy with unchanged source does NOT refresh it (apply's release
   * diff keys on the source `code_hash`, not the wrapper). Refresh with
   * `r.project(id).functions.rebuild(name)` / `run402 functions rebuild`.
   * Capability `function-runtime-rebuild` (gateway v1.69+). Omitted by
   * gateways that don't yet derive staleness on this surface.
   */
  runtime_stale?: boolean;
}

export interface FunctionListResult {
  functions: FunctionSummary[];
}

/**
 * Result of refreshing a single function onto the gateway's current entry
 * wrapper + bundled runtime via {@link Functions.rebuild}. The rebuild
 * re-bundles from the function's STORED source with dependencies pinned to
 * the recorded `deps_resolved` exact versions, so the only change is the
 * wrapper/runtime: `code_hash` is unchanged and no new release is created.
 */
export interface FunctionRebuildResult {
  name: string;
  /** Always `true` on this (success) shape; the batch result uses a union. */
  rebuilt: true;
  /** The function's build fingerprint before the rebuild. `null` for rows deployed before fingerprinting. */
  old_fingerprint: string | null;
  /** The gateway's current build fingerprint, now stamped on the function. */
  new_fingerprint: string;
  /** Bundled `@run402/functions` version before the rebuild. */
  runtime_version_before: string | null;
  /** Bundled `@run402/functions` version after the rebuild. */
  runtime_version_after: string | null;
  /** Unchanged by a rebuild (source is identical) — surfaced so callers can assert the wrapper-only guarantee. */
  code_hash: string;
}

/**
 * Per-function entry in a project-wide rebuild ({@link Functions.rebuildAll}).
 * Either the successful {@link FunctionRebuildResult} or a non-aborting
 * failure: a rebuild that fails (bundle error, upload error, or the
 * `CANNOT_REBUILD_UNLOCKED_DEPS` refusal for functions deployed before
 * dependency locking) leaves the old artifact intact and is reported here.
 */
export type FunctionRebuildBatchEntry =
  | FunctionRebuildResult
  | { name: string; rebuilt: false; code?: string; error: string };

/** Project-wide rebuild result from {@link Functions.rebuildAll}. */
export interface FunctionRebuildBatchResult {
  /** Number of functions that rebuilt successfully. */
  rebuilt_count: number;
  /** Total functions considered. */
  total: number;
  /** Per-function outcomes; failures never abort the batch. */
  results: FunctionRebuildBatchEntry[];
}

export interface DeleteFunctionResult {
  status: string;
  name: string;
}

export interface FunctionUpdateOptions {
  timeout?: number;
  memory?: number;
}

export interface FunctionUpdateResult {
  name: string;
  runtime: string;
  timeout: number;
  memory: number;
  updated_at: string;
  /** See `FunctionSummary.runtime_version`. */
  runtime_version?: string | null;
  /** See `FunctionSummary.deps_resolved`. */
  deps_resolved?: Record<string, string> | null;
}
