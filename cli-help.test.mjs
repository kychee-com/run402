/**
 * cli-help.test.mjs — Regression test for --help across every CLI command.
 *
 * Contract enforced:
 *   1. Every top-level command and every subcommand must accept `--help`
 *      (and `-h`) and print a usage block that includes "Usage:".
 *   2. When `--help` (or `-h`) appears anywhere in the argv, the command
 *      must NOT perform any action — i.e. no HTTP calls, no files written
 *      to the config directory, no non-zero exit.
 *
 * Strategy: spawn the real CLI as a subprocess with
 *   RUN402_CONFIG_DIR pointed at a fresh temp dir, and
 *   RUN402_API_BASE pointed at a local mock server that records and 500s
 *   every request. After each run we assert:
 *     - exit code 0
 *     - stdout contains "Usage:"
 *     - mock server recorded zero requests
 *     - the config dir's file set is unchanged
 *
 * Matrix is declared explicitly below, mirroring cli.mjs + lib/*.mjs. When a
 * new command or subcommand lands in the CLI, add it here. The test will then
 * fail loudly if the new command doesn't honor --help, protecting the
 * contract by construction.
 *
 * Run:  node --test cli-help.test.mjs
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "cli", "cli.mjs");

// ─── Command / subcommand matrix ────────────────────────────────────────────
// Mirrors cli.mjs dispatch + each lib/<cmd>.mjs switch. Update when adding a
// command or subcommand so the contract coverage keeps up with the surface.
//
// Each entry is { shared: [...], specific: [...] }:
//  - shared:   subs that fall back to the module-level help (module HELP is fine)
//  - specific: subs that must print per-subcommand help (stdout must start with
//              `run402 <cmd> <sub>`, not `run402 <cmd> —`)
const MATRIX = {
  up: { shared: [], specific: [] },
  init: { shared: ["mpp"], specific: [] },
  pay: { shared: [], specific: [] },
  status: { shared: [], specific: [] },
  wallets: {
    shared: ["list", "current", "new", "use", "rename", "bind", "unbind", "import", "rm", "fund", "balance"],
    specific: [],
  },
  credentials: { shared: [], specific: ["project-keys"] },
  tier: { shared: [], specific: ["status", "set"] },
  projects: {
    shared: [
      "quote", "use", "info", "keys", "rest",
      "usage", "schema", "rls", "delete", "promote-user", "demote-user",
    ],
    specific: ["provision", "list", "rename", "sql", "costs", "validate-expose"],
  },
  snapshots: {
    shared: ["create", "list", "get", "restore", "delete"],
    specific: [],
  },
  branches: {
    shared: ["create", "list", "renew", "delete"],
    specific: [],
  },
  admin: {
    shared: [],
    specific: ["lease-perpetual", "archive", "reactivate"],
  },
  archives: { shared: ["create", "status", "download", "inspect", "verify", "import"], specific: [] },
  // Bare `run402 deploy` is the deploy itself; `deploy --help` is checked in
  // a dedicated suite below (the v2 manifest + route shape).
  deploy: { shared: [], specific: ["rehearse", "promote", "resume", "status", "list", "events", "verify", "resolve", "releases"] },
  ci: { shared: [], specific: ["link", "list", "revoke"] },
  transfer: {
    shared: [],
    specific: ["init", "preview", "list", "accept", "cancel"],
  },
  functions: {
    shared: [],
    specific: ["deploy", "invoke", "logs", "runs", "update", "rebuild", "list", "delete"],
  },
  secrets: { shared: [], specific: ["set", "list", "delete"] },
  jobs: { shared: [], specific: ["submit", "get", "logs", "cancel", "purge", "artifacts"] },
  assets: {
    shared: [],
    specific: ["put", "get", "ls", "rm", "sign"],
  },
  cdn: { shared: [], specific: ["wait-fresh"] },
  sites: { shared: ["status"], specific: ["deploy", "deploy-dir"] },
  subdomains: { shared: [], specific: ["add", "list", "delete"] },
  stripe: { shared: [], specific: ["account", "checkout", "portal"] },
  domains: {
    shared: [],
    specific: [
      "connect", "list", "status", "dns", "check", "apply", "repair",
      "test-receive", "wait", "activate", "disconnect",
    ],
  },
  apps: {
    shared: [],
    specific: ["browse", "fork", "publish", "update", "versions", "inspect", "delete"],
  },
  ai: { shared: [], specific: ["translate", "moderate", "usage"] },
  image: { shared: [], specific: ["generate"] },
  email: {
    shared: [],
    specific: ["info", "send", "list", "get-raw", "reply", "delete", "create", "update", "get"],
  },
  feedback: { shared: [], specific: ["send"] },
  auth: {
    shared: [],
    specific: [
      "magic-link", "verify", "create-user", "invite-user", "set-password", "settings",
      "passkey-register-options", "passkey-register-verify", "passkey-login-options",
      "passkey-login-verify", "passkeys", "delete-passkey", "providers",
      "scaffold-roles", "users",
    ],
  },
  billing: {
    shared: [],
    specific: ["checkout", "auto-recharge", "metering", "card", "history", "create-email", "link-wallet", "balance"],
  },
  contracts: {
    shared: [],
    specific: [
      "provision-signer", "set-recovery", "set-alert", "call", "read", "drain", "delete",
      "get-signer", "list-signers", "status", "transfers",
    ],
  },
  agent: { shared: [], specific: ["contact"] },
  // login / logout / whoami / approve are flag-based top-level verbs: --help
  // short-circuits before any browser, listener, or network call.
  login: { shared: [], specific: [] },
  logout: { shared: [], specific: [] },
  whoami: { shared: [], specific: [] },
  approve: { shared: [], specific: [] },
  service: { shared: [], specific: ["status", "health"] },
  cache: { shared: ["inspect", "invalidate"], specific: [] },
  // RETIRED (legible-cli-surface): one help — the migration map — and no
  // per-subcommand help, because it has no subcommands any more. Its verbs
  // live in `deliveries`, `contacts` and `subscriptions`, each covered below.
  deliveries: { shared: ["list", "get"], specific: [] },
  contacts: { shared: ["list", "add", "connect", "rm", "preferences", "test"], specific: [] },
  subscriptions: { shared: ["add", "list", "rm"], specific: [] },
  orgs: { shared: [], specific: ["create", "get", "rename", "list", "audit", "members", "invite"] },
  grants: { shared: [], specific: ["create", "list", "revoke", "revoke-key", "rotate-key"] },
  events: { shared: ["list"], specific: [] },
  live: { shared: [], specific: [] },
  push: { shared: ["status"], specific: [] },
  "app-repos": { shared: ["list", "create", "delete", "log", "cat", "ls", "clone"], specific: [] },
  rooms: { shared: [], specific: [] },
  claims: { shared: [], specific: [] },
  // Every `repos` subcommand falls back to the module-level help (no
  // per-subcommand help text — same shape the old `repos` porcelain had,
  // which is why this family was never in MATRIX before repo-surface-
  // consolidation either).
  repos: { shared: ["create", "list", "view", "rename", "delete", "capture", "policy", "mirror", "fsck", "gc", "access", "recover"], specific: [] },
  errors: { shared: ["list", "get", "resolve", "ignore", "reopen"], specific: [] },
  // doctor and logs are flag-based commands (no subcommands): --help must
  // short-circuit at the top of run() before any check runs or getSdk() call.
  doctor: { shared: [], specific: [] },
  logs: { shared: [], specific: [] },
  // `run402 dev` wraps `astro dev`; its --help must print usage and exit
  // WITHOUT spawning anything (the runner's signal/timeout assert catches a
  // hung child).
  dev: { shared: [], specific: [] },
};

// `run402 email webhooks <action>` delegates to lib/webhooks.mjs.
const EMAIL_WEBHOOKS = {
  shared: ["list", "get", "delete"],
  specific: ["update", "register"],
};

const DEPLOY_RELEASES = {
  shared: [],
  specific: ["get", "active", "diff"],
};

// `run402 stripe <group> <action>`: three nested groups in lib/stripe.mjs.
const STRIPE_GROUPS = {
  account: ["connect", "status", "onboarding-link", "disconnect"],
  checkout: ["create", "get"],
  portal: ["create"],
};

// `run402 jobs artifacts <action>` is a nested group dispatched in lib/jobs.mjs.
const JOBS_ARTIFACTS = {
  shared: [],
  specific: ["get"],
};

// `run402 credentials project-keys <action>` is a nested group dispatched in
// lib/credentials.mjs; every action falls back to the GROUP's help (the group
// --help itself is covered via MATRIX.credentials.specific).
const CREDENTIALS_PROJECT_KEYS = {
  shared: ["list", "status", "import", "export", "remove"],
  specific: [],
};

// ─── Mock API server ────────────────────────────────────────────────────────
// Records every request. Returns 500 so any accidental call is loud.
const requestLog = [];
let server;
let apiBase;

before(async () => {
  server = createServer((req, res) => {
    requestLog.push({ method: req.method, url: req.url });
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end('{"error":"mock: no request should reach here during --help"}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  apiBase = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

// ─── Subprocess runner ──────────────────────────────────────────────────────

function snapshotDir(dir) {
  const out = [];
  function walk(d, rel) {
    for (const entry of readdirSync(d)) {
      const full = join(d, entry);
      const relPath = rel ? `${rel}/${entry}` : entry;
      const st = statSync(full);
      if (st.isDirectory()) walk(full, relPath);
      else out.push(`${relPath}:${st.size}`);
    }
  }
  try { walk(dir, ""); } catch { /* dir may not exist */ }
  return out.sort().join("|");
}

async function runCli(argv) {
  const configDir = mkdtempSync(join(tmpdir(), "run402-help-"));
  const before = snapshotDir(configDir);
  const requestsBefore = requestLog.length;

  const child = spawn(process.execPath, [CLI_PATH, ...argv], {
    env: {
      ...process.env,
      RUN402_CONFIG_DIR: configDir,
      RUN402_API_BASE: apiBase,
      // Ensure the CLI doesn't read developer credentials from the real home.
      HOME: configDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += d.toString(); });
  child.stderr.on("data", (d) => { stderr += d.toString(); });

  // Safety kill — help should print and exit in well under a second.
  const killTimer = setTimeout(() => child.kill("SIGKILL"), 10_000);

  const [code, signal] = await once(child, "exit");
  clearTimeout(killTimer);

  const after = snapshotDir(configDir);
  const requestsMade = requestLog.slice(requestsBefore);
  rmSync(configDir, { recursive: true, force: true });

  return {
    argv,
    code,
    signal,
    stdout,
    stderr,
    sideEffectFiles: before !== after,
    requestsMade,
  };
}

function assertHelp(result, label, opts = {}) {
  assert.equal(result.signal, null,
    `${label}: killed by signal ${result.signal} (exceeded timeout?)\nstderr:\n${result.stderr}`);
  assert.equal(result.code, 0,
    `${label}: expected exit 0, got ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /Usage:/,
    `${label}: stdout missing "Usage:" marker\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.equal(result.requestsMade.length, 0,
    `${label}: made ${result.requestsMade.length} HTTP request(s) during --help: ${JSON.stringify(result.requestsMade)}`);
  assert.equal(result.sideEffectFiles, false,
    `${label}: wrote files to the config dir during --help (side effect)`);
  if (opts.expectHeadingStartsWith) {
    const firstLine = result.stdout.trimStart().split(/\r?\n/, 1)[0];
    assert.ok(firstLine.startsWith(opts.expectHeadingStartsWith),
      `${label}: expected first line to start with "${opts.expectHeadingStartsWith}" (per-subcommand help), got: "${firstLine}"\nstdout:\n${result.stdout}`);
  }
}

// ─── Test cases ─────────────────────────────────────────────────────────────

describe("CLI --help contract", () => {
  it("run402 --help prints usage without side effects", async () => {
    assertHelp(await runCli(["--help"]), "run402 --help");
  });

  it("run402 -h prints usage without side effects", async () => {
    assertHelp(await runCli(["-h"]), "run402 -h");
  });

  it("deploy help includes the route manifest shape", async () => {
    const result = await runCli(["deploy", "--help"]);
    assertHelp(result, "run402 deploy --help", {
      expectHeadingStartsWith: "run402 deploy —",
    });
    assert.match(result.stdout, /run402 up/, "deploy --help states how it differs from up");
    assert.match(result.stdout, /--no-rehearse/);
    assert.match(result.stdout, /--no-snapshot/);
    assert.doesNotMatch(result.stdout, /\s--rehearse\s/);
    assert.match(result.stdout, /<plan_id>/);
    assert.match(result.stdout, /<operation_id>/);
    assert.match(result.stdout, /<release_id>/);
    assert.doesNotMatch(result.stdout, /<id>/);
    assert.match(result.stdout, /site\.public_paths/);
    assert.match(result.stdout, /"public_paths"\s*:\s*\{\s*"mode"\s*:\s*"explicit"/);
    assert.match(result.stdout, /"\/events"\s*:\s*\{\s*"asset"\s*:\s*"events\.html"/);
    assert.match(result.stdout, /\/events\.html is not directly public/);
    assert.match(result.stdout, /"mode": "implicit" restores filename-derived reachability/);
    assert.match(result.stdout, /"routes"\s*:\s*\{\s*"replace"/);
    assert.match(result.stdout, /\/api\/\*/);
    assert.match(result.stdout, /\/admin\b/);
    assert.match(result.stdout, /\/admin\/\*/);
    assert.match(result.stdout, /Static route targets are for exact, method-aware route-table aliases/);
    assert.match(result.stdout, /Fetch Request -> Response/);
    assert.match(result.stdout, /req\.url is the full public URL/);
    assert.match(result.stdout, /verified custom domains/);
    assert.match(result.stdout, /\/functions\/v1\/:name remains API-key protected/);
    assert.match(result.stdout, /ROUTED_RESPONSE_TOO_LARGE/);
    assert.match(result.stdout, /--final-only/);
    assert.match(result.stdout, /--allow-warning <code>/);
    assert.match(result.stdout, /--stdin/);
    assert.doesNotMatch(result.stdout, /"routes"\s*:\s*\{\s*"\/api\/\*"/);
    assert.doesNotMatch(result.stdout, /routedHttp\.json\(\{ ok: true, path: event\.path \}\)/);
  });

  it("deploy promote help closes the promote-to-verify loop", async () => {
    const result = await runCli(["deploy", "promote", "--help"]);
    assertHelp(result, "run402 deploy promote --help", {
      expectHeadingStartsWith: "run402 deploy promote",
    });
    assert.match(result.stdout, /origin pointer before returning/);
    assert.match(result.stdout, /public mutable URLs\s+may still be converging/i);
    assert.match(result.stdout, /run402 deploy verify --operation op_\.\.\. --wait/);
    assert.match(result.stdout, /edge\.state/);
    assert.match(result.stdout, /edge\.verify_url/);
  });

  it("up help includes action-runner control flags", async () => {
    const result = await runCli(["up", "--help"]);
    assertHelp(result, "run402 up --help");
    assert.match(result.stdout, /--name <name>/);
    assert.match(result.stdout, /--project <project_id>/);
    assert.match(result.stdout, /--tier <tier>/);
    assert.match(result.stdout, /--check/);
    assert.match(result.stdout, /--print-spec/);
    assert.match(result.stdout, /--plan/);
    assert.match(result.stdout, /--require-plan <plan_id>/);
    assert.doesNotMatch(result.stdout, /--dry-run/);
    assert.match(result.stdout, /-y, --yes/);
    assert.match(result.stdout, /--allow-warning <code>/);
    assert.match(result.stdout, /--allow-warnings/);
    assert.match(result.stdout, /Project resolution:/);
  });

  it("secrets set help includes stdin-safe input", async () => {
    const result = await runCli(["secrets", "set", "--help"]);
    assertHelp(result, "run402 secrets set --help", {
      expectHeadingStartsWith: "run402 secrets set",
    });
    assert.match(result.stdout, /--stdin/);
    assert.match(result.stdout, /--file -/);
    assert.match(result.stdout, /\/dev\/stdin/);
    assert.match(result.stdout, /shell history/);
  });

  it("tier status help mentions function authoring caps", async () => {
    const result = await runCli(["tier", "status", "--help"]);
    assertHelp(result, "run402 tier status --help", {
      expectHeadingStartsWith: "run402 tier status",
    });
    assert.match(result.stdout, /max timeout/);
    assert.match(result.stdout, /max memory/);
    assert.match(result.stdout, /max scheduled functions/);
    assert.match(result.stdout, /minimum cron interval/);
    assert.match(result.stdout, /scheduled-function usage/);
  });

  it("functions invoke help uses the shell-independent body-file path", async () => {
    const result = await runCli(["functions", "invoke", "--help"]);
    assertHelp(result, "run402 functions invoke --help", {
      expectHeadingStartsWith: "run402 functions invoke",
    });
    assert.match(result.stdout, /invoke <name>/);
    assert.match(result.stdout, /--project <project_id>/);
    assert.match(result.stdout, /--body-file <path>/);
    assert.match(result.stdout, /Windows cmd\.exe/);
  });

  for (const [cmd, { shared, specific }] of Object.entries(MATRIX)) {
    describe(`run402 ${cmd}`, () => {
      it(`${cmd} --help prints usage without side effects`, async () => {
        assertHelp(await runCli([cmd, "--help"]), `run402 ${cmd} --help`);
      });

      if (shared.length + specific.length > 0) {
        it(`${cmd} -h (short flag) prints usage without side effects`, async () => {
          assertHelp(await runCli([cmd, "-h"]), `run402 ${cmd} -h`);
        });
      }

      for (const sub of shared) {
        it(`${cmd} ${sub} --help prints usage (module-level help)`, async () => {
          assertHelp(await runCli([cmd, sub, "--help"]),
            `run402 ${cmd} ${sub} --help`);
        });
      }

      for (const sub of specific) {
        it(`${cmd} ${sub} --help prints PER-SUBCOMMAND help`, async () => {
          assertHelp(await runCli([cmd, sub, "--help"]),
            `run402 ${cmd} ${sub} --help`,
            { expectHeadingStartsWith: `run402 ${cmd} ${sub}` });
        });
      }
    });
  }

  describe("run402 email webhooks (nested)", () => {
    it("email webhooks --help prints usage without side effects", async () => {
      assertHelp(await runCli(["email", "webhooks", "--help"]),
        "run402 email webhooks --help");
    });
    for (const action of EMAIL_WEBHOOKS.shared) {
      it(`email webhooks ${action} --help prints usage (module-level help)`, async () => {
        assertHelp(await runCli(["email", "webhooks", action, "--help"]),
          `run402 email webhooks ${action} --help`);
      });
    }
    for (const action of EMAIL_WEBHOOKS.specific) {
      it(`email webhooks ${action} --help prints PER-SUBCOMMAND help`, async () => {
        assertHelp(await runCli(["email", "webhooks", action, "--help"]),
          `run402 email webhooks ${action} --help`,
          { expectHeadingStartsWith: `run402 email webhooks ${action}` });
      });
    }
  });

  describe("run402 stripe <group> (nested)", () => {
    for (const [group, actions] of Object.entries(STRIPE_GROUPS)) {
      it(`stripe ${group} --help prints usage without side effects`, async () => {
        assertHelp(await runCli(["stripe", group, "--help"]),
          `run402 stripe ${group} --help`,
          { expectHeadingStartsWith: `run402 stripe ${group}` });
      });
      for (const action of actions) {
        it(`stripe ${group} ${action} --help prints PER-SUBCOMMAND help`, async () => {
          assertHelp(await runCli(["stripe", group, action, "--help"]),
            `run402 stripe ${group} ${action} --help`,
            { expectHeadingStartsWith: `run402 stripe ${group} ${action}` });
        });
      }
    }
  });

  describe("run402 deploy releases (nested)", () => {
    it("deploy releases --help prints usage without side effects", async () => {
      assertHelp(await runCli(["deploy", "releases", "--help"]),
        "run402 deploy releases --help",
        { expectHeadingStartsWith: "run402 deploy releases" });
    });
    for (const action of DEPLOY_RELEASES.specific) {
      it(`deploy releases ${action} --help prints PER-SUBCOMMAND help`, async () => {
        assertHelp(await runCli(["deploy", "releases", action, "--help"]),
          `run402 deploy releases ${action} --help`,
          { expectHeadingStartsWith: `run402 deploy releases ${action}` });
      });
    }
  });

  describe("run402 jobs artifacts (nested)", () => {
    it("jobs artifacts --help prints usage without side effects", async () => {
      assertHelp(await runCli(["jobs", "artifacts", "--help"]),
        "run402 jobs artifacts --help",
        { expectHeadingStartsWith: "run402 jobs artifacts" });
    });
    for (const action of JOBS_ARTIFACTS.specific) {
      it(`jobs artifacts ${action} --help prints PER-SUBCOMMAND help`, async () => {
        assertHelp(await runCli(["jobs", "artifacts", action, "--help"]),
          `run402 jobs artifacts ${action} --help`,
          { expectHeadingStartsWith: `run402 jobs artifacts ${action}` });
      });
    }

    // `--output` is required, so help that omits it teaches a command that
    // fails; the canonical form everywhere is `--file <name> --output <path>`.
    const CANONICAL = "<job_id> --file <name> --output <path>";
    for (const argv of [["jobs", "--help"], ["jobs", "artifacts", "--help"], ["jobs", "artifacts", "get", "--help"]]) {
      it(`${argv.join(" ")} teaches a runnable artifacts get`, async () => {
        const { stdout } = await runCli(argv);
        assert.match(stdout, /artifacts get\s+<job_id> --file <name> --output <path>/,
          `expected '${CANONICAL}' in:\n${stdout}`);
        const examples = stdout.split("\n").filter((l) => /run402 jobs artifacts get job_/.test(l));
        for (const line of examples) {
          assert.match(line, /--file \S+ --output \S+/, `example is not the canonical form: ${line}`);
        }
      });
    }

    it("the missing --output hint names the canonical form", async () => {
      const result = await runCli(["jobs", "artifacts", "get", "job_abc123", "--file", "result.json"]);
      assert.notEqual(result.code, 0);
      assert.ok(result.stderr.includes(`run402 jobs artifacts get ${CANONICAL}`), result.stderr);
      assert.equal(result.requestsMade.length, 0);
    });
  });



  describe("run402 credentials project-keys (nested)", () => {
    for (const action of CREDENTIALS_PROJECT_KEYS.shared) {
      it(`credentials project-keys ${action} --help prints usage (group-level help)`, async () => {
        assertHelp(await runCli(["credentials", "project-keys", action, "--help"]),
          `run402 credentials project-keys ${action} --help`,
          { expectHeadingStartsWith: "run402 credentials project-keys" });
      });
    }
  });

  // GH-198 — `run402 deploy --help` was showing the v1 bundle manifest format
  // (top-level `migrations` string, `secrets` array, `functions` array, `files`
  // array) which the v2 gateway rejects. The example must match the v2
  // ReleaseSpec shape documented in cli/llms-cli.txt: object trees rooted at
  // `database`, `site`, `functions.replace`, `secrets.require`, `subdomains`.
  describe("run402 deploy --help shows v2 manifest format (GH-198)", () => {
    it("deploy --help example uses v2 keys (database/site/replace), not v1 arrays", async () => {
      const result = await runCli(["deploy", "--help"]);
      assertHelp(result, "run402 deploy --help");

      const out = result.stdout;

      // v2 keys must be present in the example block.
      assert.match(out, /"database":/,
        `deploy --help: example must contain a top-level "database": key (v2 ReleaseSpec)\nstdout:\n${out}`);
      assert.match(out, /"site":/,
        `deploy --help: example must contain a top-level "site": key (v2 ReleaseSpec)\nstdout:\n${out}`);
      assert.match(out, /"replace":/,
        `deploy --help: example must contain a "replace": key (v2 site/functions shape)\nstdout:\n${out}`);
      assert.match(out, /"require":/,
        `deploy --help: example must contain a "require": key (value-free secrets shape)\nstdout:\n${out}`);
      assert.match(out, /"set":/,
        `deploy --help: example must contain a "set": key (v2 subdomains shape)\nstdout:\n${out}`);
      assert.match(out, /"subdomains":/,
        `deploy --help: example must contain a "subdomains": key (v2 ReleaseSpec)\nstdout:\n${out}`);

      // v1 shapes that are NOT accepted by the v2 gateway must be gone.
      // - top-level `"migrations":` as a string (v1) — v2 nests under database.migrations as an array of {id, sql}
      assert.doesNotMatch(out, /^\s*"migrations":\s*"/m,
        `deploy --help: example must not have v1 top-level "migrations": "<string>" (use database.migrations: [{id, sql}])\nstdout:\n${out}`);
      // - top-level `"files":` as an array (v1) — v2 uses site.replace as an object map
      assert.doesNotMatch(out, /^\s*"files":\s*\[/m,
        `deploy --help: example must not have v1 top-level "files": [...] array (use site.replace: { "<path>": {...} })\nstdout:\n${out}`);
      // - top-level `"secrets":` as an array (v1) — v2 uses secrets.require/delete as value-free declarations
      assert.doesNotMatch(out, /^\s*"secrets":\s*\[/m,
        `deploy --help: example must not have v1 top-level "secrets": [...] array (use secrets.require: ["<KEY>"])\nstdout:\n${out}`);
      assert.doesNotMatch(out, /"secrets"\s*:\s*\{\s*"set"\s*:/,
        `deploy --help: example must not put secret values in secrets.set (use secrets.require)\nstdout:\n${out}`);
      // - top-level `"functions":` as an array (v1) — v2 uses functions.replace as an object map
      assert.doesNotMatch(out, /^\s*"functions":\s*\[/m,
        `deploy --help: example must not have v1 top-level "functions": [...] array (use functions.replace: { "<name>": {...} })\nstdout:\n${out}`);
      // - top-level `"subdomain":` (singular, v1) — v2 uses `subdomains.set: ["..."]`
      assert.doesNotMatch(out, /^\s*"subdomain":/m,
        `deploy --help: example must not have v1 top-level "subdomain" (singular); use "subdomains": { "set": [...] }\nstdout:\n${out}`);
    });
  });

  // Regression test for GH-188: confirm the previously-broken subcommands now
  // print their own per-subcommand help instead of falling back to the parent
  // namespace's help page. The MATRIX above also covers these (each one moved
  // from `shared` to `specific`), but this explicit suite spot-checks a
  // representative sample across namespaces and asserts both that the
  // subcommand-specific title is present AND that the parent's general
  // "Manage ..." headline is NOT.
  describe("GH-188 regression — SUB_HELP entries for previously-broken subs", () => {
    const cases = [
      // [command sequence, parent-help heading that should NOT appear]
      [["secrets", "list"],            "run402 secrets — Manage project secrets"],
      [["functions", "list"],          "run402 functions — Manage serverless functions"],
      [["domains", "list"],            "run402 domains — Manage ProjectDomain lifecycle"],
      [["ai", "moderate"],             "run402 ai — AI translation and moderation tools"],
      [["tier", "status"],             "run402 tier — Manage your Run402 tier and its lease"],
      [["service", "status"],          "run402 service — Run402 service health and availability"],
      [["domains", "connect"],         "run402 domains — Manage ProjectDomain lifecycle"],
      [["contracts", "get-signer"],    "run402 contracts — KMS-backed Ethereum signers"],
    ];
    for (const [argv, parentHeading] of cases) {
      it(`run402 ${argv.join(" ")} --help shows per-subcommand title`, async () => {
        const result = await runCli([...argv, "--help"]);
        const expectedHeading = `run402 ${argv.join(" ")}`;
        assertHelp(result, `run402 ${argv.join(" ")} --help`, {
          expectHeadingStartsWith: expectedHeading,
        });
        // Belt-and-suspenders: parent-only headline must NOT be the first line.
        const firstLine = result.stdout.trimStart().split(/\r?\n/, 1)[0];
        assert.ok(!firstLine.startsWith(parentHeading.split(" — ")[0] + " —"),
          `run402 ${argv.join(" ")} --help fell through to parent help: first line was "${firstLine}"`);
      });
    }
  });

  describe("email reply help", () => {
    it("lists every option the command takes", async () => {
      const { stdout } = await runCli(["email", "reply", "--help"]);
      const options = stdout.slice(stdout.indexOf("\nOptions:"));
      for (const flag of ["--html", "--text", "--subject", "--from-name", "--from <", "--footer-policy", "--mailbox", "--project"]) {
        assert.ok(options.includes(`\n  ${flag}`), `no ${flag} under Options:\n${stdout}`);
      }
    });
    it("names --footer-policy for send and reply in the overview", async () => {
      const { stdout } = await runCli(["email", "--help"]);
      assert.match(stdout, /Both modes support:[^\n]*(\n[^\n]*)?--footer-policy/);
      assert.match(stdout, /\n  reply  <message_id>[^\n]*(\n[^\n]*){0,2}--footer-policy/);
    });
  });

  describe("mailbox-scoped email help", () => {
    const cases = [
      ["email", "get"],
      ["email", "webhooks", "update"],
      ["email", "webhooks", "register"],
    ];

    for (const argv of cases) {
      it(`run402 ${argv.join(" ")} --help documents --mailbox`, async () => {
        const result = await runCli([...argv, "--help"]);
        assertHelp(result, `run402 ${argv.join(" ")} --help`);
        assert.match(result.stdout, /--mailbox <slug\|id>/,
          `run402 ${argv.join(" ")} --help must document mailbox selection\nstdout:\n${result.stdout}`);
      });
    }
  });
});
