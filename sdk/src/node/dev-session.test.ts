import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const configDir = mkdtempSync(join(tmpdir(), "run402-dev-session-"));
process.env.RUN402_CONFIG_DIR = configDir;

const {
  createDevSessionSource,
  devLoginCommand,
  devSessionPath,
  devSessionsDir,
  devSignIn,
  devSignOut,
  ensureDevBranch,
  parseDevSignIn,
  writeDevSignIn,
} = await import("./dev-session.js");
type DevSignIn = import("./dev-session.js").DevSignIn;
type DevSessionAuth = import("./dev-session.js").DevSessionAuth;

const PROJECT = "prj_family";
const EMAIL = "Tal@Example.com";
const NOW = Date.parse("2026-11-30T10:00:00.000Z");
const CHALLENGE = "123e4567-e89b-42d3-a456-426614174000";

const tokens = (n: number) => ({
  access_token: `access-${n}`,
  refresh_token: `refresh-${n}`,
  token_type: "bearer",
  expires_in: 3600,
  user: { id: "u-1", email: "tal@example.com", email_verified_at: "2026-01-01T00:00:00.000Z" },
});
const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });

function fakeAuth(over: Partial<Record<keyof DevSessionAuth, (...args: never[]) => unknown>> = {}) {
  const calls: unknown[][] = [];
  const auth = {
    requestMagicLink: async (projectId: string, opts: unknown) => (calls.push(["requestMagicLink", projectId, opts]), { message: "sent", challengeId: CHALLENGE }),
    verifyEmailCode: async (projectId: string, opts: unknown) => (calls.push(["verifyEmailCode", projectId, opts]), tokens(1)),
    refreshSession: async (projectId: string, token: string) => (calls.push(["refreshSession", projectId, token]), tokens(2)),
    endSession: async (projectId: string, token: string) => void calls.push(["endSession", projectId, token]),
    actorToken: async (projectId: string, token: string) => (calls.push(["actorToken", projectId, token]), { actor_token: `actor-for-${token}`, token_type: "bearer", expires_in: 60, user_id: "u-1" }),
    ...over,
  } as unknown as DevSessionAuth;
  return { auth, calls };
}

const base = { projectId: PROJECT, apiBase: "https://api.example.test", email: EMAIL, target: "live" as const, now: NOW };
const stored = (path: string) => JSON.parse(readFileSync(path, "utf8")) as DevSignIn;
const signedIn = async (over: Record<string, unknown> = {}) => devSignIn({ ...base, auth: fakeAuth().auth, prompt: async () => "042731", ...over });

beforeEach(() => rmSync(join(configDir, "dev-sessions"), { recursive: true, force: true }));
after(() => rmSync(configDir, { recursive: true, force: true }));

describe("devSignIn with a terminal", () => {
  it("sends a code, asks for it, and stores the session owner-only under the config directory, returning no token", async () => {
    const { auth, calls } = fakeAuth();
    const asked: string[] = [];
    const result = await devSignIn({ ...base, auth, prompt: async (q) => (asked.push(q), " 042731 ") });
    assert.deepEqual(result, {
      status: "signed_in",
      path: devSessionPath(PROJECT, "tal@example.com"),
      user: { id: "u-1", email: "tal@example.com", email_verified: true },
      target: "live",
      reused: false,
    });
    assert.deepEqual(calls, [
      ["requestMagicLink", PROJECT, { email: EMAIL, delivery: "code" }],
      ["verifyEmailCode", PROJECT, { challengeId: CHALLENGE, code: "042731" }],
    ]);
    assert.match(asked[0]!, /Tal@Example\.com/);
    const path = devSessionPath(PROJECT, EMAIL);
    assert.ok(path.startsWith(configDir));
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(stored(path), {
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
    const { auth, calls } = fakeAuth();
    assert.deepEqual(await devSignIn({ ...base, auth }), {
      status: "code_sent",
      email: EMAIL,
      command: "run402 dev --login Tal@Example.com --live --code <code>",
    });
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);
    const second = await devSignIn({ ...base, auth, code: "042731" });
    assert.equal(second.status, "signed_in");
    assert.deepEqual(calls.map((c) => c[0]), ["requestMagicLink", "verifyEmailCode"]);
    assert.deepEqual(calls[1]![2], { challengeId: CHALLENGE, code: "042731" });
  });

  it("refuses --code when no code was sent, naming the command that sends one", async () => {
    const { auth, calls } = fakeAuth();
    await assert.rejects(devSignIn({ ...base, auth, code: "042731" }), (err: { code?: string; nextActions?: Array<{ command: string }> }) => {
      assert.equal(err.code, "DEV_LOGIN_NO_PENDING_CODE");
      assert.equal(err.nextActions?.[0]?.command, "run402 dev --login Tal@Example.com --live");
      return true;
    });
    assert.deepEqual(calls, []);
  });

  it("a wrong code stores nothing and keeps the pending challenge for another try", async () => {
    const { auth } = fakeAuth({ verifyEmailCode: async () => { throw refusal(401, "Invalid code"); } });
    await devSignIn({ ...base, auth });
    await assert.rejects(devSignIn({ ...base, auth, code: "000000" }), /Invalid code/);
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);
    assert.equal(readdirSync(devSessionsDir(PROJECT)).filter((n) => n.includes("pending")).length, 1);
  });

  it("a project that sends no code says so", async () => {
    const { auth } = fakeAuth({ requestMagicLink: async () => ({ message: "sent" }) });
    await assert.rejects(devSignIn({ ...base, auth }), (err: { code?: string; hint?: string }) =>
      err.code === "DEV_LOGIN_CODE_UNAVAILABLE" &&
      /no active mailbox/.test(err.hint ?? "") &&
      (err.hint ?? "").includes(`run402 email create <slug> --project ${PROJECT}`) &&
      !/link only/.test(err.hint ?? ""));
  });
});

describe("a stored sign-in", () => {
  it("is reused with no ceremony while fresh, and takes this run's target", async () => {
    await signedIn();
    const { auth, calls } = fakeAuth();
    const again = await devSignIn({ ...base, auth, target: "branch", now: NOW + 60_000 });
    assert.equal(again.status === "signed_in" && again.reused, true);
    assert.deepEqual(calls, []);
    assert.equal(stored(devSessionPath(PROJECT, EMAIL)).target, "branch");
  });

  it("is refreshed once its access token is nearly over, and the rotated token is stored", async () => {
    await signedIn();
    const { auth, calls } = fakeAuth();
    const later = NOW + 24 * 3_600_000;
    await devSignIn({ ...base, auth, now: later });
    assert.deepEqual(calls, [["refreshSession", PROJECT, "refresh-1"]]);
    const file = stored(devSessionPath(PROJECT, EMAIL));
    assert.equal(file.refresh_token, "refresh-2");
    assert.equal(file.signed_in_at, "2026-11-30T10:00:00.000Z");
    assert.equal(file.access_expires_at, new Date(later + 3_600_000).toISOString());
  });

  it("that the gateway refuses is replaced by a new ceremony", async () => {
    await signedIn();
    const { auth } = fakeAuth({ refreshSession: async () => { throw refusal(401, "Refresh token expired"); } });
    assert.equal((await devSignIn({ ...base, auth, now: NOW + 40 * 24 * 3_600_000 })).status, "code_sent");
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);
  });

  it("a gateway outage during refresh is an error, never a silent new sign-in", async () => {
    await signedIn();
    const { auth } = fakeAuth({ refreshSession: async () => { throw refusal(502, "bad gateway"); } });
    await assert.rejects(devSignIn({ ...base, auth, now: NOW + 24 * 3_600_000 }), /bad gateway/);
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), true);
  });
});

describe("devSignOut", () => {
  it("ends one address at the gateway and deletes its file", async () => {
    await signedIn();
    const { auth, calls } = fakeAuth();
    assert.deepEqual(await devSignOut({ authFor: () => auth, projectId: PROJECT, email: EMAIL }), [{ project_id: PROJECT, email: "tal@example.com", target: "live", revoked: true }]);
    assert.deepEqual(calls, [["endSession", PROJECT, "refresh-1"]]);
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);
    assert.deepEqual(await devSignOut({ authFor: () => auth, projectId: PROJECT }), []);
  });

  it("deletes the file and says revoked: false when the gateway cannot be told", async () => {
    await signedIn();
    const { auth } = fakeAuth({ endSession: async () => { throw new Error("offline"); } });
    assert.deepEqual(await devSignOut({ authFor: () => auth, projectId: PROJECT }), [{ project_id: PROJECT, email: "tal@example.com", target: "live", revoked: false }]);
    assert.equal(existsSync(devSessionPath(PROJECT, EMAIL)), false);
  });

  it("covers the project's branches, each with its own keys, and no other project", async () => {
    await signedIn();
    await signedIn({ projectId: "prj_branch1", parentProjectId: PROJECT, target: "branch" });
    await signedIn({ projectId: "prj_other" });
    const asked: string[] = [];
    const { auth } = fakeAuth();
    const ended = await devSignOut({ authFor: (id) => (asked.push(id), auth), projectId: PROJECT });
    assert.deepEqual(ended.map((e) => [e.project_id, e.target]).sort(), [["prj_branch1", "branch"], [PROJECT, "live"]].sort());
    assert.deepEqual(asked.sort(), ["prj_branch1", PROJECT].sort());
    assert.equal(existsSync(devSessionPath("prj_other", EMAIL)), true);
  });
});

describe("the dev server's session source", () => {
  const file = (over: Partial<DevSignIn> = {}): DevSignIn => ({
    version: 1,
    project_id: PROJECT,
    api_base: "https://api.example.test",
    target: "live",
    user: { id: "u-1", email: "tal@example.com", email_verified: true },
    access_token: "access-1",
    refresh_token: "refresh-1",
    access_expires_at: new Date(NOW + 3_600_000).toISOString(),
    signed_in_at: new Date(NOW - 600_000).toISOString(),
    ...over,
  });
  const expiring = () => file({ access_expires_at: new Date(NOW + 30_000).toISOString() });
  const path = () => devSessionPath(PROJECT, EMAIL);
  const put = (s: DevSignIn) => writeDevSignIn(path(), s);

  it("round-trips the file and refuses what it did not write", () => {
    put(file());
    assert.deepEqual(parseDevSignIn(readFileSync(path(), "utf8")), file());
    assert.equal(parseDevSignIn("nope"), null);
    assert.equal(parseDevSignIn(JSON.stringify({ ...file(), refresh_token: undefined })), null);
    assert.equal(parseDevSignIn(JSON.stringify({ ...file(), target: "prod" })), null);
  });

  it("answers the sign-in with the gateway's actor token, asked with the user's access token", async () => {
    put(file());
    const { auth, calls } = fakeAuth();
    const source = createDevSessionSource({ path: path(), auth, now: () => NOW });
    assert.deepEqual(await source.current(), { signIn: file(), actorToken: "actor-for-access-1" });
    assert.deepEqual(calls, [["actorToken", PROJECT, "access-1"]]);
  });

  it("reuses the actor token within its minute, asks again near its end, and once for concurrent requests", async () => {
    put(file());
    let at = NOW;
    const { auth, calls } = fakeAuth();
    const source = createDevSessionSource({ path: path(), auth, now: () => at });
    await Promise.all([source.current(), source.current()]);
    at = NOW + 40_000;
    await source.current();
    assert.equal(calls.length, 1);
    at = NOW + 50_000;
    await source.current();
    assert.equal(calls.length, 2);
  });

  it("says the sign-in stands but the request cannot run as it when the gateway gives no actor token", async () => {
    put(file());
    const { auth } = fakeAuth({ actorToken: async () => { throw refusal(404, "not found"); } });
    const answer = await createDevSessionSource({ path: path(), auth, now: () => NOW }).current();
    assert.ok(answer && "unavailable" in answer);
    assert.match(answer.unavailable, /no data-plane token for tal@example\.com/);
  });

  it("spends the refresh token once for concurrent requests and stores the rotated one, owner-only", async () => {
    put(expiring());
    const { auth, calls } = fakeAuth();
    const source = createDevSessionSource({ path: path(), auth, now: () => NOW });
    const [a, b] = await Promise.all([source.current(), source.current()]);
    assert.deepEqual(calls.filter((c) => c[0] === "refreshSession"), [["refreshSession", PROJECT, "refresh-1"]]);
    assert.deepEqual(a, b);
    assert.ok(a && "signIn" in a);
    assert.equal(a.signIn.refresh_token, "refresh-2");
    assert.equal(a.actorToken, "actor-for-access-2", "the actor token is asked with the new access token");
    assert.deepEqual(parseDevSignIn(readFileSync(path(), "utf8")), a.signIn);
    assert.equal(a.signIn.access_expires_at, new Date(NOW + 3_600_000).toISOString());
    assert.equal(statSync(path()).mode & 0o777, 0o600);
    assert.equal(existsSync(`${path()}.lock`), false);
  });

  it("two dev servers of one project never spend the same refresh token", async () => {
    put(expiring());
    const spent: string[] = [];
    let n = 1;
    const server = () =>
      createDevSessionSource({
        path: path(),
        now: () => NOW,
        wait: () => new Promise((done) => setImmediate(done)),
        auth: fakeAuth({
          refreshSession: async (_p: string, token: string) => {
            spent.push(token);
            await new Promise((done) => setImmediate(done));
            return tokens(++n);
          },
        } as never).auth,
      });
    const [a, b] = await Promise.all([server().current(), server().current()]);
    assert.deepEqual(spent, ["refresh-1"]);
    assert.ok(a && "signIn" in a && b && "signIn" in b);
    assert.deepEqual(a.signIn, b.signIn);
  });

  it("a refused refresh token ends the session when the access token does, and is not asked again", async () => {
    put(expiring());
    let at = NOW;
    const { auth, calls } = fakeAuth({ refreshSession: async () => { throw refusal(401, "Refresh token already used"); } });
    const counted = { ...auth, refreshSession: async (p: string, t: string) => (calls.push(["refresh"]), auth.refreshSession(p, t)) } as DevSessionAuth;
    const source = createDevSessionSource({ path: path(), auth: counted, now: () => at });
    assert.ok(await source.current(), "still served while the access token lasts");
    at = NOW + 60_000;
    assert.equal(await source.current(), null);
    assert.equal(await source.current(), null);
    assert.equal(calls.filter((c) => c[0] === "refresh").length, 1);
  });

  it("a network failure keeps serving and tries again", async () => {
    put(expiring());
    let first = true;
    const { auth } = fakeAuth({
      refreshSession: async () => {
        if (first) { first = false; throw new Error("offline"); }
        return tokens(2);
      },
    });
    const source = createDevSessionSource({ path: path(), auth, now: () => NOW });
    const a = await source.current();
    assert.ok(a && "signIn" in a && a.signIn.refresh_token === "refresh-1");
    const b = await source.current();
    assert.ok(b && "signIn" in b && b.signIn.refresh_token === "refresh-2");
  });

  it("takes over a lock a dead server left behind", async () => {
    put(expiring());
    writeFileSync(`${path()}.lock`, "");
    utimesSync(`${path()}.lock`, (NOW - 60_000) / 1000, (NOW - 60_000) / 1000);
    const answer = await createDevSessionSource({ path: path(), auth: fakeAuth().auth, now: () => NOW }).current();
    assert.ok(answer && "signIn" in answer && answer.signIn.refresh_token === "refresh-2");
  });

  it("no file is no session", async () => {
    assert.equal(await createDevSessionSource({ path: path(), auth: fakeAuth().auth }).current(), null);
  });
});

describe("ensureDevBranch and secrets", () => {
  const answer = { branch_project_id: "prj_b", name: "dev", expires_at: "2026-12-05T10:00:00.000Z", email_mode: "sandbox", anon_key: "a", service_key: "s", reused: true };
  it("asks for the project's secrets only when told to", async () => {
    const seen: unknown[] = [];
    const branches = {
      create: async (_projectId: string, opts?: unknown) => { seen.push(opts); return answer as never; },
      list: async () => ({ branches: [] }) as never,
    };
    await ensureDevBranch({ branches, parentProjectId: "prj_p" });
    await ensureDevBranch({ branches, parentProjectId: "prj_p", copySecrets: true });
    assert.deepEqual(seen, [{ name: "dev", reuse: true }, { name: "dev", reuse: true, copySecrets: true }]);
  });
});

describe("ensureDevBranch", () => {
  const PARENT = "prj_parent";
  const row = (over: Record<string, unknown> = {}) => ({
    branch_project_id: "prj_dev",
    parent_project_id: PARENT,
    name: "dev",
    status: "active",
    email_mode: "sandbox",
    expires_at: "2026-12-05T10:00:00.000Z",
    ...over,
  });

  it("asks the gateway for the dev branch in one call, and takes the keys it answers", async () => {
    const calls: unknown[][] = [];
    const branches = {
      create: async (id: string, opts: unknown) => (calls.push(["create", id, opts]), { ...row(), anon_key: "anon-b", service_key: "svc-b", reused: true }),
      list: async () => assert.fail("no list for the dev branch"),
    } as never;
    const branch = await ensureDevBranch({ branches, parentProjectId: PARENT });
    assert.deepEqual(calls, [["create", PARENT, { name: "dev", reuse: true }]]);
    assert.deepEqual(branch, {
      branch_project_id: "prj_dev",
      parent_project_id: PARENT,
      name: "dev",
      expires_at: "2026-12-05T10:00:00.000Z",
      email_mode: "sandbox",
      created: false,
      keys: { anon_key: "anon-b", service_key: "svc-b" },
    });
  });

  it("says created when the gateway made it", async () => {
    const branches = { create: async () => ({ ...row(), anon_key: "a", service_key: "s", reused: false }), list: async () => ({ branches: [] }) } as never;
    assert.equal((await ensureDevBranch({ branches, parentProjectId: PARENT })).created, true);
  });

  it("uses the branch that is named with this machine's keys, and refuses one that is not a branch of this project", async () => {
    const branches = { create: async () => assert.fail("a named branch is never created"), list: async () => ({ branches: [row(), row({ name: "try", branch_project_id: "prj_try" })] }) } as never;
    const keysFor = async (id: string) => (id === "prj_try" ? { anon_key: "anon-t", service_key: "svc-t" } : null);
    assert.deepEqual((await ensureDevBranch({ branches, keysFor, parentProjectId: PARENT, branchProjectId: "prj_try" })).keys, { anon_key: "anon-t", service_key: "svc-t" });
    await assert.rejects(ensureDevBranch({ branches, keysFor, parentProjectId: PARENT, branchProjectId: "prj_nope" }), (err: { code?: string }) => err.code === "DEV_BRANCH_NOT_FOUND");
    await assert.rejects(ensureDevBranch({ branches, keysFor, parentProjectId: PARENT, branchProjectId: "prj_dev" }), (err: { code?: string; hint?: string }) => {
      assert.equal(err.code, "DEV_BRANCH_KEYS_MISSING");
      assert.match(err.hint ?? "", /credentials project-keys export --project prj_dev/);
      return true;
    });
  });
});

describe("devLoginCommand", () => {
  it("spells each target", () => {
    assert.equal(devLoginCommand({ email: "a@b.c", target: "live" }), "run402 dev --login a@b.c --live");
    assert.equal(devLoginCommand({ email: "a@b.c", target: "branch" }), "run402 dev --login a@b.c --branch");
    assert.equal(devLoginCommand({ email: "a@b.c", target: "branch", branchProjectId: "prj_x", code: "<code>" }), "run402 dev --login a@b.c --branch prj_x --code <code>");
  });
});
