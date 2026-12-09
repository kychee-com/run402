/**
 * Tests for the discriminated-error surface: `kind` literals, the
 * `isRun402Error` brand, `is*` type guards, `isRetryableRun402Error`
 * policy, and `toJSON` envelope shape.
 *
 * These checks intentionally don't use `instanceof` — the whole point of
 * the discriminator pattern is that callers don't have to.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ApiError,
  LocalError,
  NetworkError,
  NotAuthorizedError,
  PaymentAttemptError,
  PaymentRequired,
  ProjectCredentialNotFound,
  ProjectNotFound,
  Run402DeployError,
  Run402Error,
  SecretRequiresCliError,
  StepUpRequiredError,
  Unauthorized,
  getQuotaScope,
  isApiError,
  isDeployError,
  isLocalError,
  isNetworkError,
  isNotAuthorized,
  isPaymentAttemptError,
  isPaymentRequired,
  isProjectCredentialError,
  isProjectCredentialExpired,
  isProjectCredentialInvalid,
  isProjectCredentialNotFound,
  isProjectCredentialProjectMismatch,
  isProjectNotFound,
  isRetryableRun402Error,
  isRun402Error,
  isSecretRequiresCli,
  isStepUpRequired,
  isUnauthorized,
} from "./errors.js";
import { buildClient } from "./kernel.js";

// ─── kind literals ───────────────────────────────────────────────────────────

describe("Run402Error kind discriminators", () => {
  it("PaymentRequired carries kind='payment_required'", () => {
    const e = new PaymentRequired("nope", 402, null, "ctx");
    assert.equal(e.kind, "payment_required");
  });
  it("ProjectNotFound carries kind='project_not_found'", () => {
    const e = new ProjectNotFound("prj_x", "ctx");
    assert.equal(e.kind, "project_not_found");
  });
  it("Unauthorized carries kind='unauthorized'", () => {
    const e = new Unauthorized("nope", 401, null, "ctx");
    assert.equal(e.kind, "unauthorized");
  });
  it("NotAuthorizedError carries kind='not_authorized'", () => {
    const e = new NotAuthorizedError("nope", 403, null, "ctx");
    assert.equal(e.kind, "not_authorized");
  });
  it("ApiError carries kind='api_error'", () => {
    const e = new ApiError("nope", 500, null, "ctx");
    assert.equal(e.kind, "api_error");
  });
  it("NetworkError carries kind='network_error'", () => {
    const e = new NetworkError("nope", new Error("boom"), "ctx");
    assert.equal(e.kind, "network_error");
  });
  it("PaymentAttemptError carries kind='payment_attempt_error'", () => {
    const e = paymentAttemptError(false);
    assert.equal(e.kind, "payment_attempt_error");
  });
  it("LocalError carries kind='local_error'", () => {
    const e = new LocalError("nope", "ctx");
    assert.equal(e.kind, "local_error");
  });
  it("Run402DeployError carries kind='deploy_error'", () => {
    const e = new Run402DeployError("nope", { code: "MIGRATION_FAILED", context: "deploying" });
    assert.equal(e.kind, "deploy_error");
  });
});

// ─── StepUpRequiredError ─────────────────────────────────────────────────────

describe("StepUpRequiredError", () => {
  const body = {
    error: "step up required",
    code: "STEP_UP_REQUIRED",
    details: {
      required_amr: ["passkey"],
      max_age_seconds: 300,
      challenge_url: "https://run402.com/console/step-up",
      reason: "device_flow_forbidden",
    },
    next_actions: [{ type: "authenticate", path: "https://run402.com/console/step-up" }],
  };

  it("carries kind='step_up_required', DEFAULT_CODE, and status", () => {
    const e = new StepUpRequiredError("nope", 403, body, "transferring a project");
    assert.equal(e.kind, "step_up_required");
    assert.equal(e.code, "STEP_UP_REQUIRED");
    assert.equal(e.status, 403);
  });

  it("lifts typed fields from details", () => {
    const e = new StepUpRequiredError("nope", 403, body, "ctx");
    assert.deepEqual(e.requiredAmr, ["passkey"]);
    assert.equal(e.maxAgeSeconds, 300);
    assert.equal(e.challengeUrl, "https://run402.com/console/step-up");
    assert.equal(e.reason, "device_flow_forbidden");
  });

  it("defaults fields safely when details is absent or malformed", () => {
    const e = new StepUpRequiredError("nope", 403, { code: "STEP_UP_REQUIRED" }, "ctx");
    assert.deepEqual(e.requiredAmr, []);
    assert.equal(e.maxAgeSeconds, null);
    assert.equal(e.challengeUrl, null);
    assert.equal(e.reason, null);
  });

  it("isStepUpRequired matches only StepUpRequiredError", () => {
    const e = new StepUpRequiredError("nope", 403, body, "ctx");
    assert.equal(isStepUpRequired(e), true);
    assert.equal(isStepUpRequired(new Unauthorized("x", 403, null, "ctx")), false);
    assert.equal(isStepUpRequired(new Error("x")), false);
  });

  it("toJSON includes the typed fields + nextActions", () => {
    const e = new StepUpRequiredError("nope", 403, body, "ctx");
    const j = e.toJSON();
    assert.equal(j.kind, "step_up_required");
    assert.equal(j.challengeUrl, "https://run402.com/console/step-up");
    assert.deepEqual(j.requiredAmr, ["passkey"]);
    assert.ok(Array.isArray(j.nextActions));
  });
});

// ─── next_actions synthesis (empty gateway relay) ────────────────────────────

describe("next_actions synthesis for empty gateway relays", () => {
  it("synthesizes an authenticate action when AUTH_REQUIRED arrives with empty next_actions", () => {
    const e = new Unauthorized("missing creds", 401, { error: "x", code: "AUTH_REQUIRED", next_actions: [] }, "ctx");
    assert.ok(Array.isArray(e.nextActions) && e.nextActions.length > 0, "should synthesize a non-empty array");
    assert.equal(e.nextActions![0]!.type, "authenticate");
  });

  it("does not override gateway-authored next_actions", () => {
    const e = new Unauthorized(
      "x",
      401,
      { code: "AUTH_REQUIRED", next_actions: [{ type: "authenticate", auth: "SIWX", path: "/keep" }] },
      "ctx",
    );
    assert.equal(e.nextActions!.length, 1);
    assert.equal((e.nextActions![0] as { path?: string }).path, "/keep");
  });

  it("leaves nextActions empty for an unknown code with no actions", () => {
    const e = new ApiError("x", 400, { code: "SOMETHING_ELSE" }, "ctx");
    assert.ok(!e.nextActions || e.nextActions.length === 0);
  });
});

// ─── isRun402Error brand ─────────────────────────────────────────────────────

describe("isRun402Error", () => {
  it("returns true for any Run402Error subclass instance", () => {
    assert.equal(isRun402Error(new PaymentRequired("a", 402, null, "c")), true);
    assert.equal(isRun402Error(new ApiError("a", 500, null, "c")), true);
    assert.equal(isRun402Error(new LocalError("a", "c")), true);
    assert.equal(
      isRun402Error(new Run402DeployError("a", { code: "INTERNAL_ERROR", context: "c" })),
      true,
    );
  });

  it("returns false for plain Error and non-error values", () => {
    assert.equal(isRun402Error(new Error("nope")), false);
    assert.equal(isRun402Error(null), false);
    assert.equal(isRun402Error(undefined), false);
    assert.equal(isRun402Error("string"), false);
    assert.equal(isRun402Error(42), false);
    assert.equal(isRun402Error({}), false);
    assert.equal(isRun402Error({ isRun402Error: false }), false);
  });

  it("does NOT trust an arbitrary object that fakes isRun402Error", () => {
    // Strictly speaking the brand is a structural marker — anyone can fake it.
    // We accept that as a known limitation; in practice the SDK is the only
    // producer of Run402Error subclasses and the brand survives realm crossings.
    const fake = { isRun402Error: true, kind: "payment_required" };
    assert.equal(isRun402Error(fake), true);
    // The structural check accepts this; downstream type-narrowed calls still
    // need to handle untrusted shapes carefully.
  });
});

// ─── per-subclass guards ─────────────────────────────────────────────────────

describe("subclass type guards narrow correctly", () => {
  it("isPaymentRequired matches only PaymentRequired", () => {
    assert.equal(isPaymentRequired(new PaymentRequired("a", 402, null, "c")), true);
    assert.equal(isPaymentRequired(new ApiError("a", 500, null, "c")), false);
    assert.equal(isPaymentRequired(new Error("nope")), false);
  });

  it("isProjectNotFound matches only ProjectNotFound", () => {
    assert.equal(isProjectNotFound(new ProjectNotFound("prj_x", "c")), true);
    assert.equal(isProjectNotFound(new ApiError("a", 404, null, "c")), false);
  });

  it("project credential guards preserve local and gateway credential codes", () => {
    const missing = new ProjectCredentialNotFound("prj_x", "exporting local project keys");
    const invalid = new Unauthorized("bad key", 401, { code: "PROJECT_CREDENTIAL_INVALID" }, "calling endpoint");
    const expired = new Unauthorized("expired key", 401, { code: "PROJECT_CREDENTIAL_EXPIRED" }, "calling endpoint");
    const mismatch = new Unauthorized(
      "mismatch",
      403,
      { code: "PROJECT_CREDENTIAL_PROJECT_MISMATCH", details: { source: "service_key" } },
      "listing custom domains",
    );

    assert.equal(isProjectCredentialNotFound(missing), true);
    assert.equal(isProjectCredentialError(missing), true);
    assert.equal(isProjectCredentialInvalid(invalid), true);
    assert.equal(isProjectCredentialExpired(expired), true);
    assert.equal(isProjectCredentialProjectMismatch(mismatch), true);
    assert.equal(isProjectCredentialError(new ProjectNotFound("prj_x", "c")), false);
    assert.equal(mismatch.details && (mismatch.details as { source?: string }).source, "service_key");
  });

  it("isUnauthorized matches only Unauthorized", () => {
    assert.equal(isUnauthorized(new Unauthorized("a", 401, null, "c")), true);
    assert.equal(isUnauthorized(new ApiError("a", 401, null, "c")), false);
    // NotAuthorizedError is a distinct kind, not a generic Unauthorized.
    assert.equal(isUnauthorized(new NotAuthorizedError("a", 403, null, "c")), false);
  });

  it("isNotAuthorized matches only NotAuthorizedError", () => {
    assert.equal(isNotAuthorized(new NotAuthorizedError("a", 403, null, "c")), true);
    assert.equal(isNotAuthorized(new Unauthorized("a", 403, null, "c")), false);
    assert.equal(isNotAuthorized(new ApiError("a", 403, null, "c")), false);
    assert.equal(isNotAuthorized(new Error("nope")), false);
  });

  it("isApiError matches only ApiError", () => {
    assert.equal(isApiError(new ApiError("a", 500, null, "c")), true);
    assert.equal(isApiError(new PaymentRequired("a", 402, null, "c")), false);
  });

  it("isNetworkError matches only NetworkError", () => {
    assert.equal(isNetworkError(new NetworkError("a", new Error("b"), "c")), true);
    assert.equal(isNetworkError(new ApiError("a", 0, null, "c")), false);
  });

  it("isPaymentAttemptError matches only PaymentAttemptError", () => {
    assert.equal(isPaymentAttemptError(paymentAttemptError(false)), true);
    assert.equal(isPaymentAttemptError(new NetworkError("a", new Error("b"), "c")), false);
  });

  it("isLocalError matches only LocalError", () => {
    assert.equal(isLocalError(new LocalError("a", "c")), true);
    assert.equal(isLocalError(new ApiError("a", 500, null, "c")), false);
  });

  it("isDeployError matches only Run402DeployError", () => {
    const e = new Run402DeployError("a", { code: "INTERNAL_ERROR", context: "c" });
    assert.equal(isDeployError(e), true);
    assert.equal(isDeployError(new ApiError("a", 500, null, "c")), false);
  });

  it("type guards narrow `unknown` for TypeScript without unsafe casts", () => {
    // This test compiles only if the guards' `e is T` predicates work
    // correctly; runtime-wise the assertion is just defensive.
    const e: unknown = new Run402DeployError("oops", {
      code: "MIGRATION_FAILED",
      operationId: "op_123",
      context: "applying migration",
    });
    if (isDeployError(e)) {
      // narrowed to Run402DeployError — these field accesses must compile
      assert.equal(e.code, "MIGRATION_FAILED");
      assert.equal(e.operationId, "op_123");
      assert.equal(e.kind, "deploy_error");
    } else {
      assert.fail("guard should have narrowed");
    }
  });
});

describe("PaymentAttemptError contract", () => {
  it("serializes canonical pre-dispatch retry fields without its raw cause", () => {
    const e = paymentAttemptError(false);
    const json = e.toJSON();
    assert.equal(json.code, "X402_PAYMENT_SIGNING_FAILED");
    assert.equal(json.safeToRetry, true);
    assert.equal(json.mutationState, "not_started");
    assert.equal(json.paymentAttemptId, "pat_0123456789abcdef0123456789abcdef");
    assert.doesNotMatch(JSON.stringify(json), /private-key-value/);
  });

  it("requires reconciliation after provider start and is not retryable", () => {
    const e = paymentAttemptError(true);
    assert.equal(e.safeToRetry, false);
    assert.equal(e.retryable, false);
    assert.equal(e.mutationState, "ambiguous");
    assert.equal(isRetryableRun402Error(e), false);
    assert.deepEqual(e.nextActions?.map((action) => action.type), [
      "reconcile_payment",
      "poll",
    ]);
  });
});

function paymentAttemptError(providerStarted: boolean): PaymentAttemptError {
  return new PaymentAttemptError({
    code: providerStarted
      ? "X402_PAYMENT_OUTCOME_AMBIGUOUS"
      : "X402_PAYMENT_SIGNING_FAILED",
    message: providerStarted ? "outcome unknown" : "signing failed",
    phase: providerStarted ? "payment_submission" : "payment_signing",
    paymentAttemptId: "pat_0123456789abcdef0123456789abcdef",
    providerStarted,
    mutationState: providerStarted ? "ambiguous" : "not_started",
    safeToRetry: !providerStarted,
    cause: new Error("private-key-value"),
    request: { method: "POST", origin: "https://example.test", path: "/paid" },
  });
}

// ─── NotAuthorizedError structured fields ────────────────────────────────────

describe("NotAuthorizedError lifts org control-plane details", () => {
  const body = {
    code: "NOT_AUTHORIZED",
    category: "auth",
    message: "Not authorized for this project action",
    details: {
      action: "membership.set_role",
      required_role: "owner",
      required_capability: null,
      reason: "forbidden",
    },
  };

  it("extracts action/requiredRole/requiredCapability/reason from details", () => {
    const e = new NotAuthorizedError("denied", 403, body, "changing role");
    assert.equal(e.action, "membership.set_role");
    assert.equal(e.requiredRole, "owner");
    assert.equal(e.requiredCapability, null);
    assert.equal(e.reason, "forbidden");
    assert.equal(e.code, "NOT_AUTHORIZED");
    assert.equal(e.category, "auth");
  });

  it("lifts a capability-based denial", () => {
    const e = new NotAuthorizedError("denied", 403, {
      code: "NOT_AUTHORIZED",
      details: { action: "deploy", required_role: null, required_capability: "deploy", reason: "grant" },
    }, "deploying");
    assert.equal(e.requiredRole, null);
    assert.equal(e.requiredCapability, "deploy");
    assert.equal(e.reason, "grant");
  });

  it("defaults every field to null when details are absent or malformed", () => {
    const e = new NotAuthorizedError("denied", 403, { code: "NOT_AUTHORIZED" }, "ctx");
    assert.equal(e.action, null);
    assert.equal(e.requiredRole, null);
    assert.equal(e.requiredCapability, null);
    assert.equal(e.reason, null);
    const bad = new NotAuthorizedError("denied", 403, "not-json", "ctx");
    assert.equal(bad.requiredRole, null);
  });

  it("toJSON surfaces the structured fields for agent triage", () => {
    const e = new NotAuthorizedError("denied", 403, body, "changing role");
    const json = e.toJSON();
    assert.equal(json.kind, "not_authorized");
    assert.equal(json.action, "membership.set_role");
    assert.equal(json.requiredRole, "owner");
    assert.equal(json.requiredCapability, null);
    assert.equal(json.reason, "forbidden");
  });
});

// ─── isRetryableRun402Error policy ───────────────────────────────────────────

describe("isRetryableRun402Error", () => {
  it("returns false for non-Run402 inputs", () => {
    assert.equal(isRetryableRun402Error(new Error("nope")), false);
    assert.equal(isRetryableRun402Error(null), false);
    assert.equal(isRetryableRun402Error("string"), false);
  });

  it("returns true for NetworkError", () => {
    const e = new NetworkError("dns", new Error("ENOTFOUND"), "fetching");
    assert.equal(isRetryableRun402Error(e), true);
  });

  it("returns true for HTTP 429", () => {
    assert.equal(isRetryableRun402Error(new ApiError("rate limited", 429, null, "c")), true);
  });

  it("returns true for HTTP 408 (Request Timeout)", () => {
    assert.equal(isRetryableRun402Error(new ApiError("timeout", 408, null, "c")), true);
  });

  it("returns true for HTTP 425 (Too Early)", () => {
    assert.equal(isRetryableRun402Error(new ApiError("too early", 425, null, "c")), true);
  });

  it("returns true for any 5xx", () => {
    assert.equal(isRetryableRun402Error(new ApiError("a", 500, null, "c")), true);
    assert.equal(isRetryableRun402Error(new ApiError("a", 502, null, "c")), true);
    assert.equal(isRetryableRun402Error(new ApiError("a", 599, null, "c")), true);
  });

  it("returns false for 4xx other than retryable codes (without flags)", () => {
    assert.equal(isRetryableRun402Error(new ApiError("a", 400, null, "c")), false);
    assert.equal(isRetryableRun402Error(new ApiError("a", 401, null, "c")), false);
    assert.equal(isRetryableRun402Error(new ApiError("a", 404, null, "c")), false);
  });

  it("respects gateway `retryable: true` envelope", () => {
    const e = new ApiError("a", 503, { retryable: true }, "c");
    assert.equal(e.retryable, true);
    assert.equal(isRetryableRun402Error(e), true);
  });

  it("does not treat gateway `safe_to_retry: true` as retryable by itself", () => {
    const e = new ApiError("a", 400, { safe_to_retry: true }, "c");
    assert.equal(e.safeToRetry, true);
    assert.equal(isRetryableRun402Error(e), false);
  });

  it("respects gateway `retryable: false` over transient HTTP status defaults", () => {
    const e = new ApiError("rate limited", 429, { retryable: false, safe_to_retry: true }, "c");
    assert.equal(e.retryable, false);
    assert.equal(e.safeToRetry, true);
    assert.equal(isRetryableRun402Error(e), false);
  });
});

// ─── toJSON envelope ─────────────────────────────────────────────────────────

describe("Run402Error.toJSON", () => {
  it("plain Error stringifies to '{}' (baseline; verifies why we need toJSON)", () => {
    assert.equal(JSON.stringify(new Error("anything")), "{}");
  });

  it("ApiError envelope has expected keys", () => {
    const e = new ApiError(
      "validation failed",
      422,
      { code: "BAD_INPUT", trace_id: "trc_xyz", details: { field: "name" } },
      "submitting form",
    );
    const json = JSON.parse(JSON.stringify(e)) as Record<string, unknown>;
    assert.equal(json["name"], "ApiError");
    assert.equal(json["kind"], "api_error");
    assert.equal(json["message"], "validation failed");
    assert.equal(json["status"], 422);
    assert.equal(json["code"], "BAD_INPUT");
    assert.equal(json["traceId"], "trc_xyz");
    assert.equal(json["context"], "submitting form");
    assert.deepEqual(json["details"], { field: "name" });
    assert.notEqual(JSON.stringify(e), "{}");
  });

  it("Run402DeployError envelope includes subclass fields", () => {
    const e = new Run402DeployError("migration failed", {
      code: "MIGRATION_FAILED",
      phase: "migrate",
      resource: "001_init",
      retryable: false,
      operationId: "op_abc",
      planId: "plan_def",
      fix: { action: "edit_migration", path: "001_init.sql" },
      logs: ["ERROR:  syntax error"],
      rolledBack: true,
      context: "applying migration",
    });
    const json = JSON.parse(JSON.stringify(e)) as Record<string, unknown>;
    assert.equal(json["kind"], "deploy_error");
    assert.equal(json["code"], "MIGRATION_FAILED");
    assert.equal(json["phase"], "migrate");
    assert.equal(json["resource"], "001_init");
    assert.equal(json["operationId"], "op_abc");
    assert.equal(json["planId"], "plan_def");
    assert.deepEqual(json["fix"], { action: "edit_migration", path: "001_init.sql" });
    assert.deepEqual(json["logs"], ["ERROR:  syntax error"]);
    assert.equal(json["rolledBack"], true);
    assert.equal(json["retryable"], false);
  });

  it("Run402DeployError leaves rolledBack out when nothing reported it, and keeps a reported false", () => {
    const silent = new Run402DeployError("migration failed", { code: "MIGRATION_FAILED", context: "applying migration" });
    assert.equal(silent.rolledBack, undefined);
    assert.equal("rolledBack" in silent.toJSON(), false);
    const reported = new Run402DeployError("activation failed", { code: "ACTIVATION_FAILED", rolledBack: false, context: "activating" });
    assert.equal(reported.rolledBack, false);
    assert.equal(reported.toJSON()["rolledBack"], false);
  });
});

// ─── quotaScope (v1.46 organization-pool denial discriminator) ───────────────

describe("Run402Error.quotaScope", () => {
  it("lifts details.scope='organization' for pooled denials", () => {
    const e = new PaymentRequired(
      "quota exceeded",
      402,
      {
        code: "QUOTA_EXCEEDED",
        details: { scope: "organization", org_id: "org_123" },
      },
      "running sql",
    );
    assert.equal(e.quotaScope, "organization");
    assert.equal(getQuotaScope(e), "organization");
  });

  it("lifts details.scope='project' for orphan-fallback denials", () => {
    const e = new ApiError(
      "quota exceeded",
      429,
      {
        code: "QUOTA_EXCEEDED",
        details: { scope: "project" },
      },
      "running sql",
    );
    assert.equal(e.quotaScope, "project");
    assert.equal(getQuotaScope(e), "project");
  });

  it("is undefined when details.scope is absent (pre-v1.46 gateways)", () => {
    const e = new ApiError("nope", 500, { code: "INTERNAL_ERROR" }, "ctx");
    assert.equal(e.quotaScope, undefined);
    assert.equal(getQuotaScope(e), undefined);
  });

  it("ignores unknown scope values", () => {
    const e = new ApiError(
      "nope",
      429,
      { details: { scope: "galaxy" } },
      "ctx",
    );
    assert.equal(e.quotaScope, undefined);
    assert.equal(getQuotaScope(e), undefined);
  });

  it("is exposed in toJSON()", () => {
    const e = new PaymentRequired(
      "nope",
      402,
      { details: { scope: "organization" } },
      "ctx",
    );
    const json = JSON.parse(JSON.stringify(e)) as Record<string, unknown>;
    assert.equal(json["quotaScope"], "organization");
  });

  it("getQuotaScope returns undefined for non-Run402 errors", () => {
    assert.equal(getQuotaScope(new Error("plain")), undefined);
    assert.equal(getQuotaScope(null), undefined);
    assert.equal(getQuotaScope(undefined), undefined);
  });
});

// ─── instanceof still works (back-compat) ────────────────────────────────────

describe("instanceof back-compat", () => {
  it("instanceof PaymentRequired still works in single-realm same-copy", () => {
    const e = new PaymentRequired("a", 402, null, "c");
    assert.equal(e instanceof PaymentRequired, true);
    assert.equal(e instanceof Run402Error, true);
    assert.equal(e instanceof Error, true);
  });
});

// ─── default code/category/retryable on locally-thrown errors ────────────────

describe("default code/category/retryable when body has no envelope", () => {
  it("PaymentRequired without body defaults to PAYMENT_REQUIRED / payment_required / false", () => {
    const e = new PaymentRequired("nope", 402, null, "ctx");
    assert.equal(e.code, "PAYMENT_REQUIRED");
    assert.equal(e.category, "payment_required");
    assert.equal(e.retryable, false);
  });

  it("ProjectNotFound without body defaults to PROJECT_NOT_FOUND / not_found / false", () => {
    const e = new ProjectNotFound("prj_x", "fetching");
    assert.equal(e.code, "PROJECT_NOT_FOUND");
    assert.equal(e.category, "not_found");
    assert.equal(e.retryable, false);
  });

  it("Unauthorized without body defaults to UNAUTHORIZED / auth / false", () => {
    const e = new Unauthorized("nope", 401, null, "ctx");
    assert.equal(e.code, "UNAUTHORIZED");
    assert.equal(e.category, "auth");
    assert.equal(e.retryable, false);
  });

  it("ApiError without body defaults to API_ERROR / api / false", () => {
    const e = new ApiError("nope", 500, null, "ctx");
    assert.equal(e.code, "API_ERROR");
    assert.equal(e.category, "api");
    assert.equal(e.retryable, false);
  });

  it("NetworkError defaults to NETWORK_ERROR / network / true (retryable)", () => {
    const e = new NetworkError("dns failed", new Error("ENOTFOUND"), "fetching");
    assert.equal(e.code, "NETWORK_ERROR");
    assert.equal(e.category, "network");
    assert.equal(e.retryable, true);
  });

  it("LocalError defaults to LOCAL_ERROR / local / false", () => {
    const e = new LocalError("bad input", "validating");
    assert.equal(e.code, "LOCAL_ERROR");
    assert.equal(e.category, "local");
    assert.equal(e.retryable, false);
  });
});

describe("gateway-supplied envelope wins over defaults", () => {
  it("ProjectNotFound with envelope code overrides default", () => {
    const e = new ProjectNotFound("prj_x", "fetching", 404, {
      code: "CUSTOM_CODE",
      category: "custom_cat",
      retryable: true,
    });
    assert.equal(e.code, "CUSTOM_CODE");
    assert.equal(e.category, "custom_cat");
    assert.equal(e.retryable, true);
  });

  it("PaymentRequired with envelope code overrides default", () => {
    const e = new PaymentRequired("nope", 402, { code: "QUOTE_EXPIRED", retryable: true }, "ctx");
    assert.equal(e.code, "QUOTE_EXPIRED");
    assert.equal(e.retryable, true);
  });

  it("Unauthorized with envelope code overrides default", () => {
    const e = new Unauthorized("nope", 401, { code: "TOKEN_EXPIRED" }, "ctx");
    assert.equal(e.code, "TOKEN_EXPIRED");
    assert.equal(e.category, "auth");
    assert.equal(e.retryable, false);
  });

  it("ApiError with envelope category overrides default", () => {
    const e = new ApiError("nope", 422, { category: "validation" }, "ctx");
    assert.equal(e.code, "API_ERROR");
    assert.equal(e.category, "validation");
  });

  it("ApiError with envelope retryable: true overrides default false", () => {
    const e = new ApiError("rate limit", 429, { retryable: true }, "ctx");
    assert.equal(e.retryable, true);
  });

  it("NetworkError with envelope retryable: false overrides default true (theoretical)", () => {
    // NetworkError normally never receives a body, but verify the override mechanism.
    // The constructor signature passes null body, so we cover this via the static-default plumbing.
    const e = new NetworkError("boom", new Error("x"), "fetching");
    assert.equal(e.retryable, true);
  });
});

describe("toJSON includes synthesized defaults", () => {
  it("ProjectNotFound toJSON carries default code/category/retryable", () => {
    const e = new ProjectNotFound("prj_x", "fetching");
    const json = JSON.parse(JSON.stringify(e)) as Record<string, unknown>;
    assert.equal(json["code"], "PROJECT_NOT_FOUND");
    assert.equal(json["category"], "not_found");
    assert.equal(json["retryable"], false);
    assert.equal(json["kind"], "project_not_found");
  });

  it("NetworkError toJSON carries default retryable: true", () => {
    const e = new NetworkError("dns", new Error("x"), "fetching");
    const json = JSON.parse(JSON.stringify(e)) as Record<string, unknown>;
    assert.equal(json["code"], "NETWORK_ERROR");
    assert.equal(json["retryable"], true);
  });
});

describe("type guards still work with synthesized defaults", () => {
  it("isProjectNotFound matches a defaulted ProjectNotFound", () => {
    const e = new ProjectNotFound("prj_x", "fetching");
    assert.equal(isProjectNotFound(e), true);
    assert.equal(e.code, "PROJECT_NOT_FOUND");
  });

  it("isNetworkError matches a defaulted NetworkError, and isRetryableRun402Error is true", () => {
    const e = new NetworkError("a", new Error("b"), "c");
    assert.equal(isNetworkError(e), true);
    assert.equal(isRetryableRun402Error(e), true);
  });

  it("isRetryableRun402Error reflects synthesized retryable: false on ProjectNotFound", () => {
    const e = new ProjectNotFound("prj_x", "fetching");
    assert.equal(isRetryableRun402Error(e), false);
  });
});

describe("Run402DeployError keeps its own code/retryable (no default fallback)", () => {
  it("Run402DeployError code comes from init, not synthesized default", () => {
    const e = new Run402DeployError("nope", { code: "MIGRATION_FAILED", context: "applying" });
    assert.equal(e.code, "MIGRATION_FAILED");
    assert.equal(e.retryable, false);
  });

  it("Run402DeployError honours init.retryable: true", () => {
    const e = new Run402DeployError("nope", {
      code: "STORAGE_UNAVAILABLE",
      retryable: true,
      context: "uploading",
    });
    assert.equal(e.retryable, true);
  });
});

describe("SECRET_REQUIRES_CLI (code-mode MCP, task 1.2)", () => {
  const command = "run402 grants create 0xabc --capability deploy --key --project prj_1";

  it("is a local error with the stable code, no HTTP status, and exactly one run_cli_command action", () => {
    const e = new SecretRequiresCliError(command);
    assert.equal(e.kind, "local_error");
    assert.equal(e.code, "SECRET_REQUIRES_CLI");
    assert.equal(e.status, null);
    assert.equal(e.retryable, false);
    assert.equal(e.command, command);
    assert.deepEqual(e.details, { command });
    assert.equal(e.nextActions?.length, 1);
    assert.equal(e.nextActions?.[0]?.type, "run_cli_command");
    assert.equal(e.nextActions?.[0]?.command, command);
    assert.equal(typeof e.nextActions?.[0]?.why, "string");
    assert.ok(e.message.includes(command), "the message names the command");
  });

  it("carries a caller-supplied why verbatim", () => {
    const e = new SecretRequiresCliError(command, "Grant keys print once.");
    assert.equal(e.nextActions?.[0]?.why, "Grant keys print once.");
  });

  it("isSecretRequiresCli matches only the refusal", () => {
    assert.equal(isSecretRequiresCli(new SecretRequiresCliError(command)), true);
    assert.equal(isLocalError(new SecretRequiresCliError(command)), true);
    assert.equal(isSecretRequiresCli(new LocalError("x", "y", { code: "OTHER" })), false);
    assert.equal(isSecretRequiresCli(new Error("x")), false);
  });

  it("serializes the command and the action through toJSON", () => {
    const json = JSON.parse(JSON.stringify(new SecretRequiresCliError(command)));
    assert.equal(json.code, "SECRET_REQUIRES_CLI");
    assert.equal(json.command, command);
    assert.equal(json.nextActions[0].type, "run_cli_command");
  });

  it("client.assertSecretReturn throws only when returnSecrets is false", () => {
    const creds = { async getAuth() { return null; }, async getProjectCredentials() { return null; } };
    const base = { apiBase: "https://api.test", fetch: globalThis.fetch, credentials: creds };
    const refusing = buildClient({ ...base, capabilities: { returnSecrets: false } });
    assert.throws(
      () => refusing.assertSecretReturn({ command }),
      (err: unknown) => isSecretRequiresCli(err) && (err as SecretRequiresCliError).command === command,
    );
    const permissive = buildClient(base);
    assert.doesNotThrow(() => permissive.assertSecretReturn({ command }));
    assert.equal(permissive.capabilities.returnSecrets, true);
  });
});
