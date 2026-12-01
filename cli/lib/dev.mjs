/**
 * run402 dev — Run a local Astro dev server with Run402 context injected.
 *
 * Capability `astro-ssr-runtime` (Run402 v1.52). Wraps `astro dev` with
 * Run402-specific environment + SDK proxy so the dev experience matches
 * production:
 *
 *   1. Load .env.local (if present) for project credentials.
 *   2. Confirm RUN402_PROJECT_ID + RUN402_SERVICE_KEY are set.
 *   3. With `--as <label>`, mint a test session for that label (the
 *      SDK's `auth.createTestSession`) and hand it to the child in
 *      RUN402_DEV_TEST_SESSION; the @run402/astro adapter then runs
 *      every request signed in as that test user, under `astro dev` only.
 *   4. With `--login <email>`, sign in as a real project user through the
 *      project's own emailed code (never the service key), keep the session
 *      under the CLI's config directory, and hand the child its path in
 *      RUN402_DEV_SESSION_FILE; the adapter refreshes it itself. `--login`
 *      names where local code writes: `--live` or `--branch`.
 *   5. Spawn `astro dev` as a child process inheriting the env.
 *
 * Beyond that, `run402 dev` is a thin wrapper that ensures the env shape
 * is right and the Astro dev server starts with Run402 credentials in
 * scope — SDK calls in frontmatter then hit the live project via
 * @run402/functions's default API_BASE.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fail, reportLocalOrSdkError } from "./sdk-errors.mjs";
import { apiBase } from "./config.mjs";
import { getSdk } from "./sdk.mjs";
import {
  DEV_SESSION_FILE_ENV,
  DEV_SESSION_MODULE_ENV,
  devLoginCommand,
  devSignIn,
  devSignOut,
  ensureDevBranch,
} from "#sdk/node";

/** The variable the @run402/astro adapter reads under `astro dev`. */
export const DEV_TEST_SESSION_ENV = "RUN402_DEV_TEST_SESSION";

const HELP = `run402 dev — Run Astro dev with Run402 context

Usage:
  run402 dev [--port <n>] [--host <h>] [--project <project_id>] [--as <label>]
  run402 dev --login <email> (--live | --branch [<branch_project_id>]) [--code <code>]
  run402 dev --branch [<branch_project_id>] [--as <label>]
  run402 dev --logout [<email>]

Options:
  --port <n>        Astro dev port (default 4321)
  --host <h>        Astro dev host (default localhost)
  --project <project_id>    Project id (default: RUN402_PROJECT_ID env var)
  --as <label>      Preview signed in as the test user <label>@<project_id>.test.invalid
                    (a watermarked test user, never a real member; needs RUN402_ANON_KEY
                    and the project's test mode, on by default for prototype)
  --login <email>   Preview signed in as that real project user. You sign in yourself:
                    a code is emailed to the address and you enter it (nothing is minted
                    with the service key). The session is kept under the run402 config
                    directory, refreshed by the dev server, and reused on the next run.
                    Needs a target: --live or --branch.
  --code <code>     The emailed code, when no terminal is attached: the first
                    'run402 dev --login' sends the code and exits; run it again with --code.
  --live            With --login: local code reads and writes the LIVE project.
  --branch [<id>]   Run against a branch of the project instead of the live one: the
                    branch named 'dev' (created from a fresh capture when absent, renewed
                    near expiry), or the branch you name. A branch has its own copy of the
                    users, and reroutes email, sign-in codes included, to the organization's
                    contact address (read it with 'run402 auth test-emails'). The banner
                    names the parent's secrets and app repos the branch lacks.
  --copy-secrets    With --branch (no id): give the 'dev' branch the project's secrets
                    it lacks. Its functions then call the same third parties as live.
  --logout [<email>] End the stored sign-ins of this project (one address, or all) and exit.

The command:
  1. Loads .env.local from the current directory (if present)
  2. Verifies RUN402_PROJECT_ID and RUN402_SERVICE_KEY are set
  3. With --as, mints a 2-hour test session and passes it to the dev server
     (server-side only: the browser never holds the token or the service key),
     and prints the test user's id for your role table (any user's id:
     run402 auth users get --email <addr>)
  4. With --login, signs in (or reuses the stored sign-in) and passes the dev server
     the path of the session file, never a token; prints who is signed in and whether
     local code writes to LIVE or to a branch
  5. Stops an Astro dev server already running for this project (it keeps
     the environment it started with), then spawns 'astro dev' with the env
     inherited. Under an AI agent Astro runs it in the background: stop it
     with 'npx astro dev stop'

SDK calls (db, getUser, cache.invalidate, assets.put) hit the LIVE
project at https://api.run402.com — no local DB / S3 / KMS setup needed.
This is the recommended dev model: shape-parity with production.

For offline dev with a local emulator, deferred to v1.5.

Tip: in your project's package.json:
  { "scripts": { "dev": "run402 dev" } }
`;

export async function run(sub, args = []) {
  const all = [sub, ...args].filter(Boolean);
  if (all.includes("--help") || all.includes("-h")) {
    console.log(HELP);
    return;
  }

  // Load .env.local (best effort — silently ignore if missing).
  const envFile = resolve(process.cwd(), ".env.local");
  if (existsSync(envFile)) {
    const content = readFileSync(envFile, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      // Strip optional surrounding quotes.
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
  }

  const port = pickFlagValue(all, "--port") ?? "4321";
  const host = pickFlagValue(all, "--host") ?? "localhost";
  const projectId = pickFlagValue(all, "--project") ?? process.env.RUN402_PROJECT_ID;

  if (!projectId) {
    fail({
      code: "BAD_USAGE",
      message: "Missing RUN402_PROJECT_ID.",
      hint: "Set it in .env.local (or pass --project <project_id>). Run 'run402 projects provision' first if you don't have one.",
    });
  }
  if (!process.env.RUN402_SERVICE_KEY) {
    fail({
      code: "BAD_USAGE",
      message: "Missing RUN402_SERVICE_KEY.",
      hint: "Add it to .env.local. Print the project's keys with 'run402 credentials project-keys export --project <project_id> --reveal'.",
    });
  }

  process.env.RUN402_PROJECT_ID = projectId;

  // Only `--as` / `--login` may hand the dev server a session; never one inherited from the shell.
  delete process.env[DEV_TEST_SESSION_ENV];
  delete process.env[DEV_SESSION_FILE_ENV];
  delete process.env[DEV_SESSION_MODULE_ENV];
  const asIndex = all.indexOf("--as");
  const flags = devFlags(all);

  if (flags.logout) {
    // The project in .env.local signs out with its own keys; a branch of it with the keys this machine's keystore holds.
    const ended = await devSignOut({
      authFor: (id) => (id === projectId ? keyedSdk(projectId) : getSdk()).auth,
      projectId,
      email: flags.logout === true ? undefined : flags.logout,
    });
    console.log(JSON.stringify({ project_id: projectId, signed_out: ended }, null, 2));
    return;
  }

  let target = null;
  let liveProjectId = projectId;
  let branch = null;
  if (flags.branch) {
    try {
      const sdk = getSdk();
      branch = await ensureDevBranch({
        branches: sdk.branches,
        keysFor: (id) => sdk.credentials?.getProjectCredentials?.(id),
        parentProjectId: projectId,
        branchProjectId: flags.branch === true ? undefined : flags.branch,
        copySecrets: flags.copySecrets,
      });
    } catch (err) {
      reportLocalOrSdkError(err);
    }
    // The dev server and every SDK call in it now talk to the branch.
    liveProjectId = branch.branch_project_id;
    process.env.RUN402_PROJECT_ID = branch.branch_project_id;
    process.env.RUN402_ANON_KEY = branch.keys.anon_key;
    process.env.RUN402_SERVICE_KEY = branch.keys.service_key;
    target = "branch";
  } else if (flags.live) {
    target = "live";
  }

  let signIn = null;
  if (flags.login) {
    if (!process.env.RUN402_ANON_KEY) {
      fail({
        code: "BAD_USAGE",
        message: "Missing RUN402_ANON_KEY.",
        hint: "run402 dev --login signs in with the project's anon key. Add it to .env.local; print the project's keys with 'run402 credentials project-keys export --project <project_id> --reveal'.",
      });
    }
    try {
      const result = await devSignIn({
        auth: keyedSdk(liveProjectId).auth,
        projectId: liveProjectId,
        parentProjectId: branch ? projectId : undefined,
        apiBase: apiBase(),
        email: flags.login,
        target,
        branchProjectId: flags.branch === true ? undefined : flags.branch || undefined,
        code: flags.code,
        prompt: !flags.code && process.stdin.isTTY && process.stdout.isTTY ? askLine : undefined,
      });
      if (result.status === "code_sent") {
        console.log(JSON.stringify({
          project_id: liveProjectId,
          email: result.email,
          target,
          code_sent: true,
          signed_in: false,
          message: branch && branch.email_mode !== "off"
            ? `A sign-in code for ${result.email} was sent. This is a branch: its email is rerouted to the organization's contact address, and kept in the branch's captured mail.`
            : `A sign-in code was sent to ${result.email}.`,
          next_actions: [
            ...(branch && branch.email_mode !== "off"
              ? [{ type: "read_branch_mail", command: `run402 auth test-emails --to ${result.email} --limit 1 --project ${liveProjectId}`, why: "Prints the message the branch meant to send, the code in its body." }]
              : []),
            { type: "authenticate", command: result.command, why: "Completes the sign-in with the emailed code and starts the dev server." },
          ],
        }, null, 2));
        return;
      }
      signIn = result;
    } catch (err) {
      reportLocalOrSdkError(err);
    }
    // The dev server is handed the session file's path and this SDK's own
    // dev-session module, so the code that reads the file is the code that wrote it.
    process.env[DEV_SESSION_FILE_ENV] = signIn.path;
    process.env[DEV_SESSION_MODULE_ENV] = import.meta.resolve("#sdk/node");
  }

  let signedInAs = null;
  if (asIndex !== -1) {
    const label = all[asIndex + 1];
    if (!label || label.startsWith("--")) {
      fail({
        code: "BAD_USAGE",
        message: "--as needs a test-user label, e.g. `run402 dev --as alice`.",
      });
    }
    if (!process.env.RUN402_ANON_KEY) {
      fail({
        code: "BAD_USAGE",
        message: "Missing RUN402_ANON_KEY.",
        hint: "run402 dev --as signs db() calls in as the test user, which needs the anon key. Add it to .env.local; print the project's keys with 'run402 credentials project-keys export --project <project_id> --reveal'.",
      });
    }
    try {
      signedInAs = await mintDevTestSession({
        // With --branch the keys in the environment are the branch's, and so is the test user.
        projectId: liveProjectId,
        label,
        keys: { anon_key: process.env.RUN402_ANON_KEY, service_key: process.env.RUN402_SERVICE_KEY },
      });
    } catch (err) {
      if (err?.code === "TEST_MODE_DISABLED") {
        fail({
          code: "TEST_MODE_DISABLED",
          message: err.message,
          hint: `Allow test sessions with 'run402 auth settings --test-mode true --project ${projectId}' (prototype projects have them on unless turned off), then run 'run402 dev --as ${label}' again.`,
          details: err.body?.details,
          next_actions: err.nextActions,
        });
      }
      reportLocalOrSdkError(err);
    }
    process.env[DEV_TEST_SESSION_ENV] = JSON.stringify(signedInAs);
  }

  for (const line of devBanner({ host, port, projectId: liveProjectId, apiBase: apiBase(), envLoaded: existsSync(envFile), signedInAs, signIn, branch })) {
    console.log(line);
  }
  // A dev server Astro already runs for this project keeps the environment it
  // started with, so a new `run402 dev` would silently serve the old identity.
  const running = restartRunningDevServer(process.cwd());
  if (running) {
    console.log(`  replaced: the dev server already running for this directory (pid ${running.pid}); Astro runs one per project, and the old one would have kept serving its old identity and target`);
  }
  console.log("");

  // Spawn `npx astro dev`. We use `npx` so the local astro install resolves
  // even if it's not on PATH. The child inherits stdio so the user sees
  // Astro's normal output.
  const child = spawn("npx", ["astro", "dev", "--port", port, "--host", host], {
    stdio: "inherit",
    env: process.env,
    shell: false,
  });

  // Bubble up exit codes for clean tooling integration.
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });

  // Forward SIGINT / SIGTERM to the child so Ctrl-C cleanly stops Astro.
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      child.kill(sig);
    });
  }
}

/**
 * The lines `run402 dev` prints before starting Astro. With `--as`, the test
 * user's id rides beside its email with a role-row hint, because an app's
 * role table is keyed by user id and nothing else shows it.
 */
export function devBanner({ host, port, projectId, apiBase, envLoaded, signedInAs, signIn, branch }) {
  const lines = [
    `run402 dev — Astro on http://${host}:${port}`,
    `  project:  ${projectId}`,
    `  api_base: ${apiBase}`,
    `  env: .env.local ${envLoaded ? "loaded" : "not present (using process env)"}`,
  ];
  if (signedInAs) {
    const { id, email } = signedInAs.user;
    lines.push(
      `  signed in as: ${email} (test user, until ${signedInAs.expires_at})`,
      `  user id:  ${id}`,
      `  give it a role: run402 projects sql "INSERT INTO <role_table> (user_id, role) VALUES ('${id}', '<role>')"`,
    );
  }
  if (signIn) {
    const { id, email } = signIn.user;
    lines.push(
      `  signed in as: ${email} (real user${signIn.reused ? ", stored sign-in" : ""})`,
      `  user id:  ${id}`,
    );
  }
  if (branch) {
    lines.push(`  writes to: branch of ${branch.parent_project_id} (${branch.branch_project_id}, expires ${branch.expires_at})`);
    for (const [label, kind] of [["secrets", "secrets"], ["app repos", "app_repos"], ["mailboxes", "mailboxes"]]) {
      const missing = branch.carries?.[kind]?.missing ?? [];
      if (missing.length > 0) {
        lines.push(`  not on the branch: ${label} ${missing.join(", ")}${kind === "secrets" ? " (copy them: run402 dev --branch --copy-secrets)" : ""}`);
      }
    }
    if (signIn && branch.email_mode !== "off") {
      lines.push(
        "  branch email: rerouted to the organization's contact address, sign-in codes included",
        `  read it with: run402 auth test-emails --project ${branch.branch_project_id}`,
      );
    }
  } else if (signIn) {
    lines.push(`  writes to: LIVE ${projectId}`);
  }
  return lines;
}

/**
 * Mint a test session with the keys the dev server itself runs on, and keep
 * only what the @run402/astro dev-session middleware needs. The mint carries
 * the service key and no wallet or sign-in credential.
 */
export async function mintDevTestSession({ projectId, label, keys, sdk }) {
  const client = sdk ?? getSdk({
    credentials: {
      getAuth: async () => null,
      getProjectCredentials: async (id) => (id === projectId ? keys : null),
    },
  });
  const bundle = await client.auth.createTestSession(projectId, { label });
  const accessExpiresAt = Date.now() + bundle.expires_in * 1000;
  const sessionExpiresAt = Date.parse(bundle.session.hard_expires_at);
  return {
    project_id: projectId,
    user: {
      id: bundle.user.id,
      label: bundle.user.label,
      email: bundle.user.email,
      email_verified: bundle.user.email_verified_at !== null,
    },
    session: {
      session_id: bundle.session.session_id,
      amr: bundle.session.amr,
      auth_time: bundle.session.auth_time,
    },
    access_token: bundle.access_token,
    expires_at: new Date(Math.min(accessExpiresAt, Number.isNaN(sessionExpiresAt) ? accessExpiresAt : sessionExpiresAt)).toISOString(),
  };
}

/**
 * The Astro dev server already running for the project in `cwd`, read from
 * the lock file Astro 7.4+ writes (`.astro/dev.json`), or null. Astro starts
 * `astro dev` in the background when it detects an agent, so such a server
 * outlives the `run402 dev` that started it.
 */
export function runningAstroDevServer(cwd) {
  const lockFile = resolve(cwd, ".astro", "dev.json");
  if (!existsSync(lockFile)) return null;
  try {
    const lock = JSON.parse(readFileSync(lockFile, "utf-8"));
    if (!Number.isInteger(lock.pid) || lock.pid <= 0) return null;
    process.kill(lock.pid, 0); // throws when the process is gone
    return { pid: lock.pid, url: typeof lock.url === "string" ? lock.url : null, background: lock.background === true };
  } catch {
    return null;
  }
}

/**
 * Stop the running dev server (if any) with `astro dev stop`, so the one
 * `run402 dev` starts next carries this invocation's environment. Returns
 * the server it stopped, or null when none was running.
 */
export function restartRunningDevServer(cwd, { run = (cmd, args) => spawnSync(cmd, args, { cwd, stdio: "ignore" }) } = {}) {
  const running = runningAstroDevServer(cwd);
  if (!running) return null;
  run("npx", ["astro", "dev", "stop"]);
  if (runningAstroDevServer(cwd)) {
    fail({
      code: "DEV_SERVER_RESTART_FAILED",
      message: `An Astro dev server is already running for this project (pid ${running.pid}) and could not be stopped; it would keep serving with its old environment.`,
      hint: "Stop it with 'npx astro dev stop' (or end pid " + running.pid + "), then run 'run402 dev' again.",
    });
  }
  return running;
}

/** An SDK client that holds only the keys the dev server runs on, for the project's own auth routes. */
function keyedSdk(projectId) {
  const keys = { anon_key: process.env.RUN402_ANON_KEY, service_key: process.env.RUN402_SERVICE_KEY };
  return getSdk({
    credentials: {
      getAuth: async () => null,
      getProjectCredentials: async (id) => (id === projectId ? keys : null),
    },
  });
}

async function askLine(question) {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/**
 * The identity and target flags, checked together before anything is sent:
 * `--login` needs exactly one of `--live` / `--branch`, and never rides with `--as`.
 */
export function devFlags(all) {
  const optional = (flag, looksLikeValue) => {
    const i = all.indexOf(flag);
    if (i === -1) return null;
    const next = all[i + 1];
    return next && !next.startsWith("--") && looksLikeValue(next) ? next : true;
  };
  const login = pickFlagValue(all, "--login");
  const code = pickFlagValue(all, "--code");
  const live = all.includes("--live");
  const branch = optional("--branch", (v) => v.startsWith("prj_"));
  const logout = optional("--logout", (v) => v.includes("@"));
  const usage = (message, next) => fail({
    code: "BAD_USAGE",
    message,
    ...(next ? { next_actions: next.map((command) => ({ type: "edit_request", command, why: "A complete form of this command." })) } : {}),
  });
  if (all.includes("--login")) {
    if (!login || login.startsWith("--") || !login.includes("@")) {
      usage("--login needs the email of a project user, e.g. `run402 dev --login you@example.com --live`.");
    }
    if (all.includes("--as")) usage("--login and --as are two identities: a real user and a test user. Pass one.");
    if (live === Boolean(branch)) {
      usage(
        live
          ? "--live and --branch are two targets. Pass one."
          : "--login needs a target: --live writes to the live project, --branch to a branch of it.",
        [devLoginCommand({ email: login, target: "live" }), devLoginCommand({ email: login, target: "branch" })],
      );
    }
  } else {
    if (code) usage("--code completes a sign-in: pass it with --login <email>.");
    if (live && branch) usage("--live and --branch are two targets. Pass one.");
  }
  if (all.includes("--code") && (!code || !/^\d{6}$/.test(code))) usage("--code is the six-digit code from the email.");
  const copySecrets = all.includes("--copy-secrets");
  if (copySecrets && branch !== true) {
    usage("--copy-secrets gives the 'dev' branch the project's secrets: pass it with --branch (and no branch id).", ["run402 dev --branch --copy-secrets"]);
  }
  return { login: all.includes("--login") ? login : null, code: code ?? null, live, branch, logout, copySecrets };
}

function pickFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}
