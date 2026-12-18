import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { formatSIWEMessage, siwxHeaders } from "./siwx.js";
import { buildSIWxAuthHeaders } from "./wallet-auth.js";

const ADDRESS = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";

describe("siwxHeaders", () => {
  it("asks the signer to sign the EIP-4361 message the header carries, for the path on the API base", async () => {
    const signed: string[] = [];
    const headers = await siwxHeaders({
      address: ADDRESS,
      path: "/apply/v1/plans/plan_1/commit",
      apiBase: "https://api.example.test",
      sign: async (message) => { signed.push(message); return "0xsig"; },
    });
    const payload = JSON.parse(Buffer.from(headers["SIGN-IN-WITH-X"], "base64").toString("utf8"));
    assert.equal(payload.address, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "checksummed");
    assert.equal(payload.domain, "api.example.test");
    assert.equal(payload.uri, "https://api.example.test/apply/v1/plans/plan_1/commit");
    assert.equal(payload.chainId, "eip155:84532");
    assert.equal(payload.signature, "0xsig");
    assert.match(payload.nonce, /^[0-9a-f]{32}$/);
    assert.equal(Date.parse(payload.expirationTime) - Date.parse(payload.issuedAt), 5 * 60 * 1000);
    assert.deepEqual(signed, [formatSIWEMessage(payload, ADDRESS)]);
  });

  it("makes the header the CLI's key-backed signer makes, the signature apart", async () => {
    const key = "0x" + "11".repeat(32);
    const wallet = { address: "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a", privateKey: key };
    const cli = JSON.parse(Buffer.from(buildSIWxAuthHeaders({ wallet, domain: "d", uri: "u", statement: "Sign in to Run402", chainId: "eip155:84532", nonce: "n", issuedAt: "i" })["SIGN-IN-WITH-X"], "base64").toString("utf8"));
    const ours = JSON.parse(Buffer.from((await siwxHeaders({ address: wallet.address, path: "/x", sign: async () => "0x" }))["SIGN-IN-WITH-X"], "base64").toString("utf8"));
    assert.deepEqual(Object.keys(ours).filter((k) => k !== "expirationTime").sort(), Object.keys(cli).filter((k) => k !== "expirationTime").sort());
    assert.equal(ours.type, "eip191");
    assert.equal(ours.version, "1");
  });
});

describe("siwxHeaders encoding", () => {
  it("encodes the payload as Buffer's base64 does, non-ASCII included", async () => {
    const headers = await siwxHeaders({ address: ADDRESS, path: "/é", apiBase: "https://api.example.test", sign: async () => "0x" });
    const text = Buffer.from(headers["SIGN-IN-WITH-X"], "base64").toString("utf8");
    assert.equal(Buffer.from(text).toString("base64"), headers["SIGN-IN-WITH-X"]);
    assert.equal(JSON.parse(text).uri, "https://api.example.test/é");
  });
});
