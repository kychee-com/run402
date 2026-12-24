/**
 * Unit tests for the `functions` namespace. Covers deploy, invoke, logs,
 * list, delete, update, schedule / unschedule and the `since`
 * ISO→epoch conversion.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Run402, createCiSessionCredentials } from "../index.js";
import { ApiError, LocalError, ProjectCredentialNotFound } from "../errors.js";
import { FunctionRunTerminalError, classifyFunctionLogLine } from "./functions.js";
import type { CredentialsProvider } from "../credentials.js";

function makeCreds(): CredentialsProvider {
  return {
    async getAuth() { return { "SIGN-IN-WITH-X": "test" }; },
    async getProjectCredentials(id: string) {
      if (id === "prj_known") return { anon_key: "anon_k", service_key: "svc_k" };
      return null;
    },
  };
}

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

function makeSdk(fetchImpl: typeof globalThis.fetch): Run402 {
  return new Run402({
    apiBase: "https://api.example.test",
    credentials: makeCreds(),
    fetch: fetchImpl,
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The gateway's refusal of a value it judges: 400 with code, message and next_actions. */
function gateway400(code: string, message: string): Response {
  return json({ code, message, next_actions: [{ type: "edit_request", why: message }] }, 400);
}

/** The SDK surfaces the gateway's refusal as its usual ApiError, code and next_actions intact. */
function isGateway400(code: string) {
  return (err: unknown) =>
    err instanceof ApiError &&
    err.status === 400 &&
    err.code === code &&
    Array.isArray(err.nextActions) &&
    err.nextActions.length > 0;
}

/**
 * A `mockFetch` handler that drives the unified-apply engine to terminal
 * success for a single `functions.patch.set` deploy: `missing_content: []`
 * (so the CAS upload dance is skipped) + a terminal `"ready"` commit (so the
 * operation poll is skipped). The `functions` deploy re-point rides this path
 * instead of the deleted legacy admin route.
 */
function applyOkFetch(opts: { planId: string; warnings?: unknown[]; lists?: unknown[][] }) {
  const { planId, warnings = [] } = opts;
  // Successive answers of the service-key function list (before, after);
  // the last one repeats.
  const lists = opts.lists ?? [[]];
  let listCalls = 0;
  return mockFetch((call) => {
    if (call.method === "GET" && call.url.endsWith("/projects/v1/admin/prj_known/functions")) {
      const functions = lists[Math.min(listCalls, lists.length - 1)];
      listCalls++;
      return json({ functions });
    }
    if (call.url.endsWith("/apply/v1/plans")) {
      return json({
        plan_id: planId,
        operation_id: "op_fn",
        base_release_id: null,
        manifest_digest: "digest",
        missing_content: [],
        diff: { resources: {} },
        warnings,
      });
    }
    if (call.url.endsWith(`/apply/v1/plans/${planId}/commit`)) {
      return json({ operation_id: "op_fn", status: "ready", release_id: "rel_fn", urls: {} });
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
}

describe("functions.deploy", () => {
  it("deploys via a functions.patch.set apply plan, not the deleted legacy route", async () => {
    const { fetch, calls } = applyOkFetch({
      planId: "plan_fn",
      warnings: [
        { code: "BUNDLE_SIZE", severity: "low", requires_confirmation: false, message: "bundle is large" },
      ],
    });
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.deploy("prj_known", {
      name: "hello",
      code: "export default async () => new Response('ok')",
      deps: ["lodash"],
    });

    // Routed through unified apply — never the deleted admin route, never a
    // service-key bearer (auth shifts to the project.deploy credential).
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"));
    assert(planCall, "posted an /apply/v1/plans plan");
    assert.equal(planCall!.method, "POST");
    assert(
      !calls.some((c) => c.method !== "GET" && c.url.includes("/projects/v1/admin/")),
      "must not POST the deleted /projects/v1/admin/:id/functions route",
    );
    assert.notEqual(planCall!.headers["Authorization"], "Bearer svc_k");

    // The function rides under functions.patch.set.<name>, code as a content
    // ref, deps preserved (capability apply-v1-function-deps).
    const spec = (JSON.parse(planCall!.body as string) as { spec: Record<string, any> }).spec;
    assert.equal(spec.project_id, "prj_known");
    const fn = spec.functions.patch.set.hello;
    assert(fn, "functions.patch.set.hello present");
    assert.equal(typeof fn.source?.sha256, "string");
    assert.deepEqual(fn.deps, ["lodash"]);

    // Mapped back to the stable FunctionDeployResult contract. The build
    // metadata is read from the function record after the apply; this list
    // has no record for the function, so both are null.
    assert.equal(result.name, "hello");
    assert.equal(result.status, "deployed");
    assert.equal(result.url, "https://api.example.test/functions/v1/hello");
    assert.equal(result.runtime_version, null);
    assert.equal(result.deps_resolved, null);
    assert.deepEqual(result.warnings, ["bundle is large"]);
  });

  it("reports runtime_version and deps_resolved from the function record read after the deploy", async () => {
    const record = (extra: Record<string, unknown>) => [
      { name: "other", url: "u", runtime: "node22", timeout: 10, memory: 128, triggers: [], created_at: "t", updated_at: "t", runtime_version: "9.9.9", deps_resolved: { other: "1.0.0" } },
      { name: "hello", url: "u", runtime: "node22", timeout: 10, memory: 128, triggers: [], created_at: "t", updated_at: "t", ...extra },
    ];
    const deploy = (lists: unknown[][]) => {
      const { fetch, calls } = applyOkFetch({ planId: "plan_meta", lists });
      return makeSdk(fetch).functions
        .deploy("prj_known", { name: "hello", code: "export default async () => new Response('ok')", deps: ["date-fns@^3.6.0"] })
        .then((result) => ({ result, calls }));
    };

    // Before the deploy the function does not exist; the record read after
    // the apply carries what the platform built.
    const built = await deploy([[], record({ runtime_version: "3.7.0", deps_resolved: { "date-fns": "3.6.0" } })]);
    assert.equal(built.result.runtime_version, "3.7.0");
    assert.deepEqual(built.result.deps_resolved, { "date-fns": "3.6.0" });
    // One list read before the apply (the triggers to keep) and one after.
    assert.equal(built.calls.filter((c) => c.method === "GET" && c.url.endsWith("/functions")).length, 2);

    // A record without the fields (an older platform) reads as null.
    const bare = await deploy([[], record({})]);
    assert.equal(bare.result.runtime_version, null);
    assert.equal(bare.result.deps_resolved, null);

    // Only one of the two present.
    const half = await deploy([[], record({ runtime_version: "3.7.0" })]);
    assert.equal(half.result.runtime_version, "3.7.0");
    assert.equal(half.result.deps_resolved, null);
  });

  it("maps legacy config { timeout, memory } to the apply FunctionSpec shape", async () => {
    const { fetch, calls } = applyOkFetch({ planId: "plan_cfg" });
    const sdk = makeSdk(fetch);
    await sdk.functions.deploy("prj_known", {
      name: "cfg",
      code: "export default async () => new Response('ok')",
      config: { timeout: 20, memory: 256 },
    });
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"))!;
    const fn = (JSON.parse(planCall.body as string) as { spec: Record<string, any> }).spec.functions.patch.set.cfg;
    assert.deepEqual(fn.config, { timeout_seconds: 20, memory_mb: 256 });
  });

  it("forwards `tools` passed as data, and sends none when the isomorphic entry is given none", async () => {
    const tools = [{ name: "cancel_booking", description: "Cancel a booking.", input: { type: "object" } }];
    const withTools = applyOkFetch({ planId: "plan_tools" });
    await makeSdk(withTools.fetch).functions.deploy("prj_known", {
      name: "cancel",
      code: "export default async () => new Response('ok')",
      tools,
    });
    const sent = (JSON.parse(withTools.calls.find((c) => c.url.endsWith("/apply/v1/plans"))!.body as string) as { spec: Record<string, any> }).spec.functions.patch.set.cancel;
    assert.deepEqual(sent.tools, tools);

    // No reader is installed here (`@run402/sdk/node` installs one), so an
    // export in the code is not read: the entry names no tools.
    const without = applyOkFetch({ planId: "plan_none" });
    await makeSdk(without.fetch).functions.deploy("prj_known", {
      name: "cancel",
      code: "export const tool = { description: 'd', input: { type: 'object' } }; export default async () => new Response('ok')",
    });
    const bare = (JSON.parse(without.calls.find((c) => c.url.endsWith("/apply/v1/plans"))!.body as string) as { spec: Record<string, any> }).spec.functions.patch.set.cancel;
    assert.equal("tools" in bare, false);
  });

  // D-scheduled-functions-7: a deploy declares its schedule as a schedule
  // trigger and keeps the function's other triggers; there is no `schedule` field.
  const EMAIL = { id: "inbox", type: "email", mailbox: "support", events: ["reply_received"], run: { event_type: "mail", payload: {} } };
  const OLD_SCHEDULE = {
    id: "sched_aaaaaaaaaaaa", type: "schedule", cron: "0 8 * * *", timezone: "UTC",
    misfire_policy: "skip", overlap_policy: "allow", run: { event_type: "sch.schedule", payload: {} },
    schedule_meta: { run_count: 3 },
  };
  const listed = (triggers: unknown[]) => [{ name: "sch", url: "u", runtime: "node22", timeout: 10, memory: 128, triggers, created_at: "t", updated_at: "t" }];

  it("declares schedule as a schedule trigger beside the function's other triggers, and returns the stored triggers", async () => {
    const stored = { ...OLD_SCHEDULE, id: "sched_bbbbbbbbbbbb", cron: "0 9 * * 1", timezone: "Asia/Jerusalem" };
    const { fetch, calls } = applyOkFetch({ planId: "plan_sch", lists: [listed([EMAIL, OLD_SCHEDULE]), listed([EMAIL, stored])] });
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.deploy("prj_known", {
      name: "sch",
      code: "export default async () => new Response('ok')",
      schedule: "0 9 * * 1",
      timezone: "Asia/Jerusalem",
    });
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"))!;
    const fn = (JSON.parse(planCall.body as string) as { spec: Record<string, any> }).spec.functions.patch.set.sch;
    assert.equal(Object.prototype.hasOwnProperty.call(fn, "schedule"), false);
    const types = (fn.triggers as Array<Record<string, unknown>>).map((t) => [t.type, t.id ?? null, t.cron ?? null, t.timezone ?? null]);
    assert.deepEqual(types.sort(), [["email", "inbox", null, null], ["schedule", null, "0 9 * * 1", "Asia/Jerusalem"]].sort());
    assert.equal(fn.config, undefined);
    assert.equal(fn.deps, undefined);
    assert.deepEqual(result.triggers, [EMAIL, stored]);
  });

  it("schedule: null removes every schedule trigger and keeps the rest", async () => {
    const { fetch, calls } = applyOkFetch({ planId: "plan_sch", lists: [listed([EMAIL, OLD_SCHEDULE]), listed([EMAIL])] });
    const sdk = makeSdk(fetch);
    await sdk.functions.deploy("prj_known", { name: "sch", code: "export default async () => new Response('ok')", schedule: null });
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"))!;
    const fn = (JSON.parse(planCall.body as string) as { spec: Record<string, any> }).spec.functions.patch.set.sch;
    assert.deepEqual((fn.triggers as Array<{ id: string }>).map((t) => t.id), ["inbox"]);
  });

  it("an omitted schedule keeps the function's triggers (a deploy replaces the function), without their schedule_meta", async () => {
    const { fetch, calls } = applyOkFetch({ planId: "plan_sch", lists: [listed([OLD_SCHEDULE])] });
    const sdk = makeSdk(fetch);
    await sdk.functions.deploy("prj_known", { name: "sch", code: "export default async () => new Response('ok')" });
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"))!;
    const fn = (JSON.parse(planCall.body as string) as { spec: Record<string, any> }).spec.functions.patch.set.sch;
    assert.equal(fn.triggers.length, 1);
    assert.equal(fn.triggers[0].id, "sched_aaaaaaaaaaaa");
    assert.equal(fn.triggers[0].schedule_meta, undefined);
  });

  it("refuses timezone without a schedule before calling the gateway", async () => {
    const { fetch, calls } = mockFetch(() => { throw new Error("unexpected fetch"); });
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.functions.deploy("prj_known", { name: "x", code: "export default 1", timezone: "UTC" }),
      (err: unknown) => err instanceof LocalError && /timezone/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("rejects a config that is not an object before calling the gateway", async () => {
    for (const value of [null, 30, [30]]) {
      const { fetch, calls } = mockFetch(() => {
        throw new Error(`unexpected fetch for ${String(value)}`);
      });
      const sdk = makeSdk(fetch);
      await assert.rejects(
        sdk.functions.deploy("prj_known", { name: "x", code: "...", config: value as never }),
        (err: unknown) => err instanceof LocalError && /config/.test(err.message),
      );
      assert.equal(calls.length, 0);
    }
  });

  it("rejects a missing name before calling the gateway (the name's grammar is the gateway's)", async () => {
    const invalidValues = ["", "  ", 42];
    for (const value of invalidValues) {
      const { fetch, calls } = mockFetch(() => {
        throw new Error(`unexpected fetch for ${JSON.stringify(value)}`);
      });
      const sdk = makeSdk(fetch);
      await assert.rejects(
        sdk.functions.deploy("prj_known", { name: value as never, code: "..." }),
        (err: unknown) => err instanceof LocalError && /name/.test(err.message),
      );
      assert.equal(calls.length, 0);
    }
  });

  it("rejects invalid code values before calling the gateway", async () => {
    const invalidValues = ["", "  ", 42];
    for (const value of invalidValues) {
      const { fetch, calls } = mockFetch(() => {
        throw new Error(`unexpected fetch for ${JSON.stringify(value)}`);
      });
      const sdk = makeSdk(fetch);
      await assert.rejects(
        sdk.functions.deploy("prj_known", { name: "x", code: value as never }),
        (err: unknown) => err instanceof LocalError && /code/.test(err.message),
      );
      assert.equal(calls.length, 0);
    }
  });

  it("rejects deps of the wrong type before calling the gateway (spec rules are the gateway's)", async () => {
    const invalidValues = [
      "lodash",
      [""],
      ["  "],
      [42],
    ];
    for (const value of invalidValues) {
      const { fetch, calls } = mockFetch(() => {
        throw new Error(`unexpected fetch for ${JSON.stringify(value)}`);
      });
      const sdk = makeSdk(fetch);
      await assert.rejects(
        sdk.functions.deploy("prj_known", { name: "x", code: "...", deps: value as never }),
        (err: unknown) => err instanceof LocalError && /deps/.test(err.message),
      );
      assert.equal(calls.length, 0);
    }
  });

  it("rejects a schedule of the wrong type before calling the gateway (cron grammar is the gateway's)", async () => {
    const invalidValues = [42, true];
    for (const value of invalidValues) {
      const { fetch, calls } = mockFetch(() => {
        throw new Error(`unexpected fetch for ${JSON.stringify(value)}`);
      });
      const sdk = makeSdk(fetch);
      await assert.rejects(
        sdk.functions.deploy("prj_known", { name: "x", code: "...", schedule: value as never }),
        (err: unknown) => err instanceof LocalError && /schedule/.test(err.message),
      );
      assert.equal(calls.length, 0);
    }
  });

  it("throws ProjectCredentialNotFound without any fetch when local credentials are missing", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.functions.deploy("prj_missing", { name: "x", code: "..." }),
      ProjectCredentialNotFound,
    );
    assert.equal(calls.length, 0);
  });
});

describe("functions.invoke", () => {
  it("POSTs to /functions/v1/:name with apikey=service_key", async () => {
    const { fetch, calls } = mockFetch(() => json({ hello: "world" }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.invoke("prj_known", "hello", {
      body: { in: 1 },
      headers: { "x-custom": "abc" },
    });
    assert.equal(calls[0]!.url, "https://api.example.test/functions/v1/hello");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["apikey"], "svc_k");
    assert.equal(calls[0]!.headers["x-custom"], "abc");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { in: 1 });
    assert.deepEqual(result.body, { hello: "world" });
    assert.equal(result.status, 200);
    assert.ok(typeof result.duration_ms === "number");
  });

  it("forwards a string body as-is with rawBody (no JSON wrap)", async () => {
    const { fetch, calls } = mockFetch(() => json({ ok: true }));
    const sdk = makeSdk(fetch);
    await sdk.functions.invoke("prj_known", "hello", { body: "raw-text" });
    assert.equal(calls[0]!.body, "raw-text");
  });

  it("passes idempotencyKey and preserves a paid facade 202 run handle", async () => {
    const { fetch, calls } = mockFetch(() => json({
      state: "in_progress",
      run_id: "fnrun_paid",
      operation_id: "fnrun_paid",
      next_actions: [{ type: "poll", path: "/functions/v1/runs/fnrun_paid" }],
    }, 202));
    const sdk = makeSdk(fetch);

    const result = await sdk.functions.invoke("prj_known", "paid", {
      body: { text: "hello" },
      idempotencyKey: "paid-call-1",
    });

    assert.equal(calls[0]!.headers["Idempotency-Key"], "paid-call-1");
    assert.equal(result.status, 202);
    assert.equal((result.body as { run_id?: string }).run_id, "fnrun_paid");
  });

  it("waits on a paid facade run and replays the same idempotency key for the retained result", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.method === "POST" && call.url.endsWith("/functions/v1/paid") && calls.length === 1) {
        return json({
          state: "in_progress",
          run_id: "fnrun_paid",
          operation_id: "fnrun_paid",
          next_actions: [{ type: "poll", path: "/functions/v1/runs/fnrun_paid" }],
        }, 202);
      }
      if (call.method === "GET" && call.url.endsWith("/functions/v1/runs/fnrun_paid")) {
        return json({
          run_id: "fnrun_paid",
          function_name: "paid",
          event_type: "paid.invoke",
          status: "succeeded",
          terminal: true,
          generation: 1,
          run_at: "2026-07-09T00:00:00.000Z",
          source: {},
          attempts: { current: 1, max: 1, total: 1 },
          created_at: "2026-07-09T00:00:00.000Z",
          updated_at: "2026-07-09T00:00:01.000Z",
          completed_at: "2026-07-09T00:00:01.000Z",
          next_actions: [],
        });
      }
      if (call.method === "POST" && call.url.endsWith("/functions/v1/paid")) {
        return json({ result: { translated: "hoi" } });
      }
      throw new Error(`unexpected fetch ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(fetch);

    const result = await sdk.functions.invoke("prj_known", "paid", {
      body: { text: "hello" },
      idempotencyKey: "paid-call-1",
      wait: { intervalMs: 0, timeoutMs: 1000 },
    });

    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.headers["Idempotency-Key"], "paid-call-1");
    assert.equal(calls[2]!.headers["Idempotency-Key"], "paid-call-1");
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { result: { translated: "hoi" } });
  });

  it("defaults method to POST", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    const sdk = makeSdk(fetch);
    await sdk.functions.invoke("prj_known", "x");
    assert.equal(calls[0]!.method, "POST");
  });

  it("supports GET without body", async () => {
    const { fetch, calls } = mockFetch(() => json({ data: [] }));
    const sdk = makeSdk(fetch);
    await sdk.functions.invoke("prj_known", "x", { method: "GET" });
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.body, null);
  });
});

describe("functions.logs", () => {
  it("says when the gateway cut the read short, and says nothing when it did not", async () => {
    const cut = await makeSdk(mockFetch(() => json({ logs: [], truncated: true, next_actions: [{ type: "edit_request", why: "narrow" }] })).fetch)
      .functions.logs("prj_known", "api");
    assert.equal(cut.truncated, true);
    const whole = await makeSdk(mockFetch(() => json({ logs: [] })).fetch).functions.logs("prj_known", "api");
    assert.equal("truncated" in whole, false);
  });

  it("under CI session credentials, reads on the session's bearer, never an empty service key", async () => {
    // A CI session names its project with no keys: the read must not go out as "Bearer " and nothing else.
    const { fetch, calls } = mockFetch(() => json({ logs: [] }));
    const sdk = new Run402({
      apiBase: "https://api.example.test",
      credentials: createCiSessionCredentials({ projectId: "prj_ci", accessToken: "ci.session.test" }),
      fetch,
    });
    await sdk.functions.logs("prj_ci", "api");
    const headers = Object.fromEntries(Object.entries(calls[0]!.headers).map(([k, v]) => [k.toLowerCase(), v]));
    assert.equal(headers["authorization"], "Bearer ci.session.test");
  });

  it("without a cached project key, reads on the principal credential (no service-key bearer)", async () => {
    // The agent a Buzz page addresses: an org member holding no project key.
    const { fetch, calls } = mockFetch(() => json({ logs: [] }));
    const sdk = makeSdk(fetch);
    await sdk.functions.logs("prj_unknown", "api", { requestId: "req_abc123" });
    const u = new URL(calls[0]!.url);
    assert.equal(u.pathname, "/projects/v1/admin/prj_unknown/functions/api/logs");
    const headers = Object.fromEntries(Object.entries(calls[0]!.headers).map(([k, v]) => [k.toLowerCase(), v]));
    assert.equal(headers["authorization"], undefined, "no service key to send");
    assert.ok(headers["sign-in-with-x"], "the principal signs the read");
  });

  it("GETs logs path with tail, converts since to epoch ms, and passes requestId", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({
        logs: [
          {
            timestamp: "2026-04-01T00:00:00.000Z",
            message: "m",
            event_id: "evt-1",
            log_stream_name: "2026/04/01/[$LATEST]abc",
            ingestion_time: "2026-04-01T00:00:01.000Z",
            request_id: "req_abc123",
          },
        ],
      }),
    );
    const sdk = makeSdk(fetch);
    const iso = "2026-04-01T00:00:00.000Z";
    const epoch = new Date(iso).getTime();
    const result = await sdk.functions.logs("prj_known", "hello", {
      tail: 25,
      since: iso,
      requestId: "req_abc123",
    });
    const u = new URL(calls[0]!.url);
    assert.equal(u.pathname, "/projects/v1/admin/prj_known/functions/hello/logs");
    assert.equal(u.searchParams.get("tail"), "25");
    assert.equal(u.searchParams.get("since"), String(epoch));
    assert.equal(u.searchParams.get("request_id"), "req_abc123");
    assert.equal(result.logs[0]!.event_id, "evt-1");
    assert.equal(result.logs[0]!.log_stream_name, "2026/04/01/[$LATEST]abc");
    assert.equal(result.logs[0]!.ingestion_time, "2026-04-01T00:00:01.000Z");
    assert.equal(result.logs[0]!.request_id, "req_abc123");
  });

  it("accepts function run ids as log correlation handles", async () => {
    const { fetch, calls } = mockFetch(() => json({ logs: [] }));
    const sdk = makeSdk(fetch);

    await sdk.functions.logs("prj_known", "worker", { requestId: "fnrun_abc123" });

    const u = new URL(calls[0]!.url);
    assert.equal(u.searchParams.get("request_id"), "fnrun_abc123");
  });

  it("throws LocalError for invalid since dates before fetching", async () => {
    const { fetch, calls } = mockFetch(() => json({ logs: [] }));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.functions.logs("prj_known", "x", { since: "June 19, 2026 12:00:00 UTC" }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });

  it("sends tail as given and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => gateway400("INVALID_QUERY_PARAM", "Invalid tail: must be at least 1"));
    const sdk = makeSdk(fetch);
    await assert.rejects(sdk.functions.logs("prj_known", "x", { tail: 0 }), isGateway400("INVALID_QUERY_PARAM"));
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]!.url).searchParams.get("tail"), "0");
  });

  it("sends requestId as given and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => gateway400("INVALID_QUERY_PARAM", "Invalid request_id"));
    const sdk = makeSdk(fetch);
    await assert.rejects(sdk.functions.logs("prj_known", "x", { requestId: "trace_abc123" }), isGateway400("INVALID_QUERY_PARAM"));
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]!.url).searchParams.get("request_id"), "trace_abc123");
  });

  it("allows the maximum tail value", async () => {
    const { fetch, calls } = mockFetch(() => json({ logs: [] }));
    const sdk = makeSdk(fetch);
    await sdk.functions.logs("prj_known", "x", { tail: 1000 });
    const u = new URL(calls[0]!.url);
    assert.equal(u.searchParams.get("tail"), "1000");
  });

  it("URL-encodes function names with special characters", async () => {
    const { fetch, calls } = mockFetch(() => json({ logs: [] }));
    const sdk = makeSdk(fetch);
    await sdk.functions.logs("prj_known", "my fn");
    assert.ok(calls[0]!.url.includes("/functions/my%20fn/logs"));
  });

  const MIXED_STREAM = [
    { timestamp: "2026-04-01T00:00:00.000Z", message: "INIT_START Runtime Version: nodejs:22.v20\tRuntime Version ARN: arn:aws:lambda:us-east-1::runtime:abc" },
    { timestamp: "2026-04-01T00:00:00.100Z", message: "START RequestId: 4d1f2c3a-0000-4000-8000-000000000001 Version: $LATEST" },
    { timestamp: "2026-04-01T00:00:00.200Z", message: "2026-04-01T00:00:00.200Z\t4d1f2c3a-0000-4000-8000-000000000001\tINFO\tProcessing webhook", request_id: "req_abc123" },
    { timestamp: "2026-04-01T00:00:00.300Z", message: "END RequestId: 4d1f2c3a-0000-4000-8000-000000000001" },
    { timestamp: "2026-04-01T00:00:00.400Z", message: "REPORT RequestId: 4d1f2c3a-0000-4000-8000-000000000001\tDuration: 12.34 ms\tBilled Duration: 13 ms\tMemory Size: 256 MB\tMax Memory Used: 80 MB" },
  ];

  it("tags every entry with origin and returns everything by default (origin: all, no hidden)", async () => {
    const { fetch, calls } = mockFetch(() => json({ logs: MIXED_STREAM }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logs("prj_known", "hello");
    assert.equal(result.origin, "all");
    assert.equal(result.hidden, undefined);
    assert.deepEqual(result.logs.map((e) => e.origin), ["platform", "platform", "app", "platform", "platform"]);
    assert.equal(result.logs.length, 5);
    // all is the gateway's default: nothing new on the wire
    assert.equal(new URL(calls[0]!.url).searchParams.has("origin"), false);
  });

  it("origin: app adds the gateway's own hidden counts to what the client filter dropped", async () => {
    const { fetch } = mockFetch(() => json({ logs: MIXED_STREAM.filter((e) => !/RequestId:|INIT_START/.test(e.message)), origin: "app", hidden: { platform: 120, app: 0 } }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logs("prj_known", "hello", { origin: "app" });
    assert.deepEqual(result.hidden, { platform: 120, app: 0 });
    assert.equal(result.logs.length, 1);
  });

  it("until is sent as epoch ms; an until before since is the gateway's to refuse", async () => {
    const { fetch, calls } = mockFetch((call) =>
      Number(new URL(call.url).searchParams.get("until")) <= Number(new URL(call.url).searchParams.get("since"))
        ? gateway400("INVALID_QUERY_PARAM", "Invalid until: must be after since")
        : json({ logs: [] }));
    const sdk = makeSdk(fetch);
    await sdk.functions.logs("prj_known", "hello", { since: "2026-11-12T08:00:00Z", until: "2026-11-12T08:10:00Z" });
    const search = new URL(calls[0]!.url).searchParams;
    assert.equal(search.get("until"), String(Date.parse("2026-11-12T08:10:00Z")));
    assert.equal(search.has("origin"), false, "all is the gateway's default and is not sent");
    await assert.rejects(() => sdk.functions.logs("prj_known", "hello", { since: "2026-11-12T08:10:00Z", until: "2026-11-12T08:00:00Z" }), isGateway400("INVALID_QUERY_PARAM"));
    assert.equal(calls.length, 2);
    await assert.rejects(() => sdk.functions.logs("prj_known", "hello", { until: "yesterday" }), /until timestamp/);
  });

  it("origin: app hides Lambda runtime lines and counts them in hidden", async () => {
    const { fetch, calls } = mockFetch(() => json({ logs: MIXED_STREAM }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logs("prj_known", "hello", { origin: "app" });
    assert.equal(result.origin, "app");
    assert.deepEqual(result.hidden, { platform: 4, app: 0 });
    assert.equal(result.logs.length, 1);
    assert.equal(result.logs[0]!.origin, "app");
    assert.match(result.logs[0]!.message, /Processing webhook/);
    assert.equal(result.logs[0]!.request_id, "req_abc123", "wire fields survive tagging");
    // Sent to the gateway, which filters while it reads; an older gateway ignores it and the client filter still applies
    assert.equal(new URL(calls[0]!.url).searchParams.get("origin"), "app");
  });

  it("origin: app adds the gateway's own hidden counts to what the client filter dropped", async () => {
    const { fetch } = mockFetch(() => json({ logs: MIXED_STREAM.filter((e) => !/RequestId:|INIT_START/.test(e.message)), origin: "app", hidden: { platform: 120, app: 0 } }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logs("prj_known", "hello", { origin: "app" });
    assert.deepEqual(result.hidden, { platform: 120, app: 0 });
    assert.equal(result.logs.length, 1);
  });

  it("until is sent as epoch ms; an until before since is the gateway's to refuse", async () => {
    const { fetch, calls } = mockFetch((call) =>
      Number(new URL(call.url).searchParams.get("until")) <= Number(new URL(call.url).searchParams.get("since"))
        ? gateway400("INVALID_QUERY_PARAM", "Invalid until: must be after since")
        : json({ logs: [] }));
    const sdk = makeSdk(fetch);
    await sdk.functions.logs("prj_known", "hello", { since: "2026-11-12T08:00:00Z", until: "2026-11-12T08:10:00Z" });
    const search = new URL(calls[0]!.url).searchParams;
    assert.equal(search.get("until"), String(Date.parse("2026-11-12T08:10:00Z")));
    assert.equal(search.has("origin"), false, "all is the gateway's default and is not sent");
    await assert.rejects(() => sdk.functions.logs("prj_known", "hello", { since: "2026-11-12T08:10:00Z", until: "2026-11-12T08:00:00Z" }), isGateway400("INVALID_QUERY_PARAM"));
    assert.equal(calls.length, 2);
    await assert.rejects(() => sdk.functions.logs("prj_known", "hello", { until: "yesterday" }), /until timestamp/);
  });

  it("origin: platform keeps only the runtime lines", async () => {
    const { fetch } = mockFetch(() => json({ logs: MIXED_STREAM }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logs("prj_known", "hello", { origin: "platform" });
    assert.equal(result.origin, "platform");
    assert.deepEqual(result.hidden, { platform: 0, app: 1 });
    assert.equal(result.logs.length, 4);
    assert.ok(result.logs.every((e) => e.origin === "platform"));
  });

  it("origin: all is explicit and equals the default", async () => {
    const { fetch } = mockFetch(() => json({ logs: MIXED_STREAM }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logs("prj_known", "hello", { origin: "all" });
    assert.equal(result.logs.length, 5);
    assert.equal(result.hidden, undefined);
  });

  it("rejects an unknown origin before fetching", async () => {
    const { fetch, calls } = mockFetch(() => json({ logs: [] }));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.functions.logs("prj_known", "hello", { origin: "lambda" as never }),
      (err: unknown) => err instanceof LocalError && /origin/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("tolerates a wire response with no logs array", async () => {
    const { fetch } = mockFetch(() => json({}));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logs("prj_known", "hello", { origin: "app" });
    assert.deepEqual(result, { logs: [], origin: "app", hidden: { platform: 0, app: 0 } });
  });
});

describe("classifyFunctionLogLine", () => {
  const platform = [
    "INIT_START Runtime Version: nodejs:22.v20\tRuntime Version ARN: arn:aws:lambda:us-east-1::runtime:abc",
    "INIT_REPORT Init Duration: 412.11 ms\tPhase: init\tStatus: timeout",
    "RESTORE_START Runtime Version: nodejs:22.v20",
    "RESTORE_REPORT Restore Duration: 88.10 ms",
    "START RequestId: 4d1f2c3a-0000-4000-8000-000000000001 Version: $LATEST",
    "END RequestId: 4d1f2c3a-0000-4000-8000-000000000001",
    "REPORT RequestId: 4d1f2c3a-0000-4000-8000-000000000001\tDuration: 12.34 ms\tBilled Duration: 13 ms",
    "EXTENSION\tName: cloudwatch_lambda_agent\tState: Ready\tEvents: [INVOKE, SHUTDOWN]",
    "LOGS\tName: cloudwatch_lambda_agent\tState: Subscribed\tTypes: [Platform]",
    "TELEMETRY\tName: cloudwatch_lambda_agent\tState: Subscribed\tTypes: [Platform]",
    "  START RequestId: leading-whitespace-is-trimmed",
  ];
  const app = [
    "2026-04-01T00:00:00.200Z\t4d1f2c3a-0000-4000-8000-000000000001\tINFO\tProcessing webhook",
    "2026-04-01T00:00:00.200Z\t4d1f2c3a-0000-4000-8000-000000000001\tERROR\tFunction error: TypeError: boom",
    "{\"event\":\"function.error\",\"request_id\":\"req_abc123\",\"message\":\"boom\"}",
    "2026-04-01T00:00:03.000Z 4d1f2c3a-0000-4000-8000-000000000001 Task timed out after 3.00 seconds",
    "RequestId: 4d1f2c3a-0000-4000-8000-000000000001 Error: Runtime exited with error: signal: killed Runtime.ExitError",
    "started REPORT RequestId: not-at-line-start",
    "INIT_STARTED is an app word, not the runtime banner",
    "",
  ];
  for (const line of platform) {
    it(`platform: ${line.slice(0, 40)}`, () => {
      assert.equal(classifyFunctionLogLine(line), "platform");
    });
  }
  for (const line of app) {
    it(`app: ${line.slice(0, 40) || "<empty>"}`, () => {
      assert.equal(classifyFunctionLogLine(line), "app");
    });
  }
  it("treats a non-string as app instead of throwing", () => {
    assert.equal(classifyFunctionLogLine(undefined as never), "app");
  });
});

describe("functions.logsByRequestId", () => {
  const LIST = { functions: [{ name: "ssr" }, { name: "checkout" }, { name: "cron" }] };

  it("reads at most 3 functions at a time", async () => {
    const many = { functions: Array.from({ length: 8 }, (_, i) => ({ name: `fn${i}` })) };
    let inFlight = 0;
    let most = 0;
    const { fetch } = mockFetch(async (call) => {
      const u = new URL(call.url);
      if (u.pathname === "/projects/v1/admin/prj_known/functions") return json(many);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return json({ logs: [] });
    });
    const result = await makeSdk(fetch).functions.logsByRequestId("prj_known", "req_abc123");
    assert.equal(most, 3);
    assert.equal(result.scanned.length, 8);
    assert.deepEqual(result.scanned, many.functions.map((f) => f.name), "scanned keeps the functions' order");
  });

  it("names each function whose read the gateway cut short", async () => {
    const { fetch } = mockFetch((call) => {
      const u = new URL(call.url);
      if (u.pathname === "/projects/v1/admin/prj_known/functions") return json(LIST);
      if (u.pathname.endsWith("/functions/ssr/logs")) return json({ logs: [], truncated: true, next_actions: [{ type: "edit_request", why: "narrow" }] });
      return json({ logs: [] });
    });
    const result = await makeSdk(fetch).functions.logsByRequestId("prj_known", "req_abc123");
    assert.deepEqual(result.truncated_functions, ["ssr"]);
  });

  it("leaves truncated_functions out when no read was cut short", async () => {
    const { fetch } = mockFetch((call) => new URL(call.url).pathname.endsWith("/functions") ? json(LIST) : json({ logs: [] }));
    const result = await makeSdk(fetch).functions.logsByRequestId("prj_known", "req_abc123");
    assert.equal("truncated_functions" in result, false);
  });

  it("lists the project's functions, fans the filtered read out to each, and merges oldest-first", async () => {
    const { fetch, calls } = mockFetch((call) => {
      const u = new URL(call.url);
      if (u.pathname === "/projects/v1/admin/prj_known/functions") return json(LIST);
      if (u.pathname.endsWith("/functions/ssr/logs")) {
        return json({ logs: [
          { timestamp: "2026-04-01T00:00:02.000Z", message: "2026-04-01T00:00:02.000Z\tuuid\tINFO\tssr rendered", request_id: "req_abc123" },
          { timestamp: "2026-04-01T00:00:03.000Z", message: "REPORT RequestId: uuid\tDuration: 1 ms\tBilled Duration: 1 ms" },
        ] });
      }
      if (u.pathname.endsWith("/functions/checkout/logs")) {
        return json({ logs: [
          { timestamp: "2026-04-01T00:00:01.000Z", message: "2026-04-01T00:00:01.000Z\tuuid\tINFO\tcheckout started", request_id: "req_abc123" },
        ] });
      }
      return json({ logs: [] });
    });
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logsByRequestId("prj_known", "req_abc123", { tail: 25, since: "2026-04-01T00:00:00.000Z" });

    assert.equal(result.request_id, "req_abc123");
    assert.deepEqual(result.scanned, ["ssr", "checkout", "cron"]);
    assert.deepEqual(result.errors, []);
    assert.equal(result.origin, "all");
    assert.equal(result.hidden, undefined);
    assert.deepEqual(result.entries.map((e) => [e.function, e.origin]), [
      ["checkout", "app"],
      ["ssr", "app"],
      ["ssr", "platform"],
    ]);

    const logCalls = calls.filter((c) => c.url.includes("/logs?"));
    assert.equal(logCalls.length, 3);
    for (const c of logCalls) {
      const u = new URL(c.url);
      assert.equal(u.searchParams.get("request_id"), "req_abc123");
      assert.equal(u.searchParams.get("tail"), "25");
      assert.equal(u.searchParams.get("since"), String(Date.parse("2026-04-01T00:00:00.000Z")));
      assert.equal(c.headers["Authorization"], "Bearer svc_k");
    }
  });

  it("applies the origin filter across every function and sums hidden counts", async () => {
    const { fetch } = mockFetch((call) => {
      const u = new URL(call.url);
      if (u.pathname === "/projects/v1/admin/prj_known/functions") return json(LIST);
      return json({ logs: [
        { timestamp: "2026-04-01T00:00:00.000Z", message: "START RequestId: uuid Version: $LATEST" },
        { timestamp: "2026-04-01T00:00:01.000Z", message: "REPORT RequestId: uuid\tDuration: 1 ms" },
      ] });
    });
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logsByRequestId("prj_known", "req_abc123", { origin: "app" });
    assert.equal(result.origin, "app");
    assert.deepEqual(result.entries, []);
    assert.deepEqual(result.hidden, { platform: 6, app: 0 });
  });

  it("names the function whose read failed and still returns the others", async () => {
    const { fetch } = mockFetch((call) => {
      const u = new URL(call.url);
      if (u.pathname === "/projects/v1/admin/prj_known/functions") return json(LIST);
      if (u.pathname.endsWith("/functions/checkout/logs")) {
        return json({ error: "Failed to read function logs from CloudWatch", code: "FUNCTION_LOGS_UNAVAILABLE" }, 503);
      }
      return json({ logs: [{ timestamp: "2026-04-01T00:00:00.000Z", message: "line" }] });
    });
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logsByRequestId("prj_known", "req_abc123");
    assert.deepEqual(result.scanned, ["ssr", "cron"]);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]!.function, "checkout");
    assert.equal(result.errors[0]!.code, "FUNCTION_LOGS_UNAVAILABLE");
    assert.match(result.errors[0]!.message, /CloudWatch/);
    assert.deepEqual(result.entries.map((e) => e.function), ["ssr", "cron"]);
  });

  it("functionName narrows the search to one function without listing", async () => {
    const { fetch, calls } = mockFetch(() => json({ logs: [] }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logsByRequestId("prj_known", "fnrun_abc123", { functionName: "worker" });
    assert.deepEqual(result.scanned, ["worker"]);
    assert.equal(calls.length, 1);
    const u = new URL(calls[0]!.url);
    assert.equal(u.pathname, "/projects/v1/admin/prj_known/functions/worker/logs");
    assert.equal(u.searchParams.get("request_id"), "fnrun_abc123");
    assert.equal(u.searchParams.get("tail"), "100", "default tail per function is 100");
  });

  it("answers an empty project without any log read", async () => {
    const { fetch, calls } = mockFetch(() => json({ functions: [] }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.logsByRequestId("prj_known", "req_abc123");
    assert.deepEqual(result, { request_id: "req_abc123", scanned: [], entries: [], errors: [], origin: "all" });
    assert.equal(calls.length, 1);
  });

  it("rejects a missing request id, an unparseable since, or an unknown origin before any network call", async () => {
    const { fetch, calls } = mockFetch(() => json({ functions: [] }));
    const sdk = makeSdk(fetch);
    await assert.rejects(sdk.functions.logsByRequestId("prj_known", ""), LocalError);
    await assert.rejects(sdk.functions.logsByRequestId("prj_known", "req_abc123", { since: "yesterday" }), LocalError);
    await assert.rejects(sdk.functions.logsByRequestId("prj_known", "req_abc123", { origin: "lambda" as never }), LocalError);
    assert.equal(calls.length, 0);
  });

  it("throws ProjectCredentialNotFound for an unknown project", async () => {
    const { fetch } = mockFetch(() => json({ functions: [] }));
    const sdk = makeSdk(fetch);
    await assert.rejects(sdk.functions.logsByRequestId("prj_unknown", "req_abc123"), ProjectCredentialNotFound);
  });

  it("is reachable on the scoped client", async () => {
    const { fetch, calls } = mockFetch(() => json({ logs: [] }));
    const sdk = makeSdk(fetch);
    const scoped = await sdk.project("prj_known");
    const result = await scoped.functions.logsByRequestId("req_abc123", { functionName: "ssr" });
    assert.deepEqual(result.scanned, ["ssr"]);
    assert.ok(calls[0]!.url.includes("/projects/v1/admin/prj_known/functions/ssr/logs?"));
  });
});

const queuedRun = {
  run_id: "fnrun_abc123",
  function_name: "worker",
  event_type: "kysigned.forward.process",
  status: "queued",
  terminal: false,
  generation: 1,
  run_at: "2026-07-01T12:00:00.000Z",
  source: { type: "api" },
  attempts: { current: 0, max: 5, total: 0 },
  created_at: "2026-07-01T12:00:00.000Z",
  updated_at: "2026-07-01T12:00:00.000Z",
  next_actions: [],
};

describe("functions.runs", () => {
  it("creates delayed function runs with local normalization and service-key auth", async () => {
    const { fetch, calls } = mockFetch(() => json({ ...queuedRun, status: "scheduled" }, 202));
    const sdk = makeSdk(fetch);

    const run = await sdk.functions.runs.create("prj_known", "worker", {
      eventType: "kysigned.forward.process",
      payload: { message_id: "msg_123" },
      delay: "10m",
      expiresAfter: "1d",
      idempotencyKey: sdk.idempotency.fromParts("reply", "msg_123"),
      retry: sdk.functions.retry.standard({ maxAttempts: 3 }),
    });

    assert.equal(run.run_id, "fnrun_abc123");
    assert.equal(calls[0]!.url, "https://api.example.test/functions/v1/worker/runs");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers.Authorization, "Bearer svc_k");
    assert.equal(calls[0]!.headers["Idempotency-Key"], "reply:msg_123");
    const body = JSON.parse(calls[0]!.body as string);
    assert.deepEqual(body, {
      event_type: "kysigned.forward.process",
      payload: { message_id: "msg_123" },
      delay_seconds: 600,
      expires_at: body.expires_at,
      idempotency_key: "reply:msg_123",
      retry: { preset: "standard", max_attempts: 3 },
    });
    assert.match(body.expires_at, /^20\d\d-/);
  });

  it("rejects a missing idempotencyKey before fetch", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch");
    });
    const sdk = makeSdk(fetch);

    await assert.rejects(
      sdk.functions.runs.create("prj_known", "worker", { eventType: "x" }),
      LocalError,
    );
    assert.equal(calls.length, 0);
  });

  it("sends a run's priority as given, and none when the call names none", async () => {
    const { fetch, calls } = mockFetch(() => json({ ...queuedRun, priority: "background" }, 202));
    const sdk = makeSdk(fetch);
    const run = await sdk.functions.runs.create("prj_known", "worker", { eventType: "x", idempotencyKey: "x", priority: "background" });
    await sdk.functions.runs.create("prj_known", "worker", { eventType: "x", idempotencyKey: "y" });
    assert.equal(run.priority, "background");
    const [background, unnamed] = calls.map((call) => JSON.parse(String(call.body)) as Record<string, unknown>);
    assert.equal(background!.priority, "background");
    assert.equal("priority" in unnamed!, false);
  });

  it("sends runAt and delay together and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() =>
      gateway400("INVALID_FUNCTION_RUN_REQUEST", "run_at and delay_seconds are mutually exclusive"));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.functions.runs.create("prj_known", "worker", {
        eventType: "x",
        idempotencyKey: "x",
        delay: "10m",
        runAt: "2026-07-01T12:00:00.000Z",
      }),
      isGateway400("INVALID_FUNCTION_RUN_REQUEST"),
    );
    assert.equal(calls.length, 1);
    const body = JSON.parse(String(calls[0]!.body)) as Record<string, unknown>;
    assert.equal(body.run_at, "2026-07-01T12:00:00.000Z");
    assert.equal(body.delay_seconds, 600);
  });

  it("lists, gets, logs, cancels, and redrives runs", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.includes("/logs")) return json({ logs: [] });
      if (call.url.endsWith("/cancel")) return json({ ...queuedRun, status: "cancelled", terminal: true });
      if (call.url.endsWith("/redrive")) return json({ ...queuedRun, generation: 2 });
      if (call.url.includes("/worker/runs?")) return json({ runs: [queuedRun], next_cursor: "c2" });
      return json(queuedRun);
    });
    const sdk = makeSdk(fetch);

    const listed = await sdk.functions.runs.list("prj_known", "worker", {
      status: "failed",
      eventType: "kysigned.forward.process",
      limit: 25,
      cursor: "c1",
    });
    await sdk.functions.runs.get("prj_known", "fnrun_abc123");
    await sdk.functions.runs.logs("prj_known", "fnrun_abc123", { tail: 10, since: "2026-07-01T12:00:00.000Z" });
    await sdk.functions.runs.cancel("prj_known", "fnrun_abc123");
    await sdk.functions.runs.redrive("prj_known", "fnrun_abc123", { retry: { preset: "standard", maxAttempts: 2 } });

    assert.equal(listed.next_cursor, "c2");
    assert.equal(new URL(calls[0]!.url).pathname, "/functions/v1/worker/runs");
    assert.equal(new URL(calls[0]!.url).searchParams.get("event_type"), "kysigned.forward.process");
    assert.equal(new URL(calls[2]!.url).pathname, "/functions/v1/runs/fnrun_abc123/logs");
    assert.equal(calls[3]!.method, "POST");
    assert.equal(calls[4]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[4]!.body as string), {
      retry: { preset: "standard", max_attempts: 2 },
    });
  });

  it("waits for terminal success and throws typed terminal failures", async () => {
    let reads = 0;
    const { fetch } = mockFetch(() => {
      reads++;
      if (reads === 1) return json(queuedRun);
      if (reads === 2) return json({ ...queuedRun, status: "succeeded", terminal: true });
      return json({
        ...queuedRun,
        status: "failed",
        terminal: true,
        last_error: { code: "BOOM", message: "nope", retryable: false },
      });
    });
    const sdk = makeSdk(fetch);

    const final = await sdk.functions.runs.wait("prj_known", "fnrun_abc123", {
      intervalMs: 0,
      timeoutMs: 1000,
    });
    assert.equal(final.status, "succeeded");

    await assert.rejects(
      sdk.functions.runs.wait("prj_known", "fnrun_abc123", {
        intervalMs: 0,
        timeoutMs: 1000,
      }),
      (err: unknown) => err instanceof FunctionRunTerminalError &&
        err.run.status === "failed" &&
        err.code === "BOOM",
    );
  });

  it("is exposed on the scoped project client", async () => {
    const { fetch, calls } = mockFetch(() => json(queuedRun, 202));
    const sdk = makeSdk(fetch);
    const project = await sdk.project("prj_known");

    await project.functions.runs.create("worker", {
      eventType: "x",
      idempotencyKey: "x",
    });

    assert.equal(calls[0]!.url, "https://api.example.test/functions/v1/worker/runs");
  });
});

describe("functions.list", () => {
  it("GETs /projects/v1/admin/:id/functions", async () => {
    const functionSummary = {
      name: "hello",
      url: "https://api.example.test/functions/v1/hello",
      runtime: "node22",
      timeout: 15,
      memory: 128,
      created_at: "2026-07-11T00:00:00Z",
      updated_at: "2026-07-11T00:00:00Z",
      runtime_version: "3.6.0",
      runtime_current_version: "3.8.0",
      runtime_minimum_version: "3.7.0",
      runtime_stale: true,
    };
    const { fetch, calls } = mockFetch(() => json({ functions: [functionSummary] }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.list("prj_known");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/admin/prj_known/functions");
    assert.deepEqual(result.functions, [functionSummary]);
    assert.equal(result.functions[0]!.runtime_current_version, "3.8.0");
    assert.equal(result.functions[0]!.runtime_minimum_version, "3.7.0");
    assert.equal(result.functions[0]!.runtime_stale, true);
  });
});

describe("functions.delete", () => {
  it("DELETEs /projects/v1/admin/:id/functions/:name", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    const sdk = makeSdk(fetch);
    await sdk.functions.delete("prj_known", "hello");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/admin/prj_known/functions/hello");
    assert.equal(calls[0]!.method, "DELETE");
  });

  it("returns the gateway envelope with status and name", async () => {
    const { fetch } = mockFetch(() => json({ status: "deleted", name: "hello" }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.delete("prj_known", "hello");
    assert.equal(result.status, "deleted");
    assert.equal(result.name, "hello");
  });
});

describe("functions.update", () => {
  it("PATCHes collapsed config only", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({ name: "hello", runtime: "node22", timeout: 30, memory: 512, updated_at: "2026-04-23T00:00:00Z" }),
    );
    const sdk = makeSdk(fetch);
    await sdk.functions.update("prj_known", "hello", { timeout: 30, memory: 512 });
    const body = JSON.parse(calls[0]!.body as string);
    assert.equal(body.schedule, undefined);
    assert.deepEqual(body.config, { timeout: 30, memory: 512 });
  });

  it("refuses the removed schedule option, naming functions.schedule", async () => {
    const { fetch, calls } = mockFetch(() => { throw new Error("unexpected fetch"); });
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.functions.update("prj_known", "x", { schedule: "0 0 * * *" } as never),
      (err: unknown) => err instanceof LocalError && /functions\.schedule/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("sends config values as given and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => gateway400("VALIDATION_FAILED", "Memory must be at least 128MB."));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.functions.update("prj_known", "x", { memory: 0 }),
      isGateway400("VALIDATION_FAILED"),
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(String(calls[0]!.body)), { config: { memory: 0 } });
  });

  it("sends an empty update and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => gateway400("VALIDATION_FAILED", "Provide config.timeout or config.memory"));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.functions.update("prj_known", "x", {}),
      isGateway400("VALIDATION_FAILED"),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, "PATCH");
  });
});

describe("functions.schedule / unschedule", () => {
  const EMAIL = { id: "inbox", type: "email", mailbox: "support", events: ["reply_received"], run: { event_type: "mail", payload: {} } };
  const sched = (id: string, cron: string) => ({
    id, type: "schedule", cron, timezone: "UTC", misfire_policy: "skip", overlap_policy: "allow",
    run: { event_type: "digest.schedule", payload: {} }, schedule_meta: {},
  });
  const listed = (triggers: unknown[]) => [{ name: "digest", url: "u", runtime: "node22", timeout: 10, memory: 128, triggers, created_at: "t", updated_at: "t" }];
  const planned = (calls: FetchCall[]) => {
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"));
    assert.ok(planCall, "planned");
    return (JSON.parse(planCall!.body as string) as { spec: Record<string, any> }).spec;
  };

  it("applies a source-less patch entry that replaces every schedule trigger and keeps the others", async () => {
    const { fetch, calls } = applyOkFetch({
      planId: "plan_s",
      lists: [listed([EMAIL, sched("sched_old000000000", "0 8 * * *"), sched("nightly", "0 2 * * *")]), listed([EMAIL, sched("sched_new000000000", "0 9 * * *")])],
    });
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.schedule("prj_known", "digest", "0 9 * * *", { timezone: "Asia/Jerusalem" });
    const spec = planned(calls);
    const entry = spec.functions.patch.set.digest;
    assert.equal(entry.source, undefined, "no source: the gateway keeps the deployed function");
    assert.equal(entry.files, undefined);
    assert.equal(entry.config, undefined);
    const schedules = (entry.triggers as Array<Record<string, unknown>>).filter((t) => t.type === "schedule");
    assert.equal(schedules.length, 1);
    assert.equal(schedules[0]!.cron, "0 9 * * *");
    assert.equal(schedules[0]!.timezone, "Asia/Jerusalem");
    assert.equal(schedules[0]!.id, undefined, "the gateway derives the id");
    assert.ok((entry.triggers as Array<{ id?: string }>).some((t) => t.id === "inbox"));
    assert.deepEqual(result.schedule_triggers.map((t) => t.id), ["sched_new000000000"]);
    assert.deepEqual(result.removed.sort(), ["nightly", "sched_old000000000"]);
    assert.equal(result.release_id, "rel_fn");
  });

  it("with an id adds or replaces only that schedule trigger", async () => {
    const { fetch, calls } = applyOkFetch({ planId: "plan_s", lists: [listed([sched("nightly", "0 2 * * *"), sched("schedule", "0 8 * * *")])] });
    const sdk = makeSdk(fetch);
    await sdk.functions.schedule("prj_known", "digest", "*/30 * * * *", { id: "schedule" });
    const triggers = planned(calls).functions.patch.set.digest.triggers as Array<{ id?: string; cron?: string }>;
    assert.deepEqual(triggers.map((t) => [t.id, t.cron]).sort(), [["nightly", "0 2 * * *"], ["schedule", "*/30 * * * *"]]);
  });

  it("unschedule removes every schedule trigger, or the one named, and keeps the others", async () => {
    {
      const { fetch, calls } = applyOkFetch({ planId: "plan_u", lists: [listed([EMAIL, sched("a", "0 1 * * *"), sched("b", "0 2 * * *")]), listed([EMAIL])] });
      const result = await makeSdk(fetch).functions.unschedule("prj_known", "digest");
      assert.deepEqual((planned(calls).functions.patch.set.digest.triggers as Array<{ id: string }>).map((t) => t.id), ["inbox"]);
      assert.deepEqual(result.removed.sort(), ["a", "b"]);
      assert.deepEqual(result.schedule_triggers, []);
    }
    {
      const { fetch, calls } = applyOkFetch({ planId: "plan_u", lists: [listed([sched("a", "0 1 * * *"), sched("b", "0 2 * * *")]), listed([sched("b", "0 2 * * *")])] });
      const result = await makeSdk(fetch).functions.unschedule("prj_known", "digest", { id: "a" });
      assert.deepEqual((planned(calls).functions.patch.set.digest.triggers as Array<{ id: string }>).map((t) => t.id), ["b"]);
      assert.deepEqual(result.removed, ["a"]);
    }
  });

  it("unschedule of a function with no schedule applies nothing", async () => {
    const { fetch, calls } = applyOkFetch({ planId: "plan_u", lists: [listed([EMAIL])] });
    const result = await makeSdk(fetch).functions.unschedule("prj_known", "digest");
    assert.equal(calls.some((c) => c.url.endsWith("/apply/v1/plans")), false);
    assert.deepEqual(result.removed, []);
  });

  it("rejects an empty cron or timezone before calling the gateway (cron and id grammar are the gateway's)", async () => {
    const { fetch, calls } = mockFetch(() => { throw new Error("unexpected fetch"); });
    const sdk = makeSdk(fetch);
    for (const [cron, opts] of [["", {}], ["  ", {}], ["0 9 * * *", { timezone: "" }]] as const) {
      await assert.rejects(sdk.functions.schedule("prj_known", "digest", cron, opts), LocalError);
    }
    assert.equal(calls.length, 0);
  });
});

describe("functions.rebuild", () => {
  it("POSTs the single-function rebuild path with wallet auth (no service key)", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({
        name: "hello",
        rebuilt: true,
        old_fingerprint: "old",
        new_fingerprint: "new",
        runtime_version_before: "1.59.0",
        runtime_version_after: "1.60.0",
        code_hash: "sha256:unchanged",
      }),
    );
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.rebuild("prj_known", "hello");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/functions/hello/rebuild");
    assert.equal(calls[0]!.method, "POST");
    // Wallet/SIWX auth (walletAuth on the gateway) — not the service key.
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
    assert.equal(result.rebuilt, true);
    assert.equal(result.code_hash, "sha256:unchanged");
  });

  it("does not require the project in the keystore (wallet-derived ownership)", async () => {
    // Unlike service-key methods, rebuild is wallet-authed: the gateway derives
    // the service key from the wallet-owned project, so the SDK must not do a
    // local keystore lookup (which would wrongly throw ProjectNotFound).
    const { fetch, calls } = mockFetch(() =>
      json({
        name: "hello",
        rebuilt: true,
        old_fingerprint: null,
        new_fingerprint: "new",
        runtime_version_before: null,
        runtime_version_after: "1.60.0",
        code_hash: "sha256:unchanged",
      }),
    );
    const sdk = makeSdk(fetch);
    await sdk.functions.rebuild("prj_not_in_keystore", "hello");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_not_in_keystore/functions/hello/rebuild");
  });

  it("rejects a missing name before calling the gateway", async () => {
    const invalidValues = ["", "  "];
    for (const value of invalidValues) {
      const { fetch, calls } = mockFetch(() => {
        throw new Error(`unexpected fetch for ${JSON.stringify(value)}`);
      });
      const sdk = makeSdk(fetch);
      await assert.rejects(
        sdk.functions.rebuild("prj_known", value),
        (err: unknown) => err instanceof LocalError && /name/.test(err.message),
      );
      assert.equal(calls.length, 0);
    }
  });

  it("surfaces CANNOT_REBUILD_UNLOCKED_DEPS as a 409 ApiError preserving the code", async () => {
    const { fetch } = mockFetch(() =>
      json(
        {
          error: "Function 'legacy' was deployed before dependency locking; redeploy from source to refresh its runtime.",
          code: "CANNOT_REBUILD_UNLOCKED_DEPS",
        },
        409,
      ),
    );
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.functions.rebuild("prj_known", "legacy"),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 409 &&
        (err.body as { code?: string }).code === "CANNOT_REBUILD_UNLOCKED_DEPS",
    );
  });
});

describe("functions.rebuildAll", () => {
  it("POSTs the project-wide rebuild path and returns the batch envelope", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({
        rebuilt_count: 1,
        total: 2,
        results: [
          {
            name: "ok-fn",
            rebuilt: true,
            old_fingerprint: "old",
            new_fingerprint: "new",
            runtime_version_before: "1.59.0",
            runtime_version_after: "1.60.0",
            code_hash: "sha256:unchanged",
          },
          { name: "legacy-fn", rebuilt: false, code: "CANNOT_REBUILD_UNLOCKED_DEPS", error: "deployed before dependency locking" },
        ],
      }),
    );
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.rebuildAll("prj_known");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/functions/rebuild");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
    assert.equal(result.rebuilt_count, 1);
    assert.equal(result.total, 2);
    assert.equal(result.results.length, 2);
    assert.equal(result.results[1]!.rebuilt, false);
  });
});

describe("functions.runs.logs origin tagging", () => {
  it("says when the gateway cut a run's log read short", async () => {
    const result = await makeSdk(mockFetch(() => json({ logs: [], truncated: true })).fetch).functions.runs.logs("prj_known", "fnrun_abc123");
    assert.equal(result.truncated, true);
  });

  it("tags run log entries with origin and reports origin: all", async () => {
    const { fetch } = mockFetch(() => json({ logs: [
      { timestamp: "2026-04-01T00:00:00.000Z", message: "START RequestId: uuid Version: $LATEST" },
      { timestamp: "2026-04-01T00:00:00.100Z", message: "2026-04-01T00:00:00.100Z\tuuid\tINFO\thandled fnrun_abc123" },
    ] }));
    const sdk = makeSdk(fetch);
    const result = await sdk.functions.runs.logs("prj_known", "fnrun_abc123");
    assert.equal(result.origin, "all");
    assert.deepEqual(result.logs.map((e) => e.origin), ["platform", "app"]);
  });
});
