import { readFileSync } from "node:fs";
import { resolveProjectId } from "./config.mjs";
import { getSdk } from "./sdk.mjs";
import { reportSdkError, fail } from "./sdk-errors.mjs";
import { assertKnownFlags, hasHelp, normalizeArgv, failUnknownSubcommand } from "./argparse.mjs";

const HELP = `run402 auth — Manage project user authentication

Usage:
  run402 auth <subcommand> [args...]

Subcommands:
  magic-link --email <addr> [--delivery link|code|both] [--redirect <url>] [--locale <tag>] [--project <project_id>]
    Request passwordless email authentication. Link remains the default.

  verify (--token <token> | --challenge-id <challenge_id> --code <6 digits>) [--project <project_id>]
    Exchange one email credential for access_token + refresh_token.

  create-user --email <addr> [--admin <true|false>] [--invite] [--redirect <url>] [--project <project_id>]
    Create or update a project auth user with the service key.

  invite-user --email <addr> --redirect <url> [--admin <true|false>] [--project <project_id>]
    Create/update a user and send a trusted invite magic link.

  users get --email <addr> [--project <project_id>]
    Look up a project user (a member or a test user) by email and print its id. Read-only.

  set-password --token <bearer> --new <password> [--current <password>] [--project <project_id>]
    Change, reset, or set a user's password. Requires the user's access_token.

  settings [--allow-password-set <true|false>] [--preferred <method|null>] [--public-signup <policy>] [--require-admin-passkey <true|false>] [--allowed-email-domains <csv|none>] [--google-client-ids <csv|none>] [--apple-client-ids <csv|none>] [--test-mode <true|false|null>] [--browser-session-idle-seconds <n|default>] [--browser-session-max-seconds <n|default>] [--project <project_id>]
    Update project auth settings (requires service_key).

  apple-key set --team-id <team_id> --key-id <key_id> --p8 <file> [--project <project_id>]
    Give Run402 the project's Sign in with Apple key (the .p8 file); it is never returned.

  apple-key web [--services-id <id|none>] [--callback-host <host|none>] [--project <project_id>]
    Sign people in with Apple on the project's websites, with a Services ID of your Apple Developer account; 'none' turns it off.

  apple-key status [--project <project_id>]
    Show Sign in with Apple: the key's public fields, the phone apps, the notification URL to give Apple, what is missing, and the web's return URLs.

  apple-key rm [--project <project_id>]
    Remove the project's Sign in with Apple key.

  google-client set (--json <file> | --client-id <id> --client-secret-file <file>) [--callback-host <host>] [--project <project_id>]
    Give Run402 the project's own Google web client, so Google's sign-in screen shows your app's name and policy links.

  google-client status [--project <project_id>]
    Show web Google sign-in: the client's public fields, the redirect URIs to register, and the next step.

  google-client rm [--project <project_id>]
    Remove the project's Google client; web sign-in returns to Run402's shared client.

  passkey-register-options --token <bearer> --app-origin <origin> [--project <project_id>]
    Create WebAuthn registration options for the authenticated user.

  passkey-register-verify --token <bearer> --challenge <challenge_id> --response <json> [--label <text>] [--project <project_id>]
    Verify and store a passkey registration response.

  passkey-login-options --app-origin <origin> [--email <addr>] [--project <project_id>]
    Create WebAuthn login options.

  passkey-login-verify --challenge <challenge_id> --response <json> [--project <project_id>]
    Verify a passkey login response and return session tokens.

  passkeys --token <bearer> [--project <project_id>]
    List the authenticated user's passkeys.

  delete-passkey --token <bearer> --id <passkey_id> [--project <project_id>]
    Delete one authenticated-user passkey.

  providers [--project <project_id>]
    List available auth providers for the project.

  test-emails [--to <addr>] [--limit <n>] [--cursor <cursor>] [--project <project_id>]
    List the project's captured mail: test-session addresses, and everything a branch rerouted.

  scaffold-roles [--table <name>] [--user-col <col>] [--role-col <col>] [--roles <csv>] [--cache-ttl <secs>]
    Generate a role-table migration + requireRole gate snippet (offline; no project or network).

Examples:
  run402 auth magic-link --email user@example.com --redirect https://myapp.run402.com/cb
  run402 auth verify --challenge-id 123e4567-e89b-42d3-a456-426614174000 --code 042731
  run402 auth invite-user --email admin@example.com --redirect https://myapp.run402.com/cb --admin true
  run402 auth users get --email alice@<project_id>.test.invalid
  run402 auth set-password --token eyJ... --new "new-pass" --current "old-pass"
  run402 auth settings --preferred passkey --require-admin-passkey true
  run402 auth settings --apple-client-ids com.example.app
  run402 auth apple-key set --team-id ABCDE12345 --key-id KEY1234567 --p8 ./AuthKey_KEY1234567.p8
  run402 auth google-client status
  run402 auth google-client set --json ./client_secret.json --callback-host example.com
  run402 auth providers
  run402 auth scaffold-roles --roles operator,editor | jq -r .migration
`;

const SUB_HELP = {
  "magic-link": `run402 auth magic-link — Request passwordless email authentication

Usage:
  run402 auth magic-link --email <addr> [options]

Options:
  --email <addr>      Required: recipient email address
  --delivery <mode>   link (default), code, or both
  --redirect <url>    Required for link/both; optional for code
  --intent <intent>   signin (default), invite, claim, or recovery
  --state <value>     Optional client_state preserved through verification
  --locale <tag>      Email language: en, he (right to left), ru, de, es, fr, pt, it, nl, pl, uk; others get English
  --project <project_id>      Project ID (defaults to active project)

Notes:
  Acceptance does not prove delivery or disclose whether an account exists.
  Code/both returns an opaque challenge_id; the six-digit code is sent by email.
  Uses the project's anon_key (invite intent uses the service key).

Examples:
  run402 auth magic-link --email user@example.com \\
    --redirect https://myapp.run402.com/cb
`,
  "create-user": `run402 auth create-user — Create or update an auth user

Usage:
  run402 auth create-user --email <addr> [options]

Options:
  --email <addr>      Required: auth user email
  --admin <bool>      Optional: set project_admin status
  --invite            Send a trusted invite magic link
  --redirect <url>    Required when --invite is used
  --state <value>     Optional client_state for the invite
  --project <project_id>      Project ID (defaults to active project)

Examples:
  run402 auth create-user --email user@example.com
  run402 auth create-user --email admin@example.com --admin true \\
    --invite --redirect https://myapp.run402.com/cb
`,
  "apple-key": `run402 auth apple-key — The project's Sign in with Apple key

Usage:
  run402 auth apple-key set --team-id <team_id> --key-id <key_id> --p8 <file> [--project <project_id>]
  run402 auth apple-key web [--services-id <id|none>] [--callback-host <host|none>] [--project <project_id>]
  run402 auth apple-key status [--project <project_id>]
  run402 auth apple-key rm [--project <project_id>]

Native Sign in with Apple needs two things on the project: the iPhone app's
bundle ID (run402 auth settings --apple-client-ids <bundle-id>) and the app's
Sign in with Apple key, created in your Apple Developer account (Certificates,
Identifiers & Profiles, Keys, with Sign in with Apple enabled for the app's App
ID). Run402 keeps the key encrypted and never returns it; it signs a short
client secret from it for each call to Apple. "status" also prints the
notification URL to set as the app's server-to-server notification endpoint,
so Run402 hears when a person stops using their Apple ID with the app.

A website needs the same key, and a Services ID created beside the App ID and
grouped with it. "web" sets it and prints the return URLs to add to the
Services ID in Apple's developer portal; --callback-host names the one host
Apple returns every sign-in to ("none", the default: each sign-in's own host),
and a flag left out keeps what is set. The website then links to
/auth/sign-in/oauth/apple/start?returnTo=/ on its own host.

Examples:
  run402 auth apple-key set --team-id ABCDE12345 --key-id KEY1234567 --p8 ./AuthKey_KEY1234567.p8
  run402 auth apple-key web --services-id com.example.web --callback-host example.com
  run402 auth apple-key status
`,
  "google-client": `run402 auth google-client — The project's own Google web client

Usage:
  run402 auth google-client set --json <file> [--callback-host <host>] [--project <project_id>]
  run402 auth google-client set --client-id <id> --client-secret-file <file> [--callback-host <host>] [--project <project_id>]
  run402 auth google-client status [--project <project_id>]
  run402 auth google-client rm [--project <project_id>]

Google's sign-in screen shows the name, logo and policy links of the Google
OAuth client a sign-in runs through. Without a client of its own, a project's
web Google sign-in runs through Run402's shared client, so people see Run402's
name. With one set, web sign-in on the project's hosts runs through it and
Google returns to https://<host>/auth/sign-in/oauth/google/callback on your
own host. Members keep their accounts.

Google offers no API that creates the client, so a person makes it once in
Google Cloud Console. "status" prints the exact checklist (the console pages,
the redirect URIs to enter, the domains to authorize); then "set --json" takes
the JSON file Google downloads (web.client_id and web.client_secret). Run402
checks the pair with Google before storing it, keeps the secret encrypted, and
never returns it.

--callback-host names one host of your organization that Google returns every
sign-in to, so only its one redirect URI is registered however many hosts the
project serves. Without it, each sign-in returns to its own host, and every
host's URI must be registered. Local development (localhost) keeps using
Run402's shared client.

Examples:
  run402 auth google-client status
  run402 auth google-client set --json ./client_secret_123-abc.apps.googleusercontent.com.json --callback-host example.com
  run402 auth google-client rm
`,
  users: `run402 auth users — Read project auth users

Usage:
  run402 auth users get --email <addr> [--project <project_id>]

Options:
  --email <addr>      Required: the user's email (matched case-insensitively)
  --project <project_id>      Project ID (defaults to active project)

Notes:
  Prints { id, email, is_admin, is_test, email_verified_at, created_at } and changes nothing.
  Use the id to give the user a row in a role table keyed by user id, e.g. the test user
  'run402 dev --as <label>' signs in as (<label>@<project_id>.test.invalid).
  No such user fails with AUTH_USER_NOT_FOUND. Uses the service key.

Examples:
  run402 auth users get --email member@example.com
  run402 auth users get --email alice@<project_id>.test.invalid
`,
  "invite-user": `run402 auth invite-user — Send a trusted auth invite

Usage:
  run402 auth invite-user --email <addr> --redirect <url> [options]

Options:
  --email <addr>      Required: auth user email
  --redirect <url>    Required: allowed auth redirect URL
  --admin <bool>      Optional: set project_admin status before inviting
  --state <value>     Optional client_state for the invite
  --project <project_id>      Project ID (defaults to active project)
`,
  verify: `run402 auth verify — Exchange an email credential for session tokens

Usage:
  run402 auth verify --token <token> [options]
  run402 auth verify --challenge-id <challenge_id> --code <6 digits> [options]

Options:
  --token <token>     Required: the one-time magic-link token
  --challenge-id <challenge_id> Required with --code: opaque handle from magic-link request
  --code <digits>     Required with --challenge-id: six-digit email code
  --project <project_id>      Project ID (defaults to active project)

Notes:
  Returns an access_token + refresh_token pair on success.

Examples:
  run402 auth verify --token abc123def456
  run402 auth verify --challenge-id 123e4567-e89b-42d3-a456-426614174000 --code 042731
`,
  "set-password": `run402 auth set-password — Change, reset, or set a user's password

Usage:
  run402 auth set-password --token <bearer> --new <password> [options]

Options:
  --token <bearer>    Required: the user's access_token (Bearer token)
  --new <password>    Required: new password
  --current <pwd>     Current password (required when one is already set)
  --project <project_id>      Project ID (defaults to active project)

Examples:
  run402 auth set-password --token eyJ... --new "new-pass" \\
    --current "old-pass"
`,
  settings: `run402 auth settings — Update project auth settings

Usage:
  run402 auth settings [options]

Options:
  --allow-password-set <true|false>     Toggle password-set flow
  --preferred <method|null>             password, magic_link, oauth_google, passkey, or null
  --public-signup <policy>              open, known_email, or invite_only
  --require-admin-passkey <true|false>  Require passkey auth for project_admin sessions
  --allowed-email-domains <csv|none>    Restrict hosted Google sign-in to these domains; 'none' clears (unrestricted)
  --google-client-ids <csv|none>        Google OAuth client IDs your phone apps sign in with; 'none' turns native sign-in off
  --apple-client-ids <csv|none>         Apple bundle IDs (or Services IDs) your iPhone apps sign in with; 'none' turns native Apple sign-in off
  --test-mode <true|false|null>         Allow test sessions (run402 dev --as); null = tier default (on for prototype)
  --browser-session-idle-seconds <n|default>
                                        How long a website sign-in may go unused before it ends (3600-7776000; default 43200, 12 hours)
  --browser-session-max-seconds <n|default>
                                        A website sign-in's longest life from signing in (3600-7776000; default 2592000, 30 days)
  --project <project_id>                        Project ID (defaults to active project)

Notes:
  Requires the project's service_key (admin-level).
  --allowed-email-domains is comma-separated (e.g. kychee.com,example.com); pass 'none' to clear.
  Domains are normalized + validated server-side; hosted Google sign-in from any
  other domain is rejected at token issuance (R402_AUTH_DOMAIN_NOT_ALLOWED).
  --google-client-ids lists the web client ID your app passes to Google and each
  Android or iOS client ID (one per signing certificate), from your own Google
  Cloud project; phone apps then sign in at POST /auth/v1/native-sessions.
  --apple-client-ids lists each iPhone app's bundle ID; native Apple sign-in also
  needs the app's Sign in with Apple key (run402 auth apple-key set).

Examples:
  run402 auth settings --allow-password-set true
  run402 auth settings --preferred passkey --require-admin-passkey true
  run402 auth settings --allowed-email-domains kychee.com,example.com
  run402 auth settings --google-client-ids <web-client-id>,<android-client-id>
  run402 auth settings --apple-client-ids com.example.app
  run402 auth settings --test-mode true
  run402 auth settings --browser-session-idle-seconds 2592000 --browser-session-max-seconds 7776000
`,
  "passkey-register-options": `run402 auth passkey-register-options — Create passkey registration options

Usage:
  run402 auth passkey-register-options --token <bearer> --app-origin <origin> [options]

Options:
  --token <bearer>       Required: authenticated user's access_token
  --app-origin <origin>  Required: exact app origin for WebAuthn
  --project <project_id>         Project ID (defaults to active project)
`,
  "passkey-register-verify": `run402 auth passkey-register-verify — Verify passkey registration

Usage:
  run402 auth passkey-register-verify --token <bearer> --challenge <challenge_id> --response <json> [options]

Options:
  --token <bearer>       Required: authenticated user's access_token
  --challenge <challenge_id>       Required: challenge_id returned by passkey-register-options
  --response <json>      Required: browser PublicKeyCredential JSON
  --label <text>         Optional passkey label
  --project <project_id>         Project ID (defaults to active project)
`,
  "passkey-login-options": `run402 auth passkey-login-options — Create passkey login options

Usage:
  run402 auth passkey-login-options --app-origin <origin> [options]

Options:
  --app-origin <origin>  Required: exact app origin for WebAuthn
  --email <addr>         Optional email hint
  --project <project_id>         Project ID (defaults to active project)
`,
  "passkey-login-verify": `run402 auth passkey-login-verify — Verify passkey login

Usage:
  run402 auth passkey-login-verify --challenge <challenge_id> --response <json> [options]

Options:
  --challenge <challenge_id>       Required: challenge_id returned by passkey-login-options
  --response <json>      Required: browser PublicKeyCredential JSON
  --project <project_id>         Project ID (defaults to active project)
`,
  passkeys: `run402 auth passkeys — List passkeys

Usage:
  run402 auth passkeys --token <bearer> [options]

Options:
  --token <bearer>       Required: authenticated user's access_token
  --project <project_id>         Project ID (defaults to active project)
`,
  "delete-passkey": `run402 auth delete-passkey — Delete a passkey

Usage:
  run402 auth delete-passkey --token <bearer> --id <passkey_id> [options]

Options:
  --token <bearer>       Required: authenticated user's access_token
  --id <passkey_id>      Required: passkey ID to delete
  --project <project_id>         Project ID (defaults to active project)
`,
  providers: `run402 auth providers — List available auth providers

Usage:
  run402 auth providers [options]

Options:
  --project <project_id>      Project ID (defaults to active project)

Examples:
  run402 auth providers
  run402 auth providers --project prj_abc123
`,
  "test-emails": `run402 auth test-emails — List the project's captured mail, newest first

Usage:
  run402 auth test-emails [options]

Captured mail is what the project meant to send and did not deliver as
addressed: messages to test-session addresses (<label>@<project_id>.test.invalid),
and, on a branch, every message the branch's sandbox rerouted to the
organization's contact, kept under the address it was meant for. A sign-in
code requested on a branch is in the newest message's body_text.

Options:
  --to <addr>                 Only mail meant for this address
  --limit <n>                 1 to 100 (default 50)
  --cursor <cursor>           next_cursor of the previous page
  --project <project_id>      Project ID (defaults to active project)

Examples:
  run402 auth test-emails --project prj_branch123
  run402 auth test-emails --to ann@example.org --limit 1 --project prj_branch123
`,
  "scaffold-roles": `run402 auth scaffold-roles — Generate a role-table migration + requireRole gate snippet

Usage:
  run402 auth scaffold-roles [options]

Generates (offline — no project or network):
  - migration: idempotent CREATE TABLE for the conventional role table
  - gate:      a requireRole deploy-spec snippet pointing at it
  - bootstrap: a service-role INSERT to grant the first role

Options:
  --table <name>      Role table name (default: app_roles)
  --user-col <col>    User-id column (default: user_id) — matches the tenant user id (JWT 'sub')
  --role-col <col>    Role column (default: role)
  --roles <csv>       Allowed roles, comma-separated (default: operator)
  --cache-ttl <secs>  Role-lookup cache seconds, 0-600 (default: 60; 0 = instant revocation)

Output is a single JSON object; pipe through jq to extract a part:
  run402 auth scaffold-roles --roles operator | jq -r .migration
  run402 auth scaffold-roles --roles operator,editor | jq .gate

Notes:
  requireRole(x) requires x in 'allowed'; for multi-role gates read auth.role() and branch.
  The gate accepts any table/columns — this is just the blessed default.
`,
};

const AUTH_FLAGS = {
  "magic-link": {
    known: ["--email", "--delivery", "--redirect", "--intent", "--state", "--locale", "--project", "--help", "-h"],
    values: ["--email", "--delivery", "--redirect", "--intent", "--state", "--locale", "--project"],
  },
  "create-user": {
    known: ["--email", "--admin", "--invite", "--redirect", "--state", "--project", "--help", "-h"],
    values: ["--email", "--admin", "--redirect", "--state", "--project"],
  },
  "invite-user": {
    known: ["--email", "--redirect", "--admin", "--state", "--project", "--help", "-h"],
    values: ["--email", "--redirect", "--admin", "--state", "--project"],
  },
  verify: {
    known: ["--token", "--challenge-id", "--code", "--project", "--help", "-h"],
    values: ["--token", "--challenge-id", "--code", "--project"],
  },
  "set-password": {
    known: ["--token", "--new", "--current", "--project", "--help", "-h"],
    values: ["--token", "--new", "--current", "--project"],
  },
  settings: {
    known: ["--allow-password-set", "--preferred", "--public-signup", "--require-admin-passkey", "--allowed-email-domains", "--google-client-ids", "--apple-client-ids", "--test-mode", "--browser-session-idle-seconds", "--browser-session-max-seconds", "--project", "--help", "-h"],
    values: ["--allow-password-set", "--preferred", "--public-signup", "--require-admin-passkey", "--allowed-email-domains", "--google-client-ids", "--apple-client-ids", "--test-mode", "--browser-session-idle-seconds", "--browser-session-max-seconds", "--project"],
  },
  "passkey-register-options": {
    known: ["--token", "--app-origin", "--project", "--help", "-h"],
    values: ["--token", "--app-origin", "--project"],
  },
  "passkey-register-verify": {
    known: ["--token", "--challenge", "--response", "--label", "--project", "--help", "-h"],
    values: ["--token", "--challenge", "--response", "--label", "--project"],
  },
  "passkey-login-options": {
    known: ["--app-origin", "--email", "--project", "--help", "-h"],
    values: ["--app-origin", "--email", "--project"],
  },
  "passkey-login-verify": {
    known: ["--challenge", "--response", "--project", "--help", "-h"],
    values: ["--challenge", "--response", "--project"],
  },
  passkeys: {
    known: ["--token", "--project", "--help", "-h"],
    values: ["--token", "--project"],
  },
  "delete-passkey": {
    known: ["--token", "--id", "--project", "--help", "-h"],
    values: ["--token", "--id", "--project"],
  },
  providers: {
    known: ["--project", "--help", "-h"],
    values: ["--project"],
  },
  "test-emails": {
    known: ["--to", "--limit", "--cursor", "--project", "--help", "-h"],
    values: ["--to", "--limit", "--cursor", "--project"],
  },
  "scaffold-roles": {
    known: ["--table", "--user-col", "--role-col", "--roles", "--cache-ttl", "--help", "-h"],
    values: ["--table", "--user-col", "--role-col", "--roles", "--cache-ttl"],
  },
};

function parseFlag(args, flag) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1]) return args[i + 1];
  }
  return null;
}

function parseOptionalBool(args, flag) {
  const value = parseFlag(args, flag);
  if (value === null) {
    if (args.includes(flag)) {
      fail({ code: "BAD_USAGE", message: `Missing ${flag} <true|false>` });
    }
    return undefined;
  }
  if (value !== "true" && value !== "false") {
    fail({
      code: "BAD_FLAG",
      message: `${flag} must be 'true' or 'false'`,
      hint: "Use the literal strings 'true' or 'false'.",
    });
  }
  return value === "true";
}

function parseJsonFlag(args, flag) {
  const value = parseFlag(args, flag);
  if (!value) {
    fail({ code: "BAD_USAGE", message: `Missing ${flag} <json>` });
  }
  try {
    return JSON.parse(value);
  } catch (err) {
    fail({
      code: "BAD_JSON",
      message: `${flag} must be valid JSON`,
      hint: err instanceof Error ? err.message : undefined,
    });
  }
}

async function magicLink(args) {
  const email = parseFlag(args, "--email");
  const redirect = parseFlag(args, "--redirect");
  const delivery = parseFlag(args, "--delivery") || "link";
  const projectId = resolveProjectId(parseFlag(args, "--project"));

  if (!email) {
    fail({ code: "BAD_USAGE", message: "Missing --email" });
  }

  try {
    const intent = parseFlag(args, "--intent");
    const state = parseFlag(args, "--state");
    const locale = parseFlag(args, "--locale");
    const result = await getSdk().auth.requestMagicLink(projectId, {
      email,
      delivery,
      redirectUrl: redirect ?? undefined,
      intent: intent ?? undefined,
      clientState: state ?? undefined,
      locale: locale ?? undefined,
    });
    console.log(JSON.stringify({
      email,
      delivery,
      ...(redirect ? { redirect_url: redirect } : {}),
      intent: intent || "signin",
      accepted: true,
      message: result.message,
      ...(result.warnings ? { warnings: result.warnings } : {}),
      ...(result.challengeId ? { challenge_id: result.challengeId } : {}),
    }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function createUser(args) {
  const email = parseFlag(args, "--email");
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  const isAdmin = parseOptionalBool(args, "--admin");
  const sendInvite = args.includes("--invite");
  const redirectUrl = parseFlag(args, "--redirect");
  const clientState = parseFlag(args, "--state");

  if (!email) {
    fail({ code: "BAD_USAGE", message: "Missing --email" });
  }

  try {
    const data = await getSdk().auth.createUser(projectId, {
      email,
      isAdmin,
      sendInvite,
      redirectUrl: redirectUrl ?? undefined,
      clientState: clientState ?? undefined,
    });
    console.log(JSON.stringify(data));
  } catch (err) {
    reportSdkError(err);
  }
}

async function appleKey(args) {
  const [appleKeyAction, ...rest] = Array.isArray(args) ? args : [];
  if (appleKeyAction === "set") return await appleKeySet(rest);
  if (appleKeyAction === "web") return await appleWebClient(rest);
  if (appleKeyAction === "status") return await appleKeyStatus(rest);
  if (appleKeyAction === "rm") return await appleKeyRemove(rest);
  failUnknownSubcommand("auth apple-key", appleKeyAction);
}

async function appleKeySet(args) {
  assertKnownFlags(args, ["--team-id", "--key-id", "--p8", "--project", "--help", "-h"], ["--team-id", "--key-id", "--p8", "--project"]);
  const teamId = parseFlag(args, "--team-id");
  const keyId = parseFlag(args, "--key-id");
  const path = parseFlag(args, "--p8");
  if (!teamId) fail({ code: "BAD_USAGE", message: "Missing --team-id <team_id>", hint: "Your Apple Developer team ID: 10 characters, in the Membership details of developer.apple.com." });
  if (!keyId) fail({ code: "BAD_USAGE", message: "Missing --key-id <key_id>", hint: "The Sign in with Apple key's ID: 10 characters, shown beside the key in Certificates, Identifiers & Profiles, Keys." });
  if (!path) fail({ code: "BAD_USAGE", message: "Missing --p8 <file>", hint: "The AuthKey_<key_id>.p8 file Apple let you download once when you created the key." });
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  let p8;
  try {
    p8 = readFileSync(path, "utf8");
  } catch (err) {
    fail({ code: "FILE_NOT_FOUND", message: `Cannot read ${path}: ${err.message}`, hint: "Pass the .p8 file Apple downloaded: --p8 <file>." });
  }
  try {
    const data = await getSdk().auth.setAppleKey(projectId, { teamId, keyId, p8 });
    console.log(JSON.stringify({ project_id: projectId, ...data }));
  } catch (err) {
    reportSdkError(err);
  }
}

/** A flag's value, with "none" for "clear it". */
const orNone = (value) => (value.trim().toLowerCase() === "none" ? null : value);

async function appleWebClient(args) {
  assertKnownFlags(args, ["--services-id", "--callback-host", "--project", "--help", "-h"], ["--services-id", "--callback-host", "--project"]);
  const servicesId = parseFlag(args, "--services-id");
  const callbackHost = parseFlag(args, "--callback-host");
  if (!servicesId && !callbackHost) fail({ code: "BAD_USAGE", message: "Missing --services-id <id|none>", hint: "The identifier of the Services ID in your Apple Developer account, such as com.example.web; 'none' turns Sign in with Apple on the web off." });
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  try {
    const data = await getSdk().auth.setAppleWebClient(projectId, {
      ...(servicesId ? { servicesId: orNone(servicesId) } : {}),
      ...(callbackHost ? { callbackHost: orNone(callbackHost) } : {}),
    });
    console.log(JSON.stringify({ project_id: projectId, ...data }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function appleKeyStatus(args) {
  assertKnownFlags(args, ["--project", "--help", "-h"], ["--project"]);
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  try {
    const data = await getSdk().auth.appleKeyStatus(projectId);
    console.log(JSON.stringify({ project_id: projectId, ...data }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function appleKeyRemove(args) {
  assertKnownFlags(args, ["--project", "--help", "-h"], ["--project"]);
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  try {
    const data = await getSdk().auth.removeAppleKey(projectId);
    console.log(JSON.stringify({ project_id: projectId, ...data }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function googleClient(args) {
  const [googleClientAction, ...rest] = Array.isArray(args) ? args : [];
  if (googleClientAction === "set") return await googleClientSet(rest);
  if (googleClientAction === "status") return await googleClientStatus(rest);
  if (googleClientAction === "rm") return await googleClientRemove(rest);
  failUnknownSubcommand("auth google-client", googleClientAction);
}

function readTextFile(path, hint) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    fail({ code: "FILE_NOT_FOUND", message: `Cannot read ${path}: ${err.message}`, hint });
  }
}

/** web.client_id and web.client_secret from the JSON file Google Cloud Console downloads for a web client. */
function googleClientFromJson(path) {
  const text = readTextFile(path, "Pass the JSON file Google Cloud Console downloads for the web client: --json <file>.");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail({ code: "BAD_USAGE", message: `${path} is not JSON`, hint: "Pass the client_secret_….json file Google Cloud Console downloads for the web client." });
  }
  const web = parsed && typeof parsed === "object" ? parsed.web : undefined;
  if (!web || typeof web.client_id !== "string" || typeof web.client_secret !== "string") {
    const kind = parsed && typeof parsed === "object" ? Object.keys(parsed)[0] : undefined;
    fail({
      code: "BAD_USAGE",
      message: `${path} has no web.client_id and web.client_secret${kind ? ` (it describes a "${kind}" client)` : ""}`,
      hint: "Create the client with application type \"Web application\" in Google Cloud Console, then download its JSON.",
    });
  }
  return { clientId: web.client_id, clientSecret: web.client_secret };
}

async function googleClientSet(args) {
  assertKnownFlags(
    args,
    ["--json", "--client-id", "--client-secret-file", "--callback-host", "--project", "--help", "-h"],
    ["--json", "--client-id", "--client-secret-file", "--callback-host", "--project"],
  );
  const jsonPath = parseFlag(args, "--json");
  const clientIdFlag = parseFlag(args, "--client-id");
  const secretPath = parseFlag(args, "--client-secret-file");
  const callbackHost = parseFlag(args, "--callback-host");
  if (jsonPath && (clientIdFlag || secretPath)) {
    fail({ code: "BAD_USAGE", message: "Pass either --json or --client-id with --client-secret-file, not both" });
  }
  let client;
  if (jsonPath) {
    client = googleClientFromJson(jsonPath);
  } else {
    if (!clientIdFlag || !secretPath) {
      fail({
        code: "BAD_USAGE",
        message: "Missing the client: --json <file>, or --client-id <id> with --client-secret-file <file>",
        hint: "run402 auth google-client status prints how to create the client in Google Cloud Console and download its JSON.",
      });
    }
    const secret = readTextFile(secretPath, "Pass a file holding only the client secret: --client-secret-file <file>.").trim();
    client = { clientId: clientIdFlag, clientSecret: secret };
  }
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  try {
    const data = await getSdk().auth.setGoogleClient(projectId, {
      ...client,
      ...(callbackHost ? { callbackHost } : {}),
    });
    console.log(JSON.stringify({ project_id: projectId, ...data }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function googleClientStatus(args) {
  assertKnownFlags(args, ["--project", "--help", "-h"], ["--project"]);
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  try {
    const data = await getSdk().auth.googleClientStatus(projectId);
    console.log(JSON.stringify({ project_id: projectId, ...data }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function googleClientRemove(args) {
  assertKnownFlags(args, ["--project", "--help", "-h"], ["--project"]);
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  try {
    const data = await getSdk().auth.removeGoogleClient(projectId);
    console.log(JSON.stringify({ project_id: projectId, ...data }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function users(args) {
  const [usersAction, ...rest] = Array.isArray(args) ? args : [];
  if (usersAction === "get") return await getUser(rest);
  failUnknownSubcommand("auth users", usersAction);
}

async function getUser(args) {
  assertKnownFlags(args, ["--email", "--project", "--help", "-h"], ["--email", "--project"]);
  const email = parseFlag(args, "--email");
  if (!email) {
    fail({ code: "BAD_USAGE", message: "Missing --email" });
  }
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  try {
    const data = await getSdk().auth.getUser(projectId, { email });
    console.log(JSON.stringify(data));
  } catch (err) {
    reportSdkError(err);
  }
}

async function inviteUser(args) {
  const email = parseFlag(args, "--email");
  const redirectUrl = parseFlag(args, "--redirect");
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  const isAdmin = parseOptionalBool(args, "--admin");
  const clientState = parseFlag(args, "--state");

  if (!email) {
    fail({ code: "BAD_USAGE", message: "Missing --email" });
  }
  if (!redirectUrl) {
    fail({ code: "BAD_USAGE", message: "Missing --redirect <url>" });
  }

  try {
    const data = await getSdk().auth.inviteUser(projectId, {
      email,
      redirectUrl,
      isAdmin,
      clientState: clientState ?? undefined,
    });
    console.log(JSON.stringify(data));
  } catch (err) {
    reportSdkError(err);
  }
}

async function verify(args) {
  const token = parseFlag(args, "--token");
  const challengeId = parseFlag(args, "--challenge-id");
  const code = parseFlag(args, "--code");
  const projectId = resolveProjectId(parseFlag(args, "--project"));

  const hasLink = token !== null;
  const hasCodePart = challengeId !== null || code !== null;
  if (hasLink === hasCodePart) {
    fail({
      code: "BAD_USAGE",
      message: "Provide either --token, or --challenge-id with --code (not both)",
    });
  }
  if (hasCodePart && (!challengeId || !code)) {
    fail({ code: "BAD_USAGE", message: "--challenge-id and --code must be provided together" });
  }

  try {
    const data = hasLink
      ? await getSdk().auth.verifyMagicLink(projectId, token)
      : await getSdk().auth.verifyEmailCode(projectId, { challengeId, code });
    console.log(JSON.stringify(data));
  } catch (err) {
    reportSdkError(err);
  }
}

async function setPassword(args) {
  const accessToken = parseFlag(args, "--token");
  const newPassword = parseFlag(args, "--new");
  const currentPassword = parseFlag(args, "--current");
  const projectId = resolveProjectId(parseFlag(args, "--project"));

  if (!accessToken) {
    fail({ code: "BAD_USAGE", message: "Missing --token <bearer_token>" });
  }
  if (!newPassword) {
    fail({ code: "BAD_USAGE", message: "Missing --new <password>" });
  }

  try {
    await getSdk().auth.setUserPassword(projectId, {
      accessToken,
      newPassword,
      currentPassword: currentPassword ?? undefined,
    });
    console.log(JSON.stringify({ project_id: projectId, password_set: true }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function settings(args) {
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  const allow = parseOptionalBool(args, "--allow-password-set");
  const requireAdminPasskey = parseOptionalBool(args, "--require-admin-passkey");
  const preferredRaw = parseFlag(args, "--preferred");
  const publicSignup = parseFlag(args, "--public-signup");
  const domainsRaw = parseFlag(args, "--allowed-email-domains");
  const clientIdsRaw = parseFlag(args, "--google-client-ids");
  const appleIdsRaw = parseFlag(args, "--apple-client-ids");
  const testModeRaw = parseFlag(args, "--test-mode");
  if (testModeRaw === null && args.includes("--test-mode")) {
    fail({ code: "BAD_USAGE", message: "Missing --test-mode <true|false|null>" });
  }
  if (testModeRaw !== null && !["true", "false", "null"].includes(testModeRaw)) {
    fail({
      code: "BAD_FLAG",
      message: "--test-mode must be true, false, or null",
      hint: "null returns test mode to the tier default (on for prototype, off for hobby and team).",
    });
  }
  // The two browser session windows: whole seconds, or `default` (null); the server judges the range.
  const windowFlag = (flag) => {
    const raw = parseFlag(args, flag);
    if (raw === null) {
      if (args.includes(flag)) fail({ code: "BAD_USAGE", message: `Missing ${flag} <seconds|default>` });
      return undefined;
    }
    if (raw === "default") return null;
    if (!/^[0-9]+$/.test(raw)) {
      fail({ code: "BAD_FLAG", message: `${flag} must be a whole number of seconds, or default`, hint: "3600 (an hour) to 7776000 (90 days); 2592000 is 30 days." });
    }
    return Number(raw);
  };
  const idleSeconds = windowFlag("--browser-session-idle-seconds");
  const maxSeconds = windowFlag("--browser-session-max-seconds");


  // --allowed-email-domains: comma-separated list; the literal `none` clears the
  // restriction (→ []); omitted preserves. Server normalizes + validates each entry.
  let allowedEmailDomains;
  if (domainsRaw !== null) {
    allowedEmailDomains =
      domainsRaw.trim().toLowerCase() === "none"
        ? []
        : domainsRaw.split(",").map((d) => d.trim()).filter((d) => d.length > 0);
  }

  // --google-client-ids: comma-separated list; `none` clears it (native Google
  // sign-in off); omitted preserves. Server validates each entry.
  let googleClientIds;
  if (clientIdsRaw !== null) {
    googleClientIds =
      clientIdsRaw.trim().toLowerCase() === "none"
        ? []
        : clientIdsRaw.split(",").map((d) => d.trim()).filter((d) => d.length > 0);
  }
  // --apple-client-ids: the same shape; bundle IDs keep their case.
  let appleClientIds;
  if (appleIdsRaw !== null) {
    appleClientIds =
      appleIdsRaw.trim().toLowerCase() === "none"
        ? []
        : appleIdsRaw.split(",").map((d) => d.trim()).filter((d) => d.length > 0);
  }

  try {
    const patch = {
      allow_password_set: allow,
      preferred_sign_in_method: preferredRaw === "null" ? null : preferredRaw ?? undefined,
      public_signup: publicSignup ?? undefined,
      require_passkey_for_project_admin: requireAdminPasskey,
      allowed_email_domains: allowedEmailDomains,
      google_client_ids: googleClientIds,
      apple_client_ids: appleClientIds,
      test_mode: testModeRaw === null ? undefined : testModeRaw === "null" ? null : testModeRaw === "true",
      browser_session_idle_seconds: idleSeconds,
      browser_session_max_seconds: maxSeconds,
    };
    const data = await getSdk().auth.settings(projectId, patch);
    console.log(JSON.stringify({ ...patch, ...data }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function passkeyRegisterOptions(args) {
  const accessToken = parseFlag(args, "--token");
  const appOrigin = parseFlag(args, "--app-origin");
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  if (!accessToken) fail({ code: "BAD_USAGE", message: "Missing --token <bearer_token>" });
  if (!appOrigin) fail({ code: "BAD_USAGE", message: "Missing --app-origin <origin>" });
  try {
    const data = await getSdk().auth.createPasskeyRegistrationOptions(projectId, {
      accessToken,
      appOrigin,
    });
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function passkeyRegisterVerify(args) {
  const accessToken = parseFlag(args, "--token");
  const challengeId = parseFlag(args, "--challenge");
  const label = parseFlag(args, "--label");
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  if (!accessToken) fail({ code: "BAD_USAGE", message: "Missing --token <bearer_token>" });
  if (!challengeId) fail({ code: "BAD_USAGE", message: "Missing --challenge <challenge_id>" });
  const response = parseJsonFlag(args, "--response");
  try {
    const data = await getSdk().auth.verifyPasskeyRegistration(projectId, {
      accessToken,
      challengeId,
      response,
      label: label ?? undefined,
    });
    console.log(JSON.stringify(data));
  } catch (err) {
    reportSdkError(err);
  }
}

async function passkeyLoginOptions(args) {
  const appOrigin = parseFlag(args, "--app-origin");
  const email = parseFlag(args, "--email");
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  if (!appOrigin) fail({ code: "BAD_USAGE", message: "Missing --app-origin <origin>" });
  try {
    const data = await getSdk().auth.createPasskeyLoginOptions(projectId, {
      appOrigin,
      email: email ?? undefined,
    });
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function passkeyLoginVerify(args) {
  const challengeId = parseFlag(args, "--challenge");
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  if (!challengeId) fail({ code: "BAD_USAGE", message: "Missing --challenge <challenge_id>" });
  const response = parseJsonFlag(args, "--response");
  try {
    const data = await getSdk().auth.verifyPasskeyLogin(projectId, {
      challengeId,
      response,
    });
    console.log(JSON.stringify(data));
  } catch (err) {
    reportSdkError(err);
  }
}

async function passkeys(args) {
  const accessToken = parseFlag(args, "--token");
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  if (!accessToken) fail({ code: "BAD_USAGE", message: "Missing --token <bearer_token>" });
  try {
    const data = await getSdk().auth.listPasskeys(projectId, { accessToken });
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function deletePasskey(args) {
  const accessToken = parseFlag(args, "--token");
  const passkeyId = parseFlag(args, "--id");
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  if (!accessToken) fail({ code: "BAD_USAGE", message: "Missing --token <bearer_token>" });
  if (!passkeyId) fail({ code: "BAD_USAGE", message: "Missing --id <passkey_id>" });
  try {
    await getSdk().auth.deletePasskey(projectId, {
      accessToken,
      passkeyId,
    });
    console.log(JSON.stringify({ passkey_id: passkeyId, deleted: true }));
  } catch (err) {
    reportSdkError(err);
  }
}

async function providers(args) {
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  try {
    const data = await getSdk().auth.providers(projectId);
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

async function testEmails(args) {
  const projectId = resolveProjectId(parseFlag(args, "--project"));
  const limitFlag = parseFlag(args, "--limit");
  const limit = limitFlag === undefined || limitFlag === null ? undefined : Number(limitFlag);
  if (limit !== undefined && !Number.isInteger(limit)) {
    fail({ code: "BAD_FLAG", message: "--limit must be a whole number" });
  }
  try {
    const data = await getSdk().auth.listTestEmails(projectId, {
      to: parseFlag(args, "--to") ?? undefined,
      limit,
      cursor: parseFlag(args, "--cursor") ?? undefined,
    });
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

const ROLE_SCAFFOLD_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function scaffoldIdent(args, flag, def) {
  const value = parseFlag(args, flag) || def;
  if (!ROLE_SCAFFOLD_IDENT.test(value)) {
    fail({
      code: "BAD_FLAG",
      message: `${flag} must be an unquoted SQL identifier matching ${ROLE_SCAFFOLD_IDENT.source}`,
    });
  }
  return value;
}

// Pure, offline generator — no SDK / network / project. Emits the conventional
// role-table migration, the matching requireRole gate snippet, and a
// first-operator bootstrap.
function scaffoldRoles(args) {
  const table = scaffoldIdent(args, "--table", "app_roles");
  const userCol = scaffoldIdent(args, "--user-col", "user_id");
  const roleCol = scaffoldIdent(args, "--role-col", "role");
  const allowed = (parseFlag(args, "--roles") || "operator")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  if (allowed.length === 0) {
    fail({ code: "BAD_FLAG", message: "--roles must list at least one role (comma-separated)" });
  }
  let cacheTtl = 60;
  const ttlRaw = parseFlag(args, "--cache-ttl");
  if (ttlRaw !== null) {
    const n = Number(ttlRaw);
    if (!Number.isInteger(n)) {
      fail({ code: "BAD_FLAG", message: "--cache-ttl must be a whole number of seconds" });
    }
    cacheTtl = n;
  }
  const firstRole = allowed[0];
  const migration = `-- Conventional Run402 role table: single role per user, keyed on the tenant user id.
CREATE TABLE IF NOT EXISTS ${table} (
  ${userCol} uuid NOT NULL,
  ${roleCol} text NOT NULL,
  PRIMARY KEY (${userCol})
);`;
  const gate = { table, idColumn: userCol, roleColumn: roleCol, allowed, cacheTtl };
  const bootstrap = `-- First-operator bootstrap: run ONCE with the SERVICE key (bypasses RLS).
-- Replace <FIRST_OPERATOR_USER_ID> with the tenant user id (internal.users.id /
-- the JWT 'sub') of the first '${firstRole}' — NOT a wallet address. Find it
-- with: run402 auth users get --email <addr>
INSERT INTO ${table} (${userCol}, ${roleCol})
VALUES ('<FIRST_OPERATOR_USER_ID>', '${firstRole}')
ON CONFLICT (${userCol}) DO NOTHING;`;
  console.log(
    JSON.stringify({
      table,
      migration,
      gate,
      bootstrap,
      notes: [
        `Put 'gate' on the function's requireRole deploy-spec field, then call auth.requireRole('${firstRole}') in the function — or auth.role() to branch when 'allowed' has multiple roles.`,
        "requireRole(x) requires x in 'allowed'; for multi-role gates read auth.role() and branch instead of re-asserting.",
        "cacheTtl is the role-lookup cache in seconds; set it to 0 for instant revocation (fresh DB read per request).",
        "The gate keys on the tenant USER id (internal.users.id / JWT 'sub'), NOT a wallet address.",
        "Find a user's id by email with 'run402 auth users get --email <addr>' (the test user of 'run402 dev --as <label>' is <label>@<project_id>.test.invalid).",
        `The gate accepts any table/columns — '${table}'(${userCol},${roleCol}) is the blessed default; point requireRole at your own table if you already have one.`,
      ],
    }),
  );
}

export async function run(sub, args) {
  if (!sub || sub === "--help" || sub === "-h") { console.log(HELP); process.exit(0); }
  args = normalizeArgv(args);
  if (Array.isArray(args) && hasHelp(args)) {
    console.log(SUB_HELP[sub] || HELP);
    process.exit(0);
  }
  if (sub === "users") { await users(args); return; }
  if (sub === "apple-key") { await appleKey(args); return; }
  if (sub === "google-client") { await googleClient(args); return; }
  const flagSpec = AUTH_FLAGS[sub];
  if (flagSpec) {
    assertKnownFlags(args, flagSpec.known, flagSpec.values);
  }
  switch (sub) {
    case "magic-link": await magicLink(args); break;
    case "verify": await verify(args); break;
    case "create-user": await createUser(args); break;
    case "invite-user": await inviteUser(args); break;
    case "set-password": await setPassword(args); break;
    case "settings": await settings(args); break;
    case "passkey-register-options": await passkeyRegisterOptions(args); break;
    case "passkey-register-verify": await passkeyRegisterVerify(args); break;
    case "passkey-login-options": await passkeyLoginOptions(args); break;
    case "passkey-login-verify": await passkeyLoginVerify(args); break;
    case "passkeys": await passkeys(args); break;
    case "delete-passkey": await deletePasskey(args); break;
    case "providers": await providers(args); break;
    case "test-emails": await testEmails(args); break;
    case "scaffold-roles": scaffoldRoles(args); break;
    default:
      failUnknownSubcommand("auth", sub);
  }
}
