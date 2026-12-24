/**
 * Unit tests for the `projects` namespace. Each test mocks `fetch` via a
 * custom implementation passed to `new Run402()`. Verifies URL, method,
 * headers, body composition, and response parsing per method.
 */

import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";

import { Run402 } from "../index.js";
import {
  LocalError,
  NotAuthorizedError,
  ProjectCredentialNotFound,
  ProjectNotFound,
  PaymentRequired,
  Run402Error,
  Unauthorized,
} from "../errors.js";
import type { CredentialsProvider } from "../credentials.js";
import type { UsageReport } from "./projects.types.js";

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

describe("projects.provision idempotency", () => {
  const provisionBody = { project_id: "prj_new", anon_key: "a", service_key: "s", schema_slot: "s_0001" };

  it("sends the Idempotency-Key header when idempotencyKey is provided", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(provisionBody));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.projects.provision({ name: "my-app", idempotencyKey: "provision:my-app" });
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["Idempotency-Key"], "provision:my-app");
  });

  it("omits the Idempotency-Key header when no key is provided", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(provisionBody));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.projects.provision({});
    assert.equal(calls[0]!.headers["Idempotency-Key"], undefined);
  });
});

describe("projects.provision", () => {
  it("POSTs /projects/v1 with the requested tier and name", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        project_id: "prj_new",
        anon_key: "anon_new",
        service_key: "service_new",
        schema_slot: "s_0042",
      }),
    );
    const creds = makeCreds();
    const sdk = makeSdk(creds, fetch);
    const result = await sdk.projects.provision({ name: "my-app" });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { name: "my-app" });
    assert.deepEqual(result, {
      project_id: "prj_new",
      anon_key: "anon_new",
      service_key: "service_new",
      schema_slot: "s_0042",
    });
  });

  it("persists keys via the credential provider after success", async () => {
    const saved: Array<{ id: string; project: unknown }> = [];
    const activeSet: string[] = [];
    const creds = makeCreds({
      async saveProject(id, project) {
        saved.push({ id, project });
      },
      async setActiveProject(id) {
        activeSet.push(id);
      },
    });
    const { fetch } = mockFetch(() =>
      jsonResponse({
        project_id: "prj_new",
        anon_key: "anon_new",
        service_key: "service_new",
        schema_slot: "s_1",
      }),
    );
    const sdk = makeSdk(creds, fetch);
    await sdk.projects.provision({});

    assert.deepEqual(saved, [
      { id: "prj_new", project: { anon_key: "anon_new", service_key: "service_new" } },
    ]);
    assert.deepEqual(activeSet, ["prj_new"]);
  });

  it("persists Core static endpoint as the local site URL when returned", async () => {
    const saved: Array<{ id: string; project: unknown }> = [];
    const creds = makeCreds({
      async saveProject(id, project) {
        saved.push({ id, project });
      },
    });
    const { fetch } = mockFetch(() =>
      jsonResponse({
        project_id: "prj_core",
        anon_key: "anon_core",
        service_key: "service_core",
        schema_slot: "project_core",
        endpoints: {
          rest_url: "http://core.local/rest/v1",
          static_base_url: "http://core.local/projects/v1/prj_core/static",
          storage_base_url: "http://core.local/projects/v1/prj_core/storage",
        },
      }),
    );
    const sdk = makeSdk(creds, fetch);
    await sdk.projects.provision({ name: "core-app" });

    assert.deepEqual(saved, [
      {
        id: "prj_core",
        project: {
          anon_key: "anon_core",
          service_key: "service_core",
          site_url: "http://core.local/projects/v1/prj_core/static",
        },
      },
    ]);
  });

  it("throws PaymentRequired on 402 and does not persist", async () => {
    const saved: unknown[] = [];
    const creds = makeCreds({
      async saveProject(id, project) {
        saved.push({ id, project });
      },
    });
    const { fetch } = mockFetch(() =>
      jsonResponse({ message: "pay up", x402: { price: "$0.30" } }, 402),
    );
    const sdk = makeSdk(creds, fetch);
    await assert.rejects(sdk.projects.provision({}), PaymentRequired);
    assert.deepEqual(saved, []);
  });

  it("omits undefined fields from the request body", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        project_id: "prj_new",
        anon_key: "a",
        service_key: "s",
        schema_slot: "x",
      }),
    );
    const creds = makeCreds();
    const sdk = makeSdk(creds, fetch);
    await sdk.projects.provision({});
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {});
  });
});

describe("projects.delete", () => {
  it("DELETEs as the caller's principal when no local credentials are cached", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ status: "purged" }, 200));
    const creds = makeCreds();
    const sdk = makeSdk(creds, fetch);
    await sdk.projects.delete("prj_missing");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
  });

  it("DELETEs /projects/v1/:id as the caller's principal and removes locally", async () => {
    const removed: string[] = [];
    const creds = makeCreds({
      async removeProject(id) {
        removed.push(id);
      },
    });
    const { fetch, calls } = mockFetch(() => jsonResponse({ status: "purged" }));
    const sdk = makeSdk(creds, fetch);
    await sdk.projects.delete("prj_known");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known");
    assert.equal(calls[0]!.method, "DELETE");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
    assert.deepEqual(removed, ["prj_known"]);
  });
});

describe("projects.get", () => {
  const detail = {
    project_id: "prj_known",
    public_id: "p_abc123",
    name: "My Site",
    org_id: "org_1",
    tier: "prototype",
    effective_status: "active",
    organization_lifecycle_state: "active",
    site_url: null,
    custom_domains: [],
    last_deploy: null,
    mailbox: ["hello@p-abc123.mail.run402.com"],
    usage: { api_calls: 5, storage_bytes: 100, api_calls_limit: 1000, storage_bytes_limit: 10000 },
    created_at: "2026-01-01T00:00:00Z",
  };

  it("GETs /projects/v1/:id and parses the ProjectDetail, preserving explicit nulls", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(detail));
    const sdk = makeSdk(makeCreds(), fetch);
    const got = await sdk.projects.get("prj_known");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].url, "https://api.example.test/projects/v1/prj_known");
    assert.equal(got.public_id, "p_abc123");
    assert.equal(got.site_url, null);
    assert.equal(got.last_deploy, null);
    assert.deepEqual(got.mailbox, ["hello@p-abc123.mail.run402.com"]);
    assert.equal(got.usage.api_calls_limit, 1000);
    assert.equal(got.usage.storage_bytes_limit, 10000);
  });

  it("works for a project absent from the local keystore (no ProjectNotFound)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ ...detail, project_id: "prj_unknown" }));
    const sdk = makeSdk(makeCreds(), fetch);
    const got = await sdk.projects.get("prj_unknown");
    assert.equal(got.project_id, "prj_unknown");
    assert.equal(calls[0].url, "https://api.example.test/projects/v1/prj_unknown");
  });

  it("carries no key material in the result", async () => {
    const { fetch } = mockFetch(() => jsonResponse(detail));
    const sdk = makeSdk(makeCreds(), fetch);
    const got = (await sdk.projects.get("prj_known")) as Record<string, unknown>;
    assert.equal(got.anon_key, undefined);
    assert.equal(got.service_key, undefined);
  });

  it("maps a generic 403 to Unauthorized, never ProjectNotFound", async () => {
    const { fetch } = mockFetch(() => jsonResponse({ message: "forbidden" }, 403));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      () => sdk.projects.get("prj_x"),
      (err: unknown) => {
        assert.ok(err instanceof Unauthorized, "expected Unauthorized");
        assert.ok(!(err instanceof ProjectNotFound), "must not be ProjectNotFound");
        return true;
      },
    );
  });

  it("maps the gateway's role refusal to NotAuthorizedError, never ProjectNotFound", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse({ code: "FORBIDDEN", message: "Not authorized for this project action", details: { action: "project.read", required_role: "viewer", required_capability: "read", reason: "forbidden" } }, 403),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      () => sdk.projects.get("prj_x"),
      (err: unknown) => {
        assert.ok(err instanceof NotAuthorizedError, "expected NotAuthorizedError");
        assert.equal(err.requiredRole, "viewer");
        assert.ok(!(err instanceof ProjectNotFound), "must not be ProjectNotFound");
        return true;
      },
    );
  });

  it("is exposed on the scoped client as r.project(id).projects.get()", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(detail));
    const sdk = makeSdk(makeCreds(), fetch);
    const scoped = await sdk.project("prj_known");
    await scoped.projects.get();
    assert.equal(calls[0].url, "https://api.example.test/projects/v1/prj_known");
  });
});

describe("projects.list", () => {
  it("GETs the membership-scoped /projects/v1 with SIWX by default (cold-start path)", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ projects: [], has_more: false, next_cursor: null }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.list();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1");
    assert.equal(calls[0]!.method, "GET");
    // SIWX wallet auth from the credential provider (mandatory server-side).
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.deepEqual(result, { projects: [], has_more: false, next_cursor: null });
  });

  it("passes ?org_id, ?limit, and ?after for the filtered, paginated read", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ projects: [], has_more: true, next_cursor: "prj_cursor" }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.list({
      org: "11111111-2222-3333-4444-555555555555",
      limit: 25,
      cursor: "prj_prev",
    });

    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, "/projects/v1");
    assert.equal(url.searchParams.get("org_id"), "11111111-2222-3333-4444-555555555555");
    assert.equal(url.searchParams.get("limit"), "25");
    assert.equal(url.searchParams.get("after"), "prj_prev");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(result.has_more, true);
    assert.equal(result.next_cursor, "prj_cursor");
  });

  it("surfaces the named, domain-aware row shape", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse({
        projects: [
          {
            id: "prj_1777563179844_1095",
            name: "kychon-port-olddominionboatclub-com",
            tier: "prototype",
            site_url: "https://port.run402.com",
            custom_domains: ["www.olddominionboatclub.com"],
            status: "active",
            effective_status: "active",
            organization_lifecycle_state: "active",
            lease_perpetual: false,
            org_id: "11111111-2222-3333-4444-555555555555",
            created_by: "99999999-8888-7777-6666-555555555555",
            created_at: "2026-04-30T15:32:59.891Z",
            deleted_at: null,
            archived_at: null,
          },
        ],
        has_more: false,
        next_cursor: null,
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.list();

    assert.equal(result.projects.length, 1);
    const item = result.projects[0]!;
    assert.equal(item.id, "prj_1777563179844_1095");
    assert.equal(item.name, "kychon-port-olddominionboatclub-com");
    assert.equal(item.site_url, "https://port.run402.com");
    assert.deepEqual(item.custom_domains, ["www.olddominionboatclub.com"]);
    assert.equal(item.status, "active");
    assert.equal(item.org_id, "11111111-2222-3333-4444-555555555555");
    assert.equal(item.created_at, "2026-04-30T15:32:59.891Z");
  });

  it("reads every organization's projects with a sign-in session token for { all: true }", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        projects: [
          {
            id: "prj_a",
            name: "alpha",
            site_url: null,
            custom_domains: [],
            status: "active",
            org_id: "11111111-2222-3333-4444-555555555555",
            created_at: "2026-04-30T15:32:59.891Z",
          },
        ],
        scope: "principal",
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.list({ all: true, token: "cps_tok" });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/agent/v1/me/projects");
    assert.equal(calls[0]!.method, "GET");
    // The sign-in session bearer overrides SIWX; provider auth is not injected.
    assert.equal(calls[0]!.headers["Authorization"], "Bearer cps_tok");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
    assert.equal(result.scope, "principal");
    assert.equal(result.projects[0]!.name, "alpha");
  });

  it("{ all: true } without a token uses SIWX wallet auth (single-wallet slice)", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ projects: [], scope: "wallet" }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.list({ all: true });

    assert.equal(calls[0]!.url, "https://api.example.test/agent/v1/me/projects");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
    assert.equal(result.scope, "wallet");
  });

  it("rejects { all, org } together before requesting (mutually exclusive)", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for mutually-exclusive all+org");
    });
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.projects.list({ all: true, org: "11111111-2222-3333-4444-555555555555" }),
      (err: unknown) =>
        err instanceof LocalError &&
        err.context === "listing projects" &&
        /mutually exclusive/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("propagates Unauthorized from the gateway (e.g. no local wallet configured)", async () => {
    const { fetch } = mockFetch(() => jsonResponse({ message: "auth required" }, 401));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.projects.list(),
      (err: unknown) => err instanceof Run402Error && err.context === "listing projects",
    );
  });
});

describe("projects.rename", () => {
  it("PATCHes /projects/v1/:id with the new name and SIWX auth", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ project_id: "prj_known", name: "My Site" }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.rename("prj_known", "My Site");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known");
    assert.equal(calls[0]!.method, "PATCH");
    // Authorize-before-reveal endpoint — caller auth (not a service key).
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { name: "My Site" });
    assert.deepEqual(result, { project_id: "prj_known", name: "My Site" });
  });

  it("propagates Unauthorized (authorize-before-reveal 403) without a keystore lookup", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ message: "not authorized" }, 403));
    // Note: prj_missing is NOT in the keystore — rename must still hit the wire
    // (caller-authed), unlike delete which short-circuits on a missing key.
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.projects.rename("prj_missing", "x"),
      (err: unknown) => err instanceof Run402Error && err.context === "renaming project",
    );
    assert.equal(calls.length, 1);
  });

  it("propagates a 400 on an invalid name", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse({ error: { code: "VALIDATION_ERROR", message: "name too long" } }, 400),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.projects.rename("prj_known", "x".repeat(500)),
      (err: unknown) => err instanceof Run402Error && err.context === "renaming project",
    );
  });
});

describe("projects.setRepoName", () => {
  it("POSTs /projects/v1/:id/repo-name with the new name (repo-first-onramp design D6)", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ project_id: "prj_known", repo_name: "my-notes", previous_repo_name: null }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.setRepoName("prj_known", "my-notes");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/repo-name");
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { name: "my-notes" });
    assert.deepEqual(result, { project_id: "prj_known", repo_name: "my-notes", previous_repo_name: null });
  });

  it("propagates REPO_NAME_TAKEN unchanged", async () => {
    const { fetch } = mockFetch(() => jsonResponse({ code: "REPO_NAME_TAKEN", message: "already claimed" }, 409));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.projects.setRepoName("prj_known", "taken-name"),
      (err: unknown) => err instanceof Run402Error && (err as Run402Error & { code?: string }).code === "REPO_NAME_TAKEN",
    );
  });
});

describe("projects.listTenantPayments", () => {
  const payment = {
    payment_id: "pay_1",
    status: "settled",
    org_id: "org_1",
    project_id: "prj_known",
    release_id: "rel_1",
    route_pattern: "/api/credits",
    route_method: "POST",
    route_target_function: "credits",
    amount_usd_micros: 250000,
    settled_amount_usd_micros: 250000,
    network: "base",
    asset: "USDC",
    asset_address: null,
    payer: "0xpayer",
    pay_to: "0xpayto",
    scheme: "x402",
    scheme_version: "1",
    facilitator: "run402",
    settlement_reference: "settle_1",
    settlement_tx_hash: "0xtx",
    request_id: "req_1",
    host: "app.example.com",
    path: "/api/credits",
    operation_id: "op_1",
    attempts: 1,
    last_error_code: null,
    last_error_message: null,
    next_reconcile_at: null,
    last_reconciled_at: null,
    reconciliation_attempts: 0,
    reuse_expires_at: null,
    last_seen_at: "2026-07-07T12:00:00.000Z",
    created_at: "2026-07-07T12:00:00.000Z",
    updated_at: "2026-07-07T12:00:01.000Z",
    settled_at: "2026-07-07T12:00:01.000Z",
  };

  it("GETs the project tenant payment page with filters", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ project_id: "prj_known", payments: [payment], has_more: true, next_cursor: "cur_1" }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.listTenantPayments("prj_known", {
      limit: 25,
      after: "cur_0",
      status: "settled",
    });

    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, "/projects/v1/prj_known/tenant-payments");
    assert.equal(url.searchParams.get("limit"), "25");
    assert.equal(url.searchParams.get("after"), "cur_0");
    assert.equal(url.searchParams.get("status"), "settled");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(result.payments[0]!.payment_id, "pay_1");
    assert.equal(result.payments[0]!.org_id, "org_1");
    assert.equal(result.next_cursor, "cur_1");
  });

  it("is exposed on the scoped client as r.project(id).projects.listTenantPayments()", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ project_id: "prj_known", payments: [], has_more: false, next_cursor: null }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const scoped = await sdk.project("prj_known");
    const result = await scoped.projects.listTenantPayments();

    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/tenant-payments");
    assert.deepEqual(result.payments, []);
  });
});

describe("projects.getUsage", () => {
  it("GETs /projects/v1/admin/:id/usage with service key", async () => {
    // Mirrors the live gateway shape for a leased organization.
    const wire: UsageReport = {
      project_id: "prj_known",
      tier: "hobby",
      org_id: "org_known",
      api_calls: 10,
      api_calls_limit: 1000,
      storage_bytes: 1024,
      storage_limit_bytes: 1048576,
      storage_limit: "1 MB",
      status: "active",
      lease_expires_at: "2026-11-14T00:00:00.000Z",
      lease_perpetual: false,
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(wire));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.getUsage("prj_known");

    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/admin/prj_known/usage");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.deepEqual(result, wire);
  });

  it("reports a perpetual lease as lease_perpetual: true with lease_expires_at: null", async () => {
    const wire: UsageReport = {
      project_id: "prj_known",
      tier: "prototype",
      org_id: "org_known",
      api_calls: 0,
      api_calls_limit: 500000,
      storage_bytes: 0,
      storage_limit_bytes: 250000000,
      storage_limit: "250 MB",
      status: "active",
      lease_expires_at: null,
      lease_perpetual: true,
    };
    const { fetch } = mockFetch(() => jsonResponse(wire));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.getUsage("prj_known");

    assert.equal(result.lease_perpetual, true);
    assert.equal(result.lease_expires_at, null);
  });

  it("throws ProjectCredentialNotFound for missing local credentials before hitting the network", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}, 200));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.projects.getUsage("prj_missing"), ProjectCredentialNotFound);
    assert.equal(calls.length, 0);
  });
});

describe("projects.getSchema", () => {
  it("GETs /projects/v1/admin/:id/schema and returns tables", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        schema: "tenant_42",
        tables: [
          {
            name: "users",
            columns: [
              { name: "id", type: "uuid", nullable: false, default_value: null },
            ],
            constraints: [],
            rls_enabled: false,
            policies: [],
          },
        ],
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.getSchema("prj_known");

    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/admin/prj_known/schema");
    assert.equal(result.schema, "tenant_42");
    assert.equal(result.tables.length, 1);
    assert.equal(result.tables[0]!.name, "users");
  });
});

describe("projects.getQuote", () => {
  it("GETs /tiers/v1 without auth", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        tiers: {
          prototype: { price: "0", lease_days: null, storage_bytes: 100_000_000, storage: "100 MB", source_bytes: 1_000_000_000, source: "1 GB", api_calls: 10000, max_functions: 15, description: "test" },
        },
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.getQuote();

    assert.equal(calls[0]!.url, "https://api.example.test/tiers/v1");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
    assert.ok(result.tiers.prototype);
  });

  it("exposes auth field on result and max_functions/description on tier items", async () => {
    // Mirrors the live gateway shape — quote includes per-tier max_functions
    // and description, plus a top-level auth block of opaque shape.
    const { fetch } = mockFetch(() =>
      jsonResponse({
        tiers: {
          prototype: {
            price: "$0.10",
            lease_days: null,
            storage_bytes: 250_000_000,
            storage: "250 MB",
            source_bytes: 1_000_000_000,
            source: "1 GB",
            api_calls: 500000,
            max_functions: 15,
            description: "Prototype tier (FREE) — 250 MB storage, 1 GB vault, 500k API calls.",
          },
        },
        auth: { challenge: "test-challenge", expires_at: "2026-05-01T00:00:00Z" },
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.getQuote();

    assert.equal(result.tiers.prototype!.max_functions, 15);
    assert.equal(
      result.tiers.prototype!.description,
      "Prototype tier (FREE) — 250 MB storage, 1 GB vault, 500k API calls.",
    );
    assert.ok(result.auth, "auth field is exposed on the result");
    assert.equal((result.auth as Record<string, unknown>).challenge, "test-challenge");
  });
});

describe("projects admin helpers (SDK/CLI parity)", () => {
  it("runs SQL via the same admin endpoint as the CLI (GH-181) and returns the wire envelope verbatim", async () => {
    const wireBody = {
      status: "ok",
      schema: "p0001",
      rows: [{ ok: true }],
      row_count: 1,
      fields: [{ name: "ok", type: "bool" }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(wireBody));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.sql("prj_known", "SELECT $1::int AS n", [42]);

    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/sql");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[0]!.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      sql: "SELECT $1::int AS n",
      params: [42],
    });
    // Uniform-JSON contract: the SDK passes the gateway body through verbatim
    // (snake_case row_count) — no camelCase renaming layer.
    assert.deepEqual(result, wireBody);
  });

  it("runs a SQL batch with an explicit transaction", async () => {
    const wireBody = { status: "ok", schema: "p0001", transaction: "each", results: [{ index: 0, status: "ok", command: "SELECT", rows: [], row_count: 0, fields: [] }], warnings: [] };
    const { fetch, calls } = mockFetch(() => jsonResponse(wireBody));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.sqlBatch("prj_known", [{ sql: "SELECT 1" }], { transaction: "each" });
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/sql/batch");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx", "goes as the caller's principal");
    assert.equal(calls[0]!.headers["Authorization"], undefined, "no project key is sent");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { statements: [{ sql: "SELECT 1" }], transaction: "each" });
    assert.deepEqual(result, wireBody);
    await sdk.project("prj_known").projects.sqlBatch([{ sql: "SELECT 2" }]);
    assert.deepEqual(JSON.parse(calls[1]!.body as string), { statements: [{ sql: "SELECT 2" }], transaction: "all" });
  });

  it("runs raw SQL as text/plain when no params are provided (GH-181)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ rows: [], row_count: 0 }));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.projects.sql("prj_known", "SELECT 1");

    assert.equal(calls[0]!.headers["Content-Type"], "text/plain");
    assert.equal(calls[0]!.body, "SELECT 1");
  });

  it("normalizes native permission denial without changing body/status or inferring RLS", async () => {
    const body = { code: "42501", message: "permission denied for table lights" };
    const { fetch } = mockFetch(() => jsonResponse(body, 401));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(() => sdk.projects.rest("prj_known", "lights", { method: "POST", body: {} }), (error: any) => {
      assert.equal(error.code, "REST_PERMISSION_DENIED");
      assert.equal(error.status, 401);
      assert.deepEqual(error.body, body);
      assert.deepEqual(error.details, { source: "postgrest", upstream_status: 401, upstream_code: "42501", method: "POST", relation: "lights" });
      return true;
    });
  });

  it("queries project REST tables with the anon key (GH-181)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse([{ id: 1 }]));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.rest("prj_known", "todos", { query: "select=id&limit=1" });

    assert.equal(calls[0]!.url, "https://api.example.test/rest/v1/todos?select=id&limit=1");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer anon_xxx");
    assert.deepEqual(result, [{ id: 1 }]);
  });

  it("does not double-prefix REST query strings that already include ?", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse([{ id: 1 }]));
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.projects.restResponse("prj_known", "todos", { query: "?select=*" });

    assert.equal(calls[0]!.url, "https://api.example.test/rest/v1/todos?select=*");
  });

  it("can return project REST status metadata for CLI/MCP shims", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ ok: true }, 201));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.restResponse("prj_known", "todos", {
      method: "POST",
      body: { name: "ship it" },
      keyType: "service",
    });

    // service key routes through the project's service REST path (the gateway
    // rejects service_role on /rest/v1/*); anon keys keep the public /rest/v1/ path.
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/rest/todos");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["apikey"], "service_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.equal(calls[0]!.headers["Prefer"], "return=representation");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { name: "ship it" });
    assert.deepEqual(result, { status: 201, body: { ok: true } });
  });

  it("applies and fetches expose manifests (GH-181)", async () => {
    const seen: FetchCall[] = [];
    const { fetch } = mockFetch((call) => {
      seen.push(call);
      if (call.method === "POST") return jsonResponse({ status: "ok" });
      return jsonResponse({ version: "1", tables: [] });
    });
    const sdk = makeSdk(makeCreds(), fetch);
    const manifest = { version: "1", tables: [] };

    assert.deepEqual(await sdk.projects.applyExpose("prj_known", manifest), { status: "ok" });
    assert.deepEqual(await sdk.projects.getExpose("prj_known"), manifest);

    assert.equal(seen[0]!.url, "https://api.example.test/projects/v1/admin/prj_known/expose");
    assert.equal(seen[0]!.method, "POST");
    assert.equal(seen[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.deepEqual(JSON.parse(seen[0]!.body as string), manifest);
    assert.equal(seen[1]!.url, "https://api.example.test/projects/v1/admin/prj_known/expose");
    assert.equal(seen[1]!.method, "GET");
  });

  it("validates expose manifests without project context using wallet auth", async () => {
    const validation = {
      hasErrors: true,
      errors: [
        {
          type: "missing-table",
          severity: "error",
          detail: "Table todos does not exist.",
          fix: "Create the table or remove it from the manifest.",
        },
      ],
      warnings: [],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(validation));
    const sdk = makeSdk(makeCreds(), fetch);
    const manifest = { version: "1", tables: [{ table: "todos" }] };

    const result = await sdk.projects.validateExpose(manifest, {
      migrationSql: "create table todos (id bigint primary key);",
    });

    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/expose/validate");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      manifest,
      migration_sql: "create table todos (id bigint primary key);",
    });
    assert.deepEqual(result, validation);
  });

  it("validates expose manifests against a project with service-key auth", async () => {
    const validation = { hasErrors: false, errors: [], warnings: [] };
    const { fetch, calls } = mockFetch(() => jsonResponse(validation));
    const sdk = makeSdk(makeCreds(), fetch);

    const result = await sdk.projects.validateExpose('{"version":"1","tables":[]}', {
      project: "prj_known",
    });

    assert.equal(
      calls[0]!.url,
      "https://api.example.test/projects/v1/admin/prj_known/expose/validate",
    );
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      manifest: { version: "1", tables: [] },
    });
    assert.deepEqual(result, validation);
  });

  it("returns a validation result for invalid JSON string manifests", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);

    const result = await sdk.projects.validateExpose("{ bad json");

    assert.equal(calls.length, 0);
    assert.equal(result.hasErrors, true);
    assert.equal(result.warnings.length, 0);
    assert.equal(result.errors[0]!.type, "schema-shape");
    assert.match(result.errors[0]!.detail, /invalid/i);
  });

  it("uses structured error paths for project validation operational failures", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.projects.validateExpose({ version: "1" }, { project_id: "prj_missing" }),
      ProjectCredentialNotFound,
    );
    assert.equal(calls.length, 0);
  });

  it("exposes project-admin role helpers under the projects namespace (GH-181)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ status: "ok" }));
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.projects.promoteUser("prj_known", "admin@example.com");
    await sdk.projects.demoteUser("prj_known", "admin@example.com");

    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/admin/prj_known/promote-user");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { email: "admin@example.com" });
    assert.equal(calls[1]!.url, "https://api.example.test/projects/v1/admin/prj_known/demote-user");
  });
});

describe("projects.info / .keys / .use / .active (local)", () => {
  it("info returns stored keys + id without any fetch", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    const info = await sdk.projects.info("prj_known");
    assert.equal(info.project_id, "prj_known");
    assert.equal(info.anon_key, "anon_xxx");
    assert.equal(calls.length, 0);
  });

  it("info throws ProjectCredentialNotFound for missing local credentials", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.projects.info("prj_missing"), ProjectCredentialNotFound);
  });

  it("keys returns just the stored keys", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    const keys = await sdk.projects.keys("prj_known");
    assert.deepEqual(keys, { anon_key: "anon_xxx", service_key: "service_xxx" });
  });

  it("use calls setActiveProject on the provider", async () => {
    const active: string[] = [];
    const creds = makeCreds({
      async setActiveProject(id) {
        active.push(id);
      },
    });
    const { fetch, calls } = mockFetch(() => jsonResponse({ project_id: "prj_known" }));
    const sdk = makeSdk(creds, fetch);
    await sdk.projects.use("prj_known");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known");
    assert.deepEqual(active, ["prj_known"]);
  });

  it("use throws when provider does not support setActiveProject", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.projects.use("prj_known"),
      (err: unknown) => err instanceof Error && /does not support setActiveProject/.test((err as Error).message),
    );
  });

  it("active returns null when provider does not track active project", async () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    assert.equal(await sdk.projects.active(), null);
  });

  it("active returns the id when the provider supports it", async () => {
    const creds = makeCreds({
      async getActiveProject() {
        return "prj_known";
      },
    });
    const { fetch } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(creds, fetch);
    assert.equal(await sdk.projects.active(), "prj_known");
  });
});

describe("projects database reads without a cached key (run402-private#827)", () => {
  const wireBody = {
    status: "ok",
    schema: "p0042",
    rows: [{ pages: "12" }],
    row_count: 1,
    fields: [{ name: "pages", type: "int8" }],
    statements: [{ command: "SELECT", row_count: 1 }],
    warnings: [],
  };

  it("sql goes as the caller's principal on the same route when no key is cached", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(wireBody));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.sql("prj_unknown", "SELECT count(*) AS pages FROM pages");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_unknown/sql");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx", "provider auth applies");
    assert.equal(calls[0]!.headers["Authorization"], undefined, "no project key is sent");
    assert.equal(calls[0]!.body, "SELECT count(*) AS pages FROM pages");
    assert.deepEqual(result, wireBody);
  });

  it("the caller's principal goes even when a key is cached (principal-first)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(wireBody));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.projects.sql("prj_known", "SELECT 1");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
  });

  it("projectAuth: service_key sends the cached key instead", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(wireBody));
    const sdk = new Run402({ apiBase: "https://api.example.test", credentials: makeCreds(), fetch, projectAuth: "service_key" });
    await sdk.projects.sql("prj_known", "SELECT 1");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
  });

  it("a machine with no principal sends the cached key", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(wireBody));
    const sdk = makeSdk(makeCreds({ async getAuth() { return null; } }), fetch);
    await sdk.projects.sql("prj_known", "SELECT 1");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
  });

  // D-project-sql-endpoint-41: the batch chooses its credential as sql does.
  const batchBody = { status: "ok", schema: "p0001", transaction: "all", results: [], warnings: [] };

  it("sqlBatch goes as the caller's principal, with no key cached or one cached", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(batchBody));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.projects.sqlBatch("prj_unknown", [{ sql: "SELECT 1" }]);
    await sdk.projects.sqlBatch("prj_known", [{ sql: "SELECT 1" }]);
    for (const call of calls) {
      assert.equal(call.url.endsWith("/sql/batch"), true);
      assert.equal(call.headers["SIGN-IN-WITH-X"], "test-siwx");
      assert.equal(call.headers["Authorization"], undefined, "no project key is sent");
    }
  });

  it("sqlBatch with projectAuth: service_key sends the cached key instead", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(batchBody));
    const sdk = new Run402({ apiBase: "https://api.example.test", credentials: makeCreds(), fetch, projectAuth: "service_key" });
    await sdk.projects.sqlBatch("prj_known", [{ sql: "SELECT 1" }]);
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
  });

  it("sqlBatch on a machine with no principal sends the cached key", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(batchBody));
    const sdk = makeSdk(makeCreds({ async getAuth() { return null; } }), fetch);
    await sdk.projects.sqlBatch("prj_known", [{ sql: "SELECT 1" }]);
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
  });

  it("readOnly sends read_only: true as JSON, for either path", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(wireBody));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.projects.sql("prj_unknown", "SELECT 1", undefined, { readOnly: true });
    await sdk.projects.sql("prj_known", "SELECT $1::int", [1], { readOnly: true });
    await sdk.project("prj_known").projects.sql("SELECT 2", undefined, { readOnly: true });
    assert.equal(calls[0]!.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { sql: "SELECT 1", read_only: true });
    assert.deepEqual(JSON.parse(calls[1]!.body as string), { sql: "SELECT $1::int", params: [1], read_only: true });
    assert.deepEqual(JSON.parse(calls[2]!.body as string), { sql: "SELECT 2", read_only: true });
  });

  it("a principal denial surfaces the gateway's recovery next_actions", async () => {
    const denial = {
      message: "Not authorized for this project action",
      code: "FORBIDDEN",
      details: { action: "project.database.read", required_role: "viewer" },
      next_actions: [{ type: "request_access", why: "Ask an owner or admin for the viewer role" }],
    };
    const { fetch } = mockFetch(() => jsonResponse(denial, 403));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.projects.sql("prj_unknown", "SELECT 1"), (err: unknown) => {
      assert.ok(err instanceof NotAuthorizedError);
      assert.ok(!(err instanceof ProjectCredentialNotFound), "never a local cache miss");
      assert.equal((err as Run402Error).code, "FORBIDDEN");
      assert.equal((err as Run402Error).nextActions?.[0]?.type, "request_access");
      return true;
    });
  });

  it("getSchema goes as the caller's principal when no key is cached", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ schema: "p0042", tables: [] }));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.projects.getSchema("prj_unknown");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/admin/prj_unknown/schema");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
    assert.deepEqual(result, { schema: "p0042", tables: [] });
  });

  it("rest goes as the caller's principal on the project REST route when no key is cached", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse([{ id: 1 }]));
    const sdk = makeSdk(makeCreds(), fetch);
    const rows = await sdk.projects.rest("prj_unknown", "kychon_install", { query: "select=import_source" });
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_unknown/rest/kychon_install?select=import_source");
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[0]!.headers["apikey"], undefined);
    assert.equal(calls[0]!.headers["Authorization"], undefined);
    assert.deepEqual(rows, [{ id: 1 }]);
  });

  it("rest with a cached key keeps the anon default on /rest/v1", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse([]));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.projects.rest("prj_known", "pages");
    assert.equal(calls[0]!.url, "https://api.example.test/rest/v1/pages");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
  });

  it("an explicit anon read with no cached key is still a local miss", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse([]));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.projects.rest("prj_unknown", "pages", { keyType: "anon" }), ProjectCredentialNotFound);
    assert.equal(calls.length, 0);
  });
});

describe("projects database calls never retry on another credential", () => {
  it("a refused principal on a machine holding the key is offered --use-service-key, not retried", async () => {
    const { fetch, calls } = mockFetch(() => new Response(JSON.stringify({ code: "FORBIDDEN", message: "Not authorized for this project action", next_actions: [{ type: "request_access" }] }), {
      status: 403,
      headers: { "content-type": "application/json", "x-run402-acted-as": "credential=siwx_eoa; principal=prn_1" },
    }));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.projects.sql("prj_known", "SELECT 1"), (err: unknown) => {
      const actions = (err as { nextActions?: Array<{ type: string; command?: string }> }).nextActions ?? [];
      assert.equal(actions[0]?.type, "request_access");
      assert.match(String(actions[1]?.command), /--use-service-key/);
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it("no offer when the machine holds no key for the project", async () => {
    const { fetch } = mockFetch(() => new Response(JSON.stringify({ code: "FORBIDDEN", message: "no" }), {
      status: 403,
      headers: { "content-type": "application/json", "x-run402-acted-as": "credential=siwx_eoa; principal=prn_1" },
    }));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.projects.sql("prj_unknown", "SELECT 1"), (err: unknown) => {
      const actions = (err as { nextActions?: Array<{ command?: string }> }).nextActions ?? [];
      assert.ok(!actions.some((a) => String(a.command).includes("--use-service-key")));
      return true;
    });
  });

  it("a refused credential is surfaced once, not retried as the cached key", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ code: "FORBIDDEN", message: "Not authorized for this project action" }, 403));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.projects.sql("prj_known", "SELECT 1"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
  });

  it("an expired key on a machine with no principal is surfaced as the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ code: "CREDENTIAL_REVOKED", message: "Credential expired", details: { reason: "expired" } }, 401));
    const sdk = makeSdk(makeCreds({ async getAuth() { return null; } }), fetch);
    await assert.rejects(sdk.projects.sql("prj_known", "SELECT 1"), (err: unknown) => (err as { code?: string }).code === "CREDENTIAL_REVOKED");
    assert.equal(calls.length, 1);
  });
});

describe("projects.sql / sqlBatch wait out a retryable refusal", () => {
  const busy = () =>
    jsonResponse(
      {
        error: "The project's database had no free connection",
        code: "PROJECT_DATABASE_BUSY",
        retryable: true,
        safe_to_retry: true,
        mutation_state: "none",
        details: { retry_after_seconds: 1 },
        next_actions: [{ type: "retry" }],
      },
      503,
    );
  const sqlOk = () => jsonResponse({ status: "ok", schema: "p0001", rows: [{ id: 1 }], row_count: 1, fields: [], statements: [], warnings: [] });

  // Advance the mocked clock until the call settles, letting each fetch resolve between ticks.
  async function drive<T>(p: Promise<T>, stepMs = 250, maxSteps = 400): Promise<T> {
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    for (let i = 0; i < maxSteps && !settled; i++) {
      await new Promise((r) => setImmediate(r));
      mock.timers.tick(stepMs);
    }
    return p;
  }

  it("repeats after the hint, tells onRetry before each wait, and returns the answer", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      const answers = [busy(), busy(), sqlOk()];
      const { fetch } = mockFetch(() => answers.shift()!);
      const sdk = makeSdk(makeCreds(), fetch);
      const waits: Array<{ code: string | undefined; attempt: number; waitMs: number }> = [];
      const result = await drive(sdk.projects.sql("prj_known", "INSERT INTO t VALUES (1)", undefined, {
        onRetry: ({ code, attempt, waitMs }) => waits.push({ code, attempt, waitMs }),
      }));
      assert.deepEqual(result.rows, [{ id: 1 }]);
      assert.deepEqual(waits, [
        { code: "PROJECT_DATABASE_BUSY", attempt: 1, waitMs: 1000 },
        { code: "PROJECT_DATABASE_BUSY", attempt: 2, waitMs: 1000 },
      ]);
    } finally {
      mock.timers.reset();
    }
  });

  it("gives up within 20 seconds, throwing the last refusal with attempts and waitedMs", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      const { fetch, calls } = mockFetch(() => busy());
      const sdk = makeSdk(makeCreds(), fetch);
      const startedAt = Date.now();
      const err = await drive(sdk.projects.sqlBatch("prj_known", [{ sql: "UPDATE t SET n = 1" }]).then(
        () => { throw new Error("expected a throw"); },
        (e: unknown) => e,
      ));
      assert.ok(err instanceof Run402Error);
      assert.equal(err.code, "PROJECT_DATABASE_BUSY");
      assert.equal(err.attempts, calls.length);
      assert.ok(calls.length > 2);
      assert.ok((err.waitedMs ?? 0) > 0);
      assert.ok(Date.now() - startedAt <= 20_000);
      assert.equal((err.toJSON() as { attempts?: number }).attempts, calls.length);
    } finally {
      mock.timers.reset();
    }
  });

  // The gateway's side of Run402-Connection-Wait-Ms: it waits for a connection
  // at most what the header says, and never past its 5-second ceiling.
  const offered = (headers: Record<string, string>): number => {
    const value = headers["Run402-Connection-Wait-Ms"];
    assert.ok(value !== undefined, "every attempt says how long the gateway may wait for a connection");
    return Number(value);
  };

  it("every attempt bounds the gateway's connection wait to the budget left, so busy answers end the call by 20 seconds", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      const { fetch, calls } = mockFetch(async (call) => {
        await new Promise((r) => setTimeout(r, Math.min(offered(call.headers), 5_000)));
        return busy();
      });
      const sdk = makeSdk(makeCreds(), fetch);
      const startedAt = Date.now();
      const err = await drive(sdk.projects.sql("prj_known", "INSERT INTO t VALUES (1)").then(
        () => { throw new Error("expected a throw"); },
        (e: unknown) => e,
      ));
      const elapsed = Date.now() - startedAt;
      assert.ok(err instanceof Run402Error);
      assert.equal(err.code, "PROJECT_DATABASE_BUSY");
      assert.ok(elapsed <= 20_000, `the call ended within the budget (${elapsed} ms)`);
      const sent = calls.map((c) => offered(c.headers));
      assert.equal(sent[0], 19_000, "the first attempt offers the budget less the statement allowance");
      assert.ok(sent.every((v, i) => i === 0 || v < sent[i - 1]!), `each attempt offers less: ${sent.join(", ")}`);
      assert.equal(err.attempts, calls.length);
    } finally {
      mock.timers.reset();
    }
  });

  it("a batch offers the connection wait too", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ status: "ok", schema: "p0001", transaction: "all", results: [] }));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.projects.sqlBatch("prj_known", [{ sql: "SELECT 1" }]);
    assert.equal(offered(calls[0]!.headers), 19_000);
    assert.equal(calls[0]!.headers["Prefer"], undefined, "no Prefer: wait; a capture pauses no SQL call");
  });

  it("no attempt sends Prefer: wait", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      let n = 0;
      const { fetch, calls } = mockFetch(async () => (++n === 1
        ? busy()
        : jsonResponse({ status: "ok", schema: "p0001", rows: [], row_count: 1, fields: [], statements: [], warnings: [] })));
      const sdk = makeSdk(makeCreds(), fetch);
      await drive(sdk.projects.sql("prj_known", "INSERT INTO t VALUES (1)"));
      assert.equal(calls.length, 2);
      assert.ok(calls.every((c) => c.headers["Prefer"] === undefined));
    } finally {
      mock.timers.reset();
    }
  });

  it("a refusal the budget cannot repeat still says attempts 1 and waitedMs 0", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      const { fetch, calls } = mockFetch(async () => {
        await new Promise((r) => setTimeout(r, 18_000));
        return busy();
      });
      const sdk = makeSdk(makeCreds(), fetch);
      const err = await drive(sdk.projects.sql("prj_known", "INSERT INTO t VALUES (1)").then(
        () => { throw new Error("expected a throw"); },
        (e: unknown) => e,
      ));
      assert.ok(err instanceof Run402Error);
      assert.equal(calls.length, 1);
      assert.equal(err.attempts, 1);
      assert.equal(err.waitedMs, 0);
    } finally {
      mock.timers.reset();
    }
  });

  it("throws at once on an error that is not safe to retry", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ error: "bad", code: "VALIDATION_FAILED", retryable: false, safe_to_retry: true }, 400));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.projects.sql("prj_known", "SELEC 1"), (err: unknown) => {
      assert.ok(err instanceof Run402Error);
      assert.equal(err.attempts, undefined);
      return true;
    });
    assert.equal(calls.length, 1);
  });
});
