import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Run402 } from "../index.js";
import { ApiError, LocalError, ProjectCredentialNotFound } from "../errors.js";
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

function makeCreds(): CredentialsProvider {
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

describe("contracts.transfer (app-wallet)", () => {
  it("POSTs the gasless transfer to the signer's transfer route with the service key and the idempotency key", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ transfer_id: "txf_1", signer_id: "cwlt_1", status: "settled", tx_hash: "0x" + "ab".repeat(32), chain: "base-sepolia", network: "eip155:84532", asset: "usdc", asset_address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", to: "0x4444444444444444444444444444444444444444", amount: "100000", nonce: "0x" + "cd".repeat(32), failed_phase: null, facilitator_reason: null, created_at: "2026-10-14T00:00:00.000Z", updated_at: "2026-10-14T00:00:00.000Z" }),
    );
    const result = await makeSdk(fetch).contracts.transfer("prj_known", {
      signerId: "cwlt_1", chain: "base-sepolia", to: "0x4444444444444444444444444444444444444444", amount: "100000", idempotencyKey: "payout:swp_1",
    });
    assert.equal(result.status, "settled");
    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/signers/cwlt_1/transfers");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers.Authorization, "Bearer service_xxx");
    assert.equal(calls[0]!.headers["Idempotency-Key"], "payout:swp_1");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { chain: "base-sepolia", asset: "usdc", to: "0x4444444444444444444444444444444444444444", amount: "100000" });
  });

  it("refuses a bad amount, address, or chain before any fetch, and reads transfers back", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ transfers: [] }));
    const sdk = makeSdk(fetch);
    await assert.rejects(sdk.contracts.transfer("prj_known", { signerId: "cwlt_1", chain: "base-sepolia", to: "0x4444444444444444444444444444444444444444", amount: "1.5" }), LocalError);
    await assert.rejects(sdk.contracts.transfer("prj_known", { signerId: "cwlt_1", chain: "base-sepolia", to: "nope", amount: "1" }), LocalError);
    await assert.rejects(sdk.contracts.transfer("prj_known", { signerId: "cwlt_1", chain: "polygon" as never, to: "0x4444444444444444444444444444444444444444", amount: "1" }), LocalError);
    assert.equal(calls.length, 0);
    await sdk.contracts.listTransfers("prj_known", "cwlt_1");
    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/signers/cwlt_1/transfers");
    assert.equal(calls[0]!.method, "GET");
    await sdk.contracts.transferStatus("prj_known", "cwlt_1", "txf_1");
    assert.equal(calls[1]!.url, "https://api.example.test/contracts/v1/signers/cwlt_1/transfers/txf_1");
  });
});

describe("contracts.listSigners", () => {
  it("returns a typed signers array with the documented fields", async () => {
    const signers = [
      {
        signer_id: "cwlt_abc",
        address: "0x1111111111111111111111111111111111111111",
        chain: "base-mainnet",
        status: "active",
        balance_wei: "1000000000000000",
        threshold_wei: "500000000000000",
        recovery_address: "0x2222222222222222222222222222222222222222",
        created_at: "2025-01-01T00:00:00Z",
      },
    ];
    const { fetch, calls } = mockFetch(() => jsonResponse({ signers }));
    const sdk = makeSdk(fetch);
    const result = await sdk.contracts.listSigners("prj_known");

    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/signers");
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");

    assert.equal(result.signers.length, 1);
    const s = result.signers[0]!;
    assert.equal(s.signer_id, "cwlt_abc");
    assert.equal(s.address, "0x1111111111111111111111111111111111111111");
    assert.equal(s.chain, "base-mainnet");
    assert.equal(s.status, "active");
    assert.equal(s.balance_wei, "1000000000000000");
    assert.equal(s.threshold_wei, "500000000000000");
    assert.equal(s.recovery_address, "0x2222222222222222222222222222222222222222");
    assert.equal(s.created_at, "2025-01-01T00:00:00Z");
  });

  it("throws ProjectCredentialNotFound for missing local credentials before any fetch", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);
    await assert.rejects(sdk.contracts.listSigners("prj_missing"), ProjectCredentialNotFound);
    assert.equal(calls.length, 0);
  });
});

describe("contracts.getSigner", () => {
  it("returns a typed signer summary with documented fields", async () => {
    const signer = {
      signer_id: "cwlt_abc",
      address: "0x1111111111111111111111111111111111111111",
      chain: "base-sepolia",
      status: "suspended",
      balance_wei: "0",
      threshold_wei: null,
      recovery_address: null,
      created_at: "2025-01-01T00:00:00Z",
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(signer));
    const sdk = makeSdk(fetch);
    const result = await sdk.contracts.getSigner("prj_known", "cwlt_abc");

    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/signers/cwlt_abc");
    assert.equal(calls[0]!.method, "GET");
    assert.equal(result.signer_id, "cwlt_abc");
    assert.equal(result.chain, "base-sepolia");
    assert.equal(result.status, "suspended");
    assert.equal(result.threshold_wei, null);
    assert.equal(result.recovery_address, null);
  });
});

describe("contracts.provisionSigner", () => {
  it("returns at least signer_id, address, chain", async () => {
    const provisioned = {
      signer_id: "cwlt_new",
      address: "0xaaaa000000000000000000000000000000000000",
      chain: "base-mainnet",
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(provisioned));
    const sdk = makeSdk(fetch);
    const result = await sdk.contracts.provisionSigner("prj_known", { chain: "base-mainnet" });

    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/signers");
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { chain: "base-mainnet" });
    assert.equal(result.signer_id, "cwlt_new");
    assert.equal(result.address, "0xaaaa000000000000000000000000000000000000");
    assert.equal(result.chain, "base-mainnet");
  });

  it("includes recovery_address in body when provided", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        signer_id: "cwlt_new",
        address: "0xaaaa000000000000000000000000000000000000",
        chain: "base-mainnet",
      }),
    );
    const sdk = makeSdk(fetch);
    await sdk.contracts.provisionSigner("prj_known", {
      chain: "base-mainnet",
      recoveryAddress: "0x3333333333333333333333333333333333333333",
    });
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      chain: "base-mainnet",
      recovery_address: "0x3333333333333333333333333333333333333333",
    });
  });

  it("rejects unsupported chains before fetch", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);

    await assert.rejects(
      sdk.contracts.provisionSigner("prj_known", { chain: "polygon" as any }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });

  it("rejects malformed recovery addresses before fetch", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);

    await assert.rejects(
      sdk.contracts.provisionSigner("prj_known", {
        chain: "base-mainnet",
        recoveryAddress: "0xabc",
      }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });
});

describe("contracts.setRecovery", () => {
  it("rejects malformed recovery addresses before fetch", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);

    await assert.rejects(
      sdk.contracts.setRecovery("prj_known", "cwlt_abc", "0xabc"),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });
});

describe("contracts.setLowBalanceAlert", () => {
  for (const thresholdWei of ["abc", "1.5", "-1", "1e18"]) {
    it(`rejects malformed thresholdWei ${JSON.stringify(thresholdWei)} before fetch`, async () => {
      const { fetch, calls } = mockFetch(() => jsonResponse({}));
      const sdk = makeSdk(fetch);

      await assert.rejects(
        sdk.contracts.setLowBalanceAlert("prj_known", "cwlt_abc", thresholdWei),
        LocalError,
      );
      assert.equal(calls.length, 0);
    });
  }

  for (const thresholdWei of ["0", "1000000000000000000"]) {
    it(`accepts decimal non-negative integer thresholdWei ${thresholdWei}`, async () => {
      const { fetch, calls } = mockFetch(() => jsonResponse({}));
      const sdk = makeSdk(fetch);

      await sdk.contracts.setLowBalanceAlert("prj_known", "cwlt_abc", thresholdWei);

      assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/signers/cwlt_abc/alert");
      assert.deepEqual(JSON.parse(calls[0]!.body as string), { threshold_wei: thresholdWei });
    });
  }
});

describe("contracts.call", () => {
  it("returns a typed result with call_id, status, tx_hash", async () => {
    const callRes = {
      call_id: "call_xyz",
      status: "submitted",
      tx_hash: null,
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(callRes));
    const sdk = makeSdk(fetch);
    const result = await sdk.contracts.call("prj_known", {
      signerId: "cwlt_abc",
      chain: "base-mainnet",
      contractAddress: "0x4444444444444444444444444444444444444444",
      abiFragment: [{ type: "function", name: "ping", inputs: [], outputs: [] }],
      functionName: "ping",
      args: [],
    });

    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/call");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(result.call_id, "call_xyz");
    assert.equal(result.status, "submitted");
    assert.equal(result.tx_hash, null);
  });

  it("sets the Idempotency-Key header when idempotencyKey is provided", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ call_id: "c", status: "submitted", tx_hash: null }),
    );
    const sdk = makeSdk(fetch);
    await sdk.contracts.call("prj_known", {
      signerId: "cwlt_abc",
      chain: "base-mainnet",
      contractAddress: "0x4444444444444444444444444444444444444444",
      abiFragment: [],
      functionName: "noop",
      args: [],
      idempotencyKey: "key-1",
    });
    assert.equal(calls[0]!.headers["Idempotency-Key"], "key-1");
  });

  for (const value of ["abc", "1.5", "-1", "1e18"]) {
    it(`rejects malformed value ${JSON.stringify(value)} before fetch`, async () => {
      const { fetch, calls } = mockFetch(() => jsonResponse({}));
      const sdk = makeSdk(fetch);

      await assert.rejects(
        sdk.contracts.call("prj_known", {
          signerId: "cwlt_abc",
          chain: "base-mainnet",
          contractAddress: "0x4444444444444444444444444444444444444444",
          abiFragment: [],
          functionName: "noop",
          args: [],
          value,
        }),
        LocalError,
      );
      assert.equal(calls.length, 0);
    });
  }

  for (const value of ["0", "1000000000000000000"]) {
    it(`accepts decimal non-negative integer value ${value}`, async () => {
      const { fetch, calls } = mockFetch(() =>
        jsonResponse({ call_id: "c", status: "submitted", tx_hash: null }),
      );
      const sdk = makeSdk(fetch);

      await sdk.contracts.call("prj_known", {
        signerId: "cwlt_abc",
        chain: "base-mainnet",
        contractAddress: "0x4444444444444444444444444444444444444444",
        abiFragment: [],
        functionName: "noop",
        args: [],
        value,
      });

      assert.equal(JSON.parse(calls[0]!.body as string).value, value);
    });
  }

  it("accepts CLI-style aliases (to/abi/fn) and resolves to the same wire request", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ call_id: "c", status: "submitted", tx_hash: null }),
    );
    const sdk = makeSdk(fetch);
    await sdk.contracts.call("prj_known", {
      signerId: "cwlt_abc",
      chain: "base-mainnet",
      to: "0x4444444444444444444444444444444444444444",
      abi: [{ type: "function", name: "ping" }],
      fn: "ping",
      args: [],
    });
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      signer_id: "cwlt_abc",
      chain: "base-mainnet",
      contract_address: "0x4444444444444444444444444444444444444444",
      abi_fragment: [{ type: "function", name: "ping" }],
      function_name: "ping",
      args: [],
    });
  });

  it("throws LocalError when neither contractAddress nor to is provided", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.contracts.call("prj_known", {
        signerId: "cwlt_abc",
        chain: "base-mainnet",
        abiFragment: [],
        functionName: "ping",
        args: [],
      }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });

  it("rejects malformed contract addresses before fetch", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);

    await assert.rejects(
      sdk.contracts.call("prj_known", {
        signerId: "cwlt_abc",
        chain: "base-mainnet",
        contractAddress: "0xabc",
        abiFragment: [],
        functionName: "ping",
        args: [],
      }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });
});

describe("contracts.read", () => {
  it("POSTs to /contracts/v1/read with snake_case fields and no auth", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ result: 42 }));
    const sdk = makeSdk(fetch);
    const result = await sdk.contracts.read({
      chain: "base-mainnet",
      contractAddress: "0x4444444444444444444444444444444444444444",
      abiFragment: [{ type: "function", name: "ping" }],
      functionName: "ping",
      args: [],
    });

    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/read");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      chain: "base-mainnet",
      contract_address: "0x4444444444444444444444444444444444444444",
      abi_fragment: [{ type: "function", name: "ping" }],
      function_name: "ping",
      args: [],
    });
    assert.equal(result.result, 42);
  });

  it("accepts CLI-style aliases (to/abi/fn) and resolves to the same wire request", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ result: "0x" }));
    const sdk = makeSdk(fetch);
    await sdk.contracts.read({
      chain: "base-mainnet",
      to: "0x4444444444444444444444444444444444444444",
      abi: [{ type: "function", name: "ping" }],
      fn: "ping",
      args: [],
    });
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      chain: "base-mainnet",
      contract_address: "0x4444444444444444444444444444444444444444",
      abi_fragment: [{ type: "function", name: "ping" }],
      function_name: "ping",
      args: [],
    });
  });

  it("prefers the canonical field over the alias when both are given", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ result: null }));
    const sdk = makeSdk(fetch);
    await sdk.contracts.read({
      chain: "base-mainnet",
      contractAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      to: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      abiFragment: [{ canonical: true }],
      abi: [{ canonical: false }],
      functionName: "canonical",
      fn: "alias",
      args: [],
    });
    const wire = JSON.parse(calls[0]!.body as string);
    assert.equal(wire.contract_address, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.deepEqual(wire.abi_fragment, [{ canonical: true }]);
    assert.equal(wire.function_name, "canonical");
  });

  it("throws LocalError when neither contractAddress nor to is provided", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.contracts.read({
        chain: "base-mainnet",
        abiFragment: [],
        functionName: "ping",
        args: [],
      }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });

  it("throws LocalError when neither abiFragment nor abi is provided", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.contracts.read({
        chain: "base-mainnet",
        contractAddress: "0x4444444444444444444444444444444444444444",
        functionName: "ping",
        args: [],
      }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });

  it("throws LocalError when neither functionName nor fn is provided", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.contracts.read({
        chain: "base-mainnet",
        contractAddress: "0x4444444444444444444444444444444444444444",
        abiFragment: [],
        args: [],
      }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });

  it("rejects malformed contract addresses before fetch", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);

    await assert.rejects(
      sdk.contracts.read({
        chain: "base-mainnet",
        contractAddress: "0xabc",
        abiFragment: [],
        functionName: "ping",
        args: [],
      }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });
});

describe("contracts.callStatus", () => {
  it("GETs /contracts/v1/calls/:id with bearer auth", async () => {
    const callStatus = {
      call_id: "call_xyz",
      status: "confirmed",
      tx_hash: "0xdeadbeef",
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(callStatus));
    const sdk = makeSdk(fetch);
    const result = await sdk.contracts.callStatus("prj_known", "call_xyz");

    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/calls/call_xyz");
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.equal(result.call_id, "call_xyz");
    assert.equal(result.status, "confirmed");
    assert.equal(result.tx_hash, "0xdeadbeef");
  });
});

describe("contracts.drain", () => {
  it("POSTs the destination_address with the X-Confirm-Drain header", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ call_id: "call_drain", status: "submitted", tx_hash: null }),
    );
    const sdk = makeSdk(fetch);
    const result = await sdk.contracts.drain(
      "prj_known",
      "cwlt_abc",
      "0x5555555555555555555555555555555555555555",
    );

    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/signers/cwlt_abc/drain");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["X-Confirm-Drain"], "cwlt_abc");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      destination_address: "0x5555555555555555555555555555555555555555",
    });
    assert.equal(result.call_id, "call_drain");
  });

  it("rejects malformed destination addresses before fetch", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);

    await assert.rejects(
      sdk.contracts.drain("prj_known", "cwlt_abc", "0xabc"),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });
});

describe("contracts.deleteSigner", () => {
  it("DELETEs /contracts/v1/signers/:id with X-Confirm-Delete header", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ signer_id: "cwlt_abc", deleted_at: "2025-01-02T00:00:00Z" }),
    );
    const sdk = makeSdk(fetch);
    const result = await sdk.contracts.deleteSigner("prj_known", "cwlt_abc");

    assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/signers/cwlt_abc");
    assert.equal(calls[0]!.method, "DELETE");
    assert.equal(calls[0]!.headers["X-Confirm-Delete"], "cwlt_abc");
    assert.equal(result.signer_id, "cwlt_abc");
  });
});

describe("contracts.deploy", () => {
  for (const bytecode of ["deadbeef", "0xabc", `0x${"00".repeat(128 * 1024 + 1)}`]) {
    it(`sends bytecode the gateway judges (${bytecode.slice(0, 10)}…) and surfaces its 400`, async () => {
      const gatewayBody = {
        code: "VALIDATION_FAILED",
        message: "invalid_bytecode",
        next_actions: [{ type: "edit_request", why: "Change the request as the message describes." }],
      };
      const { fetch, calls } = mockFetch(() => jsonResponse(gatewayBody, 400));
      const sdk = makeSdk(fetch);
      await assert.rejects(
        sdk.contracts.deploy("prj_known", { signerId: "cwlt_abc", chain: "base-mainnet", bytecode }),
        (err: unknown) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.status, 400);
          assert.equal(err.code, "VALIDATION_FAILED");
          assert.deepEqual(err.body, gatewayBody);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.url, "https://api.example.test/contracts/v1/deploy");
      assert.equal((JSON.parse(String(calls[0]!.body)) as { bytecode: string }).bytecode, bytecode);
    });
  }

  it("refuses a missing bytecode locally", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.contracts.deploy("prj_known", { signerId: "cwlt_abc", chain: "base-mainnet", bytecode: "" }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });
});
