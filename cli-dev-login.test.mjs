/**
 * cli-dev-login.test.mjs — `run402 dev --login <email>` at the CLI's edge:
 * the flags it accepts, what it refuses before anything is sent, and the
 * banner. The sign-in, its stored session and the dev branch are the SDK's
 * (`sdk/src/node/dev-session.ts`, tested there); `cli/lib/dev.mjs` only
 * parses, calls and prints.
 *
 * Run:  node --test cli-dev-login.test.mjs
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempDir = mkdtempSync(join(tmpdir(), "run402-dev-login-"));
process.env.RUN402_CONFIG_DIR = tempDir;
process.env.RUN402_API_BASE = "https://api.example.test";

const { devBanner, devFlags } = await import("./cli/lib/dev.mjs");

const PROJECT = "prj_family";
after(() => rmSync(tempDir, { recursive: true, force: true }));

describe("cli/lib/dev.mjs is a shim over the SDK's dev-session module", () => {
  const source = readFileSync(join(import.meta.dirname, "cli/lib/dev.mjs"), "utf-8");

  it("imports the sign-in, sign-out and branch choice from the SDK and keeps no session file logic", () => {
    assert.match(source, /import \{[^}]*devSignIn,[^}]*devSignOut,[^}]*ensureDevBranch,[^}]*\} from "#sdk\/node";/s);
    for (const own of [/writeFileSync/, /dev-sessions/, /refresh_token/, /branches\.(list|create|renew)\(/]) {
      assert.doesNotMatch(source, own, String(own));
    }
  });

  it("reads a named branch's keys through the SDK's local project-key cache", async () => {
    assert.match(source, /keysFor: \(id\) => sdk\.credentials\.projectKeys\.keys\(id\),/);
    assert.doesNotMatch(source, /credentials\?\.getProjectCredentials/);
    const { getSdk } = await import("./cli/lib/sdk.mjs");
    assert.equal(typeof getSdk().credentials.projectKeys.keys, "function");
  });

  it("hands the dev server the session file's path and the SDK module that wrote it, never a token", () => {
    assert.match(source, /process\.env\[DEV_SESSION_FILE_ENV\] = signIn\.path;/);
    assert.match(source, /process\.env\[DEV_SESSION_MODULE_ENV\] = import\.meta\.resolve\("#sdk\/node"\);/);
    assert.match(source, /delete process\.env\[DEV_SESSION_FILE_ENV\];\n\s*delete process\.env\[DEV_SESSION_MODULE_ENV\];/);
  });
});

describe("devFlags", () => {
  it("reads each form", () => {
    assert.deepEqual(devFlags(["--login", "a@b.c", "--live"]), { login: "a@b.c", code: null, live: true, branch: null, logout: null, copySecrets: false });
    assert.deepEqual(devFlags(["--login", "a@b.c", "--branch", "prj_x", "--code", "042731"]), { login: "a@b.c", code: "042731", live: false, branch: "prj_x", logout: null, copySecrets: false });
    assert.equal(devFlags(["--branch", "--as", "alice"]).branch, true);
    assert.equal(devFlags(["--logout"]).logout, true);
    assert.equal(devFlags(["--logout", "a@b.c"]).logout, "a@b.c");
    assert.equal(devFlags(["--branch", "--copy-secrets"]).copySecrets, true);
  });
});

describe("the banner", () => {
  const user = { id: "u-1", email: "tal@example.com" };
  const common = { host: "localhost", port: "4321", apiBase: "https://api.example.test", envLoaded: true };

  it("names the real user and LIVE", () => {
    const lines = devBanner({ ...common, projectId: PROJECT, signIn: { user, reused: false } });
    assert.ok(lines.includes("  signed in as: tal@example.com (real user)"));
    assert.ok(lines.includes("  user id:  u-1"));
    assert.ok(lines.includes(`  writes to: LIVE ${PROJECT}`));
  });

  it("names the branch, its parent and expiry, and where a branch sends the code", () => {
    const branch = { parent_project_id: "prj_parent", branch_project_id: "prj_branch1", expires_at: "2026-12-05T10:00:00.000Z", email_mode: "sandbox" };
    const lines = devBanner({ ...common, projectId: "prj_branch1", signIn: { user, reused: true }, branch });
    assert.ok(lines.includes("  signed in as: tal@example.com (real user, stored sign-in)"));
    assert.ok(lines.includes("  writes to: branch of prj_parent (prj_branch1, expires 2026-12-05T10:00:00.000Z)"));
    assert.ok(lines.some((l) => /organization's contact address/.test(l)));
    assert.ok(lines.includes("  read it with: run402 auth test-emails --project prj_branch1"));
    assert.ok(!lines.some((l) => /LIVE/.test(l)));
    assert.ok(!lines.some((l) => /not on the branch/.test(l)), "a gateway that says nothing about what the branch carries prints nothing");
  });

  it("names what the branch does not carry of its parent, and nothing it does", () => {
    const branch = {
      parent_project_id: "prj_parent",
      branch_project_id: "prj_branch1",
      expires_at: "2026-12-05T10:00:00.000Z",
      email_mode: "sandbox",
      carries: {
        secrets: { present: ["A"], missing: ["ANTHROPIC_KEY", "STRIPE_KEY"] },
        app_repos: { present: [], missing: ["family"] },
        mailboxes: { present: ["letters"], missing: [] },
        users: 4,
        scheduled_functions: "paused",
      },
    };
    const lines = devBanner({ ...common, projectId: "prj_branch1", branch });
    assert.ok(lines.includes("  not on the branch: secrets ANTHROPIC_KEY, STRIPE_KEY (copy them: run402 dev --branch --copy-secrets)"));
    assert.ok(lines.includes("  not on the branch: app repos family"));
    assert.ok(!lines.some((l) => /mailboxes/.test(l)));
  });

  it("a branch without a sign-in still says where local code writes", () => {
    const branch = { parent_project_id: "prj_parent", branch_project_id: "prj_branch1", expires_at: "2026-12-05T10:00:00.000Z", email_mode: "sandbox" };
    const lines = devBanner({ ...common, projectId: "prj_branch1", branch });
    assert.ok(lines.some((l) => l.startsWith("  writes to: branch of prj_parent")));
    assert.ok(!lines.some((l) => /branch email/.test(l)));
  });
});

describe("run402 dev flag checks, before anything is sent", () => {
  const cli = (args) => {
    const cwd = mkdtempSync(join(tmpdir(), "run402-dev-flags-"));
    const out = spawnSync(process.execPath, [join(import.meta.dirname, "cli/cli.mjs"), "dev", ...args], {
      cwd,
      encoding: "utf-8",
      env: {
        ...process.env,
        RUN402_CONFIG_DIR: tempDir,
        RUN402_API_BASE: "http://127.0.0.1:9",
        RUN402_PROJECT_ID: PROJECT,
        RUN402_SERVICE_KEY: "svc",
        RUN402_ANON_KEY: "anon",
      },
    });
    rmSync(cwd, { recursive: true, force: true });
    let err = null;
    try { err = JSON.parse(out.stderr); } catch { /* not JSON */ }
    return { status: out.status, err, stdout: out.stdout };
  };

  it("--login without a target is BAD_USAGE naming both forms", () => {
    const { status, err } = cli(["--login", "tal@example.com"]);
    assert.notEqual(status, 0);
    assert.equal(err.code, "BAD_USAGE");
    assert.deepEqual(err.next_actions.map((a) => a.command), [
      "run402 dev --login tal@example.com --live",
      "run402 dev --login tal@example.com --branch",
    ]);
  });

  it("--live with --branch, --login with --as, and a bare --code are refused", () => {
    assert.match(cli(["--login", "tal@example.com", "--live", "--branch"]).err.message, /two targets/);
    assert.match(cli(["--login", "tal@example.com", "--live", "--as", "alice"]).err.message, /two identities/);
    assert.match(cli(["--code", "042731"]).err.message, /--login/);
    assert.match(cli(["--login", "tal@example.com", "--live", "--code", "12"]).err.message, /six-digit/);
    assert.match(cli(["--login", "--live"]).err.message, /email of a project user/);
  });

  it("--code with no code waiting is the SDK's DEV_LOGIN_NO_PENDING_CODE, with the command that sends one", () => {
    const { status, err } = cli(["--login", "tal@example.com", "--live", "--code", "042731"]);
    assert.notEqual(status, 0);
    assert.equal(err.code, "DEV_LOGIN_NO_PENDING_CODE");
    assert.equal(err.next_actions[0].command, "run402 dev --login tal@example.com --live");
  });

  it("--logout with nothing stored answers an empty list and no top-level status", () => {
    const { status, stdout } = cli(["--logout"]);
    assert.equal(status, 0);
    assert.deepEqual(JSON.parse(stdout), { project_id: PROJECT, signed_out: [] });
  });
});
