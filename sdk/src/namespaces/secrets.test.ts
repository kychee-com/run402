import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Run402 } from "../index.js";
import { ApiError, LocalError, ProjectCredentialNotFound } from "../errors.js";
import type { CredentialsProvider } from "../credentials.js";

function creds(): CredentialsProvider {
  return {
    async getAuth() { return { "SIGN-IN-WITH-X": "t" }; },
    async getProjectCredentials(id) { return id === "prj_k" ? { anon_key: "a", service_key: "s" } : null; },
  };
}

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }
function mockFetch(h: (c: Call) => Response): { fetch: typeof globalThis.fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ?? null,
    };
    calls.push(call);
    return h(call);
  };
  return { fetch, calls };
}

function sdk(f: typeof globalThis.fetch): Run402 {
  return new Run402({ apiBase: "https://api.test", credentials: creds(), fetch: f });
}

function json(b: unknown, s = 200): Response {
  return new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
}

describe("secrets", () => {
  it("set POSTs key/value to the collection route with service bearer", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    await sdk(fetch).secrets.set("prj_k", "STRIPE_KEY", { value: "sk_xxx" });
    assert.equal(calls[0]!.url, "https://api.test/projects/v1/admin/prj_k/secrets");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer s");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { key: "STRIPE_KEY", value: "sk_xxx" });
  });

  it("list GETs raw secrets endpoint and strips value_hash from legacy envelopes", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({ secrets: [{ key: "K", value_hash: "a1b2c3d4", created_at: "c", updated_at: "u" }] }),
    );
    const res = await sdk(fetch).secrets.list("prj_k");
    assert.equal(calls[0]!.method, "GET");
    assert.deepEqual(res.secrets, [{ key: "K", created_at: "c", updated_at: "u" }]);
    assert.equal("value_hash" in res.secrets[0]!, false);
  });

  it("list accepts the shipped raw array response", async () => {
    const { fetch } = mockFetch(() => json([{ key: "K", created_at: "c" }]));
    const res = await sdk(fetch).secrets.list("prj_k");
    assert.deepEqual(res.secrets, [{ key: "K", created_at: "c" }]);
  });

  it("set sends a bad key and an oversized value and surfaces the gateway's refusal", async () => {
    const refusals: Record<string, { status: number; code: string; message: string }> = {
      "bad-key": { status: 400, code: "INVALID_SECRET_NAME", message: "Secret key must be uppercase alphanumeric + underscores" },
      BIG: { status: 413, code: "SECRET_VALUE_TOO_LARGE", message: "Secret value exceeds 4096 byte limit" },
    };
    const { fetch, calls } = mockFetch((c) => {
      const { key } = JSON.parse(c.body as string) as { key: string };
      const r = refusals[key]!;
      return json({ code: r.code, message: r.message, next_actions: [{ type: "edit_request", why: "fix it" }] }, r.status);
    });
    for (const [key, value] of [["bad-key", "v"], ["BIG", "x".repeat(4097)]] as const) {
      await assert.rejects(
        sdk(fetch).secrets.set("prj_k", key, { value }),
        (err: unknown) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.status, refusals[key]!.status);
          assert.equal(err.code, refusals[key]!.code);
          assert.deepEqual(err.nextActions, [{ type: "edit_request", why: "fix it" }]);
          return true;
        },
      );
    }
    assert.equal(calls.length, 2);
    assert.deepEqual(JSON.parse(calls[1]!.body as string), { key: "BIG", value: "x".repeat(4097) });
  });

  it("delete DELETEs the secret path with URL-encoded key", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    await sdk(fetch).secrets.delete("prj_k", "my key");
    assert.equal(calls[0]!.url, "https://api.test/projects/v1/admin/prj_k/secrets/my%20key");
    assert.equal(calls[0]!.method, "DELETE");
  });

  it("delete returns the gateway envelope with status and key", async () => {
    const { fetch } = mockFetch(() => json({ status: "deleted", key: "STRIPE_KEY" }));
    const result = await sdk(fetch).secrets.delete("prj_k", "STRIPE_KEY");
    assert.equal(result.status, "deleted");
    assert.equal(result.key, "STRIPE_KEY");
  });

  it("throws ProjectCredentialNotFound without any fetch for missing local credentials", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    await assert.rejects(sdk(fetch).secrets.set("prj_missing", "K", { value: "V" }), ProjectCredentialNotFound);
    assert.equal(calls.length, 0);
  });
});

describe("subdomains", () => {
  it("claim throws LocalError when no projectId and no active project", async () => {
    const { fetch } = mockFetch(() => json({}));
    await assert.rejects(
      sdk(fetch).subdomains.add({ name: "app", deploymentId: "dpl_1" }),
      (err: Error) => /projectId|active project/.test(err.message),
    );
  });

  it("claim adds bearer auth when projectId is given", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({ name: "app", deployment_id: "dpl_1", url: "u", deployment_url: "du", project_id: "prj_k", created_at: "t", updated_at: "t" }),
    );
    await sdk(fetch).subdomains.add({ name: "app", deploymentId: "dpl_1", projectId: "prj_k" });
    assert.equal(calls[0]!.headers["Authorization"], "Bearer s");
  });

  it("delete throws LocalError when no projectId and no active project", async () => {
    const { fetch } = mockFetch(() => json({}));
    await assert.rejects(
      sdk(fetch).subdomains.delete("my app"),
      (err: Error) => /projectId|active project/.test(err.message),
    );
  });

  it("list requires a projectId and GETs with bearer, unwrapping the gateway envelope", async () => {
    // Gateway shape is `{ subdomains: [...] }`; SDK must hand back a bare array.
    const { fetch, calls } = mockFetch(() =>
      json({
        subdomains: [
          { name: "demo", url: "https://demo.run402.com", deployment_id: "dep_1", deployment_url: "https://x.run402.com" },
        ],
      }),
    );
    const result = await sdk(fetch).subdomains.list("prj_k");
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer s");
    assert.ok(Array.isArray(result), "list() must return a bare array, not the envelope");
    assert.equal(result.length, 1);
    assert.equal(result[0]!.name, "demo");
  });
});

describe("domains (ProjectDomain)", () => {
  it("connect POSTs the domain and desired state to the project's domains collection", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({ project_id: "prj_k", domain: "ex.com", status: "waiting", desired: {}, observed: {}, effective: {}, authority: { recommended_mode: "manual_dns", options: [] }, dns_records: [], checks: [], next_actions: [], next_action: null, alternate_actions: [], provenance: {} }),
    );
    await sdk(fetch).domains.connect("prj_k", {
      domain: "ex.com",
      desired: {
        web: { enabled: true, target: "app" },
        email: { send: { enabled: true } },
      },
    });
    assert.equal(calls[0]!.url, "https://api.test/projects/v1/prj_k/domains");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "t");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      domain: "ex.com",
      desired: {
        web: { enabled: true, target: "app" },
        email: { send: { enabled: true } },
      },
    });
  });

  it("check POSTs the action path", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({ project_id: "prj_k", domain: "ex.com", status: "active", desired: {}, observed: {}, effective: {}, authority: { recommended_mode: "manual_dns", options: [] }, dns_records: [], checks: [], next_actions: [], next_action: null, alternate_actions: [], provenance: {} }),
    );
    const res = await sdk(fetch).domains.check("prj_k", "ex.com");
    assert.equal(calls[0]!.url, "https://api.test/projects/v1/prj_k/domains/ex.com/actions/check");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(res.status, "active");
  });

  it("disconnect DELETEs the project-scoped domain path", async () => {
    const { fetch, calls } = mockFetch(() => json({ status: "deleted", domain: "ex.com" }));
    const result = await sdk(fetch).domains.disconnect("prj_k", "ex.com");
    assert.equal(calls[0]!.method, "DELETE");
    assert.equal(calls[0]!.url, "https://api.test/projects/v1/prj_k/domains/ex.com");
    assert.equal(result.status, "deleted");
    assert.equal(result.domain, "ex.com");
  });
});

describe("service (public)", () => {
  it("status GETs /status with no auth", async () => {
    const { fetch, calls } = mockFetch(() => json({ schema_version: "run402-status-v1", current_status: "ok" }));
    const res = await sdk(fetch).service.status();
    assert.equal(calls[0]!.url, "https://api.test/status");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
    assert.equal(res.current_status, "ok");
  });

  it("health GETs /health with no auth", async () => {
    const { fetch, calls } = mockFetch(() => json({ status: "healthy", checks: { db: "ok" } }));
    await sdk(fetch).service.health();
    assert.equal(calls[0]!.url, "https://api.test/health");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
  });
});
