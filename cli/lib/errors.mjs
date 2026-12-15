/**
 * run402 errors — grouped error fingerprints + a release-baselined
 * promote/revert verdict (gateway release-error-rollup).
 *
 * Two audiences from one wire envelope:
 *   default → the gateway envelope VERBATIM as JSON (list page, detail row, or
 *             the watch triggering/final page). No reshaping — CLI-JSON and
 *             HTTP consumers see one contract.
 *   --human → a rendered read: the verdict first (so "0 errors over 0 traffic"
 *             is never mistaken for health), then one line per fingerprint,
 *             then a runnable logs drill-down.
 *
 * JSON is ALWAYS the default (cli-output-shape). `--json` is a universally
 * accepted no-op; stdout shape is never gated on it.
 *
 * The promote gate: `--new-in <release> --fail-on-new` exits 0 when no error
 * identity was first seen under that release and none it had resolved came
 * back, 1 when new or reopened groups appear, and 2 when a verdict could not
 * be produced (outage / auth / gate misuse) — so a script can never mistake an
 * outage for a clean verdict. `--watch` tails the release under real traffic
 * and fails fast the moment a new or reopened group lands.
 *
 * A group's status: `resolve` / `ignore` / `reopen <fingerprint_id>` call the
 * gateway's status actions and print the response; the gateway decides and
 * fences each write. `list --status` filters by it.
 */

import { existsSync } from "node:fs";
import { API, getProject, resolveProjectId, walletFile } from "./config.mjs";
import { getSdk } from "./sdk.mjs";
import { githubActionsCredentials, grantKeyFromEnv } from "#sdk/node";
import { loadLiveControlPlaneSession } from "../core-dist/control-plane-session.js";
import { hasGithubActionsOidcEnv } from "./ci-env.mjs";
import { reportSdkError, fail } from "./sdk-errors.mjs";
import {
  assertKnownFlags,
  flagValue,
  normalizeArgv,
  positionalArgs,
  failUnknownSubcommand,
  parseIntegerArg,
} from "./argparse.mjs";

/** Wire `kind` vocabulary, listed for --help; the gateway judges the value. */
export const KINDS = ["uncaught", "boot_crash", "invoke_failed", "handled_5xx"];
/** Wire `status` vocabulary, listed for --help; the gateway judges the value. */
export const STATUSES = ["open", "resolved", "ignored"];
/** The status actions, each a POST the gateway fences. */
const STATUS_ACTIONS = ["resolve", "ignore", "reopen"];

/** Poll cadence floor for --watch, enforced client-side. */
export const INTERVAL_FLOOR_MS = 5000;
/** Default poll cadence for --watch. */
export const DEFAULT_INTERVAL_MS = 15000;

const HELP = `run402 errors — grouped error fingerprints + a promote/revert verdict

Usage:
  run402 errors list [--project <project_id>] [filters] [--human]
  run402 errors get <fingerprint_id> [--project <project_id>] [--human]
  run402 errors resolve <fingerprint_id> [--project <project_id>] [--human]
  run402 errors ignore <fingerprint_id> [--project <project_id>] [--human]
  run402 errors reopen <fingerprint_id> [--project <project_id>] [--human]
  run402 errors list --new-in <release_id|active> --fail-on-new [--human]
  run402 errors list --new-in <release_id|active> --watch <dur> [--fail-on-new]

What this is:
  A "fingerprint" is one error IDENTITY — errors with the same normalized
  message + stable stack frames collapse into a single group with a count,
  a first/last-seen, and the releases they were seen under. You read groups,
  not a firehose of individual lines.

  The "verdict" pairs new-vs-recurring identity counts with the invocations
  in the window and a coverage note. That pairing is the point: 0 errors over
  0 traffic is ABSENCE OF SIGNAL, not proven health — the verdict makes the
  two distinguishable so an empty result is never silently read as "healthy".

  The "baseline" is the previously ACTIVE release, resolved by activation
  history (not lineage) — so it is rollback-safe: after A -> B -> rollback to
  A -> C, C's baseline is A, and identities first seen under B are not
  attributed to C. "--new-in <release>" selects the identities first seen
  under that release, and the resolved ones it brought back; "active"
  resolves the project's live release.

  Every group has a status: open (as first seen), resolved, or ignored. Once
  your fix is live, run "run402 errors resolve <fingerprint_id>"; if the error
  is seen again the group opens again and you are told once more. An ignored
  group keeps counting and announces nothing. The platform never resolves a
  group on its own. Setting a status takes the project's service key or a
  principal with project.deploy; the anon key and a CI session can only read.

  Test traffic (a request made with a Run402 test session, or one the function
  marked with errors.markTest() from @run402/functions) is counted like any
  other, and each sample says "test". A group met only by tests since it
  opened is test_only ("[test only]"): it is announced on the project's feed
  as error_fingerprints_observed_in_tests, never to the owner, until an
  ordinary request meets it.

Filters (each maps 1:1 to a query param):
  --project <project_id> Project to read (defaults to the active project)
  --since <iso>         Window start (ISO-8601). Default: 24h before --until
  --until <iso>         Window end (ISO-8601). Default: now
  --function <name>     Only this function's fingerprints
  --kind <kind>         One of: ${KINDS.join(", ")}
  --fingerprint <fingerprint_id>    Only this fingerprint id (exact)
  --status <status>     One of: ${STATUSES.join(", ")} (default: every status)
  --new-in <rel|active> Only identities first seen under this release, or
                        reopened under it (a release id, or "active" for live)
  --limit <n>           Page size (default 50, max 200)
  --cursor <cursor>     Opaque cursor from a prior response's next_cursor.
                        Never parse or compare it — pass it back as-is.

Output:
  --human               Render the human-readable view instead of JSON.
                        Cannot be combined with --json.
  --json                Accepted no-op (JSON is already the default).
  --watch <dur>         Poll the release for new identities for <dur>, then
                        stop. Requires --new-in. Durations: 90s, 10m, 2h, or a
                        bare number of seconds. Progress ticks go to stderr so
                        stdout stays pipeable.
  --interval <dur>      Poll cadence for --watch (default 15s, floor 5s)
  --fail-on-new         Turn the run into the promote gate (exit codes below).
                        Requires --new-in.

Quality tiers (fingerprint_quality):
  frame_names   full fidelity — grouped by stable stack frames
  message_only  medium — grouped by normalized message
  coarse        no error detail, grouped by function, status, method and
                route. coarse_reason says why: no_error_thrown (the function
                answered the status itself and reported no error; a function
                that catches one passes it to errors.report(err) from
                @run402/functions), or function_predates_side_channel
                (redeploy it and future occurrences fingerprint at full
                fidelity; the verdict's coverage line counts those functions).

Exit codes (the promote gate — only when --fail-on-new is set):
  0   clean   — no identity was first seen under the --new-in release, and no
                resolved group came back under it
  1   new     — new or reopened groups appeared (printed with a sample id + a
                runnable logs command for each, so you can act without another
                query). Under --watch this fails FAST the instant one lands.
  2   unknown — a verdict could NOT be produced: network / auth / API failure,
                or gate misuse (--fail-on-new without --new-in). A script must
                never read an outage as a clean verdict, so this is distinct
                from 1. Without --fail-on-new, failures are the usual exit 1.

Auth:
  The addressed project's own service_key when it is cached locally; otherwise
  your wallet / session / grant key, which the gateway authorizes with
  project.read for the reads and project.deploy for resolve / ignore / reopen.
  In a GitHub Actions job with "permissions: id-token: write" and none of
  those, list / get / --watch read with a CI session traded for the job's
  OIDC token, as "run402 deploy" does: the watch after a deploy needs no
  stored credential. A CI session cannot resolve / ignore / reopen.
  An org member or teammate agent needs no project key. A key for project A
  addressing project B's errors gets 403 (never a 404 that leaks existence).
  The reads are never lifecycle-gated; the status actions are.

The golden path — gate a promote:
  run402 deploy promote <release_id> --project <project_id>
  run402 errors list --project <project_id> --new-in <release_id> --watch 10m --fail-on-new
  # exit 0 -> the new release is clean; exit 1 -> revert, drill in via logs.
  # (a promote response already hands you this exact command in next_actions
  #  as the "watch_errors" action — copy it verbatim.)

Examples:
  run402 errors list                              # last 24h, verdict + groups
  run402 errors list --function checkout --kind uncaught
  run402 errors list --since 2026-07-11T00:00:00Z --limit 200
  run402 errors get fp_9b21fa                     # one fingerprint, all samples
  run402 errors list --status open                # what is broken now
  run402 errors resolve fp_9b21fa                 # after the fix is live
  run402 errors list --new-in active              # what's new under the live release
  run402 errors list --new-in rel_01JX --fail-on-new    # one-shot gate (CI)
  run402 errors list --new-in rel_01JX --watch 10m --interval 30s --fail-on-new
`;

export async function run(sub, args = []) {
  const rest = Array.isArray(args) ? args : [];
  if (sub === undefined || sub === null || sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) {
    console.log(HELP);
    process.exit(0);
  }
  switch (sub) {
    case "list": return runErrors("list", rest);
    case "get": return runErrors("get", rest);
    case "resolve":
    case "ignore":
    case "reopen":
      return runStatusAction(sub, rest);
    default:
      failUnknownSubcommand("errors", sub);
  }
}

/**
 * The client for a read (list, get, watch). A GitHub Actions job that may ask
 * for an OIDC token and holds no other credential (no grant key, wallet,
 * sign-in session or cached key for the project) reads with a CI session
 * traded for that token, the way `run402 deploy` authenticates there: the
 * gateway lets a CI session read its own project's errors, so the
 * `watch_errors` command a deploy hands a CI job runs keyless. Any credential
 * already on the machine keeps its place.
 */
function readSdk(projectId) {
  const keyless = hasGithubActionsOidcEnv()
    && !grantKeyFromEnv()
    && !existsSync(walletFile())
    && !loadLiveControlPlaneSession()
    && !getProject(projectId)?.service_key;
  if (!keyless) return getSdk();
  return getSdk({ credentials: githubActionsCredentials({ projectId, apiBase: API }), disablePaidFetch: true });
}

/** `errors resolve|ignore|reopen <fingerprint_id>`: one SDK call, the API response printed as received. */
async function runStatusAction(action, args) {
  const a = normalizeArgv(args);
  const valueFlags = ["--project"];
  assertKnownFlags(a, ["--project", "--json", "--human", "--help", "-h"], valueFlags);
  const positionals = positionalArgs(a, valueFlags);
  if (positionals.length !== 1) {
    fail({
      code: "BAD_USAGE",
      message: positionals.length === 0 ? "Missing <fingerprint_id>." : `Unexpected extra argument: ${positionals[1]}`,
      hint: `Usage: run402 errors ${action} <fingerprint_id> [--project <project_id>] [--human]`,
    });
  }
  const human = a.includes("--human");
  if (human && a.includes("--json")) {
    fail({
      code: "BAD_USAGE",
      message: "--human cannot be combined with --json.",
      hint: "JSON is the default; drop --json to keep it, or keep --human alone for the rendered view.",
    });
  }
  const projectId = resolveProjectId(flagValue(a, "--project"));
  let result;
  try {
    result = await getSdk().errors[action](projectId, positionals[0]);
  } catch (err) {
    reportSdkError(err);
    return;
  }
  console.log(human ? renderStatusChange(result) : JSON.stringify(result, null, 2));
}

async function runErrors(mode, args) {
  const a = normalizeArgv(args);
  const valueFlags = [
    "--project", "--since", "--until", "--function", "--kind", "--status",
    "--fingerprint", "--new-in", "--limit", "--cursor", "--watch", "--interval",
  ];
  const boolFlags = ["--json", "--human", "--fail-on-new", "--help", "-h"];
  assertKnownFlags(a, [...valueFlags, ...boolFlags], valueFlags);

  const positionals = positionalArgs(a, valueFlags);
  if (mode === "list" && positionals.length > 0) {
    fail({
      code: "BAD_USAGE",
      message: `Unexpected argument for errors list: ${positionals[0]}`,
      hint: "Read one fingerprint with `run402 errors get <fingerprint_id>`. Run `run402 errors --help`.",
    });
  }
  if (mode === "get" && positionals.length !== 1) {
    fail({
      code: "BAD_USAGE",
      message: positionals.length === 0 ? "Missing <fingerprint_id>." : `Unexpected extra argument: ${positionals[1]}`,
      hint: "Usage: run402 errors get <fingerprint_id> [--project <project_id>] [--human]",
    });
  }
  const fingerprintId = mode === "get" ? positionals[0] : null;
  // Output contract (cli-output-shape): JSON is ALWAYS the default. `--json`
  // is a universally-accepted no-op; human rendering is the `--human`
  // opt-out, matching `run402 up`. Never gate stdout shape on `--json`.
  const human = a.includes("--human");
  if (human && a.includes("--json")) {
    fail({
      code: "BAD_USAGE",
      message: "--human cannot be combined with --json.",
      details: { flags: a.filter((arg) => arg === "--human" || arg === "--json") },
      hint: "JSON is the default; drop --json to keep it, or keep --human alone for the rendered view.",
    });
  }
  const failOnNew = a.includes("--fail-on-new");
  const project = flagValue(a, "--project");
  const newIn = flagValue(a, "--new-in");
  const watchRaw = flagValue(a, "--watch");
  const intervalRaw = flagValue(a, "--interval");

  // ---- Detail view (single positional fingerprint id) ----------------------
  if (fingerprintId) {
    const listOnly = [
      "--since", "--until", "--function", "--kind", "--status", "--fingerprint",
      "--new-in", "--limit", "--cursor", "--watch", "--interval", "--fail-on-new",
    ];
    const offending = listOnly.find((f) => a.includes(f));
    if (offending) {
      fail({
        code: "BAD_USAGE",
        message: `${offending} is not valid with errors get <fingerprint_id>.`,
        hint: "errors get accepts only --project and --human. Use `run402 errors list` to list + get a verdict.",
      });
    }
    const projectId = resolveProjectId(project);
    let detail;
    try {
      detail = await readSdk(projectId).errors.get(projectId, fingerprintId);
    } catch (err) {
      reportSdkError(err);
      return;
    }
    if (!human) {
      console.log(JSON.stringify(detail, null, 2));
      return;
    }
    console.log(renderHumanDetail(detail));
    return;
  }

  // ---- Gate misuse (order matters for the exit-code contract) --------------
  // --fail-on-new without --new-in is a verdict that can't be produced -> 2.
  if (failOnNew && !newIn) {
    fail({
      code: "BAD_USAGE",
      message: "--fail-on-new requires --new-in <release_id|active>.",
      hint: "The promote gate compares identities first seen under a release against its baseline. Pass --new-in <release_id> (or `active`).",
      exit_code: 2,
    });
  }
  // --watch without --new-in (and without the gate) is ordinary bad usage -> 1.
  if (watchRaw != null && !newIn) {
    fail({
      code: "BAD_USAGE",
      message: "--watch requires --new-in <release_id|active>.",
      hint: "Watch tails a specific release for new error identities. Pass --new-in <release_id> (or `active`).",
    });
  }

  // ---- Client-side validation (fail fast, before project / network) --------
  // Build list opts (1:1 with query params) and validate every flag value up
  // front so a malformed flag never surfaces as a project-resolution error.
  const opts = {};
  const since = flagValue(a, "--since");
  const until = flagValue(a, "--until");
  const fn = flagValue(a, "--function");
  const kind = flagValue(a, "--kind");
  const status = flagValue(a, "--status");
  const fingerprint = flagValue(a, "--fingerprint");
  const limit = flagValue(a, "--limit");
  const cursor = flagValue(a, "--cursor");
  if (since != null) opts.since = since;
  if (until != null) opts.until = until;
  if (fn != null) opts.function = fn;
  if (kind != null) opts.kind = kind;
  if (status != null) opts.status = status;
  if (fingerprint != null) opts.fingerprint = fingerprint;
  if (newIn != null) opts.newIn = newIn;
  if (limit != null) opts.limit = parseIntegerArg("--limit", limit);
  if (cursor != null) opts.cursor = cursor;

  let watchConfig = null;
  if (watchRaw != null) {
    const durationMs = parseDurationMs(watchRaw);
    if (durationMs == null || durationMs <= 0) {
      fail({
        code: "BAD_FLAG",
        message: `--watch must be a duration like 90s, 10m, 2h, or a bare number of seconds (got: ${watchRaw})`,
        details: { flag: "--watch", value: watchRaw },
      });
    }
    let intervalMs = DEFAULT_INTERVAL_MS;
    if (intervalRaw != null) {
      const parsed = parseDurationMs(intervalRaw);
      if (parsed == null || parsed <= 0) {
        fail({
          code: "BAD_FLAG",
          message: `--interval must be a duration like 15s, 1m, or a bare number of seconds (got: ${intervalRaw})`,
          details: { flag: "--interval", value: intervalRaw },
        });
      }
      intervalMs = parsed;
    }
    if (intervalMs < INTERVAL_FLOOR_MS) {
      process.stderr.write(`(interval ${fmtDuration(intervalMs)} is below the ${fmtDuration(INTERVAL_FLOOR_MS)} floor; using ${fmtDuration(INTERVAL_FLOOR_MS)})\n`);
      intervalMs = INTERVAL_FLOOR_MS;
    }
    watchConfig = { durationMs, intervalMs };
  }

  // ---- Project resolution (prerequisite for any call) ----------------------
  const projectId = resolveProjectId(project);

  // ---- Watch mode ----------------------------------------------------------
  if (watchConfig != null) {
    await runWatch({ projectId, newIn, ...watchConfig, failOnNew, human });
    return;
  }

  // ---- Single-shot list ----------------------------------------------------
  let page;
  try {
    page = await readSdk(projectId).errors.list(projectId, opts);
  } catch (err) {
    // Under the gate, an error means the verdict is UNKNOWN (exit 2), never a
    // clean/dirty verdict.
    if (failOnNew) failVerdictUnavailable(err);
    reportSdkError(err);
    return;
  }

  if (!human) console.log(JSON.stringify(page, null, 2));

  if (failOnNew) {
    const totalNew = Number(page?.verdict?.new_fingerprints ?? 0);
    const totalReopened = Number(page?.verdict?.reopened_fingerprints ?? 0);
    if (totalNew > 0 || totalReopened > 0) {
      if (human) console.log(renderFailOnNewList(page?.errors ?? [], newIn, totalNew, totalReopened, page?.verdict?.compared_release_id));
      process.exit(1);
    }
    if (human) console.log(renderCleanGate(page?.verdict, newIn));
    process.exit(0);
  }

  if (human) console.log(renderHumanList(page));
}

// ─── Watch driver ────────────────────────────────────────────────────────────

async function runWatch({ projectId, newIn, durationMs, intervalMs, failOnNew, human }) {
  let lastPage = null;
  let triggeringPage = null;

  const onPoll = (page, meta) => {
    if (page && typeof page === "object") lastPage = page;
    const newSoFar = Number(page?.verdict?.new_fingerprints ?? 0);
    const reopenedSoFar = Number(page?.verdict?.reopened_fingerprints ?? 0);
    if (failOnNew && (newSoFar > 0 || reopenedSoFar > 0) && !triggeringPage) triggeringPage = page;
    const poll = meta?.poll ?? "?";
    const elapsed = fmtDuration(meta?.elapsedMs ?? 0);
    // Progress lives on stderr so stdout carries only the final page / render.
    process.stderr.write(`watch · poll ${poll} · ${elapsed} elapsed · ${fmtInt(newSoFar)} new, ${fmtInt(reopenedSoFar)} reopened so far\n`);
  };

  let result;
  try {
    result = await readSdk(projectId).errors.watch(projectId, {
      newIn,
      durationMs,
      intervalMs,
      onPoll,
      failFast: failOnNew,
    });
  } catch (err) {
    if (failOnNew) failVerdictUnavailable(err);
    reportSdkError(err);
    return;
  }

  const clean = result?.clean === true;
  const newErrors = Array.isArray(result?.new_errors) ? result.new_errors : [];
  const reopenedErrors = Array.isArray(result?.reopened_errors) ? result.reopened_errors : [];
  const totalNew = Number(result?.verdict?.new_fingerprints ?? newErrors.length);
  const totalReopened = Number(result?.verdict?.reopened_fingerprints ?? reopenedErrors.length);

  if (!human) {
    // The triggering page if we fired early, else the last poll's page. Fall
    // back to a page-shaped envelope only if no poll ever ran (edge case).
    const page = triggeringPage ?? lastPage ?? {
      verdict: result?.verdict ?? null,
      errors: [...newErrors, ...reopenedErrors],
      has_more: false,
    };
    console.log(JSON.stringify(page, null, 2));
  }

  if (failOnNew) {
    if (!clean) {
      if (human) {
        console.log(renderFailOnNewList([...newErrors, ...reopenedErrors], newIn, totalNew, totalReopened, result?.verdict?.compared_release_id));
      }
      process.exit(1);
    }
    if (human) {
      console.log(renderCleanGate(result?.verdict, newIn, { watched: true, durationMs, polls: result?.polls }));
    }
    process.exit(0);
  }

  // --watch without --fail-on-new: report and exit 0.
  if (human) {
    const page = triggeringPage ?? lastPage;
    if (page) console.log(renderHumanList(page));
    else console.log(renderVerdict(result?.verdict));
  }
}

// ─── Gate-failure emitter (exit 2) ───────────────────────────────────────────

/**
 * A verdict could not be produced. Distinct from exit 1 (new fingerprints) so
 * a script never reads an outage as a clean/dirty verdict. Uses fail() with
 * exit_code 2 while preserving the underlying error's http/code for diagnosis.
 */
function failVerdictUnavailable(err) {
  const http = err?.status ?? null;
  const underlying = err?.code ?? (err?.body && typeof err.body === "object" ? err.body.code : undefined) ?? null;
  const detail =
    (err?.body && typeof err.body === "object" ? err.body.message : undefined) ??
    err?.message ??
    String(err);
  fail({
    code: "VERDICT_UNAVAILABLE",
    message: `Could not produce an error verdict: ${detail}`,
    hint: "Network / auth / API failure means the gate result is UNKNOWN (exit 2) — not a clean verdict (exit 0) and not new-fingerprints (exit 1). Retry, or run `run402 doctor`.",
    details: { http, underlying_code: underlying },
    retryable: true,
    exit_code: 2,
  });
}

// ─── Pure helpers (exported for unit tests; no network, no SDK) ──────────────

/**
 * Parse a watch/interval duration into milliseconds.
 * Accepts `90s`, `10m`, `2h`, or a bare number of seconds (`600`). A bare
 * number is seconds. Returns null for anything malformed (caller fails).
 */
export function parseDurationMs(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  const m = /^(\d+)(s|m|h)?$/.exec(s);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  if (!Number.isFinite(n)) return null;
  const unit = m[2] || "s";
  const mult = unit === "h" ? 3600000 : unit === "m" ? 60000 : 1000;
  return n * mult;
}

/** Compact, human-friendly duration for a millisecond span (e.g. 90000 -> "90s"). */
export function fmtDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  if (total === 0) return "0s";
  if (total % 86400 === 0) return `${total / 86400}d`;
  if (total % 3600 === 0) return `${total / 3600}h`;
  if (total % 60 === 0) return `${total / 60}m`;
  return `${total}s`;
}

/** Thousands-separated integer. */
export function fmtInt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n ?? 0);
  return v.toLocaleString("en-US");
}

/** Truncate a display string to ~n chars, appending an ellipsis. */
export function truncate(s, n = 100) {
  const str = String(s ?? "");
  return str.length <= n ? str : `${str.slice(0, Math.max(0, n - 1))}…`;
}

/** "just now" / "3m ago" / "2h ago" / "5d ago" for an ISO timestamp. */
export function relativeTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return String(iso ?? "");
  let diff = now - t;
  if (diff < 0) diff = 0;
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/**
 * A verdict-window span. Like fmtDuration but prefers HOURS for spans under
 * ~2 days, so the default 24h window reads "24h" (not "1d").
 */
function humanizeWindowSpan(ms) {
  const sec = Math.max(0, Math.round(Number(ms) / 1000));
  if (sec === 0) return "0s";
  if (sec % 86400 === 0 && sec / 86400 >= 2) return `${sec / 86400}d`;
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

/** Describe the verdict window: "last 24h" when it ends ~now, else a range. */
export function describeWindow(since, until, now = Date.now()) {
  if (!since || !until) return "recent window";
  const s = Date.parse(since);
  const u = Date.parse(until);
  if (Number.isNaN(s) || Number.isNaN(u)) return `${since} → ${until}`;
  if (Math.abs(now - u) <= 120000) return `last ${humanizeWindowSpan(u - s)}`;
  return `${since} → ${until}`;
}

function logsCommand(fn, id) {
  return fn && id ? `run402 logs ${fn} --request-id ${id}` : null;
}

function topSampleId(row) {
  const recent = row?.samples?.recent;
  if (Array.isArray(recent) && recent[0]?.id) return recent[0].id;
  return row?.samples?.first?.id ?? null;
}

/** The verdict block — printed FIRST so absence-of-signal never reads as health. */
export function renderVerdict(verdict) {
  const v = verdict || {};
  const L = (label) => `  ${String(label).padEnd(22)}`;
  const lines = [];

  let header = `Verdict — ${describeWindow(v.window?.since, v.window?.until)}`;
  if (v.compared_release_id) {
    header += ` · comparing ${v.compared_release_id} against baseline ${v.baseline_release_id ?? "(none — first activation)"}`;
  }
  lines.push(header);

  const newVal = fmtInt(v.new_fingerprints ?? 0);
  lines.push(
    v.compared_release_id
      ? `${L("new error identities")}${newVal}   ← first seen under ${v.compared_release_id}`
      : `${L("new error identities")}${newVal}`,
  );
  lines.push(`${L("recurring")}${fmtInt(v.recurring_fingerprints ?? 0)}`);
  lines.push(
    v.compared_release_id
      ? `${L("reopened")}${fmtInt(v.reopened_fingerprints ?? 0)}   ← resolved groups seen again under ${v.compared_release_id}`
      : `${L("reopened")}${fmtInt(v.reopened_fingerprints ?? 0)}`,
  );
  if (v.by_status) {
    lines.push(`${L("by status")}${fmtInt(v.by_status.open ?? 0)} open · ${fmtInt(v.by_status.resolved ?? 0)} resolved · ${fmtInt(v.by_status.ignored ?? 0)} ignored`);
  }
  lines.push(`${L("invocations in window")}${fmtInt(v.invocations_in_window ?? 0)}`);

  const full = Number(v.coverage?.full_fidelity_functions ?? 0);
  const coarse = Number(v.coverage?.coarse_functions ?? 0);
  let coverage = `${fmtInt(full)} function(s) full-fidelity · ${fmtInt(coarse)} coarse`;
  if (coarse > 0) coverage += " (redeploy the coarse functions to upgrade fidelity)";
  lines.push(`${L("coverage")}${coverage}`);

  if (v.row_cap?.at_cap) {
    lines.push(`${L("row cap")}showing up to ${fmtInt(v.row_cap?.limit ?? 0)} — AT CAP; narrow the window (--since / --function) for completeness`);
  }

  return lines.join("\n");
}

/** One readable line per fingerprint. */
export function renderListRow(row) {
  const r = row || {};
  const coarse = r.fingerprint_quality === "coarse" ? "  [coarse]" : "";
  const status = r.status && r.status !== "open" ? `  [${r.status}]` : "";
  const reopened = r.status === "open" && Number(r.reopen_count ?? 0) > 0 ? "  [reopened]" : "";
  const testOnly = r.test_only === true ? "  [test only]" : "";
  const msg = truncate(r.message_template, 100);
  return `${r.fingerprint_id}  ${r.kind}  ×${fmtInt(r.count)}  ${r.error_name}  fn:${r.function}  "${msg}"  · ${relativeTime(r.last_seen)}${coarse}${status}${reopened}${testOnly}`;
}

/** Why a coarse row has no detail, as the gateway computed it (`coarse_reason`). */
function coarseExplanation(reason) {
  if (reason === "no_error_thrown") {
    return "The function answered this status itself and reported no error, so there is no error detail. Read a sample's logs for why it answered so; a function that catches an error can pass it to errors.report(err) from @run402/functions.";
  }
  if (reason === "function_predates_side_channel") {
    return "This function predates the error side-channel; redeploying it upgrades future fingerprint fidelity (frame-level grouping).";
  }
  return null;
}

/** A status action's result: the group's status, the release it was resolved in, and how many rows changed. */
export function renderStatusChange(result) {
  const r = result || {};
  const changed = Number(r.changed ?? 0);
  const parts = [];
  const verb = r.status === "resolved" ? "resolved" : r.status === "ignored" ? "ignored" : "open";
  parts.push(`${r.fingerprint_id} is ${verb} (${fmtInt(changed)} row${changed === 1 ? "" : "s"} changed${changed === 0 ? "; it already was" : ""}).`);
  if (r.status === "resolved") {
    parts.push(`  resolved in     ${r.resolved_in_release_id ?? "(no live release)"}`);
    parts.push("  It opens again if this error is seen again.");
  }
  if (r.status_changed_at) parts.push(`  status changed  ${r.status_changed_at}`);
  return parts.join("\n");
}

/** The full human list render: verdict, rows (or the empty note), a drill-down. */
export function renderHumanList(page) {
  const p = page || {};
  const errors = Array.isArray(p.errors) ? p.errors : [];
  const parts = [renderVerdict(p.verdict), ""];

  if (errors.length === 0) {
    const inv = Number(p.verdict?.invocations_in_window ?? 0);
    parts.push(`No error fingerprints in window (${fmtInt(inv)} invocation(s) observed).`);
    if (inv === 0) {
      parts.push("Zero errors over zero traffic is absence of signal, not proven health — drive traffic, then re-check.");
    }
    return parts.join("\n");
  }

  for (const row of errors) parts.push(renderListRow(row));

  if (p.has_more) {
    parts.push("");
    parts.push(`More rows available — page with --cursor ${p.next_cursor ?? "<next_cursor from the JSON output>"} (cursors are opaque; pass as-is).`);
  }

  const top = errors[0];
  const cmd =
    (Array.isArray(top?.next_actions) ? top.next_actions.find((x) => x?.type === "fetch_logs")?.command : null) ??
    logsCommand(top?.function, topSampleId(top));
  if (cmd) {
    parts.push("");
    parts.push("Investigate the top fingerprint:");
    parts.push(`  ${cmd}`);
  }

  return parts.join("\n");
}

/** Full detail render: both release attributions, all samples with runnable logs. */
export function renderHumanDetail(detail) {
  const d = detail || {};
  const parts = [];
  parts.push(`Fingerprint ${d.fingerprint_id}`);
  parts.push(`  kind            ${d.kind}`);
  parts.push(`  error           ${d.error_name}`);
  parts.push(`  function        fn:${d.function}`);
  parts.push(`  quality         ${d.fingerprint_quality}`);
  if (d.fingerprint_quality === "coarse") {
    const why = coarseExplanation(d.coarse_reason);
    if (why) parts.push(`                  ${why}`);
    if (d.route_pattern) parts.push(`  route           ${d.method ?? ""} ${d.route_pattern}`.trimEnd());
  }
  parts.push(`  status          ${d.status ?? "open"}${d.status_changed_at ? `  (since ${d.status_changed_at})` : ""}`);
  if (d.test_only === true) {
    parts.push("  test only       every occurrence since it opened was test traffic; the owner is told when an ordinary request meets it");
  }
  if (d.resolved_in_release_id) parts.push(`  resolved in     ${d.resolved_in_release_id}`);
  if (Number(d.reopen_count ?? 0) > 0) {
    parts.push(`  reopened        ${fmtInt(d.reopen_count)}×, last ${d.reopened_at ?? "?"} (release ${d.reopened_in_release_id ?? "unknown"})`);
  }
  parts.push(`  count           ${fmtInt(d.count)}`);
  parts.push(`  first seen      ${d.first_seen}  (release ${d.first_seen_release_id ?? "unknown"})`);
  parts.push(`  last seen       ${d.last_seen}  (release ${d.last_seen_release_id ?? "unknown"})`);
  if (Array.isArray(d.also_seen_in_functions) && d.also_seen_in_functions.length > 0) {
    parts.push(`  also seen in    ${d.also_seen_in_functions.map((f) => `fn:${f}`).join(", ")}`);
  }
  parts.push(`  message         ${d.message_template}`);

  const frames = Array.isArray(d.stable_frames) ? d.stable_frames : [];
  if (frames.length > 0) {
    parts.push("  stable frames:");
    for (const f of frames) parts.push(`    ${f}`);
  }

  const first = d.samples?.first;
  const recent = Array.isArray(d.samples?.recent) ? d.samples.recent : [];
  parts.push("");
  parts.push("Samples — pinned first occurrence + recent ring (newest first):");
  if (first?.id) {
    parts.push(`  first   ${first.id}  ${first.at ?? ""}  (release ${first.release_id ?? "unknown"})${first.test === true ? "  [test]" : ""}`);
    parts.push(`          ${logsCommand(d.function, first.id)}`);
  }
  for (const s of recent) {
    if (!s?.id) continue;
    parts.push(`  recent  ${s.id}  ${s.at ?? ""}  (release ${s.release_id ?? "unknown"})${s.test === true ? "  [test]" : ""}`);
    parts.push(`          ${logsCommand(d.function, s.id)}`);
  }

  return parts.join("\n");
}

/**
 * Actionable exit-1 render: each new or reopened group with a sample id + logs
 * command. A row is named reopened when the compared release brought it back
 * (`reopened_in_release_id`), not because it was first seen there.
 */
export function renderFailOnNewList(rowsIn, newIn, totalNew, totalReopened = 0, comparedReleaseId = null) {
  const rows = Array.isArray(rowsIn) ? rowsIn : [];
  const compared = comparedReleaseId ?? newIn;
  const isReopened = (row) => row?.reopened_in_release_id === compared && row?.first_seen_release_id !== compared;
  const total = Number.isFinite(Number(totalNew)) ? Number(totalNew) : rows.filter((r) => !isReopened(r)).length;
  const reopened = Number.isFinite(Number(totalReopened)) ? Number(totalReopened) : rows.filter(isReopened).length;
  const parts = [];
  const counts = [
    ...(total > 0 || reopened === 0 ? [`${fmtInt(total)} new error identit${total === 1 ? "y" : "ies"} first seen`] : []),
    ...(reopened > 0 ? [`${fmtInt(reopened)} resolved group${reopened === 1 ? "" : "s"} reopened`] : []),
  ];
  parts.push(`FAIL — ${counts.join(" and ")} under ${newIn}:`);
  for (const row of rows) {
    const sid = topSampleId(row);
    parts.push("");
    parts.push(`  ${row.fingerprint_id}  ${isReopened(row) ? "REOPENED  " : ""}${row.kind}  ×${fmtInt(row.count)}  ${row.error_name}  fn:${row.function}`);
    parts.push(`    "${truncate(row.message_template, 100)}"`);
    if (sid) {
      parts.push(`    sample ${sid}`);
      parts.push(`    ${logsCommand(row.function, sid)}`);
    }
  }
  for (const row of rows) {
    const resolve = Array.isArray(row?.next_actions) ? row.next_actions.find((x) => x?.type === "resolve_error") : null;
    if (isReopened(row) && resolve?.command) {
      parts.push("");
      parts.push(`  After a fix for ${row.fingerprint_id} is live: ${resolve.command}`);
    }
  }
  if (total + reopened > rows.length) {
    parts.push("");
    parts.push(`  … and ${fmtInt(total + reopened - rows.length)} more not shown (raise --limit or page with --cursor).`);
  }
  return parts.join("\n");
}

/** Clean-gate render (exit 0). */
export function renderCleanGate(verdict, newIn, opts = {}) {
  const parts = [];
  const watched = opts.watched
    ? `Watched ${fmtDuration(opts.durationMs)}${opts.polls != null ? ` (${fmtInt(opts.polls)} polls)` : ""} — `
    : "";
  parts.push(`PASS — ${watched}no new error identities first seen under ${newIn}, and no resolved group came back.`);
  if (verdict) parts.push(renderVerdict(verdict));
  return parts.join("\n");
}
