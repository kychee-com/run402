/**
 * cli-dev-login.test.mjs — `run402 dev --login <email>` signs in as a real
 * project user through the emailed code, keeps the session under the config
 * directory, reuses and refreshes it, and never touches the service key;
 * `--branch` finds, renews or creates the one `dev` branch.
 *
 * Run:  node --test cli-dev-login.test.mjs
 */

import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempDir = mkdtempSync(join(tmpdir(), "run402-dev-login-"));
process.env.RUN402_CONFIG_DIR = tempDir;
process.env.RUN402_API_BASE = "https://api.example.test";

const { devSignIn, devSignOut, devSessionPath, devSessionsDir, resolveDevBranch, loginCommand, DevSignInError } =
  await import("./cli/lib/dev-sign-in.mjs");
const { devBanner } = await import("./cli/lib/dev.mjs");

const PROJECT = "prj_family";
const EMAIL = "Tal@Example.com";
const NOW = Date.parse("2026-11-30T10:00:00.000Z");
const CHALLENGE = "123e4567-e89b-42d3-a456-426614174000";
const tokens = (n) => ({
  access_token: `access-${n}`,
  refresh_token: `refresh-${n}`,
  token_type: "bearer",
  expires_in: 3600,
  user: { id: "u-1", email: "tal@example.com", email_verified_at: "2026-01-01T00:00:00.000Z" },
});

function fakeSdk(over = {}) {
  const calls = [];
  const sdk = {
    calls,
    auth: {
      requestMagicLink: async (projectId, opts) => (calls.push(["requestMagicLink", projectId, opts]), { message: "sent", challengeId: CHALLENGE }),
      verifyEmailCode: async (projectId, opts) => (calls.push(["verifyEmailCode", projectId, opts]), tokens(1)),
      refreshSession: async (projectId, token) => (calls.push(["refreshSession", projectId, token]), tokens(2)),
      endSession: async (projectId, token) => void calls.push(["endSession", projectId, token]),
      ...over,
    },
  };
  return sdk;
}

const base = { projectId: PROJECT, apiBase: "https://api.example.test", email: EMAIL, target: "live", now: NOW };

beforeEach(() => rmSync(join(tempDir, "dev-sessions"), { recursive: true, force: true }));
after(() => rmSync(tempDir, { recursive: true, force: true }));

describe("devSignIn with a terminal", () => {
  it("sends a code, asks for it, and stores the session owner-only outside the project", async () => {
    const sdk = fakeSdk();
    const asked = [];
    const result = await devSignIn({ ...base, sdk, prompt: async (q) => (asked.push(q), " 042731 ") });
    assert.equal(result.status, "signed_in");
    assert.equal(result.reused, false);
    assert.deepEqual(sdk.calls, [
      ["requestMagicLink", PROJECT, { email: EMAIL, delivery: "code" }],
      ["verifyEmailCode", PROJECT, { challengeId: CHALLENGE, code: "042731" }],
    ]);
    assert.match(asked[0], /Tal@Example\.com/);
    assert.equal(result.path, devSessionPath(PROJECT, "tal@example.com"), "one file per address, whatever its case");
    assert.ok(result.path.startsWith(tempDir));
    assert.equal(statSync(result.path).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(result.path, "utf-8")), {
      version: 1,
      project_id: PROJECT,
      api_base: "https://api.example.test",
      target: "live",
      user: { id: "u-1", email: "tal@example.com", email_verified: true },
      access_token: "access-1",
      refresh_token: "refresh-1",
      access_expires_at: "2026-11-30T11:00:00.000Z",
      signed_in_at: "2026-11-30T10:00:00.000Z",
    });
    assert.deepEqual(readdirSync(devSessionsDir(PROJECT)).filter((n) => n.includes("pending")), []);
  });
});

describe("devSignIn with no terminal", () => {
  it("sends the code and names the continuation; --code completes it without a second send", async () => {
    const sdk = fakeSdk();
    const first = await devSignIn({ ...base, sdk });
    assert.deepEqual(first, {
      status: "code_sent",
      email: EMAIL,
      challenge_id: CHALLENGE,
      command: "run402 dev --login Tal@Example.com --live --code <code>",
    });
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);

    const second = await devSignIn({ ...base, sdk, code: "042731" });
    assert.equal(second.status, "signed_in");
    assert.deepEqual(sdk.calls.map((c) => c[0]), ["requestMagicLink", "verifyEmailCode"]);
    assert.deepEqual(sdk.calls[1][2], { challengeId: CHALLENGE, code: "042731" });
  });

  it("refuses --code when no code was sent, naming the command that sends one", async () => {
    const sdk = fakeSdk();
    await assert.rejects(devSignIn({ ...base, sdk, code: "042731" }), (err) => {
      assert.ok(err instanceof DevSignInError);
      assert.equal(err.fields.code, "DEV_LOGIN_NO_PENDING_CODE");
      assert.equal(err.fields.next_actions[0].command, "run402 dev --login Tal@Example.com --live");
      return true;
    });
    assert.deepEqual(sdk.calls, []);
  });

  it("a wrong code stores nothing and keeps the pending challenge for another try", async () => {
    const refused = Object.assign(new Error("Invalid code"), { status: 401 });
    const sdk = fakeSdk({ verifyEmailCode: async () => { throw refused; } });
    await devSignIn({ ...base, sdk });
    await assert.rejects(devSignIn({ ...base, sdk, code: "000000" }), /Invalid code/);
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);
    assert.equal(readdirSync(devSessionsDir(PROJECT)).filter((n) => n.includes("pending")).length, 1);
  });
});

describe("a stored sign-in", () => {
  it("is reused with no ceremony while fresh, and takes this run's target", async () => {
    await devSignIn({ ...base, sdk: fakeSdk(), prompt: async () => "042731" });
    const sdk = fakeSdk();
    const again = await devSignIn({ ...base, sdk, now: NOW + 60_000 });
    assert.equal(again.status, "signed_in");
    assert.equal(again.reused, true);
    assert.deepEqual(sdk.calls, []);
  });

  it("is refreshed once its access token is nearly over, and the rotated token is stored", async () => {
    await devSignIn({ ...base, sdk: fakeSdk(), prompt: async () => "042731" });
    const sdk = fakeSdk();
    const later = NOW + 24 * 3_600_000;
    const again = await devSignIn({ ...base, sdk, now: later });
    assert.deepEqual(sdk.calls, [["refreshSession", PROJECT, "refresh-1"]]);
    assert.equal(again.reused, true);
    assert.equal(again.session.refresh_token, "refresh-2");
    assert.equal(again.session.signed_in_at, "2026-11-30T10:00:00.000Z");
    assert.equal(JSON.parse(readFileSync(again.path, "utf-8")).access_expires_at, new Date(later + 3_600_000).toISOString());
  });

  it("that the gateway refuses is replaced by a new ceremony", async () => {
    await devSignIn({ ...base, sdk: fakeSdk(), prompt: async () => "042731" });
    const sdk = fakeSdk({ refreshSession: async () => { throw Object.assign(new Error("Refresh token expired"), { status: 401 }); } });
    const result = await devSignIn({ ...base, sdk, now: NOW + 40 * 24 * 3_600_000 });
    assert.equal(result.status, "code_sent");
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);
  });

  it("a gateway outage during refresh is an error, never a silent new sign-in", async () => {
    await devSignIn({ ...base, sdk: fakeSdk(), prompt: async () => "042731" });
    const sdk = fakeSdk({ refreshSession: async () => { throw Object.assign(new Error("bad gateway"), { status: 502 }); } });
    await assert.rejects(devSignIn({ ...base, sdk, now: NOW + 24 * 3_600_000 }), /bad gateway/);
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), true);
  });

  it("--logout ends it at the gateway and deletes the file", async () => {
    await devSignIn({ ...base, sdk: fakeSdk(), prompt: async () => "042731" });
    const sdk = fakeSdk();
    assert.deepEqual(await devSignOut({ sdkFor: () => sdk, projectId: PROJECT, email: EMAIL }), [{ project_id: PROJECT, email: "tal@example.com", target: "live", revoked: true }]);
    assert.deepEqual(sdk.calls, [["endSession", PROJECT, "refresh-1"]]);
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);
    assert.deepEqual(await devSignOut({ sdkFor: () => sdk, projectId: PROJECT }), []);
  });

  it("--logout with no address ends every stored sign-in of the project, even when the gateway is unreachable", async () => {
    await devSignIn({ ...base, sdk: fakeSdk(), prompt: async () => "042731" });
    const sdk = fakeSdk({ endSession: async () => { throw new Error("offline"); } });
    assert.deepEqual(await devSignOut({ sdkFor: () => sdk, projectId: PROJECT }), [{ project_id: PROJECT, email: "tal@example.com", target: "live", revoked: false }]);
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);
  });

  it("--logout on the project also ends the sign-ins of its branches, each with its own keys, and no other project's", async () => {
    await devSignIn({ ...base, sdk: fakeSdk(), prompt: async () => "042731" });
    await devSignIn({ ...base, projectId: "prj_branch1", parentProjectId: PROJECT, target: "branch", sdk: fakeSdk(), prompt: async () => "042731" });
    await devSignIn({ ...base, projectId: "prj_other", sdk: fakeSdk(), prompt: async () => "042731" });
    const asked = [];
    const sdk = fakeSdk();
    const ended = await devSignOut({ sdkFor: (id) => (asked.push(id), sdk), projectId: PROJECT });
    assert.deepEqual(ended.map((e) => [e.project_id, e.target]).sort(), [["prj_branch1", "branch"], [PROJECT, "live"]].sort());
    assert.deepEqual(asked.sort(), ["prj_branch1", PROJECT].sort());
    assert.equal(existsSync(devSessionPath("prj_other", EMAIL)), true);
    assert.equal(JSON.parse(readFileSync(devSessionPath("prj_other", EMAIL), "utf-8")).parent_project_id, undefined);
  });
});

describe("resolveDevBranch", () => {
  const PARENT = "prj_parent";
  const branchRow = (over = {}) => ({
    branch_project_id: "prj_branch1",
    parent_project_id: PARENT,
    name: "dev",
    status: "active",
    email_mode: "sandbox",
    expires_at: new Date(NOW + 5 * 24 * 3_600_000).toISOString(),
    ...over,
  });
  function branchSdk({ branches = [], keys = { anon_key: "anon-b", service_key: "svc-b" } } = {}) {
    const calls = [];
    return {
      calls,
      credentials: { getProjectCredentials: async (id) => (calls.push(["keys", id]), keys) },
      branches: {
        list: async (id) => (calls.push(["list", id]), { branches }),
        create: async (id, opts) => (calls.push(["create", id, opts]), { ...branchRow({ branch_project_id: "prj_new" }), anon_key: "anon-new", service_key: "svc-new" }),
        renew: async (id, b) => (calls.push(["renew", id, b]), branchRow({ expires_at: new Date(NOW + 7 * 24 * 3_600_000).toISOString() })),
      },
    };
  }

  it("creates the dev branch from a fresh capture when there is none, with the keys the gateway answered", async () => {
    const sdk = branchSdk({ branches: [branchRow({ name: "other", branch_project_id: "prj_other" })] });
    const branch = await resolveDevBranch({ sdk, parentProjectId: PARENT, now: NOW });
    assert.deepEqual(sdk.calls, [["list", PARENT], ["create", PARENT, { name: "dev" }]]);
    assert.equal(branch.created, true);
    assert.equal(branch.branch_project_id, "prj_new");
    assert.deepEqual(branch.keys, { anon_key: "anon-new", service_key: "svc-new" });
  });

  it("reuses the dev branch and creates none", async () => {
    const sdk = branchSdk({ branches: [branchRow()] });
    const branch = await resolveDevBranch({ sdk, parentProjectId: PARENT, now: NOW });
    assert.deepEqual(sdk.calls, [["list", PARENT], ["keys", "prj_branch1"]]);
    assert.equal(branch.created, false);
    assert.deepEqual(branch.keys, { anon_key: "anon-b", service_key: "svc-b" });
  });

  it("renews a dev branch that expires within a day", async () => {
    const sdk = branchSdk({ branches: [branchRow({ expires_at: new Date(NOW + 3_600_000).toISOString() })] });
    const branch = await resolveDevBranch({ sdk, parentProjectId: PARENT, now: NOW });
    assert.deepEqual(sdk.calls.map((c) => c[0]), ["list", "renew", "keys"]);
    assert.equal(branch.expires_at, new Date(NOW + 7 * 24 * 3_600_000).toISOString());
  });

  it("uses the branch that is named, and refuses one that is not a branch of this project", async () => {
    const sdk = branchSdk({ branches: [branchRow(), branchRow({ name: "try", branch_project_id: "prj_try" })] });
    assert.equal((await resolveDevBranch({ sdk, parentProjectId: PARENT, branchProjectId: "prj_try", now: NOW })).branch_project_id, "prj_try");
    await assert.rejects(resolveDevBranch({ sdk, parentProjectId: PARENT, branchProjectId: "prj_nope", now: NOW }), (err) => err.fields.code === "DEV_BRANCH_NOT_FOUND");
  });

  it("says how to get the keys when this machine does not hold the branch's", async () => {
    const sdk = branchSdk({ branches: [branchRow()], keys: null });
    await assert.rejects(resolveDevBranch({ sdk, parentProjectId: PARENT, now: NOW }), (err) => {
      assert.equal(err.fields.code, "DEV_BRANCH_KEYS_MISSING");
      assert.match(err.fields.hint, /credentials project-keys export --project prj_branch1/);
      return true;
    });
  });
});

describe("the banner", () => {
  const session = { user: { id: "u-1", email: "tal@example.com" } };
  const common = { host: "localhost", port: "4321", apiBase: "https://api.example.test", envLoaded: true };

  it("names the real user and LIVE", () => {
    const lines = devBanner({ ...common, projectId: PROJECT, signIn: { session, reused: false } });
    assert.ok(lines.includes("  signed in as: tal@example.com (real user)"));
    assert.ok(lines.includes("  user id:  u-1"));
    assert.ok(lines.includes(`  writes to: LIVE ${PROJECT}`));
    assert.ok(!lines.join("\n").includes("access-"), "no token in the banner");
  });

  it("names the branch, its parent and expiry, and where a branch sends the code", () => {
    const branch = { parent_project_id: "prj_parent", branch_project_id: "prj_branch1", expires_at: "2026-12-05T10:00:00.000Z", email_mode: "sandbox" };
    const lines = devBanner({ ...common, projectId: "prj_branch1", signIn: { session, reused: true }, branch });
    assert.ok(lines.includes("  signed in as: tal@example.com (real user, stored sign-in)"));
    assert.ok(lines.includes("  writes to: branch of prj_parent (prj_branch1, expires 2026-12-05T10:00:00.000Z)"));
    assert.ok(lines.some((l) => /organization owner's address/.test(l)));
    assert.ok(!lines.some((l) => /LIVE/.test(l)));
  });

  it("a branch without a sign-in still says where local code writes", () => {
    const branch = { parent_project_id: "prj_parent", branch_project_id: "prj_branch1", expires_at: "2026-12-05T10:00:00.000Z", email_mode: "sandbox" };
    const lines = devBanner({ ...common, projectId: "prj_branch1", branch });
    assert.ok(lines.some((l) => l.startsWith("  writes to: branch of prj_parent")));
    assert.ok(!lines.some((l) => /branch email/.test(l)));
  });
});

describe("loginCommand", () => {
  it("spells each target", () => {
    assert.equal(loginCommand({ email: "a@b.c", target: "live" }), "run402 dev --login a@b.c --live");
    assert.equal(loginCommand({ email: "a@b.c", target: "branch" }), "run402 dev --login a@b.c --branch");
    assert.equal(loginCommand({ email: "a@b.c", target: "branch", branchProjectId: "prj_x", code: "<code>" }), "run402 dev --login a@b.c --branch prj_x --code <code>");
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
    return { status: out.status, err, stderr: out.stderr };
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
});
