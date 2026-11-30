import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { auth, getCurrentContext, runWithContext } from "@run402/functions";

import { createDevSessionHandler, shouldInstallDevSession, type RunWithContext } from "./dev-session.js";
import {
  createActorTokenSource,
  createSignInSource,
  DEV_SESSION_FILE_ENV,
  parseDevSignIn,
  signInSession,
  writeDevSignIn,
  type DevSignIn,
} from "./dev-sign-in.js";

const NOW = Date.parse("2026-11-30T10:00:00.000Z");
const USER = "22222222-2222-4222-8222-222222222222";

function fakeToken(claims: Record<string, unknown>): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "ES256" })}.${part(claims)}.sig`;
}

const claims = { sub: USER, email: "tal@example.com", amr: ["email_code"], auth_time: NOW / 1000 - 600 };

function signIn(over: Partial<DevSignIn> = {}): DevSignIn {
  return {
    version: 1,
    project_id: "prj_family",
    api_base: "https://api.example.test",
    target: "live",
    user: { id: USER, email: "tal@example.com", email_verified: true },
    access_token: fakeToken(claims),
    refresh_token: "11111111-1111-4111-8111-111111111111",
    access_expires_at: new Date(NOW + 3_600_000).toISOString(),
    signed_in_at: new Date(NOW - 600_000).toISOString(),
    ...over,
  };
}

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "run402-dev-sign-in-"));
  path = join(dir, "session.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const realRunWithContext = runWithContext as unknown as RunWithContext;

describe("the stored sign-in", () => {
  it("round-trips, owner-only, and refuses what run402 dev did not write", () => {
    writeDevSignIn(path, signIn());
    assert.deepEqual(parseDevSignIn(readFileSync(path, "utf8")), signIn());
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(parseDevSignIn("nope"), null);
    assert.equal(parseDevSignIn(JSON.stringify({ ...signIn(), refresh_token: undefined })), null);
    assert.equal(parseDevSignIn(JSON.stringify({ ...signIn(), target: "prod" })), null);
  });

  it("installs the middleware under `astro dev` only", () => {
    assert.equal(shouldInstallDevSession("dev", { [DEV_SESSION_FILE_ENV]: path }), true);
    assert.equal(shouldInstallDevSession("build", { [DEV_SESSION_FILE_ENV]: path }), false);
  });

  it("is a real user unless its own token says test", () => {
    assert.equal(signInSession(signIn()).is_test, false);
    assert.equal(signInSession(signIn({ access_token: fakeToken({ ...claims, is_test: true }) })).is_test, true);
    assert.deepEqual(signInSession(signIn()).session.amr, ["email_code"]);
  });
});

describe("a request under a sign-in", () => {
  it("runs as the real user, forwards their token, and says who and where", async () => {
    writeDevSignIn(path, signIn({ target: "branch" }));
    const source = createSignInSource({ path, anonKey: "anon", now: () => NOW });
    const handle = createDevSessionHandler({
      runWithContext: realRunWithContext,
      now: () => NOW,
      source: async () => {
        const s = await source.current();
        return s && { session: signInSession(s), headers: { user: s.user.email, target: s.target } };
      },
    });
    let seen: unknown;
    let token: unknown;
    const res = await handle(new Request("http://localhost:4321/"), async () => {
      seen = await auth.user();
      token = getCurrentContext()?.request.headers["x-run402-actor-token"];
      return Response.redirect("http://localhost:4321/next", 303);
    });
    const user = seen as { id: string; email: string; is_test?: boolean } | null;
    assert.ok(user);
    assert.equal(user.id, USER);
    assert.equal(user.email, "tal@example.com");
    assert.notEqual(user.is_test, true);
    assert.equal(token, signIn().access_token);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("x-run402-dev-user"), "tal@example.com");
    assert.equal(res.headers.get("x-run402-dev-target"), "branch");
  });

  it("serves anonymously and names the command once when no session is left", async () => {
    const warnings: string[] = [];
    const handle = createDevSessionHandler({
      runWithContext: realRunWithContext,
      source: async () => null,
      signInAgain: "run402 dev --login tal@example.com --live",
      warn: (m) => warnings.push(m),
    });
    for (let i = 0; i < 2; i++) {
      const res = await handle(new Request("http://localhost:4321/"), async () => {
        assert.equal(await auth.user(), null);
        return new Response("ok");
      });
      assert.equal(res.headers.get("x-run402-dev-user"), null);
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /run402 dev --login tal@example\.com --live/);
  });
});

describe("refresh", () => {
  const expiring = () => signIn({ access_expires_at: new Date(NOW + 30_000).toISOString() });
  const answer = (n: number) => ({
    ok: true,
    status: 200,
    json: async () => ({
      access_token: fakeToken({ ...claims, n }),
      refresh_token: `0000000${n}-1111-4111-8111-111111111111`,
      expires_in: 3600,
      user: { email_verified_at: "2026-01-01T00:00:00.000Z" },
    }),
  });

  it("leaves a fresh session alone", async () => {
    writeDevSignIn(path, signIn());
    let calls = 0;
    const source = createSignInSource({ path, anonKey: "anon", now: () => NOW, fetchImpl: async () => (calls++, answer(1)) });
    assert.deepEqual(await source.current(), signIn());
    assert.equal(calls, 0);
  });

  it("spends the refresh token once, with the anon key, and stores the rotated one", async () => {
    writeDevSignIn(path, expiring());
    const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const source = createSignInSource({
      path,
      anonKey: "anon-key",
      now: () => NOW,
      fetchImpl: async (url, init) => {
        seen.push({ url, headers: init.headers, body: init.body });
        return answer(1);
      },
    });
    const [a, b] = await Promise.all([source.current(), source.current()]);
    assert.equal(seen.length, 1, "concurrent requests share one refresh");
    assert.equal(seen[0]!.url, "https://api.example.test/auth/v1/token?grant_type=refresh_token");
    assert.equal(seen[0]!.headers.apikey, "anon-key");
    assert.deepEqual(JSON.parse(seen[0]!.body), { refresh_token: expiring().refresh_token });
    assert.equal(a?.refresh_token, "00000001-1111-4111-8111-111111111111");
    assert.deepEqual(a, b);
    assert.deepEqual(parseDevSignIn(readFileSync(path, "utf8")), a);
    assert.equal(a?.access_expires_at, new Date(NOW + 3_600_000).toISOString());
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(existsSync(`${path}.lock`), false);
  });

  it("two dev servers of one project never spend the same refresh token", async () => {
    writeDevSignIn(path, expiring());
    const spent: string[] = [];
    let n = 0;
    const server = () =>
      createSignInSource({
        path,
        anonKey: "anon",
        now: () => NOW,
        wait: () => new Promise((done) => setImmediate(done)),
        fetchImpl: async (_url, init) => {
          spent.push(JSON.parse(init.body).refresh_token);
          await new Promise((done) => setImmediate(done));
          return answer(++n);
        },
      });
    const [a, b] = await Promise.all([server().current(), server().current()]);
    assert.deepEqual(spent, [expiring().refresh_token]);
    assert.deepEqual(a, b);
  });

  it("a refused refresh token ends the session when the access token does, and is not retried", async () => {
    writeDevSignIn(path, expiring());
    let calls = 0;
    let at = NOW;
    const source = createSignInSource({
      path,
      anonKey: "anon",
      now: () => at,
      fetchImpl: async () => (calls++, { ok: false, status: 401, json: async () => ({}) }),
    });
    assert.ok(await source.current(), "still served while the access token lasts");
    at = NOW + 60_000;
    assert.equal(await source.current(), null);
    assert.equal(await source.current(), null);
    assert.equal(calls, 1);
  });

  it("a network failure keeps serving and tries again", async () => {
    writeDevSignIn(path, expiring());
    let calls = 0;
    const source = createSignInSource({
      path,
      anonKey: "anon",
      now: () => NOW,
      fetchImpl: async () => {
        if (calls++ === 0) throw new Error("offline");
        return answer(1);
      },
    });
    assert.equal((await source.current())?.refresh_token, expiring().refresh_token);
    assert.equal((await source.current())?.refresh_token, "00000001-1111-4111-8111-111111111111");
  });

  it("takes over a lock a dead server left behind", async () => {
    writeDevSignIn(path, expiring());
    writeFileSync(`${path}.lock`, "");
    utimesSync(`${path}.lock`, (NOW - 60_000) / 1000, (NOW - 60_000) / 1000);
    const source = createSignInSource({ path, anonKey: "anon", now: () => NOW, fetchImpl: async () => answer(1) });
    assert.equal((await source.current())?.refresh_token, "00000001-1111-4111-8111-111111111111");
  });

  it("no file is no session", async () => {
    assert.equal(await createSignInSource({ path, anonKey: "anon" }).current(), null);
  });
});

describe("the data-plane token", () => {
  const admin = () => signIn({ access_token: fakeToken({ ...claims, role: "project_admin" }) });
  const minted = (n: number) => ({ ok: true, status: 200, json: async () => ({ actor_token: `actor-${n}`, token_type: "bearer", expires_in: 60 }) });

  it("is asked of the gateway with the user's access token, and db() forwards it, never the access token", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const tokens = createActorTokenSource({
      anonKey: "anon-key",
      now: () => NOW,
      fetchImpl: async (url, init) => (seen.push({ url, headers: init.headers }), minted(1)),
    });
    const actorToken = await tokens.tokenFor(admin());
    assert.equal(actorToken, "actor-1");
    assert.equal(seen[0]!.url, "https://api.example.test/auth/v1/actor-token");
    assert.equal(seen[0]!.headers.apikey, "anon-key");
    assert.equal(seen[0]!.headers.authorization, `Bearer ${admin().access_token}`);

    const handle = createDevSessionHandler({
      runWithContext: realRunWithContext,
      now: () => NOW,
      source: async () => ({ session: signInSession(admin(), actorToken!) }),
    });
    let forwarded: unknown;
    await handle(new Request("http://localhost:4321/"), async () => {
      forwarded = getCurrentContext()?.request.headers["x-run402-actor-token"];
      return new Response("ok");
    });
    assert.equal(forwarded, "actor-1");
  });

  it("is reused within its minute, asked again near its end, once for concurrent requests, and again after a refresh", async () => {
    let calls = 0;
    let at = NOW;
    const tokens = createActorTokenSource({ anonKey: "anon", now: () => at, fetchImpl: async () => minted(++calls) });
    assert.deepEqual(await Promise.all([tokens.tokenFor(signIn()), tokens.tokenFor(signIn())]), ["actor-1", "actor-1"]);
    at = NOW + 40_000;
    assert.equal(await tokens.tokenFor(signIn()), "actor-1");
    at = NOW + 50_000;
    assert.equal(await tokens.tokenFor(signIn()), "actor-2");
    assert.equal(await tokens.tokenFor(signIn({ access_token: fakeToken({ ...claims, n: 2 }) })), "actor-3");
    assert.equal(calls, 3);
  });

  it("a gateway that gives none serves the request anonymously and says why once", async () => {
    const tokens = createActorTokenSource({ anonKey: "anon", fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) });
    assert.equal(await tokens.tokenFor(signIn()), null);
    const warnings: string[] = [];
    const handle = createDevSessionHandler({
      runWithContext: realRunWithContext,
      source: async () => ({ unavailable: "the gateway gave no data-plane token for tal@example.com (POST /auth/v1/actor-token)" }),
      warn: (m) => warnings.push(m),
    });
    for (let i = 0; i < 2; i++) {
      await handle(new Request("http://localhost:4321/"), async () => {
        assert.equal(await auth.user(), null);
        return new Response("ok");
      });
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /gave no data-plane token.*serving anonymously/);
  });
});
