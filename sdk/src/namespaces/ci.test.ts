import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  Run402,
  assertCiDeployableSpec,
  buildCiDelegationResourceUri,
  buildCiDelegationStatement,
  isCiBindingRevoked,
  normalizeCiRouteScopes,
  normalizeCiDelegationValues,
  validateCiNonce,
  validateCiRouteScope,
  validateCiSubjectMatch,
  CI_AUDIENCE,
  CI_BINDING_REVOKED_ERROR,
  CI_GITHUB_ACTIONS_ISSUER,
  CI_GITHUB_ACTIONS_PROVIDER,
  DEFAULT_CI_DELEGATION_CHAIN_ID,
  V1_CI_ALLOWED_EVENTS_DEFAULT,
} from "../index.js";
import { ApiError, LocalError, Run402DeployError, Unauthorized, isUnauthorized } from "../errors.js";
import type { CredentialsProvider } from "../credentials.js";
import type { CiBindingRow } from "./ci.types.js";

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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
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

const CANONICAL = {
  project_id: "prj_abc",
  issuer: CI_GITHUB_ACTIONS_ISSUER,
  audience: CI_AUDIENCE,
  subject_match: "repo:tal/myapp:ref:refs/heads/main",
  allowed_actions: ["deploy"],
  allowed_events: ["push", "workflow_dispatch"],
  expires_at: "2026-07-30T00:00:00Z",
  github_repository_id: "892341",
  nonce: "deadbeef00112233aabbccdd44556677",
} as const;

const STATEMENT_GOLDEN = `Authorize GitHub Actions workflows whose OIDC subject matches repo:tal/myapp:ref:refs/heads/main to deploy to run402 project prj_abc.

The workflows can:
  - deploy function code that runs with this project's runtime authority, including the project's service-role key, the adminDb() bypass-RLS surface, and configured runtime secrets read via process.env;
  - deploy database migrations, RLS/expose changes, and schema-altering SQL via spec.database.

The workflows cannot directly call secrets, domain, subdomain, lifecycle, billing, contracts, or faucet endpoints. They cannot ship spec.secrets, spec.subdomains, spec.routes, spec.checks, or non-current spec.base.

Audience: https://api.run402.com
Allowed events: push,workflow_dispatch
Repository ID: 892341
Expires: 2026-07-30T00:00:00Z
Nonce: deadbeef00112233aabbccdd44556677

Revoke at any time via the run402 CLI or POST /ci/v1/bindings/:id/revoke. Revocation stops future CI gateway requests but does not undo already-deployed code, stop in-flight deploy operations, rotate exfiltrated keys, or remove deployed functions. Recovery from a compromise: revoke the binding, then SIWE-deploy a known-good release that overwrites the malicious code, and rotate any service-role key the deployed code may have read.`;

const RESOURCE_URI_GOLDEN =
  "run402-ci-delegation:v1?project_id=prj_abc&issuer=https%3A%2F%2Ftoken.actions.githubusercontent.com&audience=https%3A%2F%2Fapi.run402.com&subject_match=repo%3Atal%2Fmyapp%3Aref%3Arefs%2Fheads%2Fmain&allowed_actions=deploy&allowed_events=push,workflow_dispatch&expires_at=2026-07-30T00%3A00%3A00Z&github_repository_id=892341&nonce=deadbeef00112233aabbccdd44556677";

function row(overrides: Partial<CiBindingRow> = {}): CiBindingRow {
  return {
    id: "bnd_abc",
    project_id: "prj_abc",
    issuer: CI_GITHUB_ACTIONS_ISSUER,
    subject_match: CANONICAL.subject_match,
  allowed_actions: ["deploy"],
  allowed_events: ["push", "workflow_dispatch"],
  github_repository_id: "892341",
  route_scopes: [],
  created_by: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
    nonce: CANONICAL.nonce,
    created_at: "2026-05-03T00:00:00Z",
    expires_at: "2026-07-30T00:00:00Z",
    revoked_at: null,
    last_used_at: null,
    use_count: 0,
    ...overrides,
  };
}

describe("ci namespace wire methods", () => {
  it("creates a binding with SIWX auth and normalized canonical arrays", async () => {
    const expected = row({ route_scopes: ["/admin", "/admin/*"] });
    const { fetch, calls } = mockFetch(() => jsonResponse(expected, 201));
    const sdk = makeSdk(makeCreds(), fetch);

    const result = await sdk.ci.createBinding({
      project_id: "prj_abc",
      provider: CI_GITHUB_ACTIONS_PROVIDER,
      subject_match: CANONICAL.subject_match,
      allowed_actions: ["deploy"],
      allowed_events: ["workflow_dispatch", "push", "push"],
      route_scopes: ["/admin/*", "/admin"],
      github_repository_id: "892341",
      expires_at: "2026-07-30T00:00:00Z",
      nonce: CANONICAL.nonce,
      signed_delegation: "signed",
    });

    assert.deepEqual(result, expected);
    assert.equal(calls[0]!.url, "https://api.example.test/ci/v1/bindings");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test-siwx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      project_id: "prj_abc",
      provider: "github-actions",
      subject_match: CANONICAL.subject_match,
      allowed_actions: ["deploy"],
      allowed_events: ["push", "workflow_dispatch"],
      route_scopes: ["/admin", "/admin/*"],
      github_repository_id: "892341",
      expires_at: "2026-07-30T00:00:00Z",
      nonce: CANONICAL.nonce,
      signed_delegation: "signed",
    });
  });

  it("omits route_scopes from create body when no route authority is delegated", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(row(), 201));
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.ci.createBinding({
      project_id: "prj_abc",
      provider: CI_GITHUB_ACTIONS_PROVIDER,
      subject_match: CANONICAL.subject_match,
      allowed_actions: ["deploy"],
      allowed_events: ["push", "workflow_dispatch"],
      route_scopes: [],
      nonce: CANONICAL.nonce,
      signed_delegation: "signed",
    });

    assert.equal(
      Object.prototype.hasOwnProperty.call(JSON.parse(calls[0]!.body as string), "route_scopes"),
      false,
    );
  });

  it("lists, gets, and revokes bindings", async () => {
    const detail = row({
      created_sig: {
        payload: { statement: "ok" },
        raw: "signed",
        signer: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
        verified_at: "2026-05-03T00:00:00Z",
      },
    });
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/ci/v1/bindings?project=prj_abc")) {
        return jsonResponse({ bindings: [row()] });
      }
      if (call.url.endsWith("/ci/v1/bindings/bnd_abc") && call.method === "GET") {
        return jsonResponse(detail);
      }
      if (call.url.endsWith("/ci/v1/bindings/bnd_abc/revoke")) {
        return jsonResponse(row({ revoked_at: "2026-05-03T01:00:00Z" }));
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds(), fetch);

    assert.equal((await sdk.ci.listBindings({ project: "prj_abc" })).bindings.length, 1);
    assert.deepEqual(await sdk.ci.getBinding("bnd_abc"), detail);
    assert.equal((await sdk.ci.revokeBinding("bnd_abc")).revoked_at, "2026-05-03T01:00:00Z");

    assert.deepEqual(
      calls.map((call) => [call.method, call.url.replace("https://api.example.test", "")]),
      [
        ["GET", "/ci/v1/bindings?project=prj_abc"],
        ["GET", "/ci/v1/bindings/bnd_abc"],
        ["POST", "/ci/v1/bindings/bnd_abc/revoke"],
      ],
    );
    assert.ok(calls.every((call) => call.headers["SIGN-IN-WITH-X"] === "test-siwx"));
  });

  it("exchanges an OIDC token without credential-provider auth headers", async () => {
    let authCalls = 0;
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        access_token: "ci-session",
        token_type: "Bearer",
        expires_in: 123,
        scope: "deploy",
      }),
    );
    const sdk = makeSdk(
      makeCreds({
        async getAuth() {
          authCalls += 1;
          return { "SIGN-IN-WITH-X": "must-not-send" };
        },
      }),
      fetch,
    );

    const result = await sdk.ci.exchangeToken({
      project_id: "prj_abc",
      subject_token: "github-oidc-jwt",
    });

    assert.equal(authCalls, 0);
    assert.deepEqual(result, {
      access_token: "ci-session",
      token_type: "Bearer",
      expires_in: 123,
      scope: "deploy",
    });
    assert.equal(calls[0]!.url, "https://api.example.test/ci/v1/token-exchange");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: "github-oidc-jwt",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      project_id: "prj_abc",
    });
  });

  it("preserves gateway CI error bodies", async () => {
    const cases = [
      { code: "nonce_replay", status: 400, method: "create" },
      { code: "invalid_token", status: 401, method: "exchange" },
      { code: "event_not_allowed", status: 403, method: "exchange" },
      { code: "repository_id_mismatch", status: 403, method: "exchange" },
      { code: "forbidden_spec_field", status: 403, method: "create" },
      { code: "CI_ROUTE_SCOPE_DENIED", status: 403, method: "create" },
      { code: "forbidden_plan", status: 403, method: "create" },
    ] as const;

    for (const c of cases) {
      const body = { code: c.code, message: `gateway ${c.code}` };
      const { fetch } = mockFetch(() => jsonResponse(body, c.status));
      const sdk = makeSdk(makeCreds(), fetch);
      const promise = c.method === "exchange"
        ? sdk.ci.exchangeToken({ project_id: "prj_abc", subject_token: "jwt" })
        : sdk.ci.createBinding({
          project_id: "prj_abc",
          provider: CI_GITHUB_ACTIONS_PROVIDER,
          subject_match: CANONICAL.subject_match,
          allowed_actions: ["deploy"],
          allowed_events: ["push", "workflow_dispatch"],
          nonce: CANONICAL.nonce,
          signed_delegation: "signed",
        });
      await assert.rejects(
        promise,
        (err: unknown) => {
          assert.ok(err instanceof ApiError || err instanceof Unauthorized);
          assert.deepEqual((err as ApiError | Unauthorized).body, body);
          assert.equal((err as ApiError | Unauthorized).code, c.code);
          return true;
        },
      );
    }
  });
});

describe("isCiBindingRevoked", () => {
  // The gateway gives binding_revoked AND access_denied the same canonical
  // code: "FORBIDDEN" — only the OAuth-style `error` field discriminates them.
  const revokedBody = {
    error: CI_BINDING_REVOKED_ERROR,
    code: "FORBIDDEN",
    message:
      "the binding was revoked — the project may have been transferred; re-create it with `run402 ci link github`",
  };
  const deniedBody = {
    error: "access_denied",
    code: "FORBIDDEN",
    message: "no binding matches this token",
  };

  it("is true for a token-exchange binding_revoked 403, and stays an Unauthorized", async () => {
    const { fetch } = mockFetch(() => jsonResponse(revokedBody, 403));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.ci.exchangeToken({ project_id: "prj_abc", subject_token: "jwt" }),
      (err: unknown) => {
        assert.equal(isCiBindingRevoked(err), true);
        // No regression: the error is still an Unauthorized so existing
        // generic-403 handling keeps working.
        assert.equal(isUnauthorized(err), true);
        assert.ok(err instanceof Unauthorized);
        return true;
      },
    );
  });

  it("is false for access_denied (no binding ever matched) but still Unauthorized", async () => {
    const { fetch } = mockFetch(() => jsonResponse(deniedBody, 403));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.ci.exchangeToken({ project_id: "prj_abc", subject_token: "jwt" }),
      (err: unknown) => {
        assert.equal(isCiBindingRevoked(err), false);
        assert.equal(isUnauthorized(err), true);
        return true;
      },
    );
  });

  it("is false for non-Run402 / non-403 / unrelated errors", () => {
    assert.equal(isCiBindingRevoked(null), false);
    assert.equal(isCiBindingRevoked(undefined), false);
    assert.equal(isCiBindingRevoked(new Error("plain")), false);
    assert.equal(isCiBindingRevoked({ error: CI_BINDING_REVOKED_ERROR }), false);
    // A 400 carrying the same string must not match — the guard requires 403.
    assert.equal(
      isCiBindingRevoked(new ApiError("nope", 400, revokedBody, "exchanging CI OIDC token")),
      false,
    );
    // A 403 without the binding_revoked error string must not match.
    assert.equal(
      isCiBindingRevoked(new Unauthorized("denied", 403, deniedBody, "exchanging CI OIDC token")),
      false,
    );
  });
});

describe("CI canonical delegation builders", () => {
  it("matches the gateway Statement and Resource URI golden vectors", () => {
    assert.equal(buildCiDelegationStatement(CANONICAL), STATEMENT_GOLDEN);
    assert.equal(buildCiDelegationResourceUri(CANONICAL), RESOURCE_URI_GOLDEN);
  });

  it("adds scoped route consent text only when route scopes are delegated", () => {
    const statement = buildCiDelegationStatement({
      ...CANONICAL,
      route_scopes: ["/admin/*", "/admin"],
    });

    assert.match(
      statement,
      /deploy route declarations only within these public path scopes: \/admin,\/admin\/\*\./,
    );
    assert.match(statement, /^Route scopes: \/admin,\/admin\/\*$/m);
    assert.match(statement, /route changes outside the delegated route scopes/);
    assert.doesNotMatch(
      statement,
      /They cannot ship spec\.secrets, spec\.subdomains, spec\.routes/,
    );
    assert.equal(buildCiDelegationStatement(CANONICAL), STATEMENT_GOLDEN);
  });

  it("adds route_scopes to the Resource URI in gateway parameter order", () => {
    const uri = buildCiDelegationResourceUri({
      ...CANONICAL,
      route_scopes: ["/admin/*", "/admin"],
    });

    assert.match(
      uri,
      /allowed_events=push,workflow_dispatch&route_scopes=%2Fadmin,%2Fadmin%2F\*&expires_at=/,
    );
    assert.ok(uri.indexOf("allowed_events=") < uri.indexOf("route_scopes="));
    assert.ok(uri.indexOf("route_scopes=") < uri.indexOf("expires_at="));
    assert.equal(buildCiDelegationResourceUri(CANONICAL), RESOURCE_URI_GOLDEN);
  });

  it("uses Base Sepolia as the default delegation chain for current SDK/CLI tests", () => {
    assert.equal(DEFAULT_CI_DELEGATION_CHAIN_ID, "eip155:84532");
  });

  it("renders nullable values as never/none-soft-bound and omits nullable URI params", () => {
    const values = {
      ...CANONICAL,
      expires_at: null,
      github_repository_id: null,
    };
    const statement = buildCiDelegationStatement(values);
    assert.match(statement, /^Expires: never$/m);
    assert.match(statement, /^Repository ID: none-soft-bound$/m);
    const uri = buildCiDelegationResourceUri(values);
    assert.ok(!uri.includes("expires_at="));
    assert.ok(!uri.includes("github_repository_id="));
    assert.ok(uri.endsWith(`&nonce=${CANONICAL.nonce}`));
  });

  it("sorts and dedupes arrays before rendering", () => {
    const values = {
      ...CANONICAL,
      allowed_actions: ["deploy", "deploy"],
      allowed_events: ["workflow_dispatch", "push", "push"],
    };
    const normalized = normalizeCiDelegationValues(values);
    assert.deepEqual(normalized.allowed_actions, ["deploy"]);
    assert.deepEqual(normalized.allowed_events, ["push", "workflow_dispatch"]);
    assert.deepEqual(normalized.route_scopes, []);
    assert.match(
      buildCiDelegationStatement(values),
      /^Allowed events: push,workflow_dispatch$/m,
    );
    assert.ok(
      buildCiDelegationResourceUri(values).includes("allowed_events=push,workflow_dispatch"),
    );
  });

  it("encodes literal punctuation in subjects without treating it as a pattern", () => {
    const values = {
      ...CANONICAL,
      subject_match: "repo:tal/my.app+one:ref:refs/heads/feat[1]?",
    };
    assert.equal(validateCiSubjectMatch(values.subject_match), values.subject_match);
    assert.ok(
      buildCiDelegationResourceUri(values).includes(
        "subject_match=repo%3Atal%2Fmy.app%2Bone%3Aref%3Arefs%2Fheads%2Ffeat%5B1%5D%3F",
      ),
    );
  });
});

describe("CI validation helpers", () => {
  it("refuses locally only a missing or non-string subject_match", () => {
    assert.throws(() => validateCiSubjectMatch(""), LocalError);
    assert.throws(() => validateCiSubjectMatch(undefined as unknown as string), LocalError);
    // Value rules (wildcards, length, control characters) are the gateway's.
    for (const subject of ["*", "repo:*:bad", "repo:a*b*", `repo:${"x".repeat(260)}`]) {
      assert.equal(validateCiSubjectMatch(subject), subject);
    }
  });

  it("refuses locally only a missing or non-string nonce", () => {
    assert.throws(() => validateCiNonce(""), LocalError);
    assert.throws(() => validateCiNonce(42 as unknown as string), LocalError);
    // The lowercase-hex 16-64 format is the gateway's rule.
    for (const nonce of ["DEADBEEF00112233", "abc", "a".repeat(65)]) {
      assert.equal(validateCiNonce(nonce), nonce);
    }
  });

  it("passes allowed_actions through to the gateway, deduplicated and sorted", () => {
    assert.deepEqual(
      normalizeCiDelegationValues({ ...CANONICAL, allowed_actions: ["delete", "deploy", "deploy"] as never }).allowed_actions,
      ["delete", "deploy"],
    );
  });

  it("keeps the default allowed events constant stable", () => {
    assert.deepEqual([...V1_CI_ALLOWED_EVENTS_DEFAULT], ["push", "workflow_dispatch"]);
  });

  it("normalizes CI route scopes and leaves their value rules to the gateway", () => {
    assert.equal(validateCiRouteScope("/admin/*"), "/admin/*");
    assert.deepEqual(
      normalizeCiRouteScopes(["/admin/*", "/admin"]),
      ["/admin", "/admin/*"],
    );
    assert.deepEqual(normalizeCiRouteScopes(["api/*", "/*"]), ["/*", "api/*"]);
    assert.throws(() => normalizeCiRouteScopes(["" ]), LocalError);
    assert.throws(() => normalizeCiRouteScopes("/api" as unknown as string[]), LocalError);
  });

  it("sends an out-of-domain delegation and surfaces the gateway's 400", async () => {
    const gatewayBody = {
      code: "VALIDATION_FAILED",
      message: "subject_match may contain at most one '*' wildcard",
      next_actions: [{ type: "edit_request", why: "Change the request as the message describes." }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(gatewayBody, 400));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.ci.createBinding({
        project_id: "prj_abc",
        provider: "gitlab" as never,
        subject_match: "repo:a*b*",
        allowed_actions: ["deploy", "delete"] as never,
        allowed_events: [],
        route_scopes: ["api?x=1"],
        nonce: "NOT-HEX",
        signed_delegation: "signed",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.deepEqual(err.body, gatewayBody);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    const sent = JSON.parse(String(calls[0]!.body)) as Record<string, unknown>;
    assert.equal(sent.provider, "gitlab");
    assert.equal(sent.subject_match, "repo:a*b*");
    assert.deepEqual(sent.allowed_actions, ["delete", "deploy"]);
    assert.deepEqual(sent.allowed_events, []);
    assert.deepEqual(sent.route_scopes, ["api?x=1"]);
    assert.equal(sent.nonce, "NOT-HEX");
  });
});

describe("assertCiDeployableSpec", () => {
  it("accepts project_id, database, functions, site, and current base", () => {
    assert.doesNotThrow(() =>
      assertCiDeployableSpec({
        project_id: "prj_abc",
        base: { release: "current" },
        database: { migrations: [] },
        functions: { patch: { delete: ["old"] } },
        site: { patch: { delete: ["old.html"] } },
        routes: { replace: [] },
      }),
    );
    assert.doesNotThrow(() =>
      assertCiDeployableSpec({
        spec: { project_id: "prj_abc", site: { patch: { delete: ["old.html"] } } },
        manifest_ref: null,
      }),
    );
  });

  it("accepts routes in CI preflight because the gateway enforces route scopes", () => {
    assert.doesNotThrow(() => assertCiDeployableSpec({ project_id: "prj_abc", routes: null }));
    assert.doesNotThrow(() =>
      assertCiDeployableSpec({
        project_id: "prj_abc",
        routes: { replace: [{ pattern: "/admin", target: { type: "function", name: "admin" } }] },
      }),
    );
  });

  it("accepts assets in CI preflight because the gateway enforces asset_key_scopes", () => {
    // The gateway's V1_CI_DEPLOY_SPEC_ALLOWLIST permits the assets slice
    // (gated per-entry by the binding's asset_key_scopes). SDK
    // pre-validation that omits `assets` from its allowed-keys set breaks
    // every CI consumer of `client.assets.put` (including @run402/astro).
    assert.doesNotThrow(() => assertCiDeployableSpec({ project_id: "prj_abc", assets: null }));
    assert.doesNotThrow(() =>
      assertCiDeployableSpec({
        project_id: "prj_abc",
        assets: { put: [{ key: "astro/hero.jpg", content_sha256: "a".repeat(64) }] },
      }),
    );
  });

  it("rejects forbidden fields by property presence, including empty containers", () => {
    for (const field of ["secrets", "subdomains", "checks"]) {
      assert.throws(
        () => assertCiDeployableSpec({ project_id: "prj_abc", [field]: field === "checks" ? [] : {} }),
        (err: unknown) =>
          err instanceof Run402DeployError &&
          err.code === "forbidden_spec_field" &&
          err.resource === field,
      );
    }
  });

  it("rejects unknown future fields, non-current base, and non-null manifest_ref", () => {
    assert.throws(
      () => assertCiDeployableSpec({ project_id: "prj_abc", lifecycle: {} }),
      (err: unknown) => err instanceof Run402DeployError && err.resource === "lifecycle",
    );
    assert.throws(
      () => assertCiDeployableSpec({ project_id: "prj_abc", base: { release: "empty" } }),
      (err: unknown) => err instanceof Run402DeployError && err.resource === "base",
    );
    assert.throws(
      () =>
        assertCiDeployableSpec({
          spec: { project_id: "prj_abc" },
          manifest_ref: { sha256: "a".repeat(64), size: 1 },
        }),
      (err: unknown) => err instanceof Run402DeployError && err.resource === "manifest_ref",
    );
  });
});
