/**
 * Focused tests for `run402 deploy` under GitHub Actions OIDC.
 *
 * These run through the real CLI module so we prove the command does not need
 * a local wallet file when CI credentials are available.
 */

import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempDir = mkdtempSync(join(tmpdir(), "run402-deploy-ci-"));
const API = "https://test-api.run402.com";
const OIDC_URL = "https://actions.example.test/oidc";

process.env.RUN402_CONFIG_DIR = tempDir;
process.env.RUN402_API_BASE = API;

const originalEnv = {
  GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
  ACTIONS_ID_TOKEN_REQUEST_URL: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  RUN402_PROJECT_ID: process.env.RUN402_PROJECT_ID,
};
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalError = console.error;
const originalExit = process.exit;

let calls = [];
let stdout = [];
let stderr = [];
let runDeployV2;
let runErrors;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function parseBody(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function assertTypedNextActions(actions) {
  assert.ok(Array.isArray(actions), "next_actions should be an array");
  assert.ok(actions.length > 0, "next_actions should not be empty");
  for (const action of actions) {
    assert.equal(typeof action?.type, "string", `next action should have a type: ${JSON.stringify(action)}`);
  }
}

function nextActionText(actions) {
  return actions
    .map((action) => `${action.type ?? ""} ${action.command ?? ""} ${action.why ?? ""}`)
    .join("\n");
}

function mockFetch(input, init) {
  const url = typeof input === "string"
    ? input
    : input instanceof Request
      ? input.url
      : String(input);
  const method = (init?.method || (input instanceof Request ? input.method : "GET") || "GET").toUpperCase();
  const headers = Object.fromEntries(new Headers(init?.headers || (input instanceof Request ? input.headers : undefined)));
  const body = parseBody(init?.body);
  calls.push({ url, method, headers, body });

  if (url.startsWith(OIDC_URL)) {
    return Promise.resolve(json({ value: "github-oidc-jwt" }));
  }
  if (url === `${API}/ci/v1/token-exchange` && method === "POST") {
    return Promise.resolve(json({
      access_token: "run402-ci-session",
      token_type: "Bearer",
      expires_in: 300,
    }));
  }
  if (url === `${API}/apply/v1/plans` && method === "POST") {
    return Promise.resolve(json({
      plan_id: "plan_ci_test",
      operation_id: "op_ci_test",
      base_release_id: null,
      manifest_digest: "abc123",
      missing_content: [],
      diff: { resources: { site: { changed: true } } },
    }));
  }
  if (url === `${API}/apply/v1/plans/plan_ci_test/commit` && method === "POST") {
    return Promise.resolve(json({
      operation_id: "op_ci_test",
      status: "ready",
      release_id: "rel_ci_test",
      urls: { site: "https://ci.example.test" },
    }));
  }
  if (url.startsWith(`${API}/projects/v1/prj_ci_env/errors`) && method === "GET") {
    return Promise.resolve(json({
      verdict: {
        window: { since: "2026-12-14T00:00:00.000Z", until: "2026-12-15T00:00:00.000Z" },
        compared_release_id: "rel_ci_test", baseline_release_id: "rel_before",
        new_fingerprints: 0, recurring_fingerprints: 0, reopened_fingerprints: 0,
        by_status: { open: 0, resolved: 0, ignored: 0 }, invocations_in_window: 40,
        coverage: { full_fidelity_functions: 1, coarse_functions: 0 }, row_cap: { limit: 5000, at_cap: false },
      },
      errors: [],
      has_more: false,
    }));
  }
  return Promise.resolve(new Response("Not Found", { status: 404 }));
}

function captureStart() {
  stdout = [];
  stderr = [];
  console.log = (...args) => stdout.push(args.join(" "));
  console.error = (...args) => stderr.push(args.join(" "));
}

function captureStop() {
  console.log = originalLog;
  console.error = originalError;
}

// Clear every env var in originalEnv. Use this between tests so each one
// starts in a known clean state regardless of the ambient process env
// (notably: GITHUB_ACTIONS=true + ACTIONS_ID_TOKEN_REQUEST_* injected by
// any workflow that has `permissions: id-token: write`). Tests that need
// the OIDC env set its values explicitly.
function clearEnv() {
  for (const key of Object.keys(originalEnv)) {
    delete process.env[key];
  }
}

// Restore the ambient env state captured at file load. Run once on `after`
// so this file doesn't leak its mutations to whatever runs next.
function restoreEnv() {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

before(async () => {
  globalThis.fetch = mockFetch;
  process.exit = (code) => { throw new Error(`process.exit(${code})`); };
  ({ runDeployV2 } = await import("./cli/lib/deploy-v2.mjs"));
  ({ run: runErrors } = await import("./cli/lib/errors.mjs"));
});

after(() => {
  captureStop();
  globalThis.fetch = originalFetch;
  process.exit = originalExit;
  restoreEnv();
  delete process.env.RUN402_CONFIG_DIR;
  delete process.env.RUN402_API_BASE;
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  calls = [];
  captureStop();
  clearEnv();
});

describe("deploy GitHub Actions OIDC", () => {
  it("uses OIDC credentials, sends no local keys, and does not require wallet", async () => {
    process.env.GITHUB_ACTIONS = "true";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = OIDC_URL;
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "github-request-token";
    process.env.RUN402_PROJECT_ID = "prj_ci_env";

    captureStart();
    await runDeployV2("deploy", [
      "--spec",
      JSON.stringify({ site: { replace: { "index.html": { data: "hello" } } } }),
      "--quiet",
    ]);
    captureStop();

    const oidc = calls.find((c) => c.url.startsWith(OIDC_URL));
    assert.ok(oidc, "should request a GitHub OIDC token");
    assert.equal(oidc.headers.authorization, "Bearer github-request-token");
    assert.match(oidc.url, /audience=https%3A%2F%2Fapi\.run402\.com/);

    const exchange = calls.find((c) => c.url === `${API}/ci/v1/token-exchange`);
    assert.ok(exchange, "should exchange the GitHub JWT with Run402");
    assert.equal(exchange.headers.authorization, undefined, "token exchange must be unauthenticated");
    assert.equal(exchange.body.project_id, "prj_ci_env");
    assert.equal(exchange.body.subject_token, "github-oidc-jwt");

    const plan = calls.find((c) => c.url === `${API}/apply/v1/plans`);
    assert.ok(plan, "should plan the deploy");
    assert.equal(plan.headers.authorization, "Bearer run402-ci-session");
    assert.equal(plan.headers.apikey, undefined);
    assert.equal(plan.body.spec.project_id, "prj_ci_env");

    const parsedStdout = JSON.parse(stdout.join("\n"));
    assert.equal(parsedStdout.status, undefined, "deploy must not emit a top-level status field");
    assert.equal(parsedStdout.release_id, "rel_ci_test");
  });

  it("keeps local deploy wallet preflight outside GitHub Actions", async () => {
    captureStart();
    let threw = null;
    try {
      await runDeployV2("deploy", [
        "--spec",
        JSON.stringify({
          project_id: "prj_local",
          site: { replace: { "index.html": { data: "hello" } } },
        }),
        "--quiet",
      ]);
    } catch (err) {
      threw = err;
    } finally {
      captureStop();
    }

    assert.equal(threw?.message, "process.exit(1)");
    const parsedStderr = JSON.parse(stderr.join("\n"));
    assert.equal(parsedStderr.code, "NO_WALLET");
    assert.equal(calls.some((c) => c.url === `${API}/ci/v1/token-exchange`), false);
    assert.equal(calls.some((c) => c.url === `${API}/apply/v1/plans`), false);
  });

  it("adds actionable guidance for common CI deploy errors", async () => {
    process.env.GITHUB_ACTIONS = "true";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = OIDC_URL;
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "github-request-token";

    const previousFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (url === `${API}/apply/v1/plans`) {
        return Promise.resolve(json({
          code: "repository_id_mismatch",
          message: "repository id mismatch",
        }, 403));
      }
      return mockFetch(input, init);
    };

    captureStart();
    let threw = null;
    try {
      await runDeployV2("deploy", [
        "--spec",
        JSON.stringify({
          project_id: "prj_ci_manifest",
          site: { replace: { "index.html": { data: "hello" } } },
        }),
        "--quiet",
      ]);
    } catch (err) {
      threw = err;
    } finally {
      captureStop();
      globalThis.fetch = previousFetch;
    }

    assert.equal(threw?.message, "process.exit(1)");
    const parsedStderr = JSON.parse(stderr.join("\n"));
    assert.equal(parsedStderr.code, "repository_id_mismatch");
    assert.match(parsedStderr.hint, /repository id/i);
    assertTypedNextActions(parsedStderr.next_actions);
  });

  it("surfaces re-link guidance when token-exchange returns binding_revoked (transferred project)", async () => {
    process.env.GITHUB_ACTIONS = "true";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = OIDC_URL;
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "github-request-token";

    const previousFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (url === `${API}/ci/v1/token-exchange`) {
        // Canonical gateway envelope: the code collapses to the generic
        // FORBIDDEN (same as access_denied); only `error` discriminates.
        return Promise.resolve(json({
          error: "binding_revoked",
          code: "FORBIDDEN",
          message: "the binding was revoked — the project may have been transferred; re-create it with `run402 ci link github`",
        }, 403));
      }
      return mockFetch(input, init);
    };

    captureStart();
    let threw = null;
    try {
      await runDeployV2("deploy", [
        "--spec",
        JSON.stringify({
          project_id: "prj_ci_manifest",
          site: { replace: { "index.html": { data: "hello" } } },
        }),
        "--quiet",
      ]);
    } catch (err) {
      threw = err;
    } finally {
      captureStop();
      globalThis.fetch = previousFetch;
    }

    assert.equal(threw?.message, "process.exit(1)");
    // The plan endpoint must never be reached — token-exchange fails first.
    assert.equal(calls.some((c) => c.url === `${API}/apply/v1/plans`), false);
    const parsedStderr = JSON.parse(stderr.join("\n"));
    assert.equal(parsedStderr.error, "binding_revoked");
    assert.match(parsedStderr.hint, /transferred|revoked/i);
    assertTypedNextActions(parsedStderr.next_actions);
    const actionText = nextActionText(parsedStderr.next_actions);
    assert.match(actionText, /ci link github/);
    // Steers away from the red-herring fix.
    assert.match(actionText, /set-asset-scopes/);
  });

  it("passes an access_denied refusal's subject and link command through, with a hint that names the subject", async () => {
    process.env.GITHUB_ACTIONS = "true";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = OIDC_URL;
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "github-request-token";

    const subject = "repo:tal@1009089/myapp@892341:ref:refs/heads/feature";
    const command = "run402 ci link github --project prj_ci_manifest --repo tal/myapp --repository-id 892341 --branch feature --no-workflow";
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (url === `${API}/ci/v1/token-exchange`) {
        return Promise.resolve(json({
          error: "access_denied",
          code: "FORBIDDEN",
          message: `no active binding on this project matches this token's subject \`${subject}\``,
          details: { subject, subject_format: "default", repository: "tal/myapp", repository_id: "892341" },
          next_actions: [{ type: "run_cli_command", command, why: "Bind this repository's branch `feature` to the project." }],
        }, 403));
      }
      return mockFetch(input, init);
    };

    captureStart();
    let threw = null;
    try {
      await runDeployV2("deploy", [
        "--spec",
        JSON.stringify({ project_id: "prj_ci_manifest", site: { replace: { "index.html": { data: "hello" } } } }),
        "--quiet",
      ]);
    } catch (err) {
      threw = err;
    } finally {
      captureStop();
      globalThis.fetch = previousFetch;
    }

    assert.equal(threw?.message, "process.exit(1)");
    const parsedStderr = JSON.parse(stderr.join("\n"));
    assert.equal(parsedStderr.error, "access_denied");
    assert.equal(parsedStderr.details.subject, subject);
    assert.equal(parsedStderr.details.subject_format, "default");
    assert.equal(parsedStderr.next_actions[0].command, command);
    assert.match(parsedStderr.hint, /matches this workflow's OIDC subject/);
    assert.doesNotMatch(parsedStderr.hint, /allowed this workflow/);
  });

  it("passes route specs through CI deploy manifests for gateway scope authorization", async () => {
    process.env.GITHUB_ACTIONS = "true";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = OIDC_URL;
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "github-request-token";
    process.env.RUN402_PROJECT_ID = "prj_ci_env";

    for (const routes of [null, { replace: [] }]) {
      calls = [];
      captureStart();
      await runDeployV2("deploy", [
        "--spec",
        JSON.stringify({
          site: { replace: { "index.html": { data: "hello" } } },
          routes,
        }),
        "--quiet",
      ]);
      captureStop();

      const plan = calls.find((c) => c.url === `${API}/apply/v1/plans`);
      assert.ok(plan, "should ask the gateway to authorize route scope");
      assert.deepEqual(plan.body.spec.routes, routes);
      const parsedStdout = JSON.parse(stdout.join("\n"));
      assert.equal(parsedStdout.status, undefined, "deploy must not emit a top-level status field");
      assert.equal(parsedStdout.release_id, "rel_ci_test");
    }
  });

  it("adds actionable guidance for CI route-scope denials", async () => {
    process.env.GITHUB_ACTIONS = "true";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = OIDC_URL;
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "github-request-token";
    process.env.RUN402_PROJECT_ID = "prj_ci_env";

    const previousFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (url === `${API}/apply/v1/plans`) {
        return Promise.resolve(json({
          code: "CI_ROUTE_SCOPE_DENIED",
          message: "route scope denied",
          resource: "routes",
        }, 403));
      }
      return mockFetch(input, init);
    };

    captureStart();
    let threw = null;
    try {
      await runDeployV2("deploy", [
        "--spec",
        JSON.stringify({
          site: { replace: { "index.html": { data: "hello" } } },
          routes: { replace: [{ pattern: "/admin", target: { type: "function", name: "admin" } }] },
        }),
        "--quiet",
      ]);
    } catch (err) {
      threw = err;
    } finally {
      captureStop();
      globalThis.fetch = previousFetch;
    }

    assert.equal(threw?.message, "process.exit(1)");
    const parsedStderr = JSON.parse(stderr.join("\n"));
    assert.equal(parsedStderr.code, "CI_ROUTE_SCOPE_DENIED");
    assert.match(parsedStderr.hint, /route declarations/);
    assertTypedNextActions(parsedStderr.next_actions);
    assert.match(nextActionText(parsedStderr.next_actions), /--route-scope/);
  });
});

describe("errors GitHub Actions OIDC", () => {
  async function runGate() {
    captureStart();
    let threw = null;
    try {
      await runErrors("list", ["--project", "prj_ci_env", "--new-in", "rel_ci_test", "--fail-on-new"]);
    } catch (err) {
      threw = err;
    } finally {
      captureStop();
    }
    return threw;
  }

  it("a keyless job reads the release's errors with a CI session: no wallet, no project key", async () => {
    process.env.GITHUB_ACTIONS = "true";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = OIDC_URL;
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "github-request-token";

    const threw = await runGate();
    assert.equal(threw?.message, "process.exit(0)", stderr.join("\n"));

    const exchange = calls.find((c) => c.url === `${API}/ci/v1/token-exchange`);
    assert.ok(exchange, "the job's OIDC token is traded for a CI session");
    assert.equal(exchange.body.project_id, "prj_ci_env");
    const read = calls.find((c) => c.url.startsWith(`${API}/projects/v1/prj_ci_env/errors`));
    assert.ok(read, "the errors read was made");
    assert.match(read.url, /new_in=rel_ci_test/);
    assert.equal(read.headers.authorization, "Bearer run402-ci-session");
    assert.equal(read.headers.apikey, undefined, "no empty project key beside the bearer");
    assert.equal(read.headers["sign-in-with-x"], undefined);
    assert.equal(JSON.parse(stdout.join("\n")).verdict.new_fingerprints, 0);
  });

  it("outside GitHub Actions nothing is traded: the read goes out as the machine's own", async () => {
    await runGate();
    assert.equal(calls.some((c) => c.url === `${API}/ci/v1/token-exchange`), false);
    assert.equal(calls.some((c) => c.url.startsWith(OIDC_URL)), false);
    const read = calls.find((c) => c.url.startsWith(`${API}/projects/v1/prj_ci_env/errors`));
    assert.notEqual(read?.headers.authorization, "Bearer run402-ci-session");
  });
});
