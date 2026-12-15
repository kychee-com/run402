import { resolveProjectId } from "./config.mjs";
import { getSdk } from "./sdk.mjs";
import { reportSdkError, fail } from "./sdk-errors.mjs";
import { assertKnownFlags, flagValue, normalizeArgv, resolvePositionalProject, failUnknownSubcommand } from "./argparse.mjs";

const HELP = `run402 ai — AI translation, moderation and transcription tools

Usage:
  run402 ai <subcommand> [args...]

Subcommands:
  translate [project_id] <text> --to <lang> [--from <lang>] [--context <hint>]
  moderate  [project_id] <text>
  transcribe [project_id] <key> [--language <code>]...
  usage     [project_id]

Examples:
  run402 ai translate "Hello world" --to es                  # uses active project
  run402 ai translate prj_abc123 "Hello world" --to es
  run402 ai translate prj_abc123 "Hello" --to ja --from en --context "formal business email"
  run402 ai moderate "content to check"                      # uses active project
  run402 ai moderate prj_abc123 "content to check"
  run402 ai transcribe voice/note-1.ogg                      # uses active project
  run402 ai transcribe prj_abc123 voice/note-1.ogg --language he --language en
  run402 ai usage                                            # uses active project
  run402 ai usage prj_abc123

Notes:
  - [project_id] defaults to the active project when omitted (set with
    'run402 projects use <project_id>'). Project IDs start with 'prj_'; any first
    positional that doesn't is treated as the next argument instead.
  - translate requires the AI Translation add-on on the project
  - moderate is free for all projects
  - transcribe reads an audio asset already uploaded to the project and
    charges $0.0002 per started second from the organization's allowance
  - usage shows translation word quota for the current billing period
`;

const SUB_HELP = {
  translate: `run402 ai translate — Translate text to another language

Usage:
  run402 ai translate [project_id] <text> --to <lang> [--from <lang>] [--context <hint>]

Arguments:
  [project_id]        Project ID (defaults to the active project if omitted).
                      Project IDs start with 'prj_'; any first positional that
                      doesn't is treated as the <text> argument instead.
  <text>              Text to translate (quote it to preserve spaces)

Options:
  --to <lang>         Target language code (required, e.g. es, ja, fr)
  --from <lang>       Source language code (optional; auto-detected if omitted)
  --context <hint>    Optional translation hint (e.g. "formal business email")
  --project <project_id>      Project ID (alternative to the positional argument)

Notes:
  - Requires the AI Translation add-on on the project
  - Counts against the project's translation word quota

Examples:
  run402 ai translate "Hello world" --to es                  # uses active project
  run402 ai translate prj_abc123 "Hello world" --to es
  run402 ai translate prj_abc123 "Hello" --to ja --from en \\
    --context "formal business email"
`,
  moderate: `run402 ai moderate — Run content moderation on text

Usage:
  run402 ai moderate [project_id] <text>

Arguments:
  [project_id]        Project ID (defaults to the active project if omitted).
                      Project IDs start with 'prj_'; any first positional that
                      doesn't is treated as the <text> argument instead.
  <text>              Text to check (quote it to preserve spaces)

Options:
  --project <project_id>      Project ID (alternative to the positional argument)

Notes:
  - Free for all projects; uses the project's service key
  - Returns a JSON object with 'flagged' (boolean), 'categories' and 'category_scores'

Examples:
  run402 ai moderate "content to check"          # uses active project
  run402 ai moderate prj_abc123 "content to check"
`,
  transcribe: `run402 ai transcribe — Turn a stored recording into text

Usage:
  run402 ai transcribe [project_id] <key> [--language <code>]...

Arguments:
  [project_id]        Project ID (defaults to the active project if omitted).
                      Project IDs start with 'prj_'; any first positional that
                      doesn't is treated as the <key> argument instead.
  <key>               Key of an audio asset already in the project
                      (upload it first with 'run402 assets put')

Options:
  --language <code>   A two-letter language the speaker may use (repeatable,
                      at most 5, most likely first). Omit to detect.
  --project <project_id>      Project ID (alternative to the positional argument)

Notes:
  - Accepts audio up to 25 MB and 10 minutes (Ogg/Opus, WebM, MP4/M4A, MP3,
    WAV, FLAC). Prints { key, sha256, text, transcript, reused, charged_usd_micros }.
  - Charges $0.0002 per started second from the organization's allowance;
    asking again for the same recording reuses the transcript and charges
    nothing.
  - Runs as your own identity (a developer of the project's organization, or
    a deploy grant); the global --use-service-key sends the project's cached
    service key instead.

Examples:
  run402 ai transcribe voice/note-1.ogg                      # uses active project
  run402 ai transcribe prj_abc123 voice/note-1.ogg --language he --language en
`,
  usage: `run402 ai usage — Show AI translation word usage for the current billing cycle

Usage:
  run402 ai usage [project_id]

Arguments:
  [project_id]        Project ID (defaults to the active project if omitted).
                      Must start with 'prj_'; any other first positional is an error.

Options:
  --project <project_id>      Project ID (alternative to the positional argument)

Notes:
  - Reports translation word quota and usage; only meaningful with the
    AI Translation add-on enabled on the project.

Examples:
  run402 ai usage                  # uses active project
  run402 ai usage prj_abc123
`,
};

// translate has value-bearing flags (--to, --from, --context, --project) that
// must not be mistaken for positional bare args when prefix-matching.
const TRANSLATE_VALUE_FLAGS = ["--to", "--from", "--context", "--project"];

async function translate(args) {
  args = normalizeArgv(args);
  assertKnownFlags(args, TRANSLATE_VALUE_FLAGS, TRANSLATE_VALUE_FLAGS);

  // --project <project_id> wins over positional, mirroring previous behavior.
  const projectOpt = flagValue(args, "--project");
  const to = flagValue(args, "--to");
  const from = flagValue(args, "--from");
  const context = flagValue(args, "--context");
  let projectId;
  let rest;
  if (projectOpt) {
    projectId = resolveProjectId(projectOpt);
    rest = args;
  } else {
    ({ projectId, rest } = resolvePositionalProject(args, {
      valueFlags: TRANSLATE_VALUE_FLAGS,
    }));
  }

  // Walk `rest` as the post-project argv, collecting bare positionals while
  // skipping value-flag pairs. The first bare positional becomes <text>.
  let text = null;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (TRANSLATE_VALUE_FLAGS.includes(arg)) { i++; continue; }
    if (typeof arg === "string" && arg.startsWith("--")) continue;
    text = arg;
    break;
  }

  if (!text) {
    fail({
      code: "BAD_USAGE",
      message: "Text required.",
      hint: "run402 ai translate [project_id] <text> --to <lang>",
    });
  }
  if (!to) {
    fail({ code: "BAD_USAGE", message: "--to <lang> is required" });
  }

  try {
    const data = await getSdk().ai.translate(projectId, { text, to, from: from ?? undefined, context: context ?? undefined });
    console.log(JSON.stringify({ text: data.text, from: data.from, to: data.to }));
  } catch (err) {
    reportSdkError(err);
  }
}

const MODERATE_VALUE_FLAGS = ["--project"];

async function moderate(args) {
  args = normalizeArgv(args);
  assertKnownFlags(args, MODERATE_VALUE_FLAGS, MODERATE_VALUE_FLAGS);

  const projectOpt = flagValue(args, "--project");
  let projectId;
  let rest;
  if (projectOpt) {
    projectId = resolveProjectId(projectOpt);
    rest = args;
  } else {
    ({ projectId, rest } = resolvePositionalProject(args, {
      valueFlags: MODERATE_VALUE_FLAGS,
    }));
  }

  let text = null;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (MODERATE_VALUE_FLAGS.includes(arg)) { i++; continue; }
    if (typeof arg === "string" && arg.startsWith("--")) continue;
    text = arg;
    break;
  }

  if (!text) {
    fail({
      code: "BAD_USAGE",
      message: "Text required.",
      hint: "run402 ai moderate [project_id] <text>",
    });
  }

  try {
    const data = await getSdk().ai.moderate(projectId, text);
    console.log(JSON.stringify({ flagged: data.flagged, categories: data.categories, category_scores: data.category_scores }));
  } catch (err) {
    reportSdkError(err);
  }
}

const TRANSCRIBE_VALUE_FLAGS = ["--language", "--project"];

async function transcribe(args) {
  args = normalizeArgv(args);
  assertKnownFlags(args, TRANSCRIBE_VALUE_FLAGS, TRANSCRIBE_VALUE_FLAGS);

  const projectOpt = flagValue(args, "--project");
  let projectId;
  let rest;
  if (projectOpt) {
    projectId = resolveProjectId(projectOpt);
    rest = args;
  } else {
    ({ projectId, rest } = resolvePositionalProject(args, {
      valueFlags: TRANSCRIBE_VALUE_FLAGS,
    }));
  }

  let key = null;
  const languages = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--language") {
      const value = rest[i + 1];
      if (value === undefined || (typeof value === "string" && value.startsWith("--"))) {
        fail({ code: "BAD_FLAG", message: "--language requires a value", details: { flag: "--language" } });
      }
      languages.push(value);
      i++;
      continue;
    }
    if (TRANSCRIBE_VALUE_FLAGS.includes(arg)) { i++; continue; }
    if (typeof arg === "string" && arg.startsWith("--")) continue;
    if (key === null) key = arg;
  }

  if (!key) {
    fail({
      code: "BAD_USAGE",
      message: "Asset key required.",
      hint: "run402 ai transcribe [project_id] <key> [--language <code>]",
    });
  }

  try {
    const data = await getSdk().ai.transcribe(projectId, {
      key,
      languages: languages.length > 0 ? languages : undefined,
    });
    console.log(JSON.stringify(data));
  } catch (err) {
    reportSdkError(err);
  }
}

async function usage(args) {
  args = normalizeArgv(args);
  assertKnownFlags(args, MODERATE_VALUE_FLAGS, MODERATE_VALUE_FLAGS);

  const projectOpt = flagValue(args, "--project");
  let projectId;
  if (projectOpt) {
    projectId = resolveProjectId(projectOpt);
  } else {
    // No bare-text positional is meaningful here, so reject any non-prj first
    // positional with a clear error.
    ({ projectId } = resolvePositionalProject(args, { rejectBareFirst: true }));
  }

  try {
    const data = await getSdk().ai.usage(projectId);
    console.log(JSON.stringify(data));
  } catch (err) {
    reportSdkError(err);
  }
}

export async function run(sub, args) {
  if (!sub || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0); }
  if (Array.isArray(args) && (args.includes("--help") || args.includes("-h"))) { console.log(SUB_HELP[sub] || HELP); process.exit(0); }
  switch (sub) {
    case "translate": await translate(args); break;
    case "moderate":  await moderate(args); break;
    case "transcribe": await transcribe(args); break;
    case "usage":     await usage(args); break;
    default:
      failUnknownSubcommand("ai", sub);
  }
}
