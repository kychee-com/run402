/**
 * Unit tests for the `auth` namespace. Each test mocks `fetch` via a custom
 * implementation passed to `new Run402()`. Verifies URL, method, headers,
 * body composition, and entry-guard behavior on undefined/null/non-object
 * args (the realistic shape when a CLI flag parser passes through `any`).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Run402 } from "../index.js";
import { ApiError, LocalError, ProjectCredentialNotFound, Run402Error } from "../errors.js";
import type { CredentialsProvider } from "../credentials.js";
import type {
  CreateAuthUserOptions,
  MagicLinkOptions,
  SetPasswordOptions,
} from "./auth.js";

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
    async getProjectCredentials(id: string) {
      if (id === "prj_known") {
        return { anon_key: "anon_xxx", service_key: "service_xxx" };
      }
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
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

describe("auth.settings", () => {
  it("PATCHes /auth/v1/settings with the body and service-key bearer", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ ok: true }));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.auth.settings("prj_known", { allow_password_set: true });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/settings");
    assert.equal(calls[0]!.method, "PATCH");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      allow_password_set: true,
    });
  });

  it("PATCHes allowed_email_domains through to the body and returns it (hosted-auth-domain-allowlist)", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        allow_password_set: false,
        preferred_sign_in_method: null,
        public_signup: "open",
        require_passkey_for_project_admin: false,
        allowed_email_domains: ["kychee.com"],
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.auth.settings("prj_known", {
      allowed_email_domains: ["kychee.com"],
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      allowed_email_domains: ["kychee.com"],
    });
    assert.deepEqual(result.allowed_email_domains, ["kychee.com"]);
  });

  it("PATCHes google_client_ids through to the body and returns them (native Google sign-in)", async () => {
    const ids = ["123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com"];
    const { fetch, calls } = mockFetch(() => jsonResponse({ google_client_ids: ids }));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.auth.settings("prj_known", { google_client_ids: ids });
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { google_client_ids: ids });
    assert.deepEqual(result.google_client_ids, ids);
  });

  it("PATCHes the browser session windows through, null included, and returns them", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ browser_session_idle_seconds: 2_592_000, browser_session_max_seconds: 2_592_000 }));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.auth.settings("prj_known", { browser_session_idle_seconds: 2_592_000, browser_session_max_seconds: null });
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { browser_session_idle_seconds: 2_592_000, browser_session_max_seconds: null });
    assert.equal(result.browser_session_idle_seconds, 2_592_000);
  });

  it("rejects a browser session window that is not a whole number before requesting", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for an invalid window");
    });
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdk.auth.settings("prj_known", { browser_session_idle_seconds: "30d" as any }),
      (err: unknown) => err instanceof LocalError && /browser_session_idle_seconds must be a whole number of seconds/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("rejects google_client_ids that are not a string array before requesting", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for invalid google_client_ids");
    });
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdk.auth.settings("prj_known", { google_client_ids: "one-client" as any }),
      (err: unknown) => err instanceof LocalError && /google_client_ids must be an array/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("PATCHes test_mode true, false and null (null = tier default)", async () => {
    for (const value of [true, false, null]) {
      const { fetch, calls } = mockFetch(() =>
        jsonResponse({ test_mode: { value, effective: value ?? true, source: value === null ? "tier_default" : "explicit", default_for_tier: true } }),
      );
      const sdk = makeSdk(makeCreds(), fetch);
      const result = await sdk.auth.settings("prj_known", { test_mode: value });
      assert.deepEqual(JSON.parse(calls[0]!.body as string), { test_mode: value });
      assert.equal(result.test_mode?.value, value);
    }
  });

  it("rejects a non-boolean test_mode before requesting", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for invalid test_mode");
    });
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdk.auth.settings("prj_known", { test_mode: "yes" as any }),
      (err: unknown) => err instanceof LocalError && /test_mode must be true, false, or null/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("rejects a non-array allowed_email_domains before requesting", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for invalid allowed_email_domains");
    });
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdk.auth.settings("prj_known", { allowed_email_domains: "kychee.com" as any }),
      (err: unknown) =>
        err instanceof LocalError &&
        err.context === "updating auth settings" &&
        /allowed_email_domains must be an array of strings/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("rejects allowed_email_domains with a non-string entry before requesting", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for invalid allowed_email_domains");
    });
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdk.auth.settings("prj_known", { allowed_email_domains: ["ok.com", 42] as any }),
      (err: unknown) =>
        err instanceof LocalError && /array of strings/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("throws LocalError when settings arg is undefined (cast through any)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (sdk.auth.settings as any)("prj_known"),
      (err: unknown) =>
        err instanceof LocalError &&
        err.kind === "local_error" &&
        /settings/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("throws LocalError when settings arg is null", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdk.auth.settings("prj_known", null as any),
      (err: unknown) =>
        err instanceof LocalError &&
        err.kind === "local_error" &&
        /settings/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("throws LocalError when settings arg is not an object (string)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdk.auth.settings("prj_known", "not an object" as any),
      (err: unknown) =>
        err instanceof LocalError &&
        err.kind === "local_error" &&
        /settings/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("sends an unknown settings key and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "Unknown auth settings field: allow_passwrod_login",
      code: "VALIDATION_FAILED",
      details: { unknown_fields: ["allow_passwrod_login"] },
      next_actions: [{ type: "edit_request", why: "Use one of the accepted auth settings fields." }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.auth.settings("prj_known", { allow_passwrod_login: true } as any),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.deepEqual(err.details, envelope.details);
        assert.deepEqual(err.nextActions, envelope.next_actions);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(String(calls[0]!.body)), { allow_passwrod_login: true });
  });

  it("throws ProjectCredentialNotFound for missing local credentials before hitting the network", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.auth.settings("prj_missing", { allow_password_set: true }),
      ProjectCredentialNotFound,
    );
    assert.equal(calls.length, 0);
  });
});

describe("auth.setAppleWebClient", () => {
  const web = { configured: true, services_id: "com.example.web", callback_host: "example.com", callback_host_ok: true, return_urls: ["https://example.com/auth/sign-in/oauth/apple/callback"] };

  it("PATCHes only what is given, null included, and returns the URLs to register", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ web, next_actions: [] }));
    const sdk = makeSdk(makeCreds(), fetch);
    const set = await sdk.auth.setAppleWebClient("prj_known", { servicesId: "com.example.web", callbackHost: "example.com" });
    assert.deepEqual(set.web.return_urls, web.return_urls);
    await sdk.auth.setAppleWebClient("prj_known", { servicesId: null });
    assert.deepEqual(calls.map((c) => [c.method, new URL(c.url).pathname, JSON.parse(String(c.body))]), [
      ["PATCH", "/projects/v1/prj_known/auth/providers/apple", { services_id: "com.example.web", callback_host: "example.com" }],
      ["PATCH", "/projects/v1/prj_known/auth/providers/apple", { services_id: null }],
    ]);
  });

  it("refuses a call that names nothing to change before requesting", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    await assert.rejects(makeSdk(makeCreds(), fetch).auth.setAppleWebClient("prj_known", {}), LocalError);
    assert.equal(calls.length, 0);
  });
});

describe("auth.providers", () => {
  it("lists configured auth providers with the project anon key (GH-181)", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        magic_link: { enabled: true, delivery_modes: ["link", "code", "both"] },
        oauth_google: { enabled: true },
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.auth.providers("prj_known");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/providers");
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer anon_xxx");
    assert.deepEqual(result, {
      magic_link: { enabled: true, deliveryModes: ["link", "code", "both"] },
      oauth_google: { enabled: true },
    });
  });

  it("treats an older provider response without delivery modes as link-only", async () => {
    const { fetch } = mockFetch(() => jsonResponse({ magic_link: { enabled: true } }));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.auth.providers("prj_known");
    assert.deepEqual(result.magic_link.deliveryModes, ["link"]);
  });

  it("throws ProjectCredentialNotFound for missing local credentials before hitting the network", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.auth.providers("prj_missing"), ProjectCredentialNotFound);
    assert.equal(calls.length, 0);
  });
});

describe("auth.requestMagicLink", () => {
  it("POSTs link delivery and returns the accepted-request result", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({
      message: "Email authentication request accepted.",
      warnings: [{ code: "EMAIL_DELIVERY_DELAYED", message: "Delivery may be delayed." }],
    }));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.auth.requestMagicLink("prj_known", {
      email: "user@example.com",
      redirectUrl: "https://app.example.com/callback",
    });

    assert.deepEqual(result, {
      message: "Email authentication request accepted.",
      warnings: [{ code: "EMAIL_DELIVERY_DELAYED", message: "Delivery may be delayed." }],
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/magic-link");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer anon_xxx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      email: "user@example.com",
      redirect_url: "https://app.example.com/callback",
    });
  });

  it("requests code delivery without a redirect and maps the opaque challenge handle", async () => {
    const challengeId = "123e4567-e89b-42d3-a456-426614174000";
    const { fetch, calls } = mockFetch(() => jsonResponse({
      message: "Email authentication request accepted.",
      challenge_id: challengeId,
    }));
    const sdk = makeSdk(makeCreds(), fetch);

    const result = await sdk.auth.requestMagicLink("prj_known", {
      email: "user@example.com",
      delivery: "code",
    });

    assert.deepEqual(result, {
      message: "Email authentication request accepted.",
      challengeId,
    });
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      email: "user@example.com",
      delivery: "code",
    });
  });

  it("passes locale through for the gateway to pick its own translation", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ message: "Email authentication request accepted." }));
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.auth.requestMagicLink("prj_known", { email: "user@example.com", delivery: "code", locale: "he" });

    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      email: "user@example.com",
      delivery: "code",
      locale: "he",
    });
    await assert.rejects(
      sdk.auth.requestMagicLink("prj_known", { email: "user@example.com", delivery: "code", locale: 5 as unknown as string }),
      /locale must be a string/,
    );
  });

  it("preserves the canonical RATE_LIMITED recovery envelope", async () => {
    const envelope = {
      status: "error",
      error: "rate_limited",
      message: "Too many email authentication requests.",
      code: "RATE_LIMITED",
      category: "rate_limit",
      retryable: true,
      safe_to_retry: true,
      mutation_state: "not_started",
      details: { retry_after_seconds: 42, limited_subject: "email" },
      next_actions: [{
        type: "retry",
        method: "POST",
        path: "/auth/v1/magic-link",
        why: "Retry this request after the Retry-After interval.",
      }],
    };
    const { fetch } = mockFetch(() => jsonResponse(envelope, 429));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.auth.requestMagicLink("prj_known", {
        email: "user@example.com",
        redirectUrl: "https://app.example.com/callback",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 429);
        assert.equal(err.code, "RATE_LIMITED");
        assert.equal(err.retryable, true);
        assert.equal(err.safeToRetry, true);
        assert.equal(err.mutationState, "not_started");
        assert.deepEqual(err.details, envelope.details);
        assert.deepEqual(err.nextActions, envelope.next_actions);
        assert.deepEqual(err.body, envelope);
        return true;
      },
    );
  });

  it("throws LocalError when opts is undefined (cast through any)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (sdk.auth.requestMagicLink as any)("prj_known"),
      (err: unknown) =>
        err instanceof LocalError &&
        err.kind === "local_error" &&
        /opts|email/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("throws LocalError when opts is null", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdk.auth.requestMagicLink("prj_known", null as any),
      (err: unknown) =>
        err instanceof LocalError &&
        err.kind === "local_error" &&
        /opts|email/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("sends malformed email, redirect URL, and intent and surfaces the gateway's refusal", async () => {
    const invalid: MagicLinkOptions[] = [
      { email: "not an email", redirectUrl: "https://app.example.com/callback" },
      { email: "user@example.com", redirectUrl: "javascript:alert(1)" },
      { email: "user@example.com", redirectUrl: "https://app.example.com/callback", intent: "bogus" as any },
    ];

    for (const opts of invalid) {
      const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
      const sdk = makeSdk(makeCreds(), fetch);
      await assert.rejects(sdk.auth.requestMagicLink("prj_known", opts), isGatewayRefusal);
      assert.equal(calls.length, 1);
      const body = JSON.parse(String(calls[0]!.body));
      assert.equal(body.email, opts.email);
      assert.equal(body.redirect_url, opts.redirectUrl);
    }
  });

  it("sends link/both without redirect and unknown delivery and surfaces the gateway's refusal", async () => {
    const invalid = [
      { email: "user@example.com", delivery: "link" },
      { email: "user@example.com", delivery: "both" },
      { email: "user@example.com", delivery: "sms" },
    ];

    for (const opts of invalid) {
      const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
      const sdk = makeSdk(makeCreds(), fetch);
      await assert.rejects(sdk.auth.requestMagicLink("prj_known", opts as any), isGatewayRefusal);
      assert.equal(calls.length, 1);
      assert.equal(JSON.parse(String(calls[0]!.body)).delivery, opts.delivery);
    }
  });
});

describe("auth.refreshSession / auth.endSession", () => {
  it("spends the refresh token once with the anon key and returns the next session", async () => {
    const response = { access_token: "a2", refresh_token: "r2", token_type: "bearer", expires_in: 3600, user: { id: "u1", email: "user@example.com" } };
    const { fetch, calls } = mockFetch(() => jsonResponse(response));
    const sdk = makeSdk(makeCreds(), fetch);
    assert.deepEqual(await sdk.auth.refreshSession("prj_known", "r1"), response);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/token?grant_type=refresh_token");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { refresh_token: "r1" });
  });

  it("exchanges an access token for the user's data-plane token", async () => {
    const response = { actor_token: "actor", token_type: "bearer", expires_in: 60, user_id: "u1" };
    const { fetch, calls } = mockFetch(() => jsonResponse(response));
    const sdk = makeSdk(makeCreds(), fetch);
    assert.deepEqual(await sdk.auth.actorToken("prj_known", "access-1"), response);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/actor-token");
    assert.equal((calls[0]!.headers as Record<string, string>).Authorization, "Bearer access-1");
    await assert.rejects(sdk.auth.actorToken("prj_known", ""), LocalError);
  });

  it("ends the session at the logout route", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ status: "ok" }));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.auth.endSession("prj_known", "r1");
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/logout");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { refresh_token: "r1" });
  });

  it("refuses an empty token before any request", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.auth.refreshSession("prj_known", ""), LocalError);
    await assert.rejects(sdk.auth.endSession("prj_known", ""), LocalError);
    assert.equal(calls.length, 0);
  });
});

describe("auth.verifyEmailCode", () => {
  it("exchanges a challenge handle and six-digit code without retrying", async () => {
    const challengeId = "123e4567-e89b-42d3-a456-426614174000";
    const response = {
      access_token: "access-token",
      refresh_token: "refresh-token",
      token_type: "bearer",
      expires_in: 3600,
      user: { id: "u1", email: "user@example.com" },
      magic_link: {
        intent: "signin",
        client_state: null,
        state_source: "anonymous",
        state_trusted: false,
        delivery: "code",
        verified_with: "email_code",
      },
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(response));
    const sdk = makeSdk(makeCreds(), fetch);

    const result = await sdk.auth.verifyEmailCode("prj_known", {
      challengeId,
      code: "042731",
    });

    assert.deepEqual(result, response);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/token?grant_type=email_code");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      challenge_id: challengeId,
      code: "042731",
    });
  });

  it("preserves terminal exhaustion recovery and performs exactly one request", async () => {
    const challengeId = "123e4567-e89b-42d3-a456-426614174000";
    const envelope = {
      status: "error",
      error: "email_code_exhausted",
      message: "This email code can no longer be used.",
      code: "R402_AUTH_EMAIL_CODE_EXHAUSTED",
      category: "auth",
      retryable: false,
      safe_to_retry: false,
      mutation_state: "committed",
      next_actions: [{
        type: "request_fresh_credential",
        method: "POST",
        path: "/auth/v1/magic-link",
        why: "Request a fresh email authentication challenge.",
      }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 410));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.auth.verifyEmailCode("prj_known", { challengeId, code: "042731" }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 410);
        assert.equal(err.code, "R402_AUTH_EMAIL_CODE_EXHAUSTED");
        assert.equal(err.retryable, false);
        assert.equal(err.safeToRetry, false);
        assert.equal(err.mutationState, "committed");
        assert.deepEqual(err.nextActions, envelope.next_actions);
        return true;
      },
    );
    assert.equal(calls.length, 1);
  });

  it("sends malformed handles and codes and surfaces the gateway's refusal", async () => {
    const invalid = [
      { challengeId: "not-a-uuid", code: "123456" },
      { challengeId: "123e4567-e89b-42d3-a456-426614174000", code: "12345" },
      { challengeId: "123e4567-e89b-42d3-a456-426614174000", code: "12x456" },
    ];
    for (const opts of invalid) {
      const envelope = {
        message: "code must be exactly six digits",
        code: "VALIDATION_FAILED",
        next_actions: [{ type: "edit_request", why: "code must be exactly six digits" }],
      };
      const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
      const sdk = makeSdk(makeCreds(), fetch);
      await assert.rejects(sdk.auth.verifyEmailCode("prj_known", opts), (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.deepEqual(err.nextActions, envelope.next_actions);
        return true;
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(JSON.parse(String(calls[0]!.body)), { challenge_id: opts.challengeId, code: opts.code });
    }
  });
});

describe("auth.createTestSession", () => {
  it("POSTs /auth/v1/test-sessions with the label and the service-key bearer, no wallet auth", async () => {
    const bundle = {
      user: { id: "u_1", label: "alice", email: "alice@prj_known.test.invalid", is_test: true },
      session: { session_id: "s_1", amr: ["test_session"] },
      access_token: "access.jwt",
      token_type: "bearer",
      expires_in: 7200,
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(bundle, 201));
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.auth.createTestSession("prj_known", { label: "alice", isAdmin: true });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/test-sessions");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], undefined);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { label: "alice", is_admin: true });
    assert.deepEqual(result, bundle);
  });

  it("returns the MCP token and its ready-to-run tools/list call unchanged", async () => {
    const mcp = { url: "https://notes.run402.app/_run402/mcp", access_token: "mcp.access", expires_at: "2026-11-16T14:00:00.000Z" };
    const bundle = {
      user: { id: "u_1", label: "alice", email: "alice@prj_known.test.invalid", is_test: true },
      session: { session_id: "s_1", amr: ["test_session"] },
      access_token: "access.jwt",
      token_type: "bearer",
      expires_in: 7200,
      app_origins: ["https://notes.run402.app"],
      mcp,
      examples: { ssr: "curl ...", rest: "curl ...", mcp: "curl -X POST https://notes.run402.app/_run402/mcp ..." },
    };
    const { fetch } = mockFetch(() => jsonResponse(bundle, 201));
    const result = await makeSdk(makeCreds(), fetch).auth.createTestSession("prj_known", { label: "alice" });
    assert.deepEqual(result.mcp, mcp);
    assert.equal(result.examples.mcp, bundle.examples.mcp);
  });

  it("stays a secret-bearing call: a client that may not return secrets refuses it before requesting", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}, 201));
    const sdk = new Run402({
      apiBase: "https://api.example.test",
      credentials: makeCreds(),
      fetch,
      capabilities: { returnSecrets: false },
    });
    await assert.rejects(
      sdk.auth.createTestSession("prj_known", { label: "alice" }),
      (err: unknown) => err instanceof Run402Error && err.code === "SECRET_REQUIRES_CLI",
    );
    assert.equal(calls.length, 0);
  });

  for (const label of ["Alice", "alice@example.com", "-alice", "", "a".repeat(33)]) {
    it(`sends label ${JSON.stringify(label)} and surfaces the gateway's INVALID_LABEL`, async () => {
      const envelope = {
        message: "label must match ^[a-z0-9][a-z0-9-]{0,31}$",
        code: "INVALID_LABEL",
        next_actions: [{ type: "edit_request", why: "label must match ^[a-z0-9][a-z0-9-]{0,31}$" }],
      };
      const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
      const sdk = makeSdk(makeCreds(), fetch);
      await assert.rejects(
        sdk.auth.createTestSession("prj_known", { label }),
        (err: unknown) => {
          assert.ok(err instanceof ApiError);
          assert.equal(err.status, 400);
          assert.equal(err.code, "INVALID_LABEL");
          assert.deepEqual(err.nextActions, envelope.next_actions);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(JSON.parse(String(calls[0]!.body)), { label });
    });
  }

  it("passes TEST_MODE_DISABLED through with its code", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse({ code: "TEST_MODE_DISABLED", message: "Test mode is off for this project." }, 403),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.auth.createTestSession("prj_known", { label: "alice" }),
      (err: unknown) => err instanceof Run402Error && err.status === 403 && err.code === "TEST_MODE_DISABLED",
    );
  });
});

describe("auth.getUser", () => {
  it("GETs /auth/v1/admin/users/lookup with the email and the service-key bearer", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({
      id: "11111111-2222-4333-8444-555555555555",
      email: "alice@prj_known.test.invalid",
      is_admin: false,
      is_test: true,
      email_verified_at: "2026-10-01T00:00:00.000Z",
      created_at: "2026-10-01T00:00:00.000Z",
    }));
    const sdk = makeSdk(makeCreds(), fetch);
    const user = await sdk.auth.getUser("prj_known", { email: "alice+x@prj_known.test.invalid" });

    assert.equal(user.id, "11111111-2222-4333-8444-555555555555");
    assert.equal(user.is_test, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/admin/users/lookup?email=alice%2Bx%40prj_known.test.invalid");
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
  });

  it("sends a malformed email and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(sdk.auth.getUser("prj_known", { email: "not an email" }), isGatewayRefusal);
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]!.url).searchParams.get("email"), "not an email");
  });
});

describe("auth.createUser", () => {
  it("POSTs /auth/v1/admin/users with service-key bearer", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({
      id: "u1",
      email: "admin@example.com",
      is_admin: true,
      email_verified_at: null,
      created: true,
      invite_sent: true,
    }));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.auth.createUser("prj_known", {
      email: "admin@example.com",
      isAdmin: true,
      sendInvite: true,
      redirectUrl: "https://app.example.com/cb",
      clientState: "state-1",
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/admin/users");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer service_xxx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      email: "admin@example.com",
      is_admin: true,
      send_invite: true,
      redirect_url: "https://app.example.com/cb",
      client_state: "state-1",
    });
  });

  it("sends malformed email and redirect URL and surfaces the gateway's refusal", async () => {
    const invalid: CreateAuthUserOptions[] = [
      { email: "not an email" },
      { email: "admin@example.com", redirectUrl: "javascript:alert(1)" },
    ];

    for (const opts of invalid) {
      const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
      const sdk = makeSdk(makeCreds(), fetch);
      await assert.rejects(sdk.auth.createUser("prj_known", opts), isGatewayRefusal);
      assert.equal(calls.length, 1);
      const body = JSON.parse(String(calls[0]!.body));
      assert.equal(body.email, opts.email);
      assert.equal(body.redirect_url, opts.redirectUrl);
    }
  });

  it("inviteUser sends what it is given and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.auth.inviteUser("prj_known", {
        email: "bad",
        redirectUrl: "javascript:alert(1)",
      }),
      isGatewayRefusal,
    );
    assert.equal(calls.length, 1);
  });
});

describe("auth.passkeys", () => {
  it("creates registration options with user bearer", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ challenge_id: "challenge-1", options: { challenge: "abc" } }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.auth.createPasskeyRegistrationOptions("prj_known", {
      accessToken: "user_jwt",
      appOrigin: "https://app.example.com",
    });

    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/passkeys/register/options");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer user_jwt");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      app_origin: "https://app.example.com",
    });
  });

  it("verifies passkey login with anon bearer", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        access_token: "access",
        refresh_token: "refresh",
        token_type: "bearer",
        expires_in: 3600,
        user: { id: "u1", email: "u@example.com" },
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.auth.verifyPasskeyLogin("prj_known", {
      challengeId: "challenge-1",
      response: { id: "credential-1" },
    });

    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/passkeys/login/verify");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer anon_xxx");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      challenge_id: "challenge-1",
      response: { id: "credential-1" },
    });
  });

  it("lists and deletes passkeys with user bearer", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ passkeys: [] }));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.auth.listPasskeys("prj_known", { accessToken: "user_jwt" });
    await sdk.auth.deletePasskey("prj_known", {
      accessToken: "user_jwt",
      passkeyId: "00000000-0000-4000-8000-000000000001",
    });

    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/passkeys");
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer user_jwt");
    assert.equal(
      calls[1]!.url,
      "https://api.example.test/auth/v1/passkeys/00000000-0000-4000-8000-000000000001",
    );
    assert.equal(calls[1]!.method, "DELETE");
    assert.equal(calls[1]!.headers["Authorization"], "Bearer user_jwt");
  });
});

describe("auth.setUserPassword", () => {
  it("POSTs /auth/v1/user/password with newPassword and accessToken bearer", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ ok: true }));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.auth.setUserPassword("prj_known", {
      accessToken: "user_jwt",
      newPassword: "hunter2-correct",
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/auth/v1/user/password");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.headers["apikey"], "anon_xxx");
    assert.equal(calls[0]!.headers["Authorization"], "Bearer user_jwt");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      new_password: "hunter2-correct",
    });
  });

  it("includes current_password when provided (password-change flow)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ ok: true }));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.auth.setUserPassword("prj_known", {
      accessToken: "user_jwt",
      newPassword: "new-password",
      currentPassword: "old-password",
    });

    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      new_password: "new-password",
      current_password: "old-password",
    });
  });

  it("throws LocalError when opts is undefined (cast through any)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (sdk.auth.setUserPassword as any)("prj_known"),
      (err: unknown) =>
        err instanceof LocalError &&
        err.kind === "local_error" &&
        /opts|password/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("throws LocalError when opts is null", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({}));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdk.auth.setUserPassword("prj_known", null as any),
      (err: unknown) =>
        err instanceof LocalError &&
        err.kind === "local_error" &&
        /opts|password/.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("rejects empty access token, new password, and current password before requesting", async () => {
    const invalid: SetPasswordOptions[] = [
      { accessToken: "", newPassword: "new-password" },
      { accessToken: "user_jwt", newPassword: "" },
      { accessToken: "user_jwt", newPassword: "new-password", currentPassword: "" },
    ];

    for (const opts of invalid) {
      const { fetch, calls } = mockFetch(() => {
        throw new Error("unexpected fetch for invalid password options");
      });
      const sdk = makeSdk(makeCreds(), fetch);
      await assert.rejects(
        sdk.auth.setUserPassword("prj_known", opts),
        (err: unknown) =>
          err instanceof LocalError &&
          err.context === "setting user password",
      );
      assert.equal(calls.length, 0);
    }
  });
});

describe("auth.verifyMagicLink", () => {
  it("rejects empty or non-string tokens before requesting", async () => {
    const invalid = ["", null, 42];

    for (const token of invalid) {
      const { fetch, calls } = mockFetch(() => {
        throw new Error("unexpected fetch for invalid magic-link token");
      });
      const sdk = makeSdk(makeCreds(), fetch);
      await assert.rejects(
        sdk.auth.verifyMagicLink("prj_known", token as any),
        (err: unknown) =>
          err instanceof LocalError &&
          err.context === "verifying magic link",
      );
      assert.equal(calls.length, 0);
    }
  });
});
