import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { paymentOffers } from "./payment-offers.js";

const b64 = (value: unknown, alphabet: "base64" | "base64url") => Buffer.from(JSON.stringify(value)).toString(alphabet);
const challenge = (headers: Record<string, string>) => new Response(null, { status: 402, headers });

const ACCEPTS = {
  x402Version: 2,
  accepts: [
    { scheme: "exact", network: "eip155:8453", amount: "1500000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0xSeller" },
    { scheme: "exact", network: "lnbtc:mainnet", maxAmountRequired: "2100", asset: "sat", payTo: "lnurl-seller" },
  ],
};
const TEMPO = b64({ amount: "250000", currency: "0x20c0000000000000000000000000000000000000", recipient: "0xTempoSeller", methodDetails: { chainId: 4217 } }, "base64url");

describe("paymentOffers", () => {
  it("answers every x402 entry and every MPP charge, each with the amount, asset and payee its seller named", () => {
    const offers = paymentOffers(challenge({
      "PAYMENT-REQUIRED": b64(ACCEPTS, "base64url"),
      "WWW-Authenticate": `Payment id="ch_1", method="tempo", intent="charge", request="${TEMPO}"`,
    }));
    assert.deepEqual(offers, [
      { protocol: "x402", method: "exact", network: "eip155:8453", amount: "1500000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pay_to: "0xSeller" },
      { protocol: "x402", method: "exact", network: "lnbtc:mainnet", amount: "2100", asset: "sat", pay_to: "lnurl-seller" },
      { protocol: "mpp", method: "tempo", intent: "charge", network: "eip155:4217", amount: "250000", asset: "0x20c0000000000000000000000000000000000000", pay_to: "0xTempoSeller" },
    ]);
  });

  it("reads a standard-base64 challenge as well as a base64url one", () => {
    const offers = paymentOffers(challenge({ "PAYMENT-REQUIRED": b64(ACCEPTS, "base64") }));
    assert.deepEqual(offers.map((o) => o.amount), ["1500000", "2100"]);
  });

  it("says null for what an offer does not name, and nothing for an undecodable header", () => {
    assert.deepEqual(paymentOffers(challenge({ "PAYMENT-REQUIRED": b64({ accepts: [{ scheme: "exact" }] }, "base64url") })),
      [{ protocol: "x402", method: "exact", network: null, amount: null, asset: null, pay_to: null }]);
    assert.deepEqual(paymentOffers(challenge({ "PAYMENT-REQUIRED": "%%%not-base64" })), []);
    assert.deepEqual(paymentOffers(new Response(null, { status: 402 })), []);
  });
});
