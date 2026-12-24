import { readFileSync } from "fs";
import { findProject, API } from "./config.mjs";
import { getSdk } from "./sdk.mjs";
import { reportSdkError, fail } from "./sdk-errors.mjs";
import { assertKnownFlags, hasHelp, normalizeArgv, parseIntegerArg, parseIntegerFlag, resolveProjectSelector, validateRegularFile, failUnknownSubcommand } from "./argparse.mjs";
import { cliCommandAction } from "./next-actions.mjs";

const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

// Shared by `run402 functions logs` and the top-level `run402 logs` shortcut
// (cli/lib/logs.mjs) so the two commands validate identically.

/** `--since <iso|epoch_ms>` (or `--until`, with flag) → ISO string, or a BAD_USAGE exit. */
export function parseLogSinceFlag(since, flag = "--since") {
  if (since === undefined || since === null) return undefined;
  const raw = String(since).trim();
  const ms = /^\d+$/.test(raw)
    ? Number(raw)
    : ISO_DATE_TIME_RE.test(raw)
      ? Date.parse(raw)
      : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms < 0) {
    fail({
      code: "BAD_USAGE",
      message: `Invalid ${flag} value: ${since}`,
      details: { flag, value: since },
    });
  }
  return new Date(ms).toISOString();
}

/**
 * `--app` (default) / `--platform` / `--all` → the SDK origin filter. Lambda
 * runtime lines (INIT_START / START / END / REPORT …) are `platform`; the
 * function's own output is `app`. More than one flag is a usage error.
 */
export function resolveLogOriginFlag(args) {
  const chosen = ["--app", "--platform", "--all"].filter((flag) => args.includes(flag));
  if (chosen.length > 1) {
    fail({
      code: "BAD_USAGE",
      message: `Pass only one of --app, --platform, --all (got: ${chosen.join(", ")})`,
      details: { flags: chosen },
    });
  }
  if (chosen[0] === "--platform") return "platform";
  if (chosen[0] === "--all") return "all";
  return "app";
}

/**
 * The hint attached when the origin filter left an empty result but hid
 * platform lines — so an agent learns the function DID run (INIT/REPORT
 * exist) and simply wrote nothing, instead of reading "no logs".
 */
export function platformHiddenHint(entries, hidden) {
  if (!hidden || hidden.platform <= 0 || entries.length > 0) return undefined;
  return `${hidden.platform} platform lines hidden (INIT_START/REPORT); pass --platform or --all to see them`;
}

/**
 * The hint attached when the gateway stopped a log read at its limit of
 * CloudWatch calls: the lines shown are the newest it found, and a narrower
 * read reaches the rest.
 */
export const LOGS_TRUNCATED_HINT =
  "The read stopped at its limit of CloudWatch calls and shows the newest lines it found; older lines may be missing. Narrow it with a later --since, an --until, or --request-id.";

/** `hint` for a log read: the truncation hint first, else the hidden-platform hint. */
export function logReadHint(entries, hidden, truncated) {
  return truncated ? LOGS_TRUNCATED_HINT : platformHiddenHint(entries, hidden);
}

const HELP = `run402 functions — Manage serverless functions

Usage:
  run402 functions <subcommand> [args...]

Subcommands:
  deploy <name> --file <file> [--project <project_id>] [--timeout <s>] [--memory <mb>] [--deps <pkg,...>] [--schedule <cron> [--timezone <iana>]]
                                       Deploy a function to a project
  invoke <name> [--project <project_id>] [--method <M>] [--body <json> | --body-file <path>] [--idempotency-key <key>] [--wait] [--timeout-ms <ms>] [--poll-interval-ms <ms>] [--raw]
                                       Invoke a deployed function. Default
                                       wraps the SDK result as JSON on stdout.
                                       --raw prints the response body verbatim
                                       (string body → text + newline, JSON
                                       body → pretty-printed JSON).
  logs   [<name>] [--project <project_id>] [--tail <n>] [--since <ts>] [--until <ts>] [--request-id <request_id>] [--app|--platform|--all] [--follow]
                                       Get function logs (app output by default;
                                       omit <name> with --request-id to search
                                       every function)
  runs   <action> ...                  Create, inspect, cancel, redrive, and
                                       wait for durable function runs
  update <name> [--project <project_id>] [--schedule <cron> [--timezone <iana>] | --schedule-remove] [--timeout <s>] [--memory <mb>]
                                       Change a function's schedule or config without re-deploying its code
  rebuild [<name>] [--all] [--project <project_id>]
                                       Refresh function(s) onto the current platform
                                       runtime (re-bundles from stored source; no
                                       source change). Pass <name> for one function
                                       or --all for every function in the project.
  list   [--project <project_id>]              List all functions for a project
  delete <name> [--project <project_id>]       Delete a function

Legacy (still supported): a leading prj_... positional selects the project,
e.g. run402 functions deploy prj_abc123 stripe-webhook --file handler.ts

Examples:
  run402 functions deploy stripe-webhook --file handler.ts --project prj_abc123
  run402 functions deploy send-reminders --file remind.ts --schedule '*/15 * * * *'
  run402 functions deploy send-reminders --file remind.ts --schedule '0 9 * * 1' --timezone Asia/Jerusalem
  run402 functions invoke stripe-webhook --project prj_abc123 --body-file request.json
  run402 functions logs stripe-webhook --tail 100
  run402 functions logs stripe-webhook --since 2026-03-29T14:00:00Z
  run402 functions logs stripe-webhook --request-id req_abc123
  run402 functions logs --request-id req_abc123          # every function in the project
  run402 functions logs stripe-webhook --all             # include INIT_START / REPORT lines
  run402 functions logs stripe-webhook --follow
  run402 functions runs create worker --event-type reminder.send --idempotency-key reminder:123 --delay 10m
  run402 functions runs get fnrun_abc123 --project prj_abc123
  run402 functions update send-reminders --schedule '0 */4 * * *'
  run402 functions update send-reminders --schedule-remove
  run402 functions update my-func --timeout 15 --memory 256
  run402 functions rebuild stripe-webhook --project prj_abc123
  run402 functions rebuild --all
  run402 functions list --project prj_abc123
  run402 functions delete stripe-webhook --project prj_abc123

Notes:
  - --project defaults to the active project ('run402 projects use')
  - Code must export a default async function: export default async (req: Request) => Response
  - Deploy may require payment if the project lease has expired
  - A schedule is a schedule trigger in the release: each tick is a durable
    function run (X-Run402-Trigger: function_run), with retries and run history.
    --schedule replaces the function's schedule; its other triggers stay.
  - 'rebuild' is opt-in and never changes your source: it re-bundles the stored
    source against the current platform runtime so a gateway-side wrapper fix
    reaches an already-deployed function. 'run402 doctor' flags stale functions.
`;

const SUB_HELP = {
  deploy: `run402 functions deploy — Deploy a function to a project

Usage:
  run402 functions deploy <name> --file <file> [--project <project_id>] [options]

Legacy (still supported):
  run402 functions deploy <project_id> <name> --file <file> [options]

Arguments:
  <name>              Function name (used in the invoke URL path)

Options:
  --project <project_id>      Target project ID (defaults to the active project)
  --file <file>       Required: path to the function source file
  --timeout <s>       Runtime timeout in seconds
  --memory <mb>       Memory in MB
  --deps <spec,...>   Comma-separated npm specs to install and bundle.
                      Bare names (e.g. 'lodash') resolve to latest at
                      deploy time; pinned ('lodash@4.17.21') or range
                      ('date-fns@^3.0.0') specs are honored verbatim.
                      '@run402/functions' is auto-bundled and is rejected
                      here; the legacy 'run402-functions' name is also
                      rejected. Max 30 entries, max 200 chars per spec.
                      Native binary modules (sharp, canvas, native bcrypt)
                      are rejected.
  --schedule <cron>   The function's schedule (a 5-field cron), declared as a
                      schedule trigger; '' removes it. Omitted, the function
                      keeps the triggers it has.
  --timezone <iana>   Time zone the --schedule cron is read in (default UTC)

Notes:
  Code must export a default async function:
    export default async (req: Request) => Response
  Deploy may require payment if the project lease has expired.

  Deploy routes through the unified apply engine (functions.patch.set), not
  a legacy admin route. The result carries runtime_version (the bundled
  @run402/functions version) and deps_resolved (each --deps name with its
  installed version), read from the function record after the deploy; a
  value the record does not carry is null. The result also includes an
  optional top-level warnings: string[] for non-fatal notes such as
  bundle-size advisories.

Examples:
  run402 functions deploy prj_abc123 stripe-webhook --file handler.ts
  run402 functions deploy prj_abc123 send-reminders --file remind.ts \\
    --schedule '*/15 * * * *'
  run402 functions deploy prj_abc123 send-reminders --file remind.ts --schedule ''
  run402 functions deploy prj_abc123 digest --file digest.ts --schedule '0 9 * * 1' --timezone Asia/Jerusalem
`,
  invoke: `run402 functions invoke — Invoke a deployed function

Usage:
  run402 functions invoke <name> [--project <project_id>] [options]

Legacy (still supported):
  run402 functions invoke <project_id> <name> [options]

Arguments:
  <name>              Function name

Options:
  --project <project_id>      Target project ID (defaults to the active project)
  --method <M>        HTTP method (default POST)
  --body <json>       Inline JSON request body (ignored for GET/HEAD). The CLI
                      validates it before sending; shell-corrupted JSON fails.
  --body-file <path>  Read and validate the JSON request body from a file.
                      Recommended for agents and Windows cmd.exe because it
                      avoids shell-quoting changes.
  --idempotency-key <key>
                      Stable idempotency key required by paid function
                      invocations. Reuse it when retrying the same paid
                      intent; use a new key only for a new paid intent.
  --wait              When a paid invocation returns a 202 run handle, poll
                      that run and replay the same idempotency key for the
                      retained result.
  --timeout-ms <ms>   Max wait time when --wait is set
  --poll-interval-ms <ms>
                      Poll interval when --wait is set
  --raw               Skip JSON wrapping. Prints the response body verbatim:
                      string body → text + trailing newline; JSON body →
                      pretty-printed JSON. Useful when piping a text/plain
                      function response to another tool.

Output (default — without --raw):
  Stdout is a single JSON envelope { http_status, body, duration_ms }.
  Safe to pipe to jq even when the function returns a plain string.
  The HTTP status is exposed as http_status (not status) so the payload
  stays clean of the reserved top-level "status" field used in error
  envelopes on stderr.
  Paid functions may return http_status 202 with run_id/operation_id and
  next_actions[]. Poll the run id rather than minting a new key.

Examples:
  run402 functions invoke stripe-webhook --project prj_abc123 --body-file request.json
  run402 functions invoke paid-translate --project prj_abc123 --body-file request.json --idempotency-key paid:translate:123
  run402 functions invoke ping --project prj_abc123 --method GET
  run402 functions invoke csv --project prj_abc123 --raw > export.csv
`,
  logs: `run402 functions logs — Fetch or tail function logs

Usage:
  run402 functions logs <name> [--project <project_id>] [options]
  run402 functions logs --request-id <request_id> [--project <project_id>] [options]

Legacy (still supported):
  run402 functions logs <project_id> <name> [options]

Arguments:
  <name>              Function name. Optional when --request-id is given: the
                      search then fans out across every function in the project
                      and each entry carries its "function".

Options:
  --project <project_id>      Target project ID (defaults to the active project)
  --tail <n>          Number of most-recent entries (default 50, max 1000),
                      counted after the origin filter below.
  --since <ts>        ISO timestamp or epoch ms; only entries after this
  --until <ts>        ISO timestamp or epoch ms; only entries before this, to
                      read an earlier window that newer entries push out of --tail.
                      Not with --follow.
  --request-id <request_id>   Only entries correlated to this req_ (the
                      x-run402-request-id response header), fnrun_, or fnatt_ id,
                      and every line of the Lambda invocation that served it:
                      a timeout that logged nothing still has its START/END/
                      REPORT under --platform or --all
  --app               Only the function's own output (default). Lambda runtime
                      lines (INIT_START, START/END/REPORT RequestId, billed
                      duration) are hidden; "hidden.platform" counts them and a
                      "hint" appears when hiding them left the result empty.
  --platform          Only the Lambda runtime lines
  --all               Both (the raw CloudWatch stream)
  --follow            Poll every 3s and stream new entries (Ctrl-C to stop).
                      Requires <name>. Emits NDJSON: one JSON log entry per
                      line, no wrapping "logs:" envelope (the wrapping object
                      is only used in the non-follow batch mode).

Every entry carries "origin": "app" | "platform".

Examples:
  run402 functions logs prj_abc123 stripe-webhook --tail 100
  run402 functions logs prj_abc123 stripe-webhook --since 2026-03-29T14:00:00Z
  run402 functions logs prj_abc123 stripe-webhook --request-id req_abc123
  run402 functions logs --request-id req_abc123 --project prj_abc123
  run402 functions logs prj_abc123 stripe-webhook --all
  run402 functions logs prj_abc123 stripe-webhook --follow
`,
  runs: `run402 functions runs — Manage durable function runs

Usage:
  run402 functions runs create <function_name> --event-type <type> --idempotency-key <key> [--project <project_id>] [options]
  run402 functions runs list <function_name> [--project <project_id>] [options]
  run402 functions runs get <run_id> [--project <project_id>]
  run402 functions runs logs <run_id> [--project <project_id>] [--tail <n>] [--since <ts>]
  run402 functions runs cancel <run_id> [--project <project_id>]
  run402 functions runs redrive <run_id> [--project <project_id>] [options]

Legacy (still supported): a leading prj_... positional selects the project,
e.g. run402 functions runs get <project_id> <run_id>

Create options:
  --payload-json <json>     Inline JSON object payload
  --delay <duration>        Delay such as 10m, 1h, 3d
  --run-at <iso>            Absolute ISO-8601 run time
  --expires-at <iso>        Absolute ISO-8601 expiry
  --expires-after <duration>
  --retry-preset standard   Retry preset (default standard when retry options are present)
  --max-attempts <n>        Retry max attempts
  --priority <priority>     normal (default) or background: waits while the project has a normal run due
  --wait                    Wait until the run is terminal
  --timeout-ms <n>          Wait timeout (default SDK timeout)
  --poll-interval-ms <n>    Wait poll interval

List options:
  --status <status>         scheduled|queued|running|retrying|blocked|succeeded|failed|cancelled|expired
  --event-type <type>
  --since <ts>
  --until <ts>
  --limit <n>
  --cursor <cursor>

Examples:
  run402 functions runs create prj_abc123 worker --event-type reminder.send --payload-json '{"id":"msg_1"}' --idempotency-key reminder:msg_1 --delay 10m
  run402 functions runs list prj_abc123 worker --status failed
  run402 functions runs logs prj_abc123 fnrun_abc123 --tail 100
  run402 functions runs redrive prj_abc123 fnrun_abc123 --wait
`,
  update: `run402 functions update — Change a function's schedule or config without re-deploying

Usage:
  run402 functions update <name> [--project <project_id>] [options]

Legacy (still supported):
  run402 functions update <project_id> <name> [options]

Arguments:
  <name>              Function name

Options:
  --project <project_id>      Target project ID (defaults to the active project)
  --schedule <cron>   Schedule the function (a 5-field cron): replaces its
                      schedule trigger and keeps its code and other triggers
                      (pass '' to remove)
  --timezone <iana>   Time zone the --schedule cron is read in (default UTC)
  --schedule-remove   Remove the function's schedule
  --timeout <s>       Runtime timeout in seconds
  --memory <mb>       Memory in MB

Notes:
  Must provide at least one of the options above. A schedule change is a
  release (r.functions.schedule / unschedule in the SDK); each tick creates a
  durable function run. The result lists the stored schedule_triggers.

Examples:
  run402 functions update prj_abc123 send-reminders --schedule '0 */4 * * *'
  run402 functions update prj_abc123 send-reminders --schedule-remove
  run402 functions update prj_abc123 digest --schedule '0 9 * * 1' --timezone Asia/Jerusalem
  run402 functions update prj_abc123 my-func --timeout 15 --memory 256
`,
  rebuild: `run402 functions rebuild — Refresh function(s) onto the current platform runtime

Usage:
  run402 functions rebuild <name> [--project <project_id>]
  run402 functions rebuild --all [--project <project_id>]

Legacy (still supported):
  run402 functions rebuild <project_id> <name>
  run402 functions rebuild <project_id> --all

Arguments:
  <name>              Function name to rebuild (omit when using --all)

Options:
  --project <project_id>      Target project ID (defaults to the active project)
  --all               Rebuild every function in the project

What it does:
  Re-bundles a function from its STORED source against the platform's current
  entry wrapper + bundled runtime, with dependencies pinned to the exact
  versions recorded at deploy time. The only thing that changes is the platform
  runtime/wrapper — your source 'code_hash' is unchanged and no new release is
  created. This is how a gateway-side wrapper fix (e.g. an SSR auth.* fix)
  reaches a function that was already deployed: a plain redeploy with unchanged
  source does NOT pick it up. Strictly opt-in — the platform never auto-rebuilds.

  Allowed during billing grace (past_due / frozen / dormant).

Output:
  Single: a JSON object { name, rebuilt, old_fingerprint, new_fingerprint,
    runtime_version_before, runtime_version_after, code_hash }.
  --all:  a JSON object { rebuilt_count, total, results: [...] }; each result is
    either a rebuild record or { name, rebuilt: false, code?, error }. Functions
    deployed before dependency locking report code CANNOT_REBUILD_UNLOCKED_DEPS
    — redeploy them from source ('run402 functions deploy') to refresh instead.

Notes:
  - Run 'run402 doctor' to see which functions are on a stale runtime.

Examples:
  run402 functions rebuild prj_abc123 stripe-webhook
  run402 functions rebuild prj_abc123 --all
`,
  list: `run402 functions list — List all functions for a project

Usage:
  run402 functions list [--project <project_id>]

Legacy (still supported):
  run402 functions list <project_id>

Options:
  --project <project_id>      Target project ID (defaults to the active project)

Examples:
  run402 functions list --project prj_abc123
`,
  delete: `run402 functions delete — Delete a function from a project

Usage:
  run402 functions delete <name> [--project <project_id>]

Legacy (still supported):
  run402 functions delete <project_id> <name>

Arguments:
  <name>              Function name to delete

Options:
  --project <project_id>      Target project ID (defaults to the active project)

Examples:
  run402 functions delete stripe-webhook --project prj_abc123
`,
};

async function deploy(projectId, name, args) {
  assertRequiredProjectAndName(projectId, name, "run402 functions deploy <project_id> <name> --file <file>");
  assertKnownFlags(args, ["--file", "--timeout", "--memory", "--deps", "--schedule", "--timezone", "--help", "-h"], ["--file", "--timeout", "--memory", "--deps", "--schedule", "--timezone"]);
  const opts = { file: null, timeout: undefined, memory: undefined, deps: undefined, schedule: undefined, timezone: undefined };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--file" && args[i + 1]) opts.file = args[++i];
    if (args[i] === "--timeout") opts.timeout = parseIntegerArg("--timeout", args[++i]);
    if (args[i] === "--memory") opts.memory = parseIntegerArg("--memory", args[++i]);
    if (args[i] === "--deps" && args[i + 1]) opts.deps = parseDepsFlag(args[++i]);
    if (args[i] === "--schedule" && i + 1 < args.length) opts.schedule = args[++i];
    if (args[i] === "--timezone" && args[i + 1]) opts.timezone = args[++i];
  }
  if (!opts.file) {
    fail({ code: "BAD_USAGE", message: "Missing --file <file>" });
  }
  validateRegularFile(opts.file, "--file");
  const code = readFileSync(opts.file, "utf-8");

  const deployOpts = { name, code };
  if (opts.timeout !== undefined || opts.memory !== undefined) {
    deployOpts.config = {};
    if (opts.timeout !== undefined) deployOpts.config.timeout = opts.timeout;
    if (opts.memory !== undefined) deployOpts.config.memory = opts.memory;
  }
  if (opts.deps !== undefined) deployOpts.deps = opts.deps;
  if (opts.schedule !== undefined) deployOpts.schedule = opts.schedule === "" ? null : opts.schedule;
  if (opts.timezone !== undefined) deployOpts.timezone = opts.timezone;

  try {
    const data = await getSdk().functions.deploy(projectId, deployOpts);
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function invoke(projectId, name, args) {
  assertRequiredProjectAndName(projectId, name, "run402 functions invoke <name> --project <project_id> [--method <M>] [--body <json> | --body-file <path>] [--idempotency-key <key>] [--wait] [--raw]");
  assertKnownFlags(
    args,
    ["--method", "--body", "--body-file", "--idempotency-key", "--wait", "--timeout-ms", "--poll-interval-ms", "--raw", "--help", "-h"],
    ["--method", "--body", "--body-file", "--idempotency-key", "--timeout-ms", "--poll-interval-ms"],
  );
  const opts = { method: "POST", body: undefined, bodyFile: undefined, idempotencyKey: undefined, raw: false, wait: false };
  const waitOpts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--method" && args[i + 1]) opts.method = args[++i];
    if (args[i] === "--body" && args[i + 1] !== undefined) opts.body = args[++i];
    if (args[i] === "--body-file" && args[i + 1] !== undefined) opts.bodyFile = args[++i];
    if (args[i] === "--idempotency-key" && args[i + 1]) opts.idempotencyKey = args[++i];
    if (args[i] === "--wait") opts.wait = true;
    if (args[i] === "--timeout-ms") waitOpts.timeoutMs = parseIntegerFlag("--timeout-ms", args[++i], { min: 1 });
    if (args[i] === "--poll-interval-ms") waitOpts.intervalMs = parseIntegerFlag("--poll-interval-ms", args[++i], { min: 0 });
    if (args[i] === "--raw") opts.raw = true;
  }
  if (opts.body !== undefined && opts.bodyFile !== undefined) {
    fail({
      code: "FUNCTION_BODY_SOURCE_CONFLICT",
      message: "Choose exactly one function request body source.",
      hint: "Use either --body <json> or --body-file <path>.",
      details: { flags: ["--body", "--body-file"] },
    });
  }
  let requestBody = opts.body;
  let bodySource = "--body";
  if (opts.bodyFile !== undefined) {
    validateRegularFile(opts.bodyFile, "--body-file");
    requestBody = readFileSync(opts.bodyFile, "utf-8");
    bodySource = "--body-file";
  }
  if (requestBody !== undefined) {
    validateInvokeJsonBody(requestBody, bodySource, projectId, name);
  }
  const invokeOpts = { method: opts.method };
  if (requestBody !== undefined && opts.method !== "GET" && opts.method !== "HEAD") {
    // The body was validated as JSON above. Sent as a raw string it would go
    // out as text/plain (run402-private#817), so say what it is.
    invokeOpts.body = requestBody;
    invokeOpts.headers = { "content-type": "application/json" };
  }
  if (opts.idempotencyKey !== undefined) invokeOpts.idempotencyKey = opts.idempotencyKey;
  if (opts.wait) invokeOpts.wait = waitOpts;
  try {
    const result = await getSdk().functions.invoke(projectId, name, invokeOpts);
    if (opts.raw) {
      const body = result.body;
      if (typeof body === "string") {
        process.stdout.write(body + "\n");
      } else {
        console.log(JSON.stringify(body, null, 2));
      }
      return;
    }
    const { status, ...rest } = result;
    console.log(JSON.stringify({ http_status: status, ...rest }, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

function validateInvokeJsonBody(value, source, projectId, name) {
  try {
    JSON.parse(value);
  } catch (err) {
    fail({
      code: "FUNCTION_BODY_INVALID_JSON",
      message: `${source} must contain valid JSON; the function was not invoked.`,
      hint: source === "--body"
        ? "Shell quoting may have changed the value. Put the JSON in a file and use --body-file <path>."
        : "Fix the JSON file and retry the same --body-file command.",
      details: {
        flag: source,
        value_preview: String(value).slice(0, 48),
        parse_error: err instanceof Error ? err.message : String(err),
      },
      next_actions: [cliCommandAction(
        "edit_request",
        `run402 functions invoke ${name} --project ${projectId} --body-file <body.json>`,
        "Use a JSON file so the shell cannot rewrite the request body.",
      )],
    });
  }
}

async function logs(projectId, name, args) {
  const usage = "run402 functions logs <name> [--project <project_id>] [--tail <n>] [--since <ts>] [--until <ts>] [--request-id <request_id>] [--app|--platform|--all] [--follow]  |  run402 functions logs --request-id <request_id> [--project <project_id>]";
  assertRequiredProject(projectId, usage);
  assertKnownFlags(
    args,
    ["--tail", "--since", "--until", "--request-id", "--follow", "--app", "--platform", "--all", "--help", "-h"],
    ["--tail", "--since", "--until", "--request-id"],
  );
  let tail = 50;
  let since = undefined;
  let until = undefined;
  let requestId = undefined;
  let follow = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--tail") tail = parseIntegerArg("--tail", args[++i]);
    if (args[i] === "--since" && args[i + 1]) since = args[++i];
    if (args[i] === "--until" && args[i + 1]) until = args[++i];
    if (args[i] === "--request-id" && args[i + 1]) requestId = args[++i];
    if (args[i] === "--follow") follow = true;
  }
  const origin = resolveLogOriginFlag(args);

  // `--since` / `--until` are parsed here (ISO or epoch ms → ISO); the request
  // id passes through as given and the gateway judges it.
  let sinceIso = parseLogSinceFlag(since);
  const untilIso = parseLogSinceFlag(until, "--until");
  if (follow && untilIso !== undefined) {
    fail({ code: "BAD_USAGE", message: "--until reads a past window; --follow streams new entries. Pass one.", details: { flag: "--until" } });
  }

  if (!name) {
    if (!requestId) {
      fail({
        code: "BAD_USAGE",
        message: "Missing <name>.",
        hint: `${usage} — pass --request-id <req_...> to search every function without naming one.`,
      });
    }
    if (follow) {
      fail({
        code: "BAD_USAGE",
        message: "--follow requires <name>; the request-id search across every function is a one-shot read.",
        details: { flag: "--follow" },
      });
    }
    try {
      const result = await getSdk().functions.logsByRequestId(projectId, requestId, { tail, since: sinceIso, until: untilIso, origin });
      const hint = logReadHint(result.entries, result.hidden, result.truncated_functions?.length > 0);
      console.log(JSON.stringify({
        logs: result.entries,
        request_id: result.request_id,
        scanned: result.scanned,
        ...(result.errors.length > 0 && { errors: result.errors }),
        origin: result.origin,
        ...(result.hidden && { hidden: result.hidden }),
        ...(result.truncated_functions && { truncated_functions: result.truncated_functions }),
        ...(hint && { hint }),
      }, null, 2));
    } catch (err) {
      reportSdkError(err);
    }
    return;
  }

  const fetchLogs = async () => {
    try {
      return await getSdk().functions.logs(projectId, name, {
        tail,
        since: sinceIso,
        until: untilIso,
        requestId,
        origin,
      });
    } catch (err) {
      reportSdkError(err);
      return { logs: [], origin };
    }
  };

  if (!follow) {
    const result = await fetchLogs();
    const entries = result.logs || [];
    const hint = logReadHint(entries, result.hidden, result.truncated);
    console.log(JSON.stringify({
      logs: entries,
      origin: result.origin ?? origin,
      ...(result.hidden && { hidden: result.hidden }),
      ...(result.truncated && { truncated: true }),
      ...(hint && { hint }),
    }, null, 2));
    return;
  }

  // Follow mode: poll every 3s, print new entries.
  let running = true;
  process.on("SIGINT", () => { running = false; });

  let highWaterMs = sinceIso === undefined ? Number.NEGATIVE_INFINITY : new Date(sinceIso).getTime();
  let seenAtHighWater = new Set();

  const printFreshEntries = (entries) => {
    let nextHighWaterMs = highWaterMs;
    const fresh = [];
    for (const entry of entries) {
      const entryMs = logTimestampMs(entry);
      const identity = logEntryIdentity(entry);
      if (entryMs < highWaterMs) continue;
      if (entryMs === highWaterMs && seenAtHighWater.has(identity)) continue;
      fresh.push({ entry, entryMs, identity });
      if (entryMs > nextHighWaterMs) nextHighWaterMs = entryMs;
    }

    for (const { entry } of fresh) {
      console.log(JSON.stringify(entry));
    }
    if (fresh.length === 0 || !Number.isFinite(nextHighWaterMs)) return;

    const nextSeenAtHighWater = new Set();
    for (const entry of entries) {
      if (logTimestampMs(entry) === nextHighWaterMs) {
        nextSeenAtHighWater.add(logEntryIdentity(entry));
      }
    }
    for (const { entry, entryMs, identity } of fresh) {
      if (entryMs === nextHighWaterMs) {
        nextSeenAtHighWater.add(identity);
      }
    }
    highWaterMs = nextHighWaterMs;
    seenAtHighWater = nextSeenAtHighWater;
    sinceIso = new Date(highWaterMs).toISOString();
  };

  printFreshEntries((await fetchLogs()).logs || []);

  while (running) {
    await new Promise(r => setTimeout(r, 3000));
    if (!running) break;
    printFreshEntries((await fetchLogs()).logs || []);
  }
}

function logTimestampMs(entry) {
  const ms = new Date(entry.timestamp).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function logEntryIdentity(entry) {
  return entry.event_id || `${entry.log_stream_name || ""}:${entry.timestamp || ""}:${entry.message || ""}`;
}

function assertNoUnexpectedPositionals(args, valueFlags, usage) {
  const flagsWithValues = new Set(valueFlags);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (flagsWithValues.has(arg)) {
      i += 1;
      continue;
    }
    if (typeof arg === "string" && arg.startsWith("-")) continue;
    fail({
      code: "BAD_USAGE",
      message: `Unexpected argument: ${arg}`,
      hint: usage,
      details: { argument: arg },
    });
  }
}

async function runs(action, args = []) {
  if (!action || action === "--help" || action === "-h") {
    console.log(SUB_HELP.runs);
    process.exit(0);
  }
  const KNOWN_ACTIONS = new Set(["create", "list", "get", "logs", "cancel", "redrive"]);
  if (!KNOWN_ACTIONS.has(action)) {
    fail({
      code: "BAD_USAGE",
      message: `Unknown functions runs action: ${action}`,
      hint: "run402 functions runs <create|list|get|logs|cancel|redrive> ...",
    });
  }
  const { projectId, rest } = resolveProjectSelector(args);
  if (action === "create") return runsCreate(projectId, rest[0], rest.slice(1));
  if (action === "list") return runsList(projectId, rest[0], rest.slice(1));
  if (action === "get") return runsGet(projectId, rest[0], rest.slice(1));
  if (action === "logs") return runsLogs(projectId, rest[0], rest.slice(1));
  if (action === "cancel") return runsCancel(projectId, rest[0], rest.slice(1));
  if (action === "redrive") return runsRedrive(projectId, rest[0], rest.slice(1));
  fail({
    code: "BAD_USAGE",
    message: `Unknown functions runs action: ${action}`,
    hint: "run402 functions runs <create|list|get|logs|cancel|redrive> ...",
  });
}

async function runsCreate(projectId, name, args) {
  assertRequiredProjectAndName(projectId, name, "run402 functions runs create <project_id> <function_name> --event-type <type> --idempotency-key <key>");
  const valueFlags = [
    "--event-type", "--payload-json", "--idempotency-key", "--delay", "--run-at",
    "--expires-at", "--expires-after", "--retry-preset", "--max-attempts", "--priority",
    "--timeout-ms", "--poll-interval-ms",
  ];
  assertKnownFlags(args, [
    "--event-type", "--payload-json", "--idempotency-key", "--delay", "--run-at",
    "--expires-at", "--expires-after", "--retry-preset", "--max-attempts", "--priority",
    "--wait", "--timeout-ms", "--poll-interval-ms", "--help", "-h",
  ], valueFlags);
  assertNoUnexpectedPositionals(args, valueFlags, "run402 functions runs create <project_id> <function_name> --event-type <type> --idempotency-key <key>");
  const opts = {};
  let wait = false;
  const waitOpts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--event-type") opts.eventType = args[++i];
    if (args[i] === "--payload-json") opts.payload = parseJsonObjectFlag("--payload-json", args[++i]);
    if (args[i] === "--idempotency-key") opts.idempotencyKey = args[++i];
    if (args[i] === "--delay") opts.delay = args[++i];
    if (args[i] === "--run-at") opts.runAt = args[++i];
    if (args[i] === "--expires-at") opts.expiresAt = args[++i];
    if (args[i] === "--expires-after") opts.expiresAfter = args[++i];
    if (args[i] === "--retry-preset") opts.retry = { ...(opts.retry || {}), preset: args[++i] };
    if (args[i] === "--max-attempts") opts.retry = { ...(opts.retry || {}), maxAttempts: parseIntegerArg("--max-attempts", args[++i]) };
    if (args[i] === "--priority") opts.priority = args[++i];
    if (args[i] === "--wait") wait = true;
    if (args[i] === "--timeout-ms") waitOpts.timeoutMs = parseIntegerFlag("--timeout-ms", args[++i], { min: 1 });
    if (args[i] === "--poll-interval-ms") waitOpts.intervalMs = parseIntegerFlag("--poll-interval-ms", args[++i], { min: 0 });
  }
  if (!opts.eventType) fail({ code: "BAD_USAGE", message: "Missing --event-type <type>" });
  if (!opts.idempotencyKey) fail({ code: "BAD_USAGE", message: "Missing --idempotency-key <key>" });
  if (opts.retry && !opts.retry.preset) opts.retry.preset = "standard";

  try {
    const created = await getSdk().functions.runs.create(projectId, name, opts);
    const data = wait ? await getSdk().functions.runs.wait(projectId, created.run_id, waitOpts) : created;
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function runsList(projectId, name, args) {
  assertRequiredProjectAndName(projectId, name, "run402 functions runs list <project_id> <function_name>");
  const valueFlags = ["--status", "--event-type", "--since", "--until", "--limit", "--cursor"];
  assertKnownFlags(args, ["--status", "--event-type", "--since", "--until", "--limit", "--cursor", "--help", "-h"], valueFlags);
  assertNoUnexpectedPositionals(args, valueFlags, "run402 functions runs list <project_id> <function_name>");
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--status") opts.status = args[++i];
    if (args[i] === "--event-type") opts.eventType = args[++i];
    if (args[i] === "--since") opts.since = args[++i];
    if (args[i] === "--until") opts.until = args[++i];
    if (args[i] === "--limit") opts.limit = parseIntegerArg("--limit", args[++i]);
    if (args[i] === "--cursor") opts.cursor = args[++i];
  }
  try {
    const data = await getSdk().functions.runs.list(projectId, name, opts);
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function runsGet(projectId, runId, args) {
  assertRequiredProject(projectId, "run402 functions runs get <project_id> <run_id>");
  assertNoExtraPositionals(args, "run402 functions runs get <project_id> <run_id>");
  if (!runId) fail({ code: "BAD_USAGE", message: "Missing <run_id>" });
  try {
    const data = await getSdk().functions.runs.get(projectId, runId);
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function runsLogs(projectId, runId, args) {
  assertRequiredProject(projectId, "run402 functions runs logs <project_id> <run_id>");
  if (!runId) fail({ code: "BAD_USAGE", message: "Missing <run_id>" });
  const valueFlags = ["--tail", "--since"];
  assertKnownFlags(args, ["--tail", "--since", "--help", "-h"], valueFlags);
  assertNoUnexpectedPositionals(args, valueFlags, "run402 functions runs logs <project_id> <run_id>");
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--tail") opts.tail = parseIntegerArg("--tail", args[++i]);
    if (args[i] === "--since") opts.since = args[++i];
  }
  try {
    const data = await getSdk().functions.runs.logs(projectId, runId, opts);
    console.log(JSON.stringify(data.truncated ? { ...data, hint: LOGS_TRUNCATED_HINT } : data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function runsCancel(projectId, runId, args) {
  assertRequiredProject(projectId, "run402 functions runs cancel <project_id> <run_id>");
  assertNoExtraPositionals(args, "run402 functions runs cancel <project_id> <run_id>");
  if (!runId) fail({ code: "BAD_USAGE", message: "Missing <run_id>" });
  try {
    const data = await getSdk().functions.runs.cancel(projectId, runId);
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function runsRedrive(projectId, runId, args) {
  assertRequiredProject(projectId, "run402 functions runs redrive <project_id> <run_id>");
  if (!runId) fail({ code: "BAD_USAGE", message: "Missing <run_id>" });
  const valueFlags = ["--retry-preset", "--max-attempts", "--timeout-ms", "--poll-interval-ms"];
  assertKnownFlags(args, ["--retry-preset", "--max-attempts", "--wait", "--timeout-ms", "--poll-interval-ms", "--help", "-h"], valueFlags);
  assertNoUnexpectedPositionals(args, valueFlags, "run402 functions runs redrive <project_id> <run_id>");
  const opts = {};
  let wait = false;
  const waitOpts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--retry-preset") opts.retry = { ...(opts.retry || {}), preset: args[++i] };
    if (args[i] === "--max-attempts") opts.retry = { ...(opts.retry || {}), maxAttempts: parseIntegerArg("--max-attempts", args[++i]) };
    if (args[i] === "--wait") wait = true;
    if (args[i] === "--timeout-ms") waitOpts.timeoutMs = parseIntegerFlag("--timeout-ms", args[++i], { min: 1 });
    if (args[i] === "--poll-interval-ms") waitOpts.intervalMs = parseIntegerFlag("--poll-interval-ms", args[++i], { min: 0 });
  }
  if (opts.retry && !opts.retry.preset) opts.retry.preset = "standard";
  try {
    const redriven = await getSdk().functions.runs.redrive(projectId, runId, opts);
    const data = wait ? await getSdk().functions.runs.wait(projectId, redriven.run_id, waitOpts) : redriven;
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

function parseJsonObjectFlag(flag, value) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (err) {
    fail({
      code: "BAD_USAGE",
      message: `Invalid ${flag} JSON: ${err.message}`,
      details: { flag, value },
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail({
      code: "BAD_USAGE",
      message: `${flag} must be a JSON object`,
      details: { flag, value },
    });
  }
  return parsed;
}

async function update(projectId, name, args) {
  assertRequiredProjectAndName(projectId, name, "run402 functions update <project_id> <name> [options]");
  assertKnownFlags(
    args,
    ["--schedule", "--timezone", "--schedule-remove", "--timeout", "--memory", "--help", "-h"],
    ["--schedule", "--timezone", "--timeout", "--memory"],
  );
  let schedule = undefined;
  let timezone = undefined;
  let scheduleRemove = false;
  let timeout = undefined;
  let memory = undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--schedule" && i + 1 < args.length) schedule = args[++i];
    if (args[i] === "--timezone" && args[i + 1]) timezone = args[++i];
    if (args[i] === "--schedule-remove") scheduleRemove = true;
    if (args[i] === "--timeout") timeout = parseIntegerArg("--timeout", args[++i]);
    if (args[i] === "--memory") memory = parseIntegerArg("--memory", args[++i]);
  }
  if (scheduleRemove && schedule !== undefined) {
    fail({
      code: "BAD_USAGE",
      message: "--schedule and --schedule-remove are mutually exclusive",
      details: { flags: ["--schedule", "--schedule-remove"] },
    });
  }
  const removeSchedule = scheduleRemove || schedule === "";
  const setSchedule = !removeSchedule && schedule !== undefined;
  if (timezone !== undefined && !setSchedule) {
    fail({
      code: "BAD_USAGE",
      message: "--timezone is only accepted with --schedule <cron>",
      details: { flags: ["--timezone", "--schedule"] },
    });
  }
  const configOpts = {};
  if (timeout !== undefined) configOpts.timeout = timeout;
  if (memory !== undefined) configOpts.memory = memory;
  const hasConfig = Object.keys(configOpts).length > 0;
  if (!setSchedule && !removeSchedule && !hasConfig) {
    fail({
      code: "BAD_USAGE",
      message: "Provide at least one of: --schedule, --schedule-remove, --timeout, --memory",
    });
  }

  try {
    const sdk = getSdk();
    const out = {};
    if (hasConfig) out.config = await sdk.functions.update(projectId, name, configOpts);
    if (setSchedule) {
      out.schedule = await sdk.functions.schedule(projectId, name, schedule, timezone !== undefined ? { timezone } : {});
    } else if (removeSchedule) {
      out.schedule = await sdk.functions.unschedule(projectId, name);
    }
    const keys = Object.keys(out);
    console.log(JSON.stringify(keys.length === 1 ? out[keys[0]] : out, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

const UNLOCKED_DEPS_HINT =
  "Function was deployed before dependency locking — redeploy from source " +
  "(run402 functions deploy <project_id> <name> --file <file>) to refresh its runtime instead.";

// Annotate a `rebuild --all` batch with an actionable hint on per-function
// CANNOT_REBUILD_UNLOCKED_DEPS refusals. The batch endpoint returns 200 with
// per-function outcomes (failures never abort the batch), so these arrive as
// data, not a thrown error.
function annotateRebuildBatch(data) {
  if (!data || !Array.isArray(data.results)) return data;
  return {
    ...data,
    results: data.results.map((entry) =>
      entry && entry.rebuilt === false && entry.code === "CANNOT_REBUILD_UNLOCKED_DEPS"
        ? { ...entry, hint: UNLOCKED_DEPS_HINT }
        : entry,
    ),
  };
}

async function rebuild(projectId, args = []) {
  assertRequiredProject(projectId, "run402 functions rebuild <project_id> [<name>] [--all]");
  assertKnownFlags(args, ["--all", "--help", "-h"]);
  let all = false;
  const positionals = [];
  for (const arg of args) {
    if (arg === "--all") { all = true; continue; }
    // Same rule as assertNoExtraPositionals: a flag is not a positional.
    if (typeof arg === "string" && arg.startsWith("-")) continue;
    positionals.push(arg);
  }
  if (positionals.length > 1) {
    fail({
      code: "BAD_USAGE",
      message: `Unexpected argument: ${positionals[1]}`,
      hint: "run402 functions rebuild <project_id> [<name>] [--all]",
      details: { argument: positionals[1] },
    });
  }
  const name = positionals[0];
  if (all && name) {
    fail({
      code: "BAD_USAGE",
      message: "Pass either <name> or --all, not both.",
      hint: "run402 functions rebuild <project_id> [<name>] [--all]",
    });
  }
  if (!all && !name) {
    fail({
      code: "BAD_USAGE",
      message: "Provide a function <name>, or pass --all to rebuild every function in the project.",
      hint: "run402 functions rebuild <project_id> [<name>] [--all]",
    });
  }

  try {
    if (all) {
      const data = await getSdk().functions.rebuildAll(projectId);
      console.log(JSON.stringify(annotateRebuildBatch(data), null, 2));
    } else {
      const data = await getSdk().functions.rebuild(projectId, name);
      console.log(JSON.stringify(data, null, 2));
    }
  } catch (err) {
    // Map the single-function unlocked-deps refusal to a clear, actionable
    // envelope. The gateway returns 409 with code CANNOT_REBUILD_UNLOCKED_DEPS
    // for functions deployed before dependency locking.
    if (err?.status === 409 && err?.body && typeof err.body === "object" && err.body.code === "CANNOT_REBUILD_UNLOCKED_DEPS") {
      fail({
        code: "CANNOT_REBUILD_UNLOCKED_DEPS",
        message: err.body.error || err.body.message || "Function was deployed before dependency locking.",
        hint: UNLOCKED_DEPS_HINT,
        next_actions: [cliCommandAction("deploy", `run402 functions deploy ${projectId} ${name} --file <file>`, "Redeploy the function once so Run402 can lock dependencies for future rebuilds.")],
        retryable: false,
        safe_to_retry: false,
      });
    }
    reportSdkError(err);
  }
}

async function list(projectId, args = []) {
  assertRequiredProject(projectId, "run402 functions list <project_id>");
  assertKnownFlags(args, ["--help", "-h"]);
  assertNoExtraPositionals(args, "run402 functions list <project_id>");
  try {
    const data = await getSdk().functions.list(projectId);
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function deleteFunction(projectId, name, args = []) {
  assertRequiredProjectAndName(projectId, name, "run402 functions delete <project_id> <name>");
  assertKnownFlags(args, ["--help", "-h"]);
  assertNoExtraPositionals(args, "run402 functions delete <project_id> <name>");
  try {
    await getSdk().functions.delete(projectId, name);
    console.log(JSON.stringify({ name, project_id: projectId, deleted: true }));
  } catch (err) {
    reportSdkError(err);
  }
}

export async function run(sub, args) {
  if (!sub || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0); }
  args = normalizeArgv(args);
  if (Array.isArray(args) && hasHelp(args)) {
    console.log(SUB_HELP[sub] || HELP);
    process.exit(0);
  }
  // Project selection (CLI-wide convention): `--project <project_id>` wins, else a
  // legacy leading `prj_...` positional, else the active project. Computed
  // lazily so unknown subcommands never trip project resolution.
  const select = () => resolveProjectSelector(args);
  switch (sub) {
    case "deploy": { const { projectId, rest } = select(); await deploy(projectId, rest[0], rest.slice(1)); break; }
    case "invoke": { const { projectId, rest } = select(); await invoke(projectId, rest[0], rest.slice(1)); break; }
    case "logs":   {
      // <name> is optional when --request-id is given (project-wide search),
      // so a leading flag means "no name", not "the name is --request-id".
      const { projectId, rest } = select();
      const hasName = typeof rest[0] === "string" && !rest[0].startsWith("-");
      await logs(projectId, hasName ? rest[0] : undefined, hasName ? rest.slice(1) : rest);
      break;
    }
    case "runs": await runs(args[0], args.slice(1)); break;
    case "update": { const { projectId, rest } = select(); await update(projectId, rest[0], rest.slice(1)); break; }
    case "rebuild": { const { projectId, rest } = select(); await rebuild(projectId, rest); break; }
    case "list":   { const { projectId, rest } = select(); await list(projectId, rest); break; }
    case "delete": { const { projectId, rest } = select(); await deleteFunction(projectId, rest[0], rest.slice(1)); break; }
    default:
      failUnknownSubcommand("functions", sub);
  }
}

function parseDepsFlag(value) {
  const raw = String(value);
  const deps = raw.split(",").map((entry) => entry.trim());
  if (deps.some((entry) => entry === "")) {
    fail({
      code: "BAD_USAGE",
      message: "--deps must be a comma-separated list of non-empty package specs",
      details: { flag: "--deps", value: raw },
    });
  }
  return deps;
}

function assertNoExtraPositionals(args, usage) {
  // Only POSITIONALS count. A flag-shaped argument that survived
  // assertKnownFlags is an accepted convention flag (`--json`), not a stray
  // positional — reporting it as one made `functions list --json` fail with
  // "Unexpected argument: --json" while the same command without it worked.
  // Its sibling assertNoUnexpectedPositionals already skips these.
  const extra = args.filter((a) => !(typeof a === "string" && a.startsWith("-")));
  if (extra.length > 0) {
    fail({
      code: "BAD_USAGE",
      message: `Unexpected argument: ${extra[0]}`,
      hint: usage,
      details: { argument: extra[0] },
    });
  }
}

function assertRequiredProject(projectId, usage) {
  if (!projectId || String(projectId).startsWith("-")) {
    fail({
      code: "BAD_USAGE",
      message: "Missing <project_id>.",
      hint: usage,
    });
  }
}

function assertRequiredProjectAndName(projectId, name, usage) {
  assertRequiredProject(projectId, usage);
  if (!name || String(name).startsWith("-")) {
    fail({
      code: "BAD_USAGE",
      message: "Missing <name>.",
      hint: usage,
    });
  }
}
