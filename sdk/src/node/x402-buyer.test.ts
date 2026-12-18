import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  createOfferEIP712,
  createReceiptEIP712,
} from "@x402/extensions/offer-receipt";
import { recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  PaymentBuyerError,
  PaymentPolicyError,
} from "../namespaces/pay.js";
import {
  createX402BuyerFetch,
  X402BalanceError,
  type X402BuyerClient,
} from "./paid-fetch.js";
import * as vendoredOfferReceipt from "./vendor/x402-offer-receipt/index.js";
import type {
  PaymentAttemptRecord,
  PaymentAttemptStore,
} from "./payment-attempts.js";

// Offers and receipts are signed by upstream @x402/extensions and verified by
// the SDK's vendored copy, so these tests also hold the two interoperable.
const offerReceiptRuntime = {
  ...vendoredOfferReceipt,
  ...vendoredOfferReceipt.offerReceiptVerifiers(recoverTypedDataAddress),
};

const PAID_URL = "https://ancestor.run402.app/tribute/1c";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const MERCHANT = privateKeyToAccount(
  "0x1111111111111111111111111111111111111111111111111111111111111111",
);
const BUYER = privateKeyToAccount(
  "0x2222222222222222222222222222222222222222222222222222222222222222",
);
const ROTATED_MERCHANT = privateKeyToAccount(
  "0x3333333333333333333333333333333333333333333333333333333333333333",
);

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function challenge(
  amount = "10000",
  network = "eip155:8453",
  overrides: { asset?: string; resourceUrl?: string } = {},
): Response {
  return new Response(JSON.stringify({ code: "PAYMENT_REQUIRED" }), {
    status: 402,
    headers: {
      "content-type": "application/json",
      "PAYMENT-REQUIRED": encode({
        x402Version: 2,
        resource: {
          url: overrides.resourceUrl ?? PAID_URL,
          description: "tribute",
          mimeType: "application/json",
        },
        accepts: [{
          scheme: "exact",
          network,
          asset: overrides.asset ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          amount,
          payTo: "0xfeed000000000000000000000000000000000000",
          maxTimeoutSeconds: 300,
          extra: {},
        }],
      }),
    },
  });
}

function settlement(network = "eip155:8453"): string {
  return encode({
    success: true,
    payer: "0xbuyer00000000000000000000000000000000000",
    transaction: "0xtransaction",
    network,
  });
}

function fakeClient(onCreate?: () => void, nonce = "same-signed-authorization"): X402BuyerClient {
  return {
    async createPaymentPayload(required) {
      onCreate?.();
      return {
        x402Version: required.x402Version,
        resource: required.resource,
        accepted: required.accepts[0]!,
        payload: { authorization: { nonce } },
      };
    },
  };
}

describe("createX402BuyerFetch", () => {
  it("settles a supported exact challenge and returns a faithful receipt", async () => {
    const seenProofs: string[] = [];
    let calls = 0;
    const buyer = createX402BuyerFetch(fakeClient(), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        calls += 1;
        const proof = new Headers(init?.headers).get("payment-signature");
        if (!proof) return challenge();
        seenProofs.push(proof);
        return new Response(JSON.stringify({ tribute: "accepted" }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "PAYMENT-RESPONSE": settlement(),
          },
        });
      },
    });

    const result = await buyer(PAID_URL, { method: "POST" }, { maxUsdMicros: 10000 });

    assert.equal(calls, 2);
    assert.equal(seenProofs.length, 1);
    assert.equal(result.outcome, "settled");
    assert.deepEqual({
      amountUsdMicros: result.payment?.amountUsdMicros,
      payTo: result.payment?.payTo,
      network: result.payment?.network,
      transaction: result.payment?.transaction,
      resourceUrl: result.payment?.resourceUrl,
    }, {
      amountUsdMicros: 10000,
      payTo: "0xfeed000000000000000000000000000000000000",
      network: "eip155:8453",
      transaction: "0xtransaction",
      resourceUrl: PAID_URL,
    });
    assert.equal(result.payment?.settlement.status, "verified");
    assert.equal(result.payment?.offer.status, "absent");
    assert.equal(result.payment?.merchantReceipt.status, "absent");
    assert.deepEqual(await result.response.json(), { tribute: "accepted" });
  });

  it("rejects a challenge above the default ceiling before signing or paying", async () => {
    let creates = 0;
    let calls = 0;
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async () => {
        calls += 1;
        return challenge("5000000");
      },
    });

    await assert.rejects(buyer(PAID_URL, undefined, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_EXCEEDS_MAX");
      assert.equal(error.fundsMoved, false);
      assert.deepEqual(error.details, {
        challenged_amount_usd_micros: 5000000,
        funds_moved: false,
        max_usd_micros: 100000,
      });
      assert.match(error.message, /maxUsdMicros/);
      return true;
    });
    assert.equal(calls, 1);
    assert.equal(creates, 0);
  });

  it("honors an explicitly raised ceiling", async () => {
    let creates = 0;
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        if (!new Headers(init?.headers).has("payment-signature")) return challenge("5000000");
        return new Response("ok", {
          headers: { "PAYMENT-RESPONSE": settlement() },
        });
      },
    });

    const result = await buyer(PAID_URL, undefined, { maxUsdMicros: 5000000 });

    assert.equal(creates, 1);
    assert.equal(result.payment?.amountUsdMicros, 5000000);
  });

  it("rejects receipt-required payment before signing when no offer is eligible", async () => {
    let creates = 0;
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      offerReceipt: offerReceiptRuntime,
      payerAddresses: [BUYER.address],
      ...attemptOptions(),
      fetch: async () => challenge(),
    });

    await assert.rejects(
      buyer(PAID_URL, undefined, {
        maxUsdMicros: 10_000,
        requireReceipt: true,
      }),
      (error: unknown) =>
        error instanceof PaymentBuyerError &&
        error.code === "MERCHANT_RECEIPT_REQUIRED" &&
        error.fundsMoved === false,
    );
    assert.equal(creates, 0);
  });

  it("selects an eligible later requirement and verifies its direct receipt", async () => {
    const offer = await createOfferEIP712(
      PAID_URL,
      {
        acceptIndex: 1,
        scheme: "exact",
        network: "eip155:8453",
        asset: USDC,
        payTo: MERCHANT.address,
        amount: "10000",
        offerValiditySeconds: 300,
      },
      (typedData) => MERCHANT.signTypedData(typedData as never),
    );
    const receipt = await createReceiptEIP712(
      {
        resourceUrl: PAID_URL,
        payer: BUYER.address,
        network: "eip155:8453",
        transaction: "0xtransaction",
      },
      (typedData) => MERCHANT.signTypedData(typedData as never),
    );
    let acceptedPayTo: string | null = null;
    const buyer = createX402BuyerFetch({
      async createPaymentPayload(required) {
        acceptedPayTo = required.accepts[0]!.payTo;
        return {
          x402Version: required.x402Version,
          resource: required.resource,
          accepted: required.accepts[0]!,
          payload: { authorization: { nonce: "eligible-later" } },
        };
      },
    }, {
      supportedNetworks: ["eip155:8453"],
      offerReceipt: offerReceiptRuntime,
      payerAddresses: [BUYER.address],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        if (!new Headers(init?.headers).has("payment-signature")) {
          return new Response(null, {
            status: 402,
            headers: {
              "PAYMENT-REQUIRED": encode({
                x402Version: 2,
                resource: { url: PAID_URL },
                accepts: [
                  {
                    scheme: "exact",
                    network: "eip155:8453",
                    asset: USDC,
                    amount: "10000",
                    payTo: "0x000000000000000000000000000000000000dead",
                    maxTimeoutSeconds: 300,
                    extra: {},
                  },
                  {
                    scheme: "exact",
                    network: "eip155:8453",
                    asset: USDC,
                    amount: "10000",
                    payTo: MERCHANT.address,
                    maxTimeoutSeconds: 300,
                    extra: {},
                  },
                ],
                extensions: {
                  "offer-receipt": { info: { offers: [offer] } },
                },
              }),
            },
          });
        }
        return new Response('{"order_id":"ord_42"}', {
          status: 201,
          headers: {
            "content-type": "application/json",
            "PAYMENT-RESPONSE": encode({
              success: true,
              payer: BUYER.address,
              transaction: "0xtransaction",
              network: "eip155:8453",
              extensions: {
                "offer-receipt": { info: { receipt } },
              },
            }),
          },
        });
      },
    });

    const result = await buyer(PAID_URL, { method: "POST" }, {
      maxUsdMicros: 10_000,
      requireReceipt: true,
    });

    assert.equal(acceptedPayTo, MERCHANT.address);
    assert.equal(result.payment?.offer.status, "verified");
    assert.equal(result.payment?.merchantReceipt.status, "verified");
    assert.equal(result.payment?.signerRelationship.kind, "direct");
    assert.equal(result.payment?.policy.status, "satisfied");
  });

  it("preserves a paid invalid-receipt result and never recommends another payment", async () => {
    const offer = await createOfferEIP712(
      PAID_URL,
      {
        acceptIndex: 0,
        scheme: "exact",
        network: "eip155:8453",
        asset: USDC,
        payTo: MERCHANT.address,
        amount: "10000",
      },
      (typedData) => MERCHANT.signTypedData(typedData as never),
    );
    const invalidReceipt = await createReceiptEIP712(
      {
        resourceUrl: PAID_URL,
        payer: BUYER.address,
        network: "eip155:8453",
        transaction: "0xtransaction",
      },
      (typedData) => BUYER.signTypedData(typedData as never),
    );
    const buyer = createX402BuyerFetch(fakeClient(), {
      supportedNetworks: ["eip155:8453"],
      offerReceipt: offerReceiptRuntime,
      payerAddresses: [BUYER.address],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        if (!new Headers(init?.headers).has("payment-signature")) {
          return new Response(null, {
            status: 402,
            headers: {
              "PAYMENT-REQUIRED": encode({
                x402Version: 2,
                resource: { url: PAID_URL },
                accepts: [{
                  scheme: "exact",
                  network: "eip155:8453",
                  asset: USDC,
                  amount: "10000",
                  payTo: MERCHANT.address,
                  maxTimeoutSeconds: 300,
                  extra: {},
                }],
                extensions: {
                  "offer-receipt": { info: { offers: [offer] } },
                },
              }),
            },
          });
        }
        return new Response("created", {
          status: 201,
          headers: {
            "PAYMENT-RESPONSE": encode({
              success: true,
              payer: BUYER.address,
              transaction: "0xtransaction",
              network: "eip155:8453",
              extensions: {
                "offer-receipt": {
                  info: { receipt: invalidReceipt },
                },
              },
            }),
          },
        });
      },
    });

    await assert.rejects(
      buyer(PAID_URL, { method: "POST" }, {
        maxUsdMicros: 10_000,
        requireReceipt: true,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PaymentPolicyError);
        assert.equal(error.fundsMoved, true);
        assert.equal(error.mutationState, "committed");
        assert.equal(error.safeToRetry, false);
        assert.equal(
          error.result.payment?.merchantReceipt.status,
          "invalid",
        );
        assert.deepEqual(
          error.nextActions.map((action) => action.type),
          ["reconcile_payment"],
        );
        assert.match(
          error.nextActions[0]?.why ?? "",
          /do not authorize a second payment/i,
        );
        return true;
      },
    );
  });

  it("uses one same-key retry action for trusted receipt recovery", async () => {
    const offer = await createOfferEIP712(
      PAID_URL,
      {
        acceptIndex: 0,
        scheme: "exact",
        network: "eip155:8453",
        asset: USDC,
        payTo: MERCHANT.address,
        amount: "10000",
      },
      (typedData) => MERCHANT.signTypedData(typedData as never),
    );
    const buyer = createX402BuyerFetch(fakeClient(), {
      supportedNetworks: ["eip155:8453"],
      offerReceipt: offerReceiptRuntime,
      payerAddresses: [BUYER.address],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        if (!new Headers(init?.headers).has("payment-signature")) {
          return new Response(null, {
            status: 402,
            headers: {
              "PAYMENT-REQUIRED": encode({
                x402Version: 2,
                resource: { url: PAID_URL },
                accepts: [{
                  scheme: "exact",
                  network: "eip155:8453",
                  asset: USDC,
                  amount: "10000",
                  payTo: MERCHANT.address,
                  maxTimeoutSeconds: 300,
                  extra: {},
                }],
                extensions: {
                  "offer-receipt": { info: { offers: [offer] } },
                },
              }),
            },
          });
        }
        return new Response("created", {
          status: 201,
          headers: {
            "x-run402-merchant-evidence-state": "unavailable",
            "PAYMENT-RESPONSE": settlement(),
          },
        });
      },
    });

    await assert.rejects(
      buyer(PAID_URL, {
        method: "POST",
        headers: { "Idempotency-Key": "order:recover:1" },
      }, {
        maxUsdMicros: 10_000,
        idempotencyKey: "order:recover:1",
        requireReceipt: true,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PaymentPolicyError);
        assert.equal(error.safeToRetry, true);
        assert.deepEqual(error.nextActions, [{
          type: "retry",
          request: "repeat_identical",
          reusePayer: true,
          reuseIdempotencyKey: true,
          why:
            "Repeat the identical request with the same payer and idempotency key to recover the original receipt without another settlement.",
        }]);
        return true;
      },
    );
  });

  it("rejects unsupported challenge networks before signing", async () => {
    let creates = 0;
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async () => challenge("10000", "solana:mainnet"),
    });

    await assert.rejects(buyer(PAID_URL, undefined, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_NETWORK_UNSUPPORTED");
      assert.equal(error.fundsMoved, false);
      assert.deepEqual(error.details, {
        challenge_networks: ["solana:mainnet"],
        configured_rail: "x402",
        funds_moved: false,
        offers: [{ protocol: "x402", method: "exact", network: "solana:mainnet", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pay_to: "0xfeed000000000000000000000000000000000000" }],
        wallet_networks: ["eip155:8453"],
      });
      return true;
    });
    assert.equal(creates, 0);
  });

  it("names an MPP-only 402's offer and the mpp rail switch before signing", async () => {
    let creates = 0;
    const tempo = `Payment id="ch_1", realm="seller.run402.app", method="tempo", intent="charge", request="${Buffer.from(JSON.stringify({ amount: "20000", currency: "0x20c0000000000000000000000000000000000000", recipient: "0xfeed000000000000000000000000000000000000", methodDetails: { chainId: 4217 } })).toString("base64url")}"`;
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async () => new Response(JSON.stringify({ code: "PAYMENT_REQUIRED" }), {
        status: 402,
        headers: { "content-type": "application/json", "WWW-Authenticate": tempo },
      }),
    });

    await assert.rejects(buyer(PAID_URL, undefined, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_NETWORK_UNSUPPORTED");
      assert.equal(error.fundsMoved, false);
      const details = error.details as Record<string, unknown>;
      assert.deepEqual(details.offers, [{ protocol: "mpp", method: "tempo", intent: "charge", network: "eip155:4217", amount: "20000", asset: "0x20c0000000000000000000000000000000000000", pay_to: "0xfeed000000000000000000000000000000000000" }]);
      assert.equal(details.configured_rail, "x402");
      const body = error.body as { next_actions: Array<{ command?: string }> };
      assert.equal(body.next_actions[0]!.command, "run402 init mpp --switch-rail");
      return true;
    });
    assert.equal(creates, 0);
  });

  it("maps a confirmed balance miss to PAYMENT_WALLET_UNFUNDED before signing", async () => {
    const client: X402BuyerClient = {
      async createPaymentPayload() {
        throw new X402BalanceError(
          "X402_INSUFFICIENT_FUNDS",
          "No accepted network has enough USDC.",
          { required_atomic: "10000", network: "eip155:8453" },
        );
      },
    };
    const buyer = createX402BuyerFetch(client, {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async () => challenge(),
    });

    await assert.rejects(buyer(PAID_URL, undefined, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_WALLET_UNFUNDED");
      assert.equal(error.fundsMoved, false);
      assert.equal((error.details as Record<string, unknown>).network, "eip155:8453");
      assert.ok(error.nextActions?.some((action) => action.type === "fund_wallet"));
      return true;
    });
  });

  it("rejects unsupported assets before signing", async () => {
    let creates = 0;
    const unsupportedAsset = "0x0000000000000000000000000000000000000001";
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async () => challenge("10000", "eip155:8453", { asset: unsupportedAsset }),
    });

    await assert.rejects(buyer(PAID_URL, undefined, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_NETWORK_UNSUPPORTED");
      assert.equal(error.fundsMoved, false);
      assert.deepEqual(error.details, {
        challenge_assets: [unsupportedAsset],
        challenge_networks: ["eip155:8453"],
        funds_moved: false,
        wallet_assets: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"],
        wallet_networks: ["eip155:8453"],
      });
      return true;
    });
    assert.equal(creates, 0);
  });

  it("rejects a challenge bound to a different resource URL before signing", async () => {
    let creates = 0;
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async () => challenge("10000", "eip155:8453", {
        resourceUrl: "https://attacker.example/different-intent",
      }),
    });

    await assert.rejects(buyer(PAID_URL, undefined, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_SETTLEMENT_FAILED");
      assert.equal(error.fundsMoved, false);
      assert.deepEqual(error.details, {
        challenge_url: "https://attacker.example/different-intent",
        funds_moved: false,
        request_url: PAID_URL,
      });
      return true;
    });
    assert.equal(creates, 0);
  });

  it("rejects a settlement receipt for a different network", async () => {
    const buyer = createX402BuyerFetch(fakeClient(), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        if (!new Headers(init?.headers).has("payment-signature")) return challenge();
        return new Response("ok", {
          headers: { "PAYMENT-RESPONSE": settlement("eip155:84532") },
        });
      },
    });

    await assert.rejects(buyer(PAID_URL, undefined, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_SETTLEMENT_FAILED");
      assert.equal(error.fundsMoved, "unknown");
      assert.deepEqual(error.details, {
        accepted_network: "eip155:8453",
        funds_moved: "unknown",
        receipt_network: "eip155:84532",
        response_status: 200,
      });
      return true;
    });
  });

  it("encodes the payment proof as STANDARD base64, not base64url", async () => {
    // Regression coverage: the defect that stopped the
    // SDK from paying ANY x402 seller. The proof header was encoded base64url,
    // which substitutes `-` for `+` and `_` for `/` and drops `=` padding, so a
    // seller decoding standard base64 saw no payment at all and re-issued its
    // original 402. There is no verification error on either side, which is why
    // it read as "the seller rejected us" for days.
    //
    // The nonce is chosen so the payload's base64 provably contains a `+` or `/`
    // — otherwise the two alphabets coincide and this test would pass vacuously.
    let seen: string | null = null;
    const buyer = createX402BuyerFetch(fakeClient(undefined, "0xff3f>?~"), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        const proof = new Headers(init?.headers).get("payment-signature");
        if (!proof) return challenge();
        seen = proof;
        return new Response(JSON.stringify({ tribute: "accepted" }), {
          status: 200,
          headers: { "content-type": "application/json", "PAYMENT-RESPONSE": settlement() },
        });
      },
    });
    await buyer(PAID_URL, { method: "POST" }, { maxUsdMicros: 10000 });

    const proof = seen as unknown as string;
    assert.ok(proof, "a proof header was sent");
    assert.match(proof, /[+/]/, "test is only meaningful if the alphabets differ here");
    assert.doesNotMatch(proof, /[-_]/, "base64url alphabet must never reach the wire");
    // A STRICT standard-base64 decode must recover the payload verbatim.
    assert.equal(
      JSON.parse(Buffer.from(proof, "base64").toString("utf8")).payload.authorization.nonce,
      "0xff3f>?~",
    );
  });

  it("reports a bare PAYMENT_REQUIRED re-challenge as a proven non-settlement", async () => {
    // When the paid retry comes back as a plain 402 re-challenge,
    // the seller has NOT accepted the payment and has NOT settled — the payer's
    // on-chain balance is unchanged (verified).
    //
    // Before the fix this fell through to `ambiguous` / fundsMoved "unknown"
    // with safeToRetry false. Correct agent policy on an ambiguous payment is
    // stop-and-reconcile, so an unattended caller stranded permanently on a
    // payment that never happened.
    //
    // Deliberately distinct from the test below: a CONSUMED authorization
    // reports TENANT_X402_PAYMENT_INVALID / "nonce already used" and must stay
    // ambiguous, because there the proof really was spent.
    const buyer = createX402BuyerFetch(fakeClient(), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        const proof = new Headers(init?.headers).get("payment-signature");
        if (!proof) return challenge();
        return new Response(JSON.stringify({
          code: "PAYMENT_REQUIRED",
          error: "Payment required",
          message: "To generate an image, include an x402 payment of $0.03 USDC.",
        }), { status: 402, headers: { "content-type": "application/json" } });
      },
    });

    await assert.rejects(buyer(PAID_URL, { method: "POST" }, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_SETTLEMENT_FAILED");
      // The load-bearing assertions.
      assert.equal(error.fundsMoved, false, "a re-challenge means nothing settled");
      assert.notEqual(error.mutationState, "ambiguous");
      return true;
    });
  });

  it("re-presents the same proof after an ambiguous timeout and reports already_settled", async () => {
    const proofs: string[] = [];
    let calls = 0;
    let creates = 0;
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        calls += 1;
        const proof = new Headers(init?.headers).get("payment-signature");
        if (!proof) return challenge();
        proofs.push(proof);
        if (proofs.length === 1) throw new TypeError("connection reset after settlement");
        return new Response(JSON.stringify({
          code: "TENANT_X402_PAYMENT_INVALID",
          details: { x402_error: "invalid_payload: authorization nonce already used" },
        }), {
          status: 402,
          headers: {
            "content-type": "application/json",
            "PAYMENT-REQUIRED": encode({
              x402Version: 2,
              error: "invalid_payload: authorization nonce already used",
              resource: { url: PAID_URL },
              accepts: [],
            }),
          },
        });
      },
    });

    await assert.rejects(buyer(PAID_URL, { method: "POST" }, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_SETTLEMENT_FAILED");
      assert.equal(error.fundsMoved, "unknown");
      return true;
    });

    const replay = await buyer(PAID_URL, { method: "POST" }, {});

    assert.equal(calls, 3, "challenge + first proof + replayed proof");
    assert.equal(creates, 1, "retry must not mint another authorization");
    assert.equal(proofs.length, 2);
    assert.equal(proofs[0], proofs[1]);
    assert.equal(replay.outcome, "already_settled");
    assert.equal(replay.payment, null, "no tx ref means no pretend settled receipt");
    assert.equal(replay.replay, true);
  });

  it("verifies replayed evidence against its carried signer after the live merchant rotates", async () => {
    const originalOffer = await createOfferEIP712(
      PAID_URL,
      {
        acceptIndex: 0,
        scheme: "exact",
        network: "eip155:8453",
        asset: USDC,
        payTo: MERCHANT.address,
        amount: "10000",
      },
      (typedData) => MERCHANT.signTypedData(typedData as never),
    );
    const rotatedOffer = await createOfferEIP712(
      PAID_URL,
      {
        acceptIndex: 0,
        scheme: "exact",
        network: "eip155:8453",
        asset: USDC,
        payTo: ROTATED_MERCHANT.address,
        amount: "10000",
      },
      (typedData) => ROTATED_MERCHANT.signTypedData(typedData as never),
    );
    const originalReceipt = await createReceiptEIP712(
      {
        resourceUrl: PAID_URL,
        payer: BUYER.address,
        network: "eip155:8453",
        transaction: "0xoriginal-transaction",
      },
      (typedData) => MERCHANT.signTypedData(typedData as never),
    );
    let liveGeneration: "original" | "rotated" = "original";
    let proofCalls = 0;
    let challengeCalls = 0;
    const buyer = createX402BuyerFetch(fakeClient(), {
      supportedNetworks: ["eip155:8453"],
      offerReceipt: offerReceiptRuntime,
      payerAddresses: [BUYER.address],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        if (!new Headers(init?.headers).has("payment-signature")) {
          challengeCalls += 1;
          const isOriginal = liveGeneration === "original";
          return new Response(null, {
            status: 402,
            headers: {
              "PAYMENT-REQUIRED": encode({
                x402Version: 2,
                resource: { url: PAID_URL },
                accepts: [{
                  scheme: "exact",
                  network: "eip155:8453",
                  asset: USDC,
                  amount: "10000",
                  payTo: isOriginal
                    ? MERCHANT.address
                    : ROTATED_MERCHANT.address,
                  maxTimeoutSeconds: 300,
                  extra: {},
                }],
                extensions: {
                  "offer-receipt": {
                    info: {
                      offers: [isOriginal ? originalOffer : rotatedOffer],
                    },
                  },
                },
              }),
            },
          });
        }
        proofCalls += 1;
        if (proofCalls === 1) {
          throw new TypeError("connection reset after settlement");
        }
        return new Response('{"order_id":"ord_original"}', {
          status: 200,
          headers: {
            "content-type": "application/json",
            "PAYMENT-RESPONSE": encode({
              success: true,
              payer: BUYER.address,
              transaction: "0xoriginal-transaction",
              network: "eip155:8453",
              extensions: {
                "offer-receipt": { info: { receipt: originalReceipt } },
              },
            }),
          },
        });
      },
    });

    await assert.rejects(
      buyer(PAID_URL, { method: "POST" }, {
        maxUsdMicros: 10_000,
        requireReceipt: true,
      }),
      (error: unknown) =>
        error instanceof PaymentBuyerError && error.fundsMoved === "unknown",
    );
    liveGeneration = "rotated";

    const replay = await buyer(PAID_URL, { method: "POST" }, {
      maxUsdMicros: 10_000,
      requireReceipt: true,
    });

    assert.equal(challengeCalls, 1, "the retry must keep the original offer");
    assert.equal(replay.replay, true);
    assert.equal(replay.payment?.merchantReceipt.status, "verified");
    assert.equal(replay.payment?.signerRelationship.signer, MERCHANT.address);
    assert.notEqual(
      replay.payment?.signerRelationship.signer,
      ROTATED_MERCHANT.address,
    );
  });

  it("does not reuse an ambiguous proof under a lower retry ceiling", async () => {
    const proofs: string[] = [];
    let creates = 0;
    let calls = 0;
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        calls += 1;
        const proof = new Headers(init?.headers).get("payment-signature");
        if (!proof) return challenge("10000");
        proofs.push(proof);
        if (proofs.length === 1) throw new TypeError("connection reset after settlement");
        return new Response("ok", {
          headers: { "PAYMENT-RESPONSE": settlement() },
        });
      },
    });

    await assert.rejects(buyer(PAID_URL, { method: "POST" }, { maxUsdMicros: 100_000 }),
      (error: unknown) => error instanceof PaymentBuyerError && error.fundsMoved === "unknown");
    await assert.rejects(buyer(PAID_URL, { method: "POST" }, { maxUsdMicros: 1_000 }),
      (error: unknown) => error instanceof PaymentBuyerError && error.code === "PAYMENT_EXCEEDS_MAX");

    const replay = await buyer(PAID_URL, { method: "POST" }, { maxUsdMicros: 100_000 });
    assert.equal(replay.outcome, "settled");
    assert.equal(replay.replay, true);
    assert.equal(calls, 4, "challenge + ambiguous proof + lower-ceiling challenge + original proof retry");
    assert.equal(creates, 1);
    assert.deepEqual(proofs, [proofs[0], proofs[0]]);
  });

  it("collapses concurrent identical challenges onto one signed proof", async () => {
    let challengeCalls = 0;
    let creates = 0;
    let releaseChallenges!: () => void;
    const bothChallenges = new Promise<void>((resolve) => {
      releaseChallenges = resolve;
    });
    const proofs: string[] = [];
    const buyer = createX402BuyerFetch(fakeClient(() => { creates += 1; }), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        const proof = new Headers(init?.headers).get("payment-signature");
        if (!proof) {
          challengeCalls += 1;
          if (challengeCalls === 2) releaseChallenges();
          await bothChallenges;
          return challenge();
        }
        proofs.push(proof);
        return new Response("ok", {
          headers: { "PAYMENT-RESPONSE": settlement() },
        });
      },
    });

    const [first, second] = await Promise.all([
      buyer(PAID_URL, { method: "POST" }, { maxUsdMicros: 100_000 }),
      buyer(PAID_URL, { method: "POST" }, { maxUsdMicros: 100_000 }),
    ]);

    assert.equal(first.outcome, "settled");
    assert.equal(second.outcome, "settled");
    assert.equal(creates, 1);
    assert.equal(proofs.length, 2);
    assert.equal(proofs[0], proofs[1]);
  });

  it("surfaces self-pay as a structured settlement failure with upstream detail", async () => {
    const buyer = createX402BuyerFetch(fakeClient(), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        if (!new Headers(init?.headers).has("payment-signature")) return challenge();
        return new Response(JSON.stringify({
          code: "TENANT_X402_PAYMENT_INVALID",
          details: { x402_error: "self_send_not_allowed" },
        }), {
          status: 402,
          headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encode({
            x402Version: 2,
            error: "self_send_not_allowed",
            resource: { url: PAID_URL },
            accepts: [],
          }) },
        });
      },
    });

    await assert.rejects(buyer(PAID_URL, undefined, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_SETTLEMENT_FAILED");
      assert.equal(error.fundsMoved, false);
      assert.equal((error.details as Record<string, unknown>).upstream_code, "TENANT_X402_PAYMENT_INVALID");
      assert.equal((error.details as Record<string, unknown>).x402_error, "self_send_not_allowed");
      assert.doesNotMatch(JSON.stringify(error), /same-signed-authorization|payment-signature/i);
      return true;
    });
  });

  it("preserves trusted Run402 pending and journals only sanitized recovery identity", async () => {
    const records = new Map<string, PaymentAttemptRecord>();
    const attemptId = "pat_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const key = "ancestor:khufu:tribute:1";
    const store: PaymentAttemptStore = {
      claim(record) {
        if (records.has(record.payment_attempt_id)) return false;
        records.set(record.payment_attempt_id, structuredClone(record));
        return true;
      },
      write(record) {
        records.set(record.payment_attempt_id, structuredClone(record));
      },
      read(id) {
        return records.get(id) ?? null;
      },
    };
    const buyer = createX402BuyerFetch(fakeClient(), {
      supportedNetworks: ["eip155:8453"],
      store,
      createAttemptId: () => attemptId,
      now: () => "2026-07-22T12:00:00.000Z",
      fetch: async (_input, init) => {
        if (!new Headers(init?.headers).has("payment-signature")) return challenge();
        return responseAt(PAID_URL, JSON.stringify({
          code: "PAYMENT_INTENT_PENDING",
          message: "Settlement is still being reconciled.",
          payment_id: "txp_pending_1",
          intent_state: "ambiguous",
          funds_moved: false,
          safe_to_retry: true,
          retryable: true,
          next_actions: [{
            type: "retry",
            method: "POST",
            idempotency_key: key,
            why: "Repeat the identical request with the same payer and key.",
          }],
        }), {
          status: 409,
          headers: {
            "content-type": "application/json",
            "retry-after": "3",
            "x-run402-payment-id": "txp_pending_1",
            "x-run402-payment-deduplicated": "false",
            "x-run402-payment-funds-moved": "false",
            "x-run402-payment-delivery": "none",
            "x-run402-payment-intent-state": "pending",
          },
        });
      },
    });

    await assert.rejects(
      buyer(PAID_URL, { method: "POST", headers: { "Idempotency-Key": key } }, {
        maxUsdMicros: 10_000,
        idempotencyKey: key,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PaymentBuyerError);
        assert.equal(error.code, "PAYMENT_INTENT_PENDING");
        assert.equal(error.status, 409);
        assert.equal(error.fundsMoved, false, "preserves current-attempt movement independently of ambiguous intent state");
        assert.equal(error.paymentId, "txp_pending_1");
        assert.equal(error.intentState, "ambiguous");
        assert.equal(error.delivery, "none");
        assert.equal(error.deduplicated, false);
        assert.equal(error.safeToRetry, true);
        assert.deepEqual(error.nextActions?.map((action) => action.type), ["retry"]);
        return true;
      },
    );

    const record = records.get(attemptId)!;
    assert.equal(record.state, "intent_pending");
    assert.equal(record.mutation_state, "ambiguous");
    assert.equal(record.payment_id, "txp_pending_1");
    assert.equal(record.intent_state, "pending");
    assert.equal(record.retry_after_seconds, 3);
    assert.equal(record.caller_key_sha256, createHash("sha256").update(key).digest("hex"));
    const serialized = JSON.stringify(record);
    assert.doesNotMatch(serialized, new RegExp(key));
    assert.doesNotMatch(serialized, /payment-signature|authorization|proof|\/tribute\/1c/i);
  });
  // GH-594: a third-party seller settles the payment and then deliberately
  // answers a well-formed non-2xx (the paid action was rejected on its merits),
  // carrying a valid standard PAYMENT-RESPONSE receipt. Funds provably moved and
  // the seller's body explains why delivery failed, so the buyer must report a
  // settled payment with failed delivery, not an ambiguous outcome.
  for (const [status, sellerBody] of [
    [400, { effect: "rejected", error: "message_too_long" }],
    [403, { effect: "banned", error: "wallet_banned" }],
    [410, { effect: "none", error: "ad_dropped" }],
  ] as const) {
    it(`reports a settled ${status} with a valid PAYMENT-RESPONSE as delivery failed, not ambiguous`, async () => {
      const sellerUrl = "https://swarm402.com/api/moneytalks/coin/1c";
      const records = new Map<string, PaymentAttemptRecord>();
      const store: PaymentAttemptStore = {
        claim(record) {
          if (records.has(record.payment_attempt_id)) return false;
          records.set(record.payment_attempt_id, structuredClone(record));
          return true;
        },
        write(record) {
          records.set(record.payment_attempt_id, structuredClone(record));
        },
        read(id) {
          return records.get(id) ?? null;
        },
      };
      const buyer = createX402BuyerFetch(fakeClient(), {
        supportedNetworks: ["eip155:8453"],
        store,
        createAttemptId: () => "pat_59459459459459459459459459459459",
        now: () => "2026-07-22T12:00:00.000Z",
        fetch: async (_input, init) => {
          if (!new Headers(init?.headers).has("payment-signature")) {
            return challenge("10000", "eip155:8453", { resourceUrl: sellerUrl });
          }
          return responseAt(sellerUrl, JSON.stringify(sellerBody), {
            status,
            headers: { "content-type": "application/json", "PAYMENT-RESPONSE": settlement() },
          });
        },
      });

      const result = await buyer(sellerUrl, { method: "POST", body: "{}" }, { maxUsdMicros: 10_000 });

      assert.equal(result.outcome, "settled");
      assert.equal(result.response.status, status);
      assert.equal(result.payment?.fundsMoved, true);
      assert.equal(result.payment?.transaction, "0xtransaction");
      assert.equal(result.payment?.settlement.status, "verified");
      assert.deepEqual(result.payment?.delivery, { status: "failed", replay: false });
      assert.deepEqual(await result.response.json(), sellerBody, "the seller's body is surfaced");

      const record = records.get("pat_59459459459459459459459459459459")!;
      assert.equal(record.state, "completed");
      assert.equal(record.mutation_state, "completed");
      assert.equal(record.response_status, status);
    });
  }

  it("keeps a settled-looking non-2xx without a PAYMENT-RESPONSE receipt ambiguous", async () => {
    const sellerUrl = "https://swarm402.com/api/moneytalks/coin/1c";
    const buyer = createX402BuyerFetch(fakeClient(), {
      supportedNetworks: ["eip155:8453"],
      ...attemptOptions(),
      fetch: async (_input, init) => {
        if (!new Headers(init?.headers).has("payment-signature")) {
          return challenge("10000", "eip155:8453", { resourceUrl: sellerUrl });
        }
        return responseAt(sellerUrl, JSON.stringify({ effect: "rejected", error: "message_too_long" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await assert.rejects(buyer(sellerUrl, { method: "POST", body: "{}" }, {}), (error: unknown) => {
      assert.ok(error instanceof PaymentBuyerError);
      assert.equal(error.code, "PAYMENT_SETTLEMENT_FAILED");
      assert.equal(error.fundsMoved, "unknown");
      assert.equal((error.details as Record<string, unknown>).upstream_code, "X402_PAYMENT_OUTCOME_AMBIGUOUS");
      return true;
    });
  });

  it("keeps a non-2xx with an invalid (wrong-network or unsuccessful) receipt ambiguous", async () => {
    const sellerUrl = "https://swarm402.com/api/moneytalks/coin/1c";
    for (const receipt of [
      settlement("eip155:84532"),
      encode({ success: false, transaction: "", network: "eip155:8453" }),
      "not-base64-json",
    ]) {
      const buyer = createX402BuyerFetch(fakeClient(), {
        supportedNetworks: ["eip155:8453"],
        ...attemptOptions(),
        fetch: async (_input, init) => {
          if (!new Headers(init?.headers).has("payment-signature")) {
            return challenge("10000", "eip155:8453", { resourceUrl: sellerUrl });
          }
          return responseAt(sellerUrl, JSON.stringify({ effect: "rejected" }), {
            status: 400,
            headers: { "content-type": "application/json", "PAYMENT-RESPONSE": receipt },
          });
        },
      });

      await assert.rejects(buyer(sellerUrl, { method: "POST", body: "{}" }, {}), (error: unknown) => {
        assert.ok(error instanceof PaymentBuyerError);
        assert.equal(error.fundsMoved, "unknown");
        assert.equal((error.details as Record<string, unknown>).upstream_code, "X402_PAYMENT_OUTCOME_AMBIGUOUS");
        return true;
      });
    }
  });

});

function responseAt(url: string, body: BodyInit | null, init: ResponseInit): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function attemptOptions(): {
  store: PaymentAttemptStore;
  createAttemptId: () => string;
  now: () => string;
} {
  const records = new Map<string, PaymentAttemptRecord>();
  let sequence = 0;
  return {
    store: {
      claim(record) {
        if (records.has(record.payment_attempt_id)) return false;
        records.set(record.payment_attempt_id, structuredClone(record));
        return true;
      },
      write(record) {
        records.set(record.payment_attempt_id, structuredClone(record));
      },
      read(id) {
        return records.get(id) ?? null;
      },
    },
    createAttemptId() {
      sequence += 1;
      return `pat_${sequence.toString(16).padStart(32, "0")}`;
    },
    now: () => "2026-07-22T12:00:00.000Z",
  };
}
