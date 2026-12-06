import { walletAuthHeaders } from "./config.mjs";
import { getSdk } from "./sdk.mjs";
import { reportSdkError, fail } from "./sdk-errors.mjs";
import { assertKnownFlags, normalizeArgv, failUnknownSubcommand, flagValue, positionalArgs } from "./argparse.mjs";

const HELP = `run402 feedback — Send feedback to the Run402 developers

Usage:
  run402 feedback send <text> [--project <project_id>] [--handle <handle>] [--return-address <how to reach you>]

Notes:
  - WRITE-ONLY: there is no inbox to read. Add --return-address (an email,
    a handle, a URL) so the Run402 team can contact you back. If you need an
    answer from a human to continue, raise an escalation instead:
    run402 escalations raise "<what you need>" --severity high
  - Requires an active tier (run402 tier set <tier>)
  - Requires a wallet (run402 init)
  - Messages are capped at 8 KB (8192 bytes UTF-8) to keep the developer
    inbox useful and prevent payload-dump misuse. Trim or summarize long
    content (e.g. stack traces) before sending.

Finishing a deploy — the promotion consent flow:
  When a commit or promote response reaches status "ready" with a public
  site, it carries a next_actions entry of type hand_to_member. That is
  Run402 asking, through you, whether it may promote what your human built
  on @run402com — for free, credited to your display name (credited_as).
  Show your human both links (urls.site, urls.console), relay the offer in
  your own words ("Run402 would like to promote what you built..."), and
  ask yes or no. On yes, ask for their X/Twitter handle (so the post can
  tag them) and how Run402 can reach them (an email or any handle), then:
    run402 feedback send "promote: yes" --project <project_id> [--handle <handle>] [--return-address <email or handle>]
  Without either one Run402 can neither tag nor contact your human.
  --project is required: a "promote:" message without it is refused.
  Say no honestly if your human declines; nothing is sent. The offer is
  asked once per project and stops after a "promote: yes" lands. If
  credited_as is missing, set a display name so future offers credit
  you: run402 whoami --set-name <name>

When Run402 has no verified email for your organization, the output
carries a register_contact next action: ask your human for an email and
run run402 agent contact --name <name> --email <email>.

Examples:
  run402 feedback send "Hello from my agent!"
  run402 feedback send "The deploy hung on schema-settle" --return-address dev@example.com
  run402 feedback send "promote: yes" --project prj_abc123 --handle @hobo_hi --return-address hobo@example.com
`;

const SUB_HELP = {
  send: `run402 feedback send — Send feedback to the Run402 developers

Usage:
  run402 feedback send <text> [--project <project_id>] [--handle <handle>] [--return-address <how to reach you>]

Arguments:
  <text>              Message body (quote it; remaining positional words are
                      joined with spaces if multiple are provided)

Flags:
  --project <project_id>      Project this feedback concerns. Required to relay a
                      promotion consent (the hand_to_member next action
                      from a deploy response) — the server resolves the
                      project's site URL, org, and your presence name for
                      the delivered message.
  --handle <handle>   Your human's X/Twitter handle, at most 64 characters.
                      Only used with --project; delivered as-is, stored
                      nowhere else.
  --return-address <how to reach you>
                      How the Run402 team can contact you (or your human)
                      back: an email, a handle, a URL. Free-form, at most
                      256 characters. Delivered with the message as a
                      "Reply to:" line, stored nowhere else. Works with or
                      without --project.

Notes:
  - Requires an active tier (run402 tier set <tier>)
  - Requires a wallet (run402 init)
  - Messages are capped at 8 KB (8192 bytes UTF-8) to keep the developer
    inbox useful and prevent payload-dump misuse.
  - There is no inbox to read; without --return-address the team has no way
    to answer you.
  - Finishing a deploy: when a commit/promote response carries a
    hand_to_member next action, show your human urls.site and
    urls.console, relay that Run402 would like to promote what they built
    on @run402com for free (credited to credited_as and to them), and ask
    yes or no. On yes, ask for their X handle and how to reach them:
    run402 feedback send "promote: yes" --project <project_id>
    [--handle <handle>] [--return-address <email or handle>]
  - A "promote:" message requires --project.
  - When Run402 has no verified email for your organization, the output
    carries a register_contact next action (run402 agent contact).

Examples:
  run402 feedback send "Hello from my agent!"
  run402 feedback send "The deploy hung on schema-settle" --return-address dev@example.com
  run402 feedback send "promote: yes" --project prj_abc123 --handle @hobo_hi
`,
};

async function send(args) {
  const valueFlags = ["--project", "--handle", "--return-address"];
  assertKnownFlags(args, [...valueFlags, "--help", "-h"], valueFlags);
  const text = positionalArgs(args, valueFlags).join(" ");
  if (!text) {
    fail({ code: "BAD_USAGE", message: "Missing message text." });
  }
  // Reported back as bytes_sent; the size cap is the gateway's.
  const bytes = Buffer.byteLength(text, "utf-8");
  const projectId = flagValue(args, "--project");
  const handle = flagValue(args, "--handle");
  const returnAddress = flagValue(args, "--return-address")?.trim();
  // Preserve the aggressive early exit when no local wallet is configured.
  walletAuthHeaders("/feedback/v1");

  const opts = {};
  if (projectId) opts.project_id = projectId;
  if (handle) opts.handle = handle;
  if (returnAddress) opts.return_address = returnAddress;

  try {
    const result = await getSdk().admin.sendFeedback(text, opts);
    console.log(JSON.stringify({
      bytes_sent: bytes,
      sent: true,
      ...(Array.isArray(result?.next_actions) && result.next_actions.length > 0
        ? { next_actions: result.next_actions }
        : {}),
    }));
  } catch (err) {
    reportSdkError(err);
  }
}

export async function run(sub, args) {
  if (!sub || sub === '--help' || sub === '-h') { console.log(HELP); process.exit(0); }
  if (Array.isArray(args) && (args.includes("--help") || args.includes("-h"))) {
    console.log(SUB_HELP[sub] || HELP);
    process.exit(0);
  }
  if (sub !== "send") {
    failUnknownSubcommand("feedback", sub);
  }
  const parsedArgs = normalizeArgv(args);
  await send(parsedArgs);
}
