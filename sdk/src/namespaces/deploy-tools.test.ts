/**
 * `functions.<name>.tools` through the isomorphic deploy engine.
 *
 * This file never loads `@run402/sdk/node`, so no source reader is installed:
 * `tools` is data the caller passes, forwarded as written (its entry rules
 * are the gateway's, MCP_TOOL_* at plan). (The Node entry's reading of a function's source is covered by
 * `node/tool-lift.test.ts`.)
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Deploy } from "./deploy.js";
import { isDeployError } from "../errors.js";
import { installedFunctionToolLifter } from "../function-tools.js";
import type { Client, RequestOptions } from "../kernel.js";
import type { FunctionToolSpec, PlanResponse, ReleaseSpec } from "./deploy.types.js";

interface Recorded {
  path: string;
  body?: unknown;
}

function wiring(plan: Record<string, unknown> = {}): { deploy: Deploy; requests: Recorded[] } {
  const requests: Recorded[] = [];
  const client = {
    apiBase: "https://test.run402.test",
    request: async <T>(path: string, opts: RequestOptions): Promise<T> => {
      requests.push({ path, body: opts.body });
      if (path.startsWith("/apply/v1/plans")) {
        return { plan_id: "plan_1", operation_id: "op_1", base_release_id: null, manifest_digest: "d", missing_content: [], diff: {}, warnings: [], ...plan } as T;
      }
      throw new Error(`unexpected ${path}`);
    },
    getProjectCredentials: async () => ({ anon_key: "ak", service_key: "sk" }),
    credentials: { getAuth: async () => null, getProjectCredentials: async () => ({ anon_key: "ak", service_key: "sk" }) },
    fetch: (async () => new Response("")) as typeof globalThis.fetch,
  } as unknown as Client;
  return { deploy: new Deploy(client), requests };
}

type PlannedFunctions = { replace?: Record<string, { tools?: unknown }>; patch?: { set?: Record<string, { tools?: unknown }> } };
function plannedFunctions(requests: Recorded[]): PlannedFunctions {
  const planned = requests.find((req) => req.path.startsWith("/apply/v1/plans"));
  assert.ok(planned, "expected a plan request");
  return (planned.body as { spec: { functions: PlannedFunctions } }).spec.functions;
}

const SOURCE = `export const tool = { description: "Declared in source.", input: { type: "object" } };\nexport default async () => new Response("ok");`;
const LIST: FunctionToolSpec = { name: "list_notes", description: "List notes.", input: { type: "object", properties: { tag: { type: "string" } } }, method: "GET", path: "/api/notes" };
const ADD: FunctionToolSpec = { name: "add_note", title: "Add", description: "Add a note.", input: { type: "object" }, annotations: { destructiveHint: false } };

async function refusal(spec: ReleaseSpec): Promise<{ code: string | undefined; resource: string | null; requests: number; details: unknown; message: string }> {
  const { deploy, requests } = wiring();
  try {
    await deploy.plan(spec);
  } catch (err) {
    assert.ok(isDeployError(err), String(err));
    return { code: err.code, resource: err.resource, requests: requests.length, details: err.details, message: err.message };
  }
  assert.fail("expected the plan to be refused");
}

describe("functions.<name>.tools as data", () => {
  it("has no source reader installed in the isomorphic entry", () => {
    assert.equal(installedFunctionToolLifter(), null);
  });

  it("forwards `tools` as written, on replace and on patch.set", async () => {
    const { deploy, requests } = wiring();
    await deploy.plan({
      project_id: "prj_test",
      functions: {
        replace: { ssr: { source: "export default 1;", tools: [LIST, ADD] } },
        patch: { set: { cron: { source: "export default 2;", tools: [] } } },
      },
    });
    const fns = plannedFunctions(requests);
    assert.deepEqual(fns.replace?.ssr?.tools, [LIST, ADD]);
    assert.deepEqual(fns.patch?.set?.cron?.tools, []);
  });

  it("sends no `tools` when the caller names none: an export in the source is not read here", async () => {
    const { deploy, requests } = wiring();
    await deploy.plan({ project_id: "prj_test", functions: { replace: { api: { source: SOURCE } } } });
    assert.equal("tools" in (plannedFunctions(requests).replace?.api ?? {}), false);
  });

  it("refuses `tools` that is not an array", async () => {
    const r = await refusal({ project_id: "prj_test", functions: { replace: { api: { source: SOURCE, tools: { a: LIST } as never } } } });
    assert.equal(r.code, "INVALID_SPEC");
    assert.equal(r.resource, "functions.replace.api.tools");
    assert.equal(r.requests, 0);
  });

  it("forwards a bad entry and a duplicate name to the plan as written: the gateway judges them (MCP_TOOL_*)", async () => {
    const bad = { description: "d", input: { type: "array" } };
    const { deploy, requests } = wiring();
    await deploy.plan({
      project_id: "prj_test",
      functions: {
        replace: { search: { source: SOURCE, tools: [bad as never] } },
        patch: { set: { portal: { source: SOURCE, tools: [LIST, { ...ADD, name: "list_notes" }] } } },
      },
    });
    const fns = plannedFunctions(requests);
    assert.deepEqual(fns.replace?.search?.tools, [bad]);
    assert.deepEqual(fns.patch?.set?.portal?.tools, [LIST, { ...ADD, name: "list_notes" }]);
  });
});

describe("plan responses carry the tools bucket", () => {
  const bucket = { added: ["add_note"], removed: [], changed: ["list_notes"] };

  it("folds the flat envelope's `tools` into `diff.tools`", async () => {
    const { deploy } = wiring({
      kind: "plan_response",
      is_noop: false,
      summary: "1 tool added",
      functions: { added: [], removed: [], changed: [{ name: "ssr", fields_changed: ["tools"] }] },
      tools: bucket,
    });
    const { plan } = await deploy.plan({ project_id: "prj_test", functions: { replace: { ssr: { source: "export default 1;", tools: [LIST, ADD] } } } });
    assert.deepEqual((plan as PlanResponse).diff.tools, bucket);
    assert.deepEqual(plan.tools, bucket);
    assert.deepEqual(plan.diff.functions?.changed[0]?.fields_changed, ["tools"]);
  });

  it("reads a bucket nested under `diff` the same way", async () => {
    const { deploy } = wiring({ kind: "plan_response", is_noop: false, summary: "", diff: { tools: bucket } });
    const { plan } = await deploy.plan({ project_id: "prj_test", functions: { replace: { ssr: { source: "export default 1;", tools: [LIST] } } } });
    assert.deepEqual(plan.diff.tools, bucket);
  });

  it("leaves `diff.tools` off when the gateway sends none", async () => {
    const { deploy } = wiring({ kind: "plan_response", is_noop: true, summary: "" });
    const { plan } = await deploy.plan({ project_id: "prj_test", functions: { replace: { ssr: { source: "export default 1;", tools: [] } } } });
    assert.equal("tools" in plan.diff, false);
  });
});
