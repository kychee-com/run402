import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { auth, getCurrentContext, runWithContext } from "@run402/functions";

import { createDevSessionHandler, shouldInstallDevSession, type RunWithContext } from "./dev-session.js";
import {
  DEV_SESSION_FILE_ENV,
  DEV_SESSION_MODULE_ENV,
  loadDevSessionModule,
  signInSession,
  type DevSessionAnswer,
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
    project_id: "prj_family",
    target: "live",
    user: { id: USER, email: "tal@example.com", email_verified: true },
    access_token: fakeToken({ ...claims, role: "project_admin" }),
    access_expires_at: new Date(NOW + 3_600_000).toISOString(),
    signed_in_at: new Date(NOW - 600_000).toISOString(),
    ...over,
  };
}

const realRunWithContext = runWithContext as unknown as RunWithContext;

/** The handler as dev-session-middleware.ts builds it, over a module's answers. */
function handlerOver(answer: () => Promise<DevSessionAnswer>, warn?: (m: string) => void) {
  return createDevSessionHandler({
    runWithContext: realRunWithContext,
    now: () => NOW,
    ...(warn ? { warn } : {}),
    source: async () => {
      const now = await answer();
      if (!now || "unavailable" in now) return now;
      return { session: signInSession(now.signIn, now.actorToken), headers: { user: now.signIn.user.email, target: now.signIn.target } };
    },
  });
}

describe("the adapter's half of a dev sign-in", () => {
  it("installs the middleware under `astro dev` only", () => {
    assert.equal(shouldInstallDevSession("dev", { [DEV_SESSION_FILE_ENV]: "/x/session.json" }), true);
    assert.equal(shouldInstallDevSession("build", { [DEV_SESSION_FILE_ENV]: "/x/session.json" }), false);
  });

  it("is a real user unless their own token says test, and carries the actor token, never the access token", () => {
    const session = signInSession(signIn(), "actor-1");
    assert.equal(session.is_test, false);
    assert.equal(session.access_token, "actor-1");
    assert.deepEqual(session.session.amr, ["email_code"]);
    assert.equal(signInSession(signIn({ access_token: fakeToken({ ...claims, is_test: true }) }), "a").is_test, true);
  });

  it("a request runs as the real user, db() forwards the gateway's actor token, and the response says who and where", async () => {
    const handle = handlerOver(async () => ({ signIn: signIn({ target: "branch" }), actorToken: "actor-1" }));
    let seen: unknown;
    let forwarded: unknown;
    const res = await handle(new Request("http://localhost:4321/"), async () => {
      seen = await auth.user();
      forwarded = getCurrentContext()?.request.headers["x-run402-actor-token"];
      return Response.redirect("http://localhost:4321/next", 303);
    });
    const user = seen as { id: string; email: string; is_test?: boolean } | null;
    assert.ok(user);
    assert.equal(user.id, USER);
    assert.equal(user.email, "tal@example.com");
    assert.notEqual(user.is_test, true);
    assert.equal(forwarded, "actor-1", "an admin's own access token is never forwarded");
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("x-run402-dev-user"), "tal@example.com");
    assert.equal(res.headers.get("x-run402-dev-target"), "branch");
  });

  it("no sign-in left: anonymous, and the command is named once", async () => {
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

  it("no data-plane token: anonymous, and the reason is said once", async () => {
    const warnings: string[] = [];
    const handle = handlerOver(async () => ({ unavailable: "the gateway gave no data-plane token for tal@example.com" }), (m) => warnings.push(m));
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

describe("loading the dev-session module", () => {
  const module = { openDevSession: () => ({ current: async () => null }) };

  it("loads the module run402 dev named, so the reader is the writer's own code", async () => {
    const asked: string[] = [];
    const loaded = await loadDevSessionModule({ [DEV_SESSION_MODULE_ENV]: "file:///cli/sdk/dist/node/index.js" }, async (id) => (asked.push(id), module));
    assert.deepEqual(asked, ["file:///cli/sdk/dist/node/index.js"]);
    assert.equal(loaded, module);
  });

  it("falls back to the @run402/sdk peer", async () => {
    const asked: string[] = [];
    await loadDevSessionModule({}, async (id) => (asked.push(id), module));
    assert.deepEqual(asked, ["@run402/sdk/node"]);
  });

  it("says what to do when there is none, or it is too old", async () => {
    await assert.rejects(loadDevSessionModule({}, async () => { throw new Error("not found"); }), /run402 dev --login.*or install @run402\/sdk/);
    await assert.rejects(loadDevSessionModule({ [DEV_SESSION_MODULE_ENV]: "file:///x.js" }, async () => { throw new Error("ENOENT"); }), /could not be loaded \(file:\/\/\/x\.js\): ENOENT/);
    await assert.rejects(loadDevSessionModule({}, async () => ({})), /update the run402 CLI/);
  });
});
