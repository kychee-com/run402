/**
 * Unit tests for the project-scoped sub-client (`r.project(id?)` / `r.useProject(id)`).
 *
 * Covers:
 *   - resolution: explicit id, no-arg + active, no-arg + missing getActiveProject, no-arg + null
 *   - useProject sugar: persists then returns scope, propagates errors
 *   - wrapper routing: first-arg injection, options-object injection, caller override, pass-through
 *   - drift protection: every project-id-bearing namespace method on Run402 has a wrapper
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Run402 } from "./index.js";
import { ScopedRun402 } from "./scoped.js";
import { ProjectCredentialNotFound, NotAuthorizedError, LocalError } from "./errors.js";
import type { CredentialsProvider } from "./credentials.js";

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function mockFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const call: FetchCall = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ?? null,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetch: fetchImpl, calls };
}

function makeCreds(
  overrides: Partial<CredentialsProvider> = {},
): CredentialsProvider {
  return {
    async getAuth() {
      return { "SIGN-IN-WITH-X": "test-siwx" };
    },
    async getProjectCredentials(id: string) {
      if (id === "prj_known") {
        return { anon_key: "anon_xxx", service_key: "service_xxx" };
      }
      return null;
    },
    ...overrides,
  };
}

function makeSdk(
  creds: CredentialsProvider,
  fetchImpl: typeof globalThis.fetch,
): Run402 {
  return new Run402({
    apiBase: "https://api.example.test",
    credentials: creds,
    fetch: fetchImpl,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("r.project() resolution", () => {
  it("explicit id binds without consulting getActiveProject", async () => {
    let activeCalls = 0;
    let projectLookupCalls = 0;
    const creds = makeCreds({
      async getActiveProject() {
        activeCalls += 1;
        return "prj_other";
      },
      async getProjectCredentials(id: string) {
        projectLookupCalls += 1;
        if (id === "prj_known") return { anon_key: "a", service_key: "s" };
        return null;
      },
    });
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(creds, fetch);
    const p = await sdk.project("prj_explicit");
    assert.ok(p instanceof ScopedRun402);
    assert.equal(p.projectId, "prj_explicit");
    assert.equal(activeCalls, 0, "getActiveProject must NOT be called when id is explicit");
    assert.equal(projectLookupCalls, 0, "getProjectCredentials must NOT be called at construction");
  });

  it("explicit id is SYNCHRONOUS: the documented `r.project(id).apply` hero needs no await", () => {
    // Regression: through 4.90.x `project()` was `async` for both forms, so a
    // plain-JavaScript caller writing the documented hero got `undefined.plan`
    // ("Cannot read properties of undefined (reading 'plan')") at runtime.
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds({}), fetch);
    const p = sdk.project("prj_sync");
    assert.ok(p instanceof ScopedRun402, "explicit id returns the client itself, not a Promise");
    assert.equal(typeof p.apply, "function");
    assert.equal(typeof p.apply.plan, "function");
    assert.equal(typeof p.apply.status, "function");
    assert.equal(p.projectId, "prj_sync");
  });

  it("no-arg call resolves from credentials.getActiveProject()", async () => {
    const creds = makeCreds({
      async getActiveProject() {
        return "prj_active";
      },
    });
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(creds, fetch);
    const p = await sdk.project();
    assert.equal(p.projectId, "prj_active");
  });

  it("no-arg throws LocalError when provider lacks getActiveProject", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.project(),
      (err: unknown) =>
        err instanceof LocalError &&
        err.context === "scoping client to project" &&
        /requires a credential provider that implements getActiveProject/.test(err.message),
    );
  });

  it("no-arg throws LocalError when getActiveProject returns null", async () => {
    const creds = makeCreds({
      async getActiveProject() {
        return null;
      },
    });
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(creds, fetch);
    await assert.rejects(
      sdk.project(),
      (err: unknown) =>
        err instanceof LocalError &&
        err.context === "scoping client to project" &&
        /No active project set/.test(err.message),
    );
  });
});

describe("r.useProject() sugar", () => {
  it("calls setActiveProject and returns scoped client", async () => {
    const order: string[] = [];
    const creds = makeCreds({
      async setActiveProject(id) {
        order.push(`set:${id}`);
      },
    });
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(creds, fetch);
    const p = await sdk.useProject("prj_known");
    order.push(`return:${p.projectId}`);
    assert.deepEqual(order, ["set:prj_known", "return:prj_known"]);
    assert.ok(p instanceof ScopedRun402);
  });

  it("does not set the active project when the server rejects the id", async () => {
    const setCalls: string[] = [];
    const creds = makeCreds({
      async setActiveProject(id) {
        setCalls.push(id);
      },
    });
    const { fetch } = mockFetch(() =>
      jsonResponse({ code: "FORBIDDEN", message: "no project access", details: { action: "project.read", required_role: "viewer" } }, 403),
    );
    const sdk = makeSdk(creds, fetch);
    await assert.rejects(
      sdk.useProject("prj_unknown"),
      NotAuthorizedError,
    );
    assert.deepEqual(setCalls, [], "setActiveProject must NOT be called when id lookup fails");
  });

  it("propagates 'provider does not support setActiveProject'", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.useProject("prj_known"),
      (err: unknown) =>
        err instanceof Error && /does not support setActiveProject/.test((err as Error).message),
    );
  });
});

describe("ScopedRun402 wrapper routing", () => {
  it("injects projectId for first-arg methods (projects.getUsage)", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        project_id: "prj_known",
        api_calls: 0,
        storage_bytes: 0,
        tier: "prototype",
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_known");
    await p.projects.getUsage();
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /\/projects\/v1\/admin\/prj_known\/usage$/);
    assert.equal(calls[0]!.headers.Authorization, "Bearer service_xxx");
  });

  it("scoped projects.validateExpose injects project context", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ hasErrors: false, errors: [], warnings: [] }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_known");

    await p.projects.validateExpose({ version: "1", tables: [] });

    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /\/projects\/v1\/admin\/prj_known\/expose\/validate$/);
    assert.equal(calls[0]!.headers.Authorization, "Bearer service_xxx");
  });

  it("scoped apps.upsertInstallState binds the project id", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        id: "ais_123",
        project_id: "prj_known",
        app_key: "kysigned",
        status: "active",
        manifest_digest: "sha256:abc",
        graph_digest: "sha256:def",
        source: {},
        manifest: {},
        resources: {},
        bindings: {},
        last_operation_id: null,
        error: null,
        created_at: "2026-07-02T00:00:00.000Z",
        updated_at: "2026-07-02T00:00:00.000Z",
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_known");

    await p.apps.upsertInstallState({
      app_key: "kysigned",
      status: "active",
      resources: { site: { url: "https://kysigned.run402.com" } },
    });

    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /\/apply\/v1\/app-installs$/);
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[0]!.body)), {
      project_id: "prj_known",
      app_key: "kysigned",
      status: "active",
      resources: { site: { url: "https://kysigned.run402.com" } },
    });
  });

  it("injects project for options-object methods (apply.list)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ operations: [] }));
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_known");
    await p.apply.list();
    assert.equal(calls.length, 1);
    // apply.list calls `apikeyHeaders(client, opts.project)` which loads `prj_known`
    // from creds and sends its anon_key as the "apikey" header.
    assert.equal(calls[0]!.headers.apikey, "anon_xxx");
  });

  it("caller-supplied project overrides the scoped id", async () => {
    const ledger: string[] = [];
    const creds = makeCreds({
      async getProjectCredentials(id: string) {
        ledger.push(`lookup:${id}`);
        if (id === "prj_known") return { anon_key: "anon_known", service_key: "service_known" };
        if (id === "prj_other") return { anon_key: "anon_other", service_key: "service_other" };
        return null;
      },
    });
    const { fetch, calls } = mockFetch(() => jsonResponse({ operations: [] }));
    const sdk = makeSdk(creds, fetch);
    const p = await sdk.project("prj_known");
    await p.apply.list({ project: "prj_other" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.headers.apikey, "anon_other");
    assert.deepEqual(ledger, ["lookup:prj_other"]);
  });

  it("scoped release observability wrappers bind project and preserve overrides", async () => {
    const ledger: string[] = [];
    const creds = makeCreds({
      async getProjectCredentials(id: string) {
        ledger.push(`lookup:${id}`);
        if (id === "prj_known") return { anon_key: "anon_known", service_key: "service_known" };
        if (id === "prj_other") return { anon_key: "anon_other", service_key: "service_other" };
        return null;
      },
    });
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        kind: "release_inventory",
        schema_version: "agent-deploy-observability.v1",
        release_id: "rel_1",
        project_id: "prj_known",
        parent_id: null,
        status: "active",
        manifest_digest: null,
        created_at: null,
        created_by: null,
        activated_at: null,
        superseded_at: null,
        operation_id: null,
        plan_id: null,
        events_url: null,
        effective: true,
        state_kind: "effective",
        site: { paths: [] },
        functions: [],
        secrets: { keys: [] },
        subdomains: { names: [] },
        migrations_applied: [],
      }),
    );
    const sdk = makeSdk(creds, fetch);
    const p = await sdk.project("prj_known");

    await p.apply.getRelease("rel_1");
    await p.apply.getActiveRelease({ project: "prj_other", siteLimit: 3 });

    assert.match(calls[0]!.url, /\/apply\/v1\/releases\/rel_1$/);
    assert.equal(calls[0]!.headers.apikey, "anon_known");
    assert.match(calls[1]!.url, /\/apply\/v1\/releases\/active\?site_limit=3$/);
    assert.equal(calls[1]!.headers.apikey, "anon_other");
    assert.deepEqual(ledger, ["lookup:prj_known", "lookup:prj_other"]);
  });

  it("scoped release diff binds the project id", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        kind: "release_diff",
        schema_version: "agent-deploy-observability.v1",
        from_release_id: null,
        to_release_id: "rel_1",
        is_noop: true,
        summary: "No changes",
        warnings: [],
        migrations: { applied_between_releases: [] },
        site: { added: [], removed: [], changed: [] },
        functions: { added: [], removed: [], changed: [] },
        secrets: { added: [], removed: [] },
        subdomains: { added: [], removed: [] },
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_known");

    await p.apply.diff({ from: "empty", to: "active", limit: 10 });

    assert.match(calls[0]!.url, /\/apply\/v1\/releases\/diff\?from=empty&to=active&limit=10$/);
    assert.equal(calls[0]!.headers.apikey, "anon_xxx");
  });

  it("scoped apply.resolve binds project and preserves explicit overrides", async () => {
    const ledger: string[] = [];
    const creds = makeCreds({
      async getProjectCredentials(id: string) {
        ledger.push(`lookup:${id}`);
        if (id === "prj_known") return { anon_key: "anon_known", service_key: "service_known" };
        if (id === "prj_other") return { anon_key: "anon_other", service_key: "service_other" };
        return null;
      },
    });
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        hostname: "example.com",
        result: 200,
        match: "static_exact",
        authorized: true,
        fallback_state: "not_used",
      }),
    );
    const sdk = makeSdk(creds, fetch);
    const p = await sdk.project("prj_known");

    await p.apply.resolve({ url: "https://example.com/" });
    await p.apply.resolve({ project: "prj_other", host: "other.example", path: "/x" });

    assert.match(calls[0]!.url, /\/apply\/v1\/resolve\?host=example\.com&path=%2F$/);
    assert.equal(calls[0]!.headers.apikey, "anon_known");
    assert.match(calls[1]!.url, /\/apply\/v1\/resolve\?host=other\.example&path=%2Fx$/);
    assert.equal(calls[1]!.headers.apikey, "anon_other");
    assert.deepEqual(ledger, ["lookup:prj_known", "lookup:prj_other"]);
  });

  it("non-id-bearing methods pass through unchanged (projects.list)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ projects: [], has_more: false }));
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_known");
    // list is membership-scoped and project-id-agnostic; the scope's id must
    // not leak into the request (it's a pass-through, not a wrapper).
    await p.projects.list({ org: "11111111-2222-3333-4444-555555555555" });
    assert.equal(calls.length, 1);
    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, "/projects/v1");
    assert.equal(url.searchParams.get("org_id"), "11111111-2222-3333-4444-555555555555");
  });

  it("ProjectCredentialNotFound surfaces unchanged from the scoped client", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_ghost");
    await assert.rejects(
      p.projects.getUsage(),
      (err: unknown) => err instanceof ProjectCredentialNotFound && err.projectId === "prj_ghost",
    );
  });

  it("scoped apply injects spec.project_id", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/apply/v1/plans") && call.method === "POST") {
        return jsonResponse({
          plan_id: "pl_x",
          manifest_digest: "sha256:zero",
          missing_content: [],
          diff: {},
        });
      }
      // commit
      if (call.url.endsWith("/commit") && call.method === "POST") {
        return jsonResponse({ operation_id: "op_x" });
      }
      // poll
      return jsonResponse({
        operation_id: "op_x",
        status: "ready",
        release_id: "rel_x",
        phase: "ready",
      });
    });
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_known");
    // We don't need to assert success — just confirm the plan POST body
    // carried the scoped project in the raw HTTP snake_case shape.
    await p
      .apply({ site: { patch: { delete: ["old.html"] } } })
      .catch(() => undefined);
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"));
    assert.ok(planCall, "expected a plan POST");
    const body = JSON.parse(planCall!.body as string);
    assert.equal(body.spec.project_id, "prj_known");
    assert.equal("project" in body.spec, false);
  });
});

describe("ScopedRun402 type-level guarantees (validated when tsc runs over this file)", () => {
  it("p.apply can omit project_id; (no public r.deploy.apply or r.apply exists)", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_known");

    // The hero callable drops the required `project_id` field — should compile.
    void (() => p.apply({ site: { patch: { delete: ["old.html"] } } }));

    // Per design D5, neither bare `r.apply` nor `r.deploy.apply` is public.
    // The engine is reachable only via _applyEngine (marked @internal).
    // @ts-expect-error r.apply is not a public surface
    void (() => sdk.apply({ project_id: "prj_x" }));
    // @ts-expect-error r.deploy is not a public surface
    void (() => sdk.deploy.apply({ project_id: "prj_x" }));

    // Caller-supplied project_id on the scoped hero is fine and overrides.
    void (() => p.apply({ project_id: "prj_other" }));
  });
});

describe("ScopedRun402 drift protection", () => {
  // A method is "project-scoped" if its first parameter is the project id, OR
  // its options object includes project_id/project. This list enumerates the
  // methods that are intentionally NOT scoped — anything else on a wrapped
  // namespace must have a corresponding wrapper.
  const nonScopedMethods: Record<string, Set<string>> = {
    projects: new Set(["provision", "list", "getQuote", "use", "active"]),
    apps: new Set(["browse", "fork", "getApp"]),
    ai: new Set(["generateImage"]),
    contracts: new Set(["read"]),
    // The following namespaces are project-scoped end-to-end:
    auth: new Set(),
    assets: new Set(),
    domains: new Set(),
    // resolveMailbox, listMailboxEnvelope, pickMailbox, pickDefaultOutboundMailbox,
    // and cacheMailbox are
    // TS-private helpers — JS runtime sees them on the prototype, so list them
    // here so the drift test ignores them.
    email: new Set([
      "resolveMailbox",
      "listMailboxEnvelope",
      "pickMailbox",
      "pickDefaultOutboundMailbox",
      "cacheMailbox",
    ]),
    functions: new Set(),
    jobs: new Set(),
    secrets: new Set(),
    subdomains: new Set(),
    grants: new Set(),
    push: new Set(),
    appRepos: new Set(),
  };

  // Namespaces that exist on Run402 but are NOT exposed on ScopedRun402:
  const unscopedNamespaces = new Set([
    "service",
    "tier",
    "auth", // auth IS scoped — but listed below
    "billing",
    "admin",
    "assets",
    "ai",
    "subdomains",
    "domains",
    "secrets",
    "auth",
    "contracts",
    // `_applyEngine` is the internal apply engine (renamed from `deploy`
    // in v1.48). Surface is reachable via `r.project(id).apply` callable
    // hero; the engine itself isn't a user-facing namespace.
    "_applyEngine",
    "email",
    "functions",
    "jobs",
    "apps",
    "projects",
    "sites", // Sites class is empty — intentionally not exposed on ScopedRun402
    "ci", // CI binding lifecycle is intentionally unscoped in v1.
    "session", // a person's sign-in session — not project-scoped.
    "writeApproval", // the write-approval ceremony — scoped by its own action + target.
    "me", // the caller's own account reads — not project-scoped.
    "org", // org membership is organization-scoped, not project-scoped.
    "rooms", // rooms are organization-scoped; the project connection is forProject(), not r.project(id).
    // `grants` IS project-scoped (exposed as r.project(id).grants) — checked below.
  ]);

  it("every project-scoped method on Run402 has a ScopedRun402 wrapper", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    const p = await sdk.project("prj_known");

    const namespacesToCheck: Array<keyof typeof nonScopedMethods> = [
      "projects",
      "apps",
      "ai",
      "auth",
      "assets",
      "contracts",
      "domains",
      "email",
      "functions",
      "jobs",
      "secrets",
      "subdomains",
      "grants",
      "push",
      "appRepos",
    ];

    const missing: string[] = [];
    for (const nsName of namespacesToCheck) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ns = (sdk as any)[nsName];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const scoped = (p as any)[nsName];
      if (!ns || !scoped) {
        missing.push(`namespace ${String(nsName)}: missing on Run402 or ScopedRun402`);
        continue;
      }
      const proto = Object.getPrototypeOf(ns);
      const methods = Object.getOwnPropertyNames(proto).filter(
        (m) => m !== "constructor" && typeof proto[m] === "function",
      );
      const exempt = nonScopedMethods[nsName] ?? new Set<string>();
      for (const method of methods) {
        // skip exempt methods (non-project-scoped)
        if (exempt.has(method)) continue;
        // skip private methods (start with `_` or shown as private at runtime)
        if (method.startsWith("_") || method.startsWith("#")) continue;
        if (typeof scoped[method] !== "function") {
          missing.push(`${String(nsName)}.${method}`);
        }
      }
    }

    assert.deepEqual(missing, [], `Missing scoped wrappers: ${missing.join(", ")}`);
  });

  it("unscopedNamespaces variable is documented but unused at runtime", () => {
    // Placeholder — keeps the intent visible without a runtime assertion the
    // test would have to update on every namespace addition.
    assert.ok(unscopedNamespaces.size > 0);
  });
});
