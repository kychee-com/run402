/**
 * Unit tests for the `billing` namespace. Mirrors the projects.test.ts pattern:
 * mocks `fetch` per call, asserts URL/method/headers, and verifies that the
 * declared TypeScript shapes match the runtime envelopes the gateway returns.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Run402 } from "../index.js";
import { ApiError, LocalError } from "../errors.js";
import type { CredentialsProvider } from "../credentials.js";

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
    async getProjectCredentials() {
      return null;
    },
    ...overrides,
  };
}

function makeSdk(fetchImpl: typeof globalThis.fetch): Run402 {
  return new Run402({
    apiBase: "https://api.example.test",
    credentials: makeCreds(),
    fetch: fetchImpl,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const WALLET_UPPER = "0xABCDEF0123456789ABCDEF0123456789ABCDEF01";
const WALLET_LOWER = "0xabcdef0123456789abcdef0123456789abcdef01";
const ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";

/** The canonical account-detail projection the gateway returns (accountDetailJson). */
function accountDetail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    org_id: ACCOUNT_ID,
    allowance_usd_micros: 0,
    email_credits_remaining: 0,
    tier: "prototype",
    lease_expires_at: "2026-05-07T14:49:10.884Z",
    auto_recharge_enabled: false,
    auto_recharge_threshold: 2000,
    ...overrides,
  };
}

/**
 * Mock for history flows: a wallet/email identifier first hits the
 * `?wallet=`/`?email=` lookup (→ account detail), then `/history` (→ the
 * ledger envelope). An org-id identifier skips straight to `/history`.
 */
function historyMock(entries: unknown[] = []) {
  return mockFetch((call) =>
    call.url.includes("/history")
      ? jsonResponse({ org_id: ACCOUNT_ID, entries, has_more: false, next_cursor: null })
      : jsonResponse(accountDetail()),
  );
}

const GATEWAY_REFUSAL = {
  message: "The gateway refused the value.",
  code: "VALIDATION_FAILED",
  next_actions: [{ type: "edit_request", why: "The gateway refused the value." }],
};

/** The gateway's 400 reaches the caller as an ApiError with its code and next_actions. */
function isGatewayRefusal(err: unknown): boolean {
  assert.ok(err instanceof ApiError);
  assert.equal(err.status, 400);
  assert.equal(err.code, "VALIDATION_FAILED");
  assert.deepEqual(err.nextActions, GATEWAY_REFUSAL.next_actions);
  return true;
}

describe("billing.checkBalance / getAccount", () => {
  it("resolves a wallet through the ?wallet= lookup, sends SIWX, and returns the detail", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(accountDetail()));
    const sdk = makeSdk(fetch);
    const result = await sdk.billing.checkBalance(WALLET_UPPER);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `https://api.example.test/orgs/v1/lookup?wallet=${WALLET_LOWER}`);
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");

    assert.equal(result.org_id, ACCOUNT_ID);
    assert.equal(result.allowance_usd_micros, 0);
    assert.equal(result.email_credits_remaining, 0);
    assert.equal(result.tier, "prototype");
    assert.equal(result.lease_expires_at, "2026-05-07T14:49:10.884Z");
    assert.equal(result.auto_recharge_enabled, false);
    assert.equal(result.auto_recharge_threshold, 2000);
  });

  it("resolves an email through the ?email= lookup and preserves null tier/lease", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse(accountDetail({ allowance_usd_micros: 1000000, tier: null, lease_expires_at: null, auto_recharge_threshold: 0 })),
    );
    const sdk = makeSdk(fetch);
    const result = await sdk.billing.getOrganization("user@example.com");

    assert.equal(calls[0]!.url, "https://api.example.test/orgs/v1/lookup?email=user%40example.com");
    assert.equal(result.tier, null);
    assert.equal(result.lease_expires_at, null);
    assert.equal(result.org_id, ACCOUNT_ID);
  });

  it("reads an organization id (UUID) directly without a lookup", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(accountDetail()));
    const sdk = makeSdk(fetch);
    await sdk.billing.getOrganization(ACCOUNT_ID);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `https://api.example.test/orgs/v1/${ACCOUNT_ID}/billing`);
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
  });

  it("URL-encodes email identifiers with reserved characters", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(accountDetail()));
    const sdk = makeSdk(fetch);
    await sdk.billing.getOrganization("billing+team@example.com");

    assert.equal(calls[0]!.url, "https://api.example.test/orgs/v1/lookup?email=billing%2Bteam%40example.com");
  });

  it("refuses a non-string identifier locally", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for a non-string identifier");
    });
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.billing.checkBalance(123 as any),
      (err: unknown) => err instanceof LocalError && err.context === "checking balance",
    );
    assert.equal(calls.length, 0);
  });

  it("sends a malformed email or wallet identifier and surfaces the gateway's refusal", async () => {
    for (const identifier of ["not an email", "0xabc"]) {
      const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
      const sdk = makeSdk(fetch);
      await assert.rejects(sdk.billing.checkBalance(identifier), isGatewayRefusal);
      assert.equal(calls.length, 1);
    }
  });
});

describe("billing.lookupOrganization", () => {
  it("resolves a wallet to its account via ?wallet=", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(accountDetail()));
    const sdk = makeSdk(fetch);
    const result = await sdk.billing.lookupOrganization(WALLET_UPPER);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `https://api.example.test/orgs/v1/lookup?wallet=${WALLET_LOWER}`);
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(result.org_id, ACCOUNT_ID);
  });

  it("resolves an email to its account via ?email=", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(accountDetail()));
    const sdk = makeSdk(fetch);
    await sdk.billing.lookupOrganization("user@example.com");

    assert.equal(calls[0]!.url, "https://api.example.test/orgs/v1/lookup?email=user%40example.com");
  });

  it("reads an organization id (UUID) directly", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(accountDetail()));
    const sdk = makeSdk(fetch);
    await sdk.billing.lookupOrganization(ACCOUNT_ID);

    assert.equal(calls[0]!.url, `https://api.example.test/orgs/v1/${ACCOUNT_ID}/billing`);
  });

  it("sends a malformed identifier and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(fetch);

    await assert.rejects(sdk.billing.lookupOrganization("nonsense" as any), isGatewayRefusal);
    assert.equal(calls.length, 1);
  });
});

describe("billing.history / getHistory", () => {
  it("resolves a wallet to its organization id, then reads history by id with SIWX on both", async () => {
    const { fetch, calls } = historyMock([
      {
        id: "ent_1",
        direction: "credit",
        kind: "stripe_topup",
        amount_usd_micros: 5000000,
        balance_after_available: 5000000,
        balance_after_held: 0,
        reference_type: "stripe_session",
        reference_id: "cs_test_123",
        metadata: { source: "checkout" },
        created_at: "2026-04-30T10:00:00.000Z",
      },
    ]);
    const sdk = makeSdk(fetch);
    const result = await sdk.billing.history(WALLET_UPPER);

    assert.equal(calls.length, 2);
    // 1) lookup wallet → org_id
    assert.equal(calls[0]!.url, `https://api.example.test/orgs/v1/lookup?wallet=${WALLET_LOWER}`);
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    // 2) history keyed by the resolved organization id
    assert.equal(calls[1]!.url, `https://api.example.test/orgs/v1/${ACCOUNT_ID}/billing/history`);
    assert.equal(calls[1]!.method, "GET");
    assert.equal(calls[1]!.headers["SIGN-IN-WITH-X"], "test-siwx");

    assert.equal(result.org_id, ACCOUNT_ID);
    assert.equal(result.entries.length, 1);

    const entry = result.entries[0]!;
    assert.equal(entry.id, "ent_1");
    assert.equal(entry.direction, "credit");
    assert.equal(entry.kind, "stripe_topup");
    assert.equal(entry.amount_usd_micros, 5000000);
    assert.equal(entry.balance_after_available, 5000000);
    assert.equal(entry.balance_after_held, 0);
    assert.equal(entry.reference_type, "stripe_session");
    assert.equal(entry.reference_id, "cs_test_123");
    assert.deepEqual(entry.metadata, { source: "checkout" });
    assert.equal(entry.created_at, "2026-04-30T10:00:00.000Z");
  });

  it("reads history by organization id (UUID) in a single request", async () => {
    const { fetch, calls } = historyMock([]);
    const sdk = makeSdk(fetch);
    await sdk.billing.getHistory(ACCOUNT_ID);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `https://api.example.test/orgs/v1/${ACCOUNT_ID}/billing/history`);
  });

  it("threads ?after=<cursor> onto the history request and surfaces has_more/next_cursor", async () => {
    const { fetch, calls } = mockFetch((call) =>
      call.url.includes("/history")
        ? jsonResponse({ org_id: ACCOUNT_ID, entries: [], has_more: true, next_cursor: "cur_9" })
        : jsonResponse(accountDetail()),
    );
    const sdk = makeSdk(fetch);
    const result = await sdk.billing.getHistory(ACCOUNT_ID, { limit: 10, after: "cur_8" });

    assert.equal(calls[0]!.url, `https://api.example.test/orgs/v1/${ACCOUNT_ID}/billing/history?limit=10&after=cur_8`);
    assert.equal(result.has_more, true);
    assert.equal(result.next_cursor, "cur_9");
  });

  it("appends ?limit=N on the history request (wallet flow)", async () => {
    const { fetch, calls } = historyMock([]);
    const sdk = makeSdk(fetch);
    await sdk.billing.history(WALLET_UPPER, { limit: 50 });

    assert.equal(calls[1]!.url, `https://api.example.test/orgs/v1/${ACCOUNT_ID}/billing/history?limit=50`);
  });

  it("appends ?limit=1 on the by-id history request", async () => {
    const { fetch, calls } = historyMock([]);
    const sdk = makeSdk(fetch);
    await sdk.billing.getHistory(ACCOUNT_ID, { limit: 1 });

    assert.equal(calls[0]!.url, `https://api.example.test/orgs/v1/${ACCOUNT_ID}/billing/history?limit=1`);
  });

  it("sends invalid limits and surfaces the gateway's refusal", async () => {
    for (const limit of [0, -1, 1.5]) {
      const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
      const sdk = makeSdk(fetch);

      await assert.rejects(
        sdk.billing.history("00000000-0000-4000-8000-000000000001", { limit }),
        isGatewayRefusal,
      );
      assert.equal(calls.length, 1);
      assert.equal(new URL(calls[0]!.url).searchParams.get("limit"), String(limit));
    }
  });

  it("offers getHistory as a generic identifier alias (email flow)", async () => {
    const { fetch, calls } = historyMock([]);
    const sdk = makeSdk(fetch);
    await sdk.billing.getHistory("user@example.com", { limit: 25 });

    assert.equal(calls[0]!.url, "https://api.example.test/orgs/v1/lookup?email=user%40example.com");
    assert.equal(calls[1]!.url, `https://api.example.test/orgs/v1/${ACCOUNT_ID}/billing/history?limit=25`);
  });

  it("preserves null reference_type and reference_id for entries without references", async () => {
    const { fetch } = historyMock([
      {
        id: "ent_2",
        direction: "debit",
        kind: "api_call",
        amount_usd_micros: 100,
        balance_after_available: 999900,
        balance_after_held: 0,
        reference_type: null,
        reference_id: null,
        metadata: {},
        created_at: "2026-04-30T10:01:00.000Z",
      },
    ]);
    const sdk = makeSdk(fetch);
    const result = await sdk.billing.getHistory(ACCOUNT_ID);

    const entry = result.entries[0]!;
    assert.equal(entry.reference_type, null);
    assert.equal(entry.reference_id, null);
    assert.equal(entry.direction, "debit");
    assert.deepEqual(entry.metadata, {});
  });

  it("rejects malformed history identifiers before requesting", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for malformed billing history identifier");
    });
    const sdk = makeSdk(fetch);

    await assert.rejects(
      sdk.billing.history(123 as any),
      (err: unknown) =>
        err instanceof LocalError &&
        err.context === "fetching billing history",
    );
    assert.equal(calls.length, 0);
  });
});

describe("billing.createCheckout", () => {
  it("creates an org balance top-up checkout", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        org_id: "org_123",
        product: "balance_topup",
        checkout_url: "https://checkout.example.com",
        topup_id: "top_1",
      }),
    );
    const sdk = makeSdk(fetch);

    await sdk.billing.createCheckout("org/../tiers", {
      product: "balance_topup",
      amountUsdMicros: 500_000,
    });

    assert.equal(calls[0]!.url, "https://api.example.test/orgs/v1/org%2F..%2Ftiers/checkouts");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      product: "balance_topup",
      amount_usd_micros: 500_000,
    });
  });

  it("creates tier and email-pack checkouts through the same endpoint", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        org_id: "org_123",
        product: "tier",
        checkout_url: "https://checkout.example.com",
        topup_id: "top_1",
      }),
    );
    const sdk = makeSdk(fetch);

    await sdk.billing.createCheckout("org_123", {
      product: "tier",
      tier: "hobby",
      successUrl: "https://run402.com/billing/success",
    });
    await sdk.billing.createCheckout("org_123", { product: "email_pack" });

    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      product: "tier",
      tier: "hobby",
      success_url: "https://run402.com/billing/success",
    });
    assert.deepEqual(JSON.parse(calls[1]!.body as string), {
      product: "email_pack",
    });
  });

  it("rejects invalid checkout bodies before requesting", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for invalid checkout");
    });
    const sdk = makeSdk(fetch);
    const invalidCalls = [
      () => sdk.billing.createCheckout("", { product: "email_pack" }),
      () => sdk.billing.createCheckout("org_123", null as any),
      () => sdk.billing.createCheckout("org_123", { product: "sku" } as any),
    ];

    for (const runInvalid of invalidCalls) {
      await assert.rejects(
        runInvalid(),
        (err: unknown) =>
          err instanceof LocalError &&
          err.context === "creating checkout",
      );
    }
    assert.equal(calls.length, 0);
  });

  it("sends an unknown tier and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.billing.createCheckout("org_123", { product: "tier", tier: "../status" } as any),
      isGatewayRefusal,
    );
    assert.deepEqual(JSON.parse(String(calls[0]!.body)), { product: "tier", tier: "../status" });
  });

  it("sends top-up amounts as given and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "amount_usd_micros must be at least 500000",
      code: "VALIDATION_FAILED",
      next_actions: [{ type: "edit_request", why: "amount_usd_micros must be at least 500000" }],
    };
    for (const amountUsdMicros of [-1, 0.5, 499_999, 500_001]) {
      const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
      const sdk = makeSdk(fetch);
      await assert.rejects(
        sdk.billing.createCheckout("org_123", { product: "balance_topup", amountUsdMicros }),
        (err: unknown) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.status, 400);
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.deepEqual(err.nextActions, envelope.next_actions);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(JSON.parse(String(calls[0]!.body)), { product: "balance_topup", amount_usd_micros: amountUsdMicros });
    }
  });

  it("sends a Lightning amount as given and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "amount_sats must be an integer between 1000 and 1000000",
      code: "LIGHTNING_TOPUP_AMOUNT_OUT_OF_BOUNDS",
      details: { field: "amount_sats" },
      next_actions: [{ type: "edit_request", why: "Pick an amount_sats inside the bounds." }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 422));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.billing.createCheckout("org_123", { rail: "lightning", amountSats: 0 }),
      (err: unknown) => err instanceof ApiError && err.status === 422 && err.code === "LIGHTNING_TOPUP_AMOUNT_OUT_OF_BOUNDS",
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(String(calls[0]!.body)), { product: "balance_topup", rail: "lightning", amount_sats: 0 });
  });
});

describe("billing.createEmailOrganization", () => {
  it("sends a malformed email and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(fetch);

    await assert.rejects(sdk.billing.createEmailOrganization("not an email"), isGatewayRefusal);
    assert.deepEqual(JSON.parse(String(calls[0]!.body)), { email: "not an email" });
  });
});

describe("billing.linkWallet", () => {
  it("URL-encodes organization ids and lowercases wallets", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ status: "ok" }));
    const sdk = makeSdk(fetch);

    await sdk.billing.linkWallet("org/../tiers", WALLET_UPPER);

    assert.equal(
      calls[0]!.url,
      "https://api.example.test/orgs/v1/org%2F..%2Ftiers/wallets",
    );
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { wallet: WALLET_LOWER });
  });

  it("sends a malformed wallet address and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(fetch);

    await assert.rejects(sdk.billing.linkWallet("org_123", "not-a-wallet"), isGatewayRefusal);
    assert.deepEqual(JSON.parse(String(calls[0]!.body)), { wallet: "not-a-wallet" });
  });

  it("returns the v1.46 pool_implications block when the gateway includes it", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse({
        status: "linked",
        org_id: "org_test",
        wallet: WALLET_LOWER,
        pool_implications: {
          tier: "hobby",
          projects_in_pool_count: 3,
          org_api_calls_current: 12345,
          org_storage_bytes_current: 314572800,
          tier_limits: { api_calls: 5000000, storage_bytes: 5368709120 },
          over_limit: false,
        },
      }),
    );
    const sdk = makeSdk(fetch);

    const result = await sdk.billing.linkWallet("org_test", WALLET_LOWER);

    assert.equal(result.status, "linked");
    assert.equal(result.org_id, "org_test");
    assert.equal(result.wallet, WALLET_LOWER);
    assert.equal(result.pool_implications?.tier, "hobby");
    assert.equal(result.pool_implications?.projects_in_pool_count, 3);
    assert.equal(result.pool_implications?.org_api_calls_current, 12345);
    assert.equal(result.pool_implications?.over_limit, false);
    assert.equal(result.pool_implications?.tier_limits.api_calls, 5000000);
    assert.equal(result.pool_implications?.tier_limits.storage_bytes, 5368709120);
  });

  it("returns the pre-v1.46 envelope unchanged when pool_implications is absent", async () => {
    const { fetch } = mockFetch(() => jsonResponse({ status: "ok" }));
    const sdk = makeSdk(fetch);

    const result = await sdk.billing.linkWallet("org_test", WALLET_LOWER);

    assert.equal(result.status, "ok");
    assert.equal(result.pool_implications, undefined);
  });
});

describe("billing.setAutoRecharge", () => {
  it("sends invalid thresholds and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "threshold must be ≥ 0",
      code: "VALIDATION_FAILED",
      next_actions: [{ type: "edit_request", why: "threshold must be ≥ 0" }],
    };
    for (const threshold of [1.5, -1]) {
      const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
      const sdk = makeSdk(fetch);

      await assert.rejects(
        sdk.billing.setAutoRecharge({
          orgId: "org_123",
          enabled: true,
          threshold,
        }),
        (err: unknown) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.status, 400);
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.deepEqual(err.nextActions, envelope.next_actions);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.equal(JSON.parse(String(calls[0]!.body)).threshold, threshold);
    }
  });

  it("allows zero and positive safe integer thresholds", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ status: "ok" }));
    const sdk = makeSdk(fetch);

    await sdk.billing.setAutoRecharge({
      orgId: "org_zero",
      enabled: true,
      threshold: 0,
    });
    await sdk.billing.setAutoRecharge({
      orgId: "org_positive",
      enabled: true,
      threshold: 2000,
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[1]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.equal(calls[0]!.url, "https://api.example.test/orgs/v1/org_zero/billing/auto-recharge");
    assert.equal(calls[1]!.url, "https://api.example.test/orgs/v1/org_positive/billing/auto-recharge");
    assert.equal(calls[0]!.method, "PATCH");
    assert.equal(calls[1]!.method, "PATCH");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      enabled: true,
      threshold: 0,
    });
    assert.deepEqual(JSON.parse(calls[1]!.body as string), {
      enabled: true,
      threshold: 2000,
    });
  });
});

// ─── prepaid-metered-usage ──────────────────────────────────────────────────

const METERING_BLOCK = {
  enabled: true,
  cap_usd_micros: 50_000_000,
  suspended_at: null,
  suspended_reason: null,
  month: { started_at: "2026-10-01T00:00:00.000Z", ends_at: "2026-11-01T00:00:00.000Z" },
  month_spent_usd_micros: 1_250_000,
  month_charged_usd_micros: 1_250_000,
  today_estimate_usd_micros: 40_000,
  included: { storage_bytes: 1_000_000_000, storage: "1 GB", source_bytes: 10_000_000_000, source: "10 GB", api_calls: 5_000_000 },
  headroom: { storage_bytes: 4_000_000_000, storage: "4 GB", source_bytes: 12_000_000_000, source: "12 GB", api_calls: 9_000_000 },
  prices: { storage_gb_month_usd_micros: 100_000, source_gb_month_usd_micros: 100_000, api_calls_per_million_usd_micros: 500_000 },
  standing_order: {
    enabled: false,
    threshold_usd_micros: 10_000_000,
    recharge_usd_micros: 20_000_000,
    disabled_reason: null,
    failure_count: 0,
    payment_method: null,
  },
};

describe("billing.setMetering", () => {
  it("PATCHes the metering route with the snake_case body and returns the block", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ org_id: "org_123", metering: METERING_BLOCK }));
    const sdk = makeSdk(fetch);

    const result = await sdk.billing.setMetering({
      orgId: "org/../x",
      enabled: true,
      capUsdMicros: 50_000_000,
      standingOrder: { enabled: true, thresholdUsdMicros: 10_000_000, rechargeUsdMicros: 20_000_000 },
    });

    assert.equal(calls[0]!.url, "https://api.example.test/orgs/v1/org%2F..%2Fx/billing/metering");
    assert.equal(calls[0]!.method, "PATCH");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      enabled: true,
      cap_usd_micros: 50_000_000,
      standing_order: { enabled: true, threshold_usd_micros: 10_000_000, recharge_usd_micros: 20_000_000 },
    });
    assert.equal(result.metering?.cap_usd_micros, 50_000_000);
    assert.equal(result.metering?.standing_order.payment_method, null);
  });

  it("sends only what was named (disable keeps the cap and the card)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ org_id: "org_123", metering: { ...METERING_BLOCK, enabled: false } }));
    const sdk = makeSdk(fetch);
    await sdk.billing.metering({ orgId: "org_123", enabled: false });
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { enabled: false });
  });

  it("refuses a missing orgId locally", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for a missing orgId");
    });
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.billing.setMetering({ orgId: "", enabled: true }),
      (err: unknown) => err instanceof LocalError && err.context === "setting metering",
    );
    assert.equal(calls.length, 0);
  });

  it("sends a cap under $1 and standing-order amounts under $5 and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "cap_usd_micros must be at least 1000000",
      code: "VALIDATION_FAILED",
      next_actions: [{ type: "edit_request", why: "cap_usd_micros must be at least 1000000" }],
    };
    const cases = [
      { opts: { capUsdMicros: 999_999 }, wire: { enabled: true, cap_usd_micros: 999_999 } },
      { opts: { capUsdMicros: 1.5 }, wire: { enabled: true, cap_usd_micros: 1.5 } },
      {
        opts: { standingOrder: { enabled: true, thresholdUsdMicros: 4_999_999 } },
        wire: { enabled: true, standing_order: { enabled: true, threshold_usd_micros: 4_999_999 } },
      },
      {
        opts: { standingOrder: { enabled: true, rechargeUsdMicros: -1 } },
        wire: { enabled: true, standing_order: { enabled: true, recharge_usd_micros: -1 } },
      },
    ];
    for (const { opts, wire } of cases) {
      const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
      const sdk = makeSdk(fetch);
      await assert.rejects(
        sdk.billing.setMetering({ orgId: "org_123", enabled: true, ...opts }),
        (err: unknown) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.status, 400);
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.deepEqual(err.nextActions, envelope.next_actions);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(JSON.parse(String(calls[0]!.body)), wire);
    }
  });
});

describe("billing.getMetering", () => {
  it("reads the organization by id and returns its metering block", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ org_id: "00000000-0000-4000-8000-000000000001", allowance_usd_micros: 0, email_credits_remaining: 0, tier: "hobby", lease_expires_at: null, auto_recharge_enabled: false, auto_recharge_threshold: 0, metering: METERING_BLOCK }),
    );
    const sdk = makeSdk(fetch);
    const block = await sdk.billing.getMetering("00000000-0000-4000-8000-000000000001");
    assert.equal(calls[0]!.url, "https://api.example.test/orgs/v1/00000000-0000-4000-8000-000000000001/billing");
    assert.equal(block?.headroom.api_calls, 9_000_000);
  });

  it("resolves a wallet through the lookup and returns null when the field is null or absent", async () => {
    const { fetch, calls } = mockFetch((call) =>
      jsonResponse(call.url.includes("lookup")
        ? { org_id: "org_1", allowance_usd_micros: 0, email_credits_remaining: 0, tier: null, lease_expires_at: null, auto_recharge_enabled: false, auto_recharge_threshold: 0 }
        : { org_id: "org_1", metering: null }),
    );
    const sdk = makeSdk(fetch);
    assert.equal(await sdk.billing.getMetering(WALLET_LOWER), null);
    assert.ok(calls[0]!.url.startsWith("https://api.example.test/orgs/v1/lookup?wallet="));
  });
});

describe("billing.createCardSetup", () => {
  it("POSTs the setup route with return_url when given and returns the one-time link", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ org_id: "org_123", setup_url: "https://checkout.example.test/setup", expires_at: "2026-10-28T12:00:00.000Z" }, 201),
    );
    const sdk = makeSdk(fetch);

    const first = await sdk.billing.createCardSetup("org_123");
    assert.equal(calls[0]!.url, "https://api.example.test/orgs/v1/org_123/billing/payment-methods/setup");
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {});
    assert.equal(first.setup_url, "https://checkout.example.test/setup");

    await sdk.billing.createCardSetup("org_123", { returnUrl: "http://localhost:3000/billing" });
    assert.deepEqual(JSON.parse(calls[1]!.body as string), { return_url: "http://localhost:3000/billing" });
  });

  it("sends a non-http return URL and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.billing.createCardSetup("org_123", { returnUrl: "javascript:alert(1)" }),
      isGatewayRefusal,
    );
    assert.deepEqual(JSON.parse(String(calls[0]!.body)), { return_url: "javascript:alert(1)" });
  });
});
