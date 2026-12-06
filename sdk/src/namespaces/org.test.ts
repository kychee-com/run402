import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Run402, ApiError, Unauthorized, isLocalError, isRetryableRun402Error } from "../index.js";
import type { CredentialsProvider } from "../credentials.js";

const LEASE_STARTED_AT = "2026-06-19T12:00:00.000Z";
const LEASE_EXPIRES_AT = "2026-06-26T12:00:00.000Z";

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
  headers: Headers;
}

function mockFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const call: FetchCall = {
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ?? null,
      headers: new Headers(init?.headers as HeadersInit | undefined),
    };
    calls.push(call);
    return handler(call);
  };
  return { fetch: fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeSdk(fetchImpl: typeof globalThis.fetch): Run402 {
  const creds: CredentialsProvider = {
    async getAuth() {
      return { "SIGN-IN-WITH-X": "test-siwx" };
    },
    async getProjectCredentials() {
      return null;
    },
  };
  return new Run402({ apiBase: "https://api.example.test", credentials: creds, fetch: fetchImpl });
}

function parseBody(body: unknown): Record<string, unknown> {
  return typeof body === "string" ? (JSON.parse(body) as Record<string, unknown>) : {};
}

// ─── r.orgs (collection + identity) ─────────────────────────────────────────

describe("r.orgs.whoami", () => {
  it("GETs /agent/v1/whoami; principal + memberships carry snake_case fields", async () => {
    const payload = {
      principal: {
        id: "prn_1",
        type: "human",
        display_name: "Tal",
        created_at: "2026-01-01T00:00:00Z",
        disabled_at: null,
      },
      memberships: [{ org_id: "org_1", display_name: "Kychee", role: "owner", status: "active" }],
      authenticator_id: "auth_1",
    };
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "GET");
      assert.equal(call.url, "https://api.example.test/agent/v1/whoami");
      return jsonResponse(payload);
    });
    const r = await makeSdk(fetch).orgs.whoami();
    assert.equal(r.memberships[0]!.org_id, "org_1");
    assert.equal(r.memberships[0]!.display_name, "Kychee");
    assert.equal(r.principal.display_name, "Tal");
    assert.equal(r.principal.created_at, "2026-01-01T00:00:00Z");
    assert.equal(r.principal.disabled_at, null);
    assert.equal(calls.length, 1);
  });
});

describe("r.orgs.list", () => {
  it("GETs /orgs/v1 and unwraps { orgs } with org_id + display_name", async () => {
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "GET");
      assert.equal(call.url, "https://api.example.test/orgs/v1");
      return jsonResponse({ orgs: [{ org_id: "org_1", display_name: null, role: "developer", status: "active" }] });
    });
    const orgs = await makeSdk(fetch).orgs.list();
    assert.equal(orgs.length, 1);
    assert.equal(orgs[0]!.org_id, "org_1");
    assert.equal(orgs[0]!.display_name, null);
    assert.equal(calls.length, 1);
  });
});

describe("r.orgs.create", () => {
  it("POSTs /orgs/v1 with display_name only (never a tier) and returns the summary", async () => {
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "POST");
      assert.equal(call.url, "https://api.example.test/orgs/v1");
      const body = parseBody(call.body);
      assert.equal(body.display_name, "Kychee");
      assert.ok(!("tier" in body), "create must never send a tier");
      return jsonResponse({
        org_id: "org_new",
        display_name: "Kychee",
        tier: "prototype",
        lease_started_at: LEASE_STARTED_AT,
        lease_expires_at: LEASE_EXPIRES_AT,
      }, 201);
    });
    const org = await makeSdk(fetch).orgs.create({ displayName: "Kychee" });
    assert.equal(org.org_id, "org_new");
    assert.equal(org.tier, "prototype");
    assert.equal(org.lease_started_at, LEASE_STARTED_AT);
    assert.equal(org.lease_expires_at, LEASE_EXPIRES_AT);
    assert.equal(calls.length, 1);
  });

  it("sends an empty body when no displayName is given", async () => {
    const { fetch } = mockFetch((call) => {
      assert.deepEqual(parseBody(call.body), {});
      return jsonResponse({
        org_id: "org_new",
        display_name: null,
        tier: "prototype",
        lease_started_at: LEASE_STARTED_AT,
        lease_expires_at: LEASE_EXPIRES_AT,
      }, 201);
    });
    const org = await makeSdk(fetch).orgs.create();
    assert.equal(org.display_name, null);
  });

  it("surfaces FREE_ORG_OWNER_LIMIT_EXCEEDED (403, a policy refusal with next_actions) preserving the code, never retryable", async () => {
    // The free-org cap is a policy refusal: 403 with next_actions, never a
    // 429 — waiting does not help, so nothing retries it. The kernel maps a
    // 403 to `Unauthorized`; the code and next_actions ride on the error.
    const { fetch } = mockFetch(() =>
      jsonResponse({
        error: "too many free orgs",
        code: "FREE_ORG_OWNER_LIMIT_EXCEEDED",
        next_actions: [{ type: "renew_tier", method: "POST", path: "/tiers/v1/:tier", why: "Set a paid tier on an existing organization; the ceiling counts only free-tier organizations you own." }],
      }, 403),
    );
    await assert.rejects(
      () => makeSdk(fetch).orgs.create({ displayName: "x" }),
      (err: unknown) => {
        assert.ok(err instanceof Unauthorized);
        assert.equal((err as Unauthorized).status, 403);
        assert.equal((err as Unauthorized).code, "FREE_ORG_OWNER_LIMIT_EXCEEDED");
        assert.equal(isRetryableRun402Error(err), false);
        return true;
      },
    );
  });
});

// ─── r.org(id) (scoped instance) ────────────────────────────────────────────

describe("r.org(id).get", () => {
  it("GETs /orgs/v1/:org_id and returns the caller role", async () => {
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "GET");
      assert.equal(call.url, "https://api.example.test/orgs/v1/org_abc");
      return jsonResponse({
        org_id: "org_abc",
        display_name: "Kychee",
        tier: "prototype",
        lease_started_at: LEASE_STARTED_AT,
        lease_expires_at: LEASE_EXPIRES_AT,
        role: "owner",
      });
    });
    const org = await makeSdk(fetch).org("org_abc").get();
    assert.equal(org.role, "owner");
    assert.equal(org.org_id, "org_abc");
    assert.equal(org.lease_started_at, LEASE_STARTED_AT);
    assert.equal(org.lease_expires_at, LEASE_EXPIRES_AT);
    assert.equal(calls.length, 1);
  });
});

describe("r.org(id).rename", () => {
  it("PATCHes /orgs/v1/:org_id with the new display_name", async () => {
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "PATCH");
      assert.equal(call.url, "https://api.example.test/orgs/v1/org_abc");
      assert.equal(parseBody(call.body).display_name, "New");
      return jsonResponse({
        org_id: "org_abc",
        display_name: "New",
        tier: "prototype",
        lease_started_at: LEASE_STARTED_AT,
        lease_expires_at: LEASE_EXPIRES_AT,
      });
    });
    const org = await makeSdk(fetch).org("org_abc").rename("New");
    assert.equal(org.display_name, "New");
    assert.equal(org.lease_started_at, LEASE_STARTED_AT);
    assert.equal(org.lease_expires_at, LEASE_EXPIRES_AT);
    assert.equal(calls.length, 1);
  });

  it("sends display_name: null to clear the label", async () => {
    const { fetch } = mockFetch((call) => {
      const body = parseBody(call.body);
      assert.ok("display_name" in body);
      assert.equal(body.display_name, null);
      return jsonResponse({
        org_id: "org_abc",
        display_name: null,
        tier: "prototype",
        lease_started_at: LEASE_STARTED_AT,
        lease_expires_at: LEASE_EXPIRES_AT,
      });
    });
    const org = await makeSdk(fetch).org("org_abc").rename(null);
    assert.equal(org.display_name, null);
  });
});

describe("r.org(id).setSlug", () => {
  it("POSTs /orgs/v1/:org_id/slug with a generated Idempotency-Key when none is supplied", async () => {
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "POST");
      assert.equal(call.url, "https://api.example.test/orgs/v1/org_abc/slug");
      assert.equal(parseBody(call.body).slug, "acme");
      assert.ok(call.headers.get("Idempotency-Key"), "a client-generated Idempotency-Key must be present");
      return jsonResponse({ org_id: "org_abc", slug: "acme", previous_slug: null, created: true }, 201);
    });
    const result = await makeSdk(fetch).org("org_abc").setSlug("acme");
    assert.equal(result.slug, "acme");
    assert.equal(result.created, true);
    assert.equal(result.previous_slug, null);
    assert.equal(calls.length, 1);
  });

  it("passes an explicit idempotencyKey through unchanged", async () => {
    const { fetch, calls } = mockFetch((call) =>
      jsonResponse({ org_id: "org_abc", slug: "acme-hq", previous_slug: "acme", created: false }, 200),
    );
    const result = await makeSdk(fetch).org("org_abc").setSlug("acme-hq", { idempotencyKey: "fixed-key-1" });
    assert.equal(calls[0]!.headers.get("Idempotency-Key"), "fixed-key-1");
    assert.equal(result.previous_slug, "acme");
    assert.equal(result.created, false);
  });

  it("two calls with no explicit key generate DIFFERENT keys (never silently double-billing on an unrelated retry)", async () => {
    const seen: string[] = [];
    const { fetch } = mockFetch((call) => {
      seen.push(call.headers.get("Idempotency-Key") ?? "");
      return jsonResponse({ org_id: "org_abc", slug: "acme", previous_slug: null, created: true }, 201);
    });
    const sdk = makeSdk(fetch);
    await sdk.org("org_abc").setSlug("acme");
    await sdk.org("org_abc").setSlug("acme");
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0], seen[1]);
  });

  it("rejects an empty slug locally, without a network call", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    await assert.rejects(makeSdk(fetch).org("org_abc").setSlug(""), (e: unknown) => isLocalError(e));
    assert.equal(calls.length, 0);
  });
});

describe("r.org(id).setPayoutWallet", () => {
  it("PATCHes { signer_id } when a signer is selected (app-wallet)", async () => {
    const { fetch } = mockFetch((call) => {
      assert.equal(call.method, "PATCH");
      assert.deepEqual(parseBody(call.body), { signer_id: "cwlt_e84851c19e9d431da7be48cc" });
      return jsonResponse({
        status: "set", org_id: "org_abc", default_payout_wallet: "0x8acf0d190f77878dcc8531480bfeefd3d6793a73", previous_default_payout_wallet: null,
        recovery: { status: "ready", mode: "signer", wallet_address: "0x8acf0d190f77878dcc8531480bfeefd3d6793a73", active_wallet_count: 1, next_actions: [] },
      });
    });
    const result = await makeSdk(fetch).org("org_abc").setPayoutWallet({ signerId: "cwlt_e84851c19e9d431da7be48cc" });
    assert.equal(result.recovery.mode, "signer");
  });

  it("sends both fields when both are set, and surfaces the gateway's 400", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({
      code: "VALIDATION_FAILED",
      message: "send wallet_address or signer_id, not both",
      next_actions: [{ type: "edit_request", why: "Fix the flagged fields and re-submit." }],
    }, 400));
    await assert.rejects(
      () => makeSdk(fetch).org("org_abc").setPayoutWallet({ signerId: "cwlt_x", walletAddress: null }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.equal(err.nextActions?.[0]?.type, "edit_request");
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(parseBody(calls[0]!.body), { wallet_address: null, signer_id: "cwlt_x" });
  });


  it("PATCHes /orgs/v1/:org_id/payout-wallet with wallet_address", async () => {
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "PATCH");
      assert.equal(call.url, "https://api.example.test/orgs/v1/org_abc/payout-wallet");
      assert.deepEqual(parseBody(call.body), {
        wallet_address: "0xabc0000000000000000000000000000000000001",
      });
      return jsonResponse({
        status: "set",
        org_id: "org_abc",
        default_payout_wallet: "0xabc0000000000000000000000000000000000001",
        previous_default_payout_wallet: null,
        recovery: {
          status: "ready",
          mode: "default",
          wallet_address: "0xabc0000000000000000000000000000000000001",
          active_wallet_count: 2,
          next_actions: [],
        },
      });
    });
    const result = await makeSdk(fetch).org("org_abc").setPayoutWallet({
      walletAddress: "0xabc0000000000000000000000000000000000001",
    });
    assert.equal(result.default_payout_wallet, "0xabc0000000000000000000000000000000000001");
    assert.equal(result.recovery.status, "ready");
    assert.equal(calls.length, 1);
  });

  it("sends wallet_address: null to clear the explicit payout wallet", async () => {
    const { fetch } = mockFetch((call) => {
      assert.deepEqual(parseBody(call.body), { wallet_address: null });
      return jsonResponse({
        status: "cleared",
        org_id: "org_abc",
        default_payout_wallet: null,
        previous_default_payout_wallet: "0xabc0000000000000000000000000000000000001",
        recovery: {
          status: "required",
          code: "PAYOUT_WALLET_REQUIRED",
          active_wallet_count: 0,
          next_actions: [
            {
              type: "edit_request",
              method: "POST",
              path: "/orgs/v1/org_abc/wallets",
              auth: "org owner/admin + step-up",
              why: "Link a wallet before deploying priced routes.",
            },
          ],
        },
      });
    });
    const result = await makeSdk(fetch).org("org_abc").setPayoutWallet({ walletAddress: null });
    assert.equal(result.status, "cleared");
    assert.equal(result.recovery.code, "PAYOUT_WALLET_REQUIRED");
  });

  it("sends an empty body when neither field is set, and surfaces the gateway's 400", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({
      code: "VALIDATION_FAILED",
      message: "wallet_address or signer_id is required (wallet_address: null clears)",
      next_actions: [{ type: "edit_request", why: "Fix the flagged fields and re-submit." }],
    }, 400));
    await assert.rejects(
      () => makeSdk(fetch).org("org_abc").setPayoutWallet({} as { walletAddress: string | null }),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "VALIDATION_FAILED",
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(parseBody(calls[0]!.body), {});
  });
});

describe("r.orgs.lightningReceiver", () => {
  const receiver = {
    org_id: "org_abc",
    receiver_id: "7d1f2020-4444-4555-8666-777788889999",
    node_pubkey: "02" + "ab".repeat(32),
    network: "lnbtc:000000000019d6689c085ae165831e93",
    methods: ["get_info", "make_invoice"],
    probed_at: "2026-10-12T10:00:00.000Z",
    last_probe_status: "ok",
    last_error: null,
    custody: "organization",
    created_at: "2026-10-12T10:00:00.000Z",
    updated_at: "2026-10-12T10:00:00.000Z",
  };
  const PAIRING = `nostr+walletconnect://${"ab".repeat(32)}?relay=wss://relay.example.test&secret=${"cd".repeat(32)}`;

  it("POSTs /orgs/v1/:org_id/lightning-receiver with nwc_uri and returns the non-secret receiver", async () => {
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "POST");
      assert.equal(call.url, "https://api.example.test/orgs/v1/org_abc/lightning-receiver");
      assert.deepEqual(parseBody(call.body), { nwc_uri: PAIRING });
      return jsonResponse(receiver, 201);
    });
    const result = await makeSdk(fetch).orgs.lightningReceiver.set({ orgId: "org_abc", nwcUri: PAIRING });
    assert.equal(result.node_pubkey, receiver.node_pubkey);
    assert.equal(result.custody, "organization");
    assert.equal(JSON.stringify(result).includes("cd".repeat(32)), false);
    assert.equal(calls.length, 1);
  });

  it("GETs and DELETEs the receiver", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.method === "GET") return jsonResponse(receiver);
      assert.equal(call.method, "DELETE");
      return jsonResponse({ status: "removed", org_id: "org_abc", receiver_id: receiver.receiver_id, node_pubkey: receiver.node_pubkey, network: receiver.network, warnings: [] });
    });
    const sdk = makeSdk(fetch);
    assert.equal((await sdk.orgs.lightningReceiver.get({ orgId: "org_abc" })).last_probe_status, "ok");
    assert.equal((await sdk.orgs.lightningReceiver.delete({ orgId: "org_abc" })).status, "removed");
    assert.equal(calls.length, 2);
  });

  it("sends a pairing that is not a nostr+walletconnect:// URI and surfaces the gateway's 400", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({
      code: "VALIDATION_FAILED",
      message: "nwc_uri must be a nostr+walletconnect:// pairing URI carrying a relay and a secret.",
      next_actions: [{ type: "edit_request", why: "Fix the flagged fields and re-submit." }],
    }, 400));
    await assert.rejects(
      () => makeSdk(fetch).orgs.lightningReceiver.set({ orgId: "org_abc", nwcUri: "https://not-a-pairing.example" }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.equal(err.nextActions?.[0]?.type, "edit_request");
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(parseBody(calls[0]!.body), { nwc_uri: "https://not-a-pairing.example" });
  });
});

describe("r.org(id) — id binding", () => {
  it("throws a LocalError when constructed without an org id", () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    assert.throws(() => makeSdk(fetch).org(""), (err: unknown) => isLocalError(err));
  });

  it("binds the id into member/invite/audit paths without a repeated argument", async () => {
    const seen: string[] = [];
    const { fetch } = mockFetch((call) => {
      seen.push(`${call.method} ${call.url}`);
      if (call.url.endsWith("/members")) return jsonResponse({ members: [] });
      if (call.url.endsWith("/invites")) return jsonResponse({ invites: [] });
      return jsonResponse({ events: [] });
    });
    const p = makeSdk(fetch).org("org_xyz");
    await p.members.list();
    await p.invites.list();
    await p.audit({ limit: 10 });
    assert.deepEqual(seen, [
      "GET https://api.example.test/orgs/v1/org_xyz/members",
      "GET https://api.example.test/orgs/v1/org_xyz/invites",
      "GET https://api.example.test/orgs/v1/org_xyz/audit?limit=10",
    ]);
  });
});

describe("r.org(id).members", () => {
  it("adds a member by wallet on the bound org", async () => {
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "POST");
      assert.equal(call.url, "https://api.example.test/orgs/v1/org_abc/members");
      assert.deepEqual(parseBody(call.body), { wallet: "0xabc", role: "admin" });
      return jsonResponse({ status: "ok", principal_id: "prn_2", role: "admin" }, 201);
    });
    const res = await makeSdk(fetch).org("org_abc").members.add({ wallet: "0xabc", role: "admin" });
    assert.equal(res.principal_id, "prn_2");
    assert.equal(calls.length, 1);
  });

  it("surfaces LAST_OWNER on a forbidden revoke", async () => {
    const { fetch } = mockFetch(() => jsonResponse({ error: "cannot remove last owner", code: "LAST_OWNER" }, 409));
    await assert.rejects(
      () => makeSdk(fetch).org("org_abc").members.revoke("prn_owner"),
      (err: unknown) => err instanceof ApiError && (err as ApiError).code === "LAST_OWNER",
    );
  });
});

// ─── Drift guard (task 5.2): r.org(id) must expose the instance surface ──────

describe("r.org(id) surface drift guard", () => {
  it("exposes exactly the expected instance methods + sub-clients", () => {
    const { fetch } = mockFetch(() => jsonResponse({}));
    const scoped = makeSdk(fetch).org("org_drift");
    // Direct instance methods.
    for (const m of ["get", "rename", "setSlug", "audit"]) {
      assert.equal(typeof (scoped as unknown as Record<string, unknown>)[m], "function", `r.org(id).${m} must exist`);
    }
    // Sub-clients with their full method sets — adding an org-instance method
    // without wiring it here (and onto the scoped sub-client) fails this test.
    for (const m of ["list", "add", "setRole", "revoke"]) {
      assert.equal(typeof (scoped.members as unknown as Record<string, unknown>)[m], "function", `members.${m} must exist`);
    }
    for (const m of ["list", "create", "revoke"]) {
      assert.equal(typeof (scoped.invites as unknown as Record<string, unknown>)[m], "function", `invites.${m} must exist`);
    }
    assert.equal(scoped.orgId, "org_drift");
  });
});

describe("r.org(id).testNotification", () => {
  it("POSTs /orgs/v1/:org_id/notifications/test with { event_type } and returns the recipient list", async () => {
    const { fetch, calls } = mockFetch((call) => {
      assert.equal(call.method, "POST");
      assert.equal(call.url, "https://api.example.test/orgs/v1/org_1/notifications/test");
      assert.deepEqual(parseBody(call.body), { event_type: "organization_past_due" });
      return jsonResponse({
        event_type: "organization_past_due",
        source_event_id: "evt_1",
        recipients: [{ email: "a@example.test", reached_through: "member", delivery_status: "delivered" }],
      });
    });
    const out = await makeSdk(fetch).org("org_1").testNotification({ eventType: "organization_past_due" });
    assert.equal(out.source_event_id, "evt_1");
    assert.equal(out.recipients[0]!.reached_through, "member");
    assert.equal(calls.length, 1);
  });
});
