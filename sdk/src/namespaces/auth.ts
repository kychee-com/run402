/**
 * `auth` namespace — project-scoped user authentication: magic links, password
 * set/change, auth settings, and admin role promotion/demotion.
 *
 * Magic link + password ops use the project's anon key (they represent
 * end-user flows). Settings + promote/demote use the service key.
 */

import { gateSecret } from "../secret-gate.js";
import type { Client } from "../kernel.js";
import { LocalError, type NextAction } from "../errors.js";
import { requireProjectCredentials } from "../project-credentials.js";
import { assertNonEmptyString } from "../validation.js";

export type EmailAuthDelivery = "link" | "code" | "both";

interface MagicLinkOptionsBase {
  email: string;
  intent?: "signin" | "invite" | "claim" | "recovery";
  clientState?: unknown;
  /**
   * Language of the email, as a BCP 47 tag (the page's language). The gateway
   * renders its own translation for `en`, `he` (right to left), `ru`, `de`, `es`,
   * `fr`, `pt`, `it`, `nl`, `pl` and `uk`, and English for anything else.
   */
  locale?: string;
}

export type MagicLinkOptions =
  | (MagicLinkOptionsBase & { delivery?: "link"; redirectUrl: string })
  | (MagicLinkOptionsBase & { delivery: "both"; redirectUrl: string })
  | (MagicLinkOptionsBase & { delivery: "code"; redirectUrl?: string });

export interface MagicLinkRequestWarning {
  code: string;
  message: string;
  [key: string]: unknown;
}

export interface MagicLinkRequestResult {
  message: string;
  warnings?: MagicLinkRequestWarning[];
  challengeId?: string;
}

export interface EmailCodeVerifyOptions {
  challengeId: string;
  code: string;
}

export interface MagicLinkUser {
  id: string;
  email: string;
}

export interface MagicLinkVerifyResult {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  user: MagicLinkUser;
  magic_link?: {
    intent: "signin" | "invite" | "claim" | "recovery";
    client_state: string | null;
    state_source: "anonymous" | "service_key";
    state_trusted: boolean;
    delivery?: EmailAuthDelivery;
    verified_with?: "link" | "email_code";
  };
}

export interface AuthProvidersResult {
  magic_link: {
    enabled: boolean;
    /** Capability-gated email modes. Absent means link-only compatibility. */
    deliveryModes: EmailAuthDelivery[];
  };
  [key: string]: unknown;
}

export interface SetPasswordOptions {
  accessToken: string;
  newPassword: string;
  /** Required for password change; omit for reset (via magic link) or initial set. */
  currentPassword?: string;
}

export interface AuthSettings {
  allow_password_set?: boolean;
  preferred_sign_in_method?: "password" | "magic_link" | "oauth_google" | "passkey" | null;
  public_signup?: "open" | "known_email" | "invite_only";
  require_passkey_for_project_admin?: boolean;
  /**
   * Restrict hosted Google sign-in to these email domains, enforced at token
   * issuance. `[]` or omitted = unrestricted. Entries are normalized
   * (lowercased, leading `@` stripped, trimmed, deduped) and domain-validated
   * server-side; pass an explicit `[]` to clear an existing restriction.
   */
  allowed_email_domains?: string[];
  /**
   * The Google OAuth client IDs this project's phone apps sign in with: the
   * web client ID the app passes to Google as its server client ID, and each
   * Android or iOS client ID its builds are registered under, from the app
   * owner's own Google Cloud project. At most 10; `[]` turns native Google
   * sign-in off. Phone apps then sign in at `POST /auth/v1/native-sessions`.
   */
  google_client_ids?: string[];
  /**
   * The Apple client IDs this project's native Sign in with Apple accepts:
   * each iPhone app's bundle ID, as registered in the owner's Apple Developer
   * account. At most 10; `[]` turns native Apple sign-in off. Native Apple
   * sign-in also needs the app's Sign in with Apple key: `r.auth.setAppleKey`
   * (CLI: `run402 auth apple-key set`). A website's Services ID is set with
   * `r.auth.setAppleWebClient`, not here.
   */
  apple_client_ids?: string[];
  /**
   * Whether `createTestSession` may mint for this project: `true` / `false`
   * set it explicitly, `null` returns to the tier default (on for prototype,
   * off for hobby and team).
   */
  test_mode?: boolean | null;
  /**
   * How long a browser sign-in may go unused before it ends, in whole
   * seconds (3600 to 7776000); `null` restores the default, 43200 (12 hours).
   * May not exceed `browser_session_max_seconds`. A shorter value applies at
   * once to people already signed in.
   */
  browser_session_idle_seconds?: number | null;
  /**
   * A browser sign-in's longest life from signing in, in whole seconds (3600
   * to 7776000); `null` restores the default, 2592000 (30 days). A longer value
   * applies to sign-ins from then on.
   */
  browser_session_max_seconds?: number | null;
}

export interface AuthSettingsResult {
  allow_password_set: boolean;
  preferred_sign_in_method: "password" | "magic_link" | "oauth_google" | "passkey" | null;
  public_signup: "open" | "known_email" | "invite_only";
  require_passkey_for_project_admin: boolean;
  /** Normalized email-domain allowlist for hosted Google sign-in; `[]` = unrestricted. */
  allowed_email_domains: string[];
  /** Google OAuth client IDs for native sign-in; `[]` = native Google sign-in off. */
  google_client_ids: string[];
  /** Apple client IDs (bundle IDs, Services IDs) for native Sign in with Apple; `[]` = off. */
  apple_client_ids?: string[];
  /** How long a browser sign-in may go unused, in seconds, in effect. */
  browser_session_idle_seconds?: number;
  /** A browser sign-in's longest life from signing in, in seconds, in effect. */
  browser_session_max_seconds?: number;
  /** Test-session minting: the stored setting, the value in force, and where it comes from. */
  test_mode?: {
    value: boolean | null;
    effective: boolean;
    source: "explicit" | "tier_default";
    default_for_tier: boolean;
  };
}

export interface CreateAuthUserOptions {
  email: string;
  isAdmin?: boolean;
  sendInvite?: boolean;
  redirectUrl?: string;
  clientState?: unknown;
}

export interface AuthUserAdminResult {
  id: string;
  email: string;
  is_admin: boolean;
  email_verified_at: string | null;
  created: boolean;
  invite_sent: boolean;
}

export interface GetAuthUserOptions {
  /** The user's email; matched case-insensitively. */
  email: string;
}

/** A project auth user from `GET /auth/v1/admin/users/lookup`. */
export interface AuthUserRecord {
  id: string;
  email: string;
  is_admin: boolean;
  /** True for a watermarked test user (`<label>@<project_id>.test.invalid`). */
  is_test: boolean;
  email_verified_at: string | null;
  created_at: string;
}

export interface CreateTestSessionOptions {
  /** Test-user label (`^[a-z0-9][a-z0-9-]{0,31}$`); the user's email is `<label>@<project_id>.test.invalid`. */
  label: string;
  isAdmin?: boolean;
}

export interface ListTestEmailsOptions {
  /** Only mail meant for this address. */
  to?: string;
  /** 1 to 100, default 50. */
  limit?: number;
  cursor?: string;
}

/** One captured message, as the project meant to send it. */
export interface TestEmailCapture {
  id: string;
  to_email: string;
  from_address: string | null;
  subject: string | null;
  body_text: string | null;
  body_html: string | null;
  template: string | null;
  kind: string;
  /** ISO-8601. */
  created_at: string;
}

export interface ListTestEmailsResult {
  emails: TestEmailCapture[];
  has_more: boolean;
  next_cursor: string | null;
}

/** The test-session bundle from `POST /auth/v1/test-sessions`, returned unchanged. */
export interface TestSessionResult {
  user: {
    id: string;
    label: string;
    email: string;
    is_test: true;
    is_admin: boolean;
    created: boolean;
    created_at: string;
    email_verified_at: string | null;
  };
  session: {
    cookie_name: string;
    cookie_value: string;
    session_id: string;
    amr: string[];
    auth_time: string;
    expires_at: string;
    hard_expires_at: string;
  };
  access_token: string;
  token_type: "bearer";
  expires_in: number;
  /** The origins that serve the project's routes: each managed subdomain as
   *  `https://<name>.run402.app` then `https://<name>.run402.com`, then custom
   *  domains whose web serving is effective. Empty when the project has no host yet. */
  app_origins: string[];
  /**
   * The app's MCP endpoint and a token to call it as the test user, present
   * when the project has a host that serves its routes: `url` is
   * `/_run402/mcp` on `app_origins[0]`, and `access_token` is an MCP access
   * token valid only at that resource and for no longer than the test
   * session. POST `tools/list` or `tools/call` to `url` with
   * `Authorization: Bearer <access_token>`: no browser, no consent screen.
   */
  mcp?: { url: string; access_token: string; expires_at: string };
  /** `ssr` curls `app_origins[0]` with the cookie, and `mcp` is a ready-to-run
   *  `tools/list` call against `mcp.url`; both are null when there is no origin. */
  examples: { ssr: string | null; rest: string; mcp?: string | null };
  test_mode: Record<string, unknown>;
  /** Present only when `app_origins` is empty: one `deploy` action saying how
   *  a release claims a subdomain. */
  next_actions?: NextAction[];
}

/** The data-plane token the gateway mints for a user: role always `authenticated`, 60 seconds. */
export interface ActorTokenResult {
  actor_token: string;
  token_type: string;
  /** Seconds until the token expires. */
  expires_in: number;
  user_id: string;
}

export interface AuthSessionResult extends MagicLinkVerifyResult {
  elevation_required?: boolean;
  required_method?: "passkey";
  effective_role?: "authenticated";
  intended_role?: "project_admin";
}


function validateAuthSettings(settings: AuthSettings): void {
  const raw = settings as Record<string, unknown>;
  if (
    raw.allow_password_set !== undefined &&
    typeof raw.allow_password_set !== "boolean"
  ) {
    // local-check: argument — allow_password_set is a boolean
    throw new LocalError("allow_password_set must be a boolean.", "updating auth settings");
  }
  if (
    raw.require_passkey_for_project_admin !== undefined &&
    typeof raw.require_passkey_for_project_admin !== "boolean"
  ) {
    // local-check: argument — require_passkey_for_project_admin is a boolean
    throw new LocalError(
      "require_passkey_for_project_admin must be a boolean.",
      "updating auth settings",
    );
  }
  if (raw.test_mode !== undefined && raw.test_mode !== null && typeof raw.test_mode !== "boolean") {
    // local-check: argument — test_mode is boolean or null
    throw new LocalError("test_mode must be true, false, or null.", "updating auth settings");
  }
  // The range and the idle-within-max rule are the server's to judge; the SDK checks the shape.
  for (const key of ["browser_session_idle_seconds", "browser_session_max_seconds"] as const) {
    const v = raw[key];
    if (v !== undefined && v !== null && !(typeof v === "number" && Number.isInteger(v))) {
      // local-check: argument — session-window fields are integer seconds or null
      throw new LocalError(`${key} must be a whole number of seconds, or null for the default.`, "updating auth settings");
    }
  }
  if (raw.allowed_email_domains !== undefined) {
    if (
      !Array.isArray(raw.allowed_email_domains) ||
      !raw.allowed_email_domains.every((d) => typeof d === "string")
    ) {
      // local-check: argument — allowed_email_domains is a string array
      throw new LocalError(
        'allowed_email_domains must be an array of strings (e.g., ["example.com"]); pass [] to clear.',
        "updating auth settings",
      );
    }
  }
  if (raw.google_client_ids !== undefined) {
    if (
      !Array.isArray(raw.google_client_ids) ||
      !raw.google_client_ids.every((d) => typeof d === "string")
    ) {
      // local-check: argument — google_client_ids is a string array
      throw new LocalError(
        'google_client_ids must be an array of Google OAuth client IDs (e.g., ["<project_number>-<client_suffix>.apps.googleusercontent.com"]); pass [] to clear.',
        "updating auth settings",
      );
    }
  }
  if (raw.apple_client_ids !== undefined) {
    if (
      !Array.isArray(raw.apple_client_ids) ||
      !raw.apple_client_ids.every((d) => typeof d === "string")
    ) {
      // local-check: argument — apple_client_ids is a string array
      throw new LocalError(
        'apple_client_ids must be an array of Apple bundle IDs or Services IDs (e.g., ["com.example.app"]); pass [] to clear.',
        "updating auth settings",
      );
    }
  }
}

/** The project's Sign in with Apple key (`team_id`, `key_id`, the `.p8` file's text). */
export interface AppleSignInKeyInput {
  teamId: string;
  keyId: string;
  /** The text of the `.p8` file Apple downloads once for the key: a PKCS#8 PEM of a P-256 private key. */
  p8: string;
}

export type AppleSignInMissing = "key" | "client_ids";

/** The key's public fields; the key itself is never returned. */
export interface AppleSignInKey {
  team_id: string;
  key_id: string;
  set_at: string;
  last_error: string | null;
  last_error_at: string | null;
  /** The URL to give Apple for server-to-server notifications. */
  notification_url: string;
  /** What native Apple sign-in still lacks; `[]` when it is on. */
  missing: AppleSignInMissing[];
  next_actions?: unknown[];
}

/** Sign in with Apple on a project: the key's public fields (each null when no key is set), the phone apps, the notification URL, what the phone apps still lack, and the web. */
export interface AppleSignInStatus {
  configured: boolean;
  team_id: string | null;
  key_id: string | null;
  set_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  client_ids: string[];
  notification_url: string;
  missing: AppleSignInMissing[];
  /** Sign in with Apple on the project's websites. */
  web: AppleWebClient;
  next_actions?: unknown[];
}

/** What a website signs people in with Apple with. A field left out keeps its value. */
export interface AppleWebClientInput {
  /** The identifier of a Services ID in the owner's Apple Developer account, such as `com.example.web`; `null` turns Sign in with Apple on the web off. */
  servicesId?: string | null;
  /** A host serving a project of the same organization that Apple returns every sign-in to; `null`, or never set: each sign-in's own host. */
  callbackHost?: string | null;
}

/** Sign in with Apple on the project's websites. */
export interface AppleWebClient {
  /** `true` while a person can sign in with Apple on the web. */
  configured: boolean;
  services_id: string | null;
  callback_host: string | null;
  /** `false` when `callback_host` no longer serves a project of the organization (nobody can then sign in with Apple on the web); `null` when none is set. */
  callback_host_ok: boolean | null;
  /** The exact URLs to register as Return URLs on the Services ID in Apple's developer portal. */
  return_urls: string[];
}

export interface AppleWebClientSet {
  web: AppleWebClient;
  next_actions?: unknown[];
}

/** The project's own Google web client: the ID and secret from Google Cloud Console's downloaded JSON (`web.client_id`, `web.client_secret`). */
export interface GoogleClientInput {
  clientId: string;
  clientSecret: string;
  /** A host serving a project of the same organization that Google returns every sign-in to; omit to use each sign-in's own host. */
  callbackHost?: string;
}

/** The client's public fields after a set; the secret is never returned. */
export interface GoogleClient {
  client_id: string;
  callback_host: string | null;
  /** `false` when `callback_host` no longer serves a project of the organization (sign-in then uses Run402's shared client); `null` when none is set. */
  callback_host_ok: boolean | null;
  /** The exact URIs to register as Authorized redirect URIs on the client in Google Cloud Console. */
  redirect_uris: string[];
  set_at: string;
  last_error: string | null;
  last_error_at: string | null;
  next_actions?: unknown[];
}

/** Web Google sign-in on a project: the client's public fields (each null when none is set) and the redirect URIs to register. */
export interface GoogleClientStatus {
  configured: boolean;
  client_id: string | null;
  callback_host: string | null;
  callback_host_ok: boolean | null;
  redirect_uris: string[];
  set_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  /** With no client set, a `create_google_client` action: the Google Cloud Console checklist and the CLI command. */
  next_actions?: unknown[];
}

function googleClientPath(projectId: string): string {
  return `/projects/v1/${encodeURIComponent(projectId)}/auth/providers/google`;
}

function appleKeyPath(projectId: string): string {
  return `/projects/v1/${encodeURIComponent(projectId)}/auth/providers/apple`;
}

export interface PasskeyOptionsResult {
  challenge_id: string;
  options: unknown;
}

export interface PasskeyRecord {
  id: string;
  rp_id: string;
  created_origin: string;
  last_used_origin?: string | null;
  transports: string[];
  label: string | null;
  credential_device_type: string | null;
  credential_backed_up: boolean | null;
  created_at: string;
  last_used_at: string | null;
}

export interface PasskeyRegistrationOptions {
  accessToken: string;
  appOrigin: string;
}

export interface PasskeyRegistrationVerifyOptions {
  accessToken: string;
  challengeId: string;
  response: unknown;
  label?: string;
}

export interface PasskeyLoginOptions {
  appOrigin: string;
  email?: string;
}

export interface PasskeyLoginVerifyOptions {
  challengeId: string;
  response: unknown;
}

export interface PasskeyListOptions {
  accessToken: string;
}

export interface PasskeyDeleteOptions {
  accessToken: string;
  passkeyId: string;
}

export class Auth {
  readonly magicLink: (projectId: string, opts: MagicLinkOptions) => Promise<MagicLinkRequestResult>;
  readonly verify: (projectId: string, token: string) => Promise<MagicLinkVerifyResult>;
  readonly setPassword: (projectId: string, opts: SetPasswordOptions) => Promise<void>;
  readonly promoteUser: (projectId: string, email: string) => Promise<void>;
  readonly demoteUser: (projectId: string, email: string) => Promise<void>;

  constructor(private readonly client: Client) {
    this.magicLink = this.requestMagicLink.bind(this);
    this.verify = this.verifyMagicLink.bind(this);
    this.setPassword = this.setUserPassword.bind(this);
    this.promoteUser = this.promote.bind(this);
    this.demoteUser = this.demote.bind(this);
  }

  /** Request a passwordless email credential. Link remains the wire default. */
  async requestMagicLink(projectId: string, opts: MagicLinkOptions): Promise<MagicLinkRequestResult> {
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      // local-check: argument — requestMagicLink needs an opts object
      throw new LocalError(
        "r.auth.requestMagicLink(projectId, opts) requires an opts object as the 2nd argument (e.g., { email, redirectUrl })",
        "requesting magic link",
      );
    }
    if (opts.locale !== undefined && typeof opts.locale !== "string") {
      // local-check: argument — locale is a string
      throw new LocalError("locale must be a string such as \"he\"", "requesting magic link");
    }
    const project = await requireProjectCredentials(this.client, projectId, "requesting magic link");

    const body: Record<string, unknown> = {
      email: opts.email,
    };
    if (opts.redirectUrl !== undefined) body.redirect_url = opts.redirectUrl;
    if (opts.delivery !== undefined) body.delivery = opts.delivery;
    if (opts.intent) body.intent = opts.intent;
    if (opts.clientState !== undefined) body.client_state = opts.clientState;
    if (opts.locale !== undefined) body.locale = opts.locale;

    const result = await this.client.request<{
      message: string;
      warnings?: MagicLinkRequestWarning[];
      challenge_id?: string;
    }>("/auth/v1/magic-link", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${opts.intent === "invite" ? project.service_key : project.anon_key}`,
      },
      body,
      context: "requesting magic link",
    });
    return {
      message: result.message,
      ...(result.warnings ? { warnings: result.warnings } : {}),
      ...(result.challenge_id ? { challengeId: result.challenge_id } : {}),
    };
  }

  /** Exchange a magic-link token for access + refresh tokens. */
  async verifyMagicLink(projectId: string, token: string): Promise<MagicLinkVerifyResult> {
    gateSecret(this.client, "auth.verifyMagicLink", projectId, token);
    assertNonEmptyString(token, "token", "verifying magic link");
    const project = await requireProjectCredentials(this.client, projectId, "verifying magic link");

    return this.client.request<MagicLinkVerifyResult>(
      "/auth/v1/token?grant_type=magic_link",
      {
        method: "POST",
        headers: {
          apikey: project.anon_key,
          Authorization: `Bearer ${project.anon_key}`,
        },
        body: { token },
        context: "verifying magic link",
      },
    );
  }

  /** Exchange an opaque challenge handle plus a six-digit code. Never auto-retried. */
  async verifyEmailCode(projectId: string, opts: EmailCodeVerifyOptions): Promise<MagicLinkVerifyResult> {
    gateSecret(this.client, "auth.verifyEmailCode", projectId, opts);
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      // local-check: argument — verifyEmailCode needs an opts object
      throw new LocalError(
        "r.auth.verifyEmailCode(projectId, opts) requires { challengeId, code }",
        "verifying email code",
      );
    }
    const project = await requireProjectCredentials(this.client, projectId, "verifying email code");
    return this.client.request<MagicLinkVerifyResult>("/auth/v1/token?grant_type=email_code", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.anon_key}`,
      },
      body: { challenge_id: opts.challengeId, code: opts.code },
      context: "verifying email code",
    });
  }

  /**
   * Exchange a user's refresh token for a new access token and the next
   * refresh token. Refresh tokens are single-use: store the returned one.
   * Never auto-retried, because a repeat spends a token that is already gone.
   */
  async refreshSession(projectId: string, refreshToken: string): Promise<AuthSessionResult> {
    gateSecret(this.client, "auth.refreshSession", projectId, refreshToken);
    assertNonEmptyString(refreshToken, "refreshToken", "refreshing user session");
    const project = await requireProjectCredentials(this.client, projectId, "refreshing user session");
    return this.client.request<AuthSessionResult>("/auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.anon_key}`,
      },
      body: { refresh_token: refreshToken },
      context: "refreshing user session",
    });
  }

  /**
   * Exchange a user's access token for the data-plane token the gateway hands
   * a function on the app's own host: role always `authenticated`, also for a
   * project admin, valid 60 seconds. Send it as the Bearer on `/rest/v1` to
   * read the database as the deployed app does for that user.
   */
  async actorToken(projectId: string, accessToken: string): Promise<ActorTokenResult> {
    gateSecret(this.client, "auth.actorToken", projectId, accessToken);
    assertNonEmptyString(accessToken, "accessToken", "getting user actor token");
    const project = await requireProjectCredentials(this.client, projectId, "getting user actor token");
    return this.client.request<ActorTokenResult>("/auth/v1/actor-token", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${accessToken}`,
      },
      body: {},
      context: "getting user actor token",
    });
  }

  /** End a user's token session: the refresh token stops working. Safe to repeat. */
  async endSession(projectId: string, refreshToken: string): Promise<void> {
    gateSecret(this.client, "auth.endSession", projectId, refreshToken);
    assertNonEmptyString(refreshToken, "refreshToken", "ending user session");
    const project = await requireProjectCredentials(this.client, projectId, "ending user session");
    await this.client.request<unknown>("/auth/v1/logout", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.anon_key}`,
      },
      body: { refresh_token: refreshToken },
      context: "ending user session",
    });
  }

  /**
   * Set / change / reset the authenticated user's password. The caller's
   * `accessToken` (from `verifyMagicLink` or a prior login) is used as the
   * Bearer credential.
   */
  async setUserPassword(projectId: string, opts: SetPasswordOptions): Promise<void> {
    gateSecret(this.client, "auth.setUserPassword", projectId, opts);
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      // local-check: argument — setUserPassword needs an opts object
      throw new LocalError(
        "r.auth.setUserPassword(projectId, opts) requires an opts object as the 2nd argument (e.g., { accessToken, newPassword })",
        "setting user password",
      );
    }
    assertNonEmptyString(opts.accessToken, "accessToken", "setting user password");
    assertNonEmptyString(opts.newPassword, "newPassword", "setting user password");
    if (opts.currentPassword !== undefined) {
      assertNonEmptyString(opts.currentPassword, "currentPassword", "setting user password");
    }
    const project = await requireProjectCredentials(this.client, projectId, "setting user password");

    const body: Record<string, string> = { new_password: opts.newPassword };
    if (opts.currentPassword !== undefined) body.current_password = opts.currentPassword;

    await this.client.request<unknown>("/auth/v1/user/password", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${opts.accessToken}`,
      },
      body,
      context: "setting user password",
    });
  }

  /** Update project-level auth settings. Requires service key. */
  async settings(projectId: string, settings: AuthSettings): Promise<AuthSettingsResult> {
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      // local-check: argument — settings needs a settings object
      throw new LocalError(
        "r.auth.settings(projectId, settings) requires a settings object as the 2nd argument (e.g., { allow_password_set: true })",
        "updating auth settings",
      );
    }
    validateAuthSettings(settings);
    const project = await requireProjectCredentials(this.client, projectId, "updating auth settings");

    return this.client.request<AuthSettingsResult>("/auth/v1/settings", {
      method: "PATCH",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.service_key}`,
      },
      body: settings,
      context: "updating auth settings",
    });
  }

  /** Create or update an auth user. Requires service key. */
  async createUser(projectId: string, opts: CreateAuthUserOptions): Promise<AuthUserAdminResult> {
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      // local-check: argument — createUser needs an opts object
      throw new LocalError(
        "r.auth.createUser(projectId, opts) requires an opts object as the 2nd argument (e.g., { email, isAdmin })",
        "creating auth user",
      );
    }
    if (opts.isAdmin !== undefined && typeof opts.isAdmin !== "boolean") {
      // local-check: argument — isAdmin is a boolean (the SDK reads it to build the body)
      throw new LocalError("isAdmin must be a boolean when provided.", "creating auth user");
    }
    if (opts.sendInvite !== undefined && typeof opts.sendInvite !== "boolean") {
      // local-check: argument — sendInvite is a boolean (the SDK reads it to build the body)
      throw new LocalError("sendInvite must be a boolean when provided.", "creating auth user");
    }
    const project = await requireProjectCredentials(this.client, projectId, "creating auth user");

    const body: Record<string, unknown> = { email: opts.email };
    if (typeof opts.isAdmin === "boolean") body.is_admin = opts.isAdmin;
    if (typeof opts.sendInvite === "boolean") body.send_invite = opts.sendInvite;
    if (opts.redirectUrl !== undefined) body.redirect_url = opts.redirectUrl;
    if (opts.clientState !== undefined) body.client_state = opts.clientState;

    return this.client.request<AuthUserAdminResult>("/auth/v1/admin/users", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.service_key}`,
      },
      body,
      context: "creating auth user",
    });
  }

  /**
   * Look up one project auth user by email (a member or a test user), for
   * seeding a role table keyed by user id. Read-only. Requires service key.
   * No match throws the gateway's 404 `AUTH_USER_NOT_FOUND`.
   */
  async getUser(projectId: string, opts: GetAuthUserOptions): Promise<AuthUserRecord> {
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      // local-check: argument — getUser needs an opts object
      throw new LocalError(
        "r.auth.getUser(projectId, opts) requires an opts object as the 2nd argument (e.g., { email })",
        "looking up auth user",
      );
    }
    assertNonEmptyString(opts.email, "email", "looking up auth user");
    const project = await requireProjectCredentials(this.client, projectId, "looking up auth user");

    return this.client.request<AuthUserRecord>(
      `/auth/v1/admin/users/lookup?email=${encodeURIComponent(opts.email)}`,
      {
        method: "GET",
        headers: {
          apikey: project.anon_key,
          Authorization: `Bearer ${project.service_key}`,
        },
        context: "looking up auth user",
      },
    );
  }

  /**
   * Mint a session for a watermarked test user (`<label>@<project_id>.test.invalid`,
   * never a real user). Requires service key and the project's test mode.
   * The bundle carries a session cookie value and a bearer token.
   */
  async createTestSession(projectId: string, opts: CreateTestSessionOptions): Promise<TestSessionResult> {
    gateSecret(this.client, "auth.createTestSession", projectId, opts);
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      // local-check: argument — createTestSession needs an opts object
      throw new LocalError(
        "r.auth.createTestSession(projectId, opts) requires an opts object as the 2nd argument (e.g., { label: \"alice\" })",
        "minting test session",
      );
    }
    if (opts.isAdmin !== undefined && typeof opts.isAdmin !== "boolean") {
      // local-check: argument — isAdmin is a boolean
      throw new LocalError("isAdmin must be a boolean when provided.", "minting test session");
    }
    const project = await requireProjectCredentials(this.client, projectId, "minting test session");

    const body: Record<string, unknown> = { label: opts.label };
    if (typeof opts.isAdmin === "boolean") body.is_admin = opts.isAdmin;

    return this.client.request<TestSessionResult>("/auth/v1/test-sessions", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.service_key}`,
      },
      body,
      context: "minting test session",
      withAuth: false,
    });
  }

  /**
   * The project's captured mail, newest first: messages to its test-session
   * addresses (`<label>@<project_id>.test.invalid`), and, on a branch,
   * everything the branch's sandbox rerouted, under the address it was meant
   * for. A sign-in code sent on a branch is read here. Requires service key.
   */
  async listTestEmails(projectId: string, opts: ListTestEmailsOptions = {}): Promise<ListTestEmailsResult> {
    gateSecret(this.client, "auth.listTestEmails", projectId, opts);
    const project = await requireProjectCredentials(this.client, projectId, "listing captured mail");
    const query = new URLSearchParams();
    if (opts.to) query.set("to", opts.to);
    if (opts.limit !== undefined) query.set("limit", String(opts.limit));
    if (opts.cursor) query.set("cursor", opts.cursor);
    const qs = query.toString();
    return this.client.request<ListTestEmailsResult>(`/auth/v1/test-emails${qs ? `?${qs}` : ""}`, {
      method: "GET",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.service_key}`,
      },
      context: "listing captured mail",
      withAuth: false,
    });
  }

  /** Create/update an auth user and send a trusted invite. Requires service key. */
  async inviteUser(projectId: string, opts: Omit<CreateAuthUserOptions, "sendInvite">): Promise<AuthUserAdminResult> {
    return this.createUser(projectId, { ...opts, sendInvite: true });
  }

  /** Create WebAuthn registration options for the authenticated user. */
  async createPasskeyRegistrationOptions(
    projectId: string,
    opts: PasskeyRegistrationOptions,
  ): Promise<PasskeyOptionsResult> {
    gateSecret(this.client, "auth.createPasskeyRegistrationOptions", projectId, opts);
    if (!opts || typeof opts !== "object") {
      // local-check: argument — createPasskeyRegistrationOptions needs an opts object
      throw new LocalError(
        "r.auth.createPasskeyRegistrationOptions(projectId, opts) requires { accessToken, appOrigin }",
        "creating passkey registration options",
      );
    }
    const project = await requireProjectCredentials(this.client, projectId, "creating passkey registration options");

    return this.client.request<PasskeyOptionsResult>("/auth/v1/passkeys/register/options", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${opts.accessToken}`,
      },
      body: { app_origin: opts.appOrigin },
      context: "creating passkey registration options",
    });
  }

  /** Verify and store a WebAuthn passkey registration. */
  async verifyPasskeyRegistration(
    projectId: string,
    opts: PasskeyRegistrationVerifyOptions,
  ): Promise<PasskeyRecord> {
    gateSecret(this.client, "auth.verifyPasskeyRegistration", projectId, opts);
    if (!opts || typeof opts !== "object") {
      // local-check: argument — verifyPasskeyRegistration needs an opts object
      throw new LocalError(
        "r.auth.verifyPasskeyRegistration(projectId, opts) requires { accessToken, challengeId, response }",
        "verifying passkey registration",
      );
    }
    const project = await requireProjectCredentials(this.client, projectId, "verifying passkey registration");

    const body: Record<string, unknown> = {
      challenge_id: opts.challengeId,
      response: opts.response,
    };
    if (opts.label) body.label = opts.label;

    return this.client.request<PasskeyRecord>("/auth/v1/passkeys/register/verify", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${opts.accessToken}`,
      },
      body,
      context: "verifying passkey registration",
    });
  }

  /** Create WebAuthn login options. */
  async createPasskeyLoginOptions(projectId: string, opts: PasskeyLoginOptions): Promise<PasskeyOptionsResult> {
    if (!opts || typeof opts !== "object") {
      // local-check: argument — createPasskeyLoginOptions needs an opts object
      throw new LocalError(
        "r.auth.createPasskeyLoginOptions(projectId, opts) requires { appOrigin }",
        "creating passkey login options",
      );
    }
    const project = await requireProjectCredentials(this.client, projectId, "creating passkey login options");

    const body: Record<string, unknown> = { app_origin: opts.appOrigin };
    if (opts.email) body.email = opts.email;

    return this.client.request<PasskeyOptionsResult>("/auth/v1/passkeys/login/options", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.anon_key}`,
      },
      body,
      context: "creating passkey login options",
    });
  }

  /** Verify a WebAuthn login assertion and return a normal auth session. */
  async verifyPasskeyLogin(projectId: string, opts: PasskeyLoginVerifyOptions): Promise<AuthSessionResult> {
    gateSecret(this.client, "auth.verifyPasskeyLogin", projectId, opts);
    if (!opts || typeof opts !== "object") {
      // local-check: argument — verifyPasskeyLogin needs an opts object
      throw new LocalError(
        "r.auth.verifyPasskeyLogin(projectId, opts) requires { challengeId, response }",
        "verifying passkey login",
      );
    }
    const project = await requireProjectCredentials(this.client, projectId, "verifying passkey login");

    return this.client.request<AuthSessionResult>("/auth/v1/passkeys/login/verify", {
      method: "POST",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.anon_key}`,
      },
      body: {
        challenge_id: opts.challengeId,
        response: opts.response,
      },
      context: "verifying passkey login",
    });
  }

  /** List the authenticated user's active passkeys. */
  async listPasskeys(projectId: string, opts: PasskeyListOptions): Promise<{ passkeys: PasskeyRecord[] }> {
    gateSecret(this.client, "auth.listPasskeys", projectId, opts);
    if (!opts || typeof opts !== "object") {
      // local-check: argument — listPasskeys needs an opts object
      throw new LocalError(
        "r.auth.listPasskeys(projectId, opts) requires { accessToken }",
        "listing passkeys",
      );
    }
    const project = await requireProjectCredentials(this.client, projectId, "listing passkeys");

    return this.client.request<{ passkeys: PasskeyRecord[] }>("/auth/v1/passkeys", {
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${opts.accessToken}`,
      },
      context: "listing passkeys",
      withAuth: false,
    });
  }

  /** Delete one authenticated-user passkey by id. */
  async deletePasskey(projectId: string, opts: PasskeyDeleteOptions): Promise<void> {
    gateSecret(this.client, "auth.deletePasskey", projectId, opts);
    if (!opts || typeof opts !== "object") {
      // local-check: argument — deletePasskey needs an opts object
      throw new LocalError(
        "r.auth.deletePasskey(projectId, opts) requires { accessToken, passkeyId }",
        "deleting passkey",
      );
    }
    const project = await requireProjectCredentials(this.client, projectId, "deleting passkey");

    await this.client.request<unknown>(`/auth/v1/passkeys/${encodeURIComponent(opts.passkeyId)}`, {
      method: "DELETE",
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${opts.accessToken}`,
      },
      context: "deleting passkey",
    });
  }

  /**
   * Give Run402 the project's Sign in with Apple key, replacing any
   * (`POST /projects/v1/:project_id/auth/providers/apple`). Run402 holds it
   * encrypted, signs a short client secret from it for each call to Apple,
   * and never returns it. It consumes a secret, so the MCP sandbox refuses it
   * with `SECRET_REQUIRES_CLI` naming `run402 auth apple-key set`.
   */
  async setAppleKey(projectId: string, key: AppleSignInKeyInput): Promise<AppleSignInKey> {
    gateSecret(this.client, "auth.setAppleKey", projectId);
    // local-check: argument — setAppleKey needs the projectId for its URL
    if (!projectId) throw new LocalError("auth.setAppleKey requires a projectId", "setting the Sign in with Apple key");
    if (!key || typeof key.teamId !== "string" || typeof key.keyId !== "string" || typeof key.p8 !== "string") {
      // local-check: argument — setAppleKey needs { teamId, keyId, p8 } strings
      throw new LocalError(
        "auth.setAppleKey requires { teamId, keyId, p8 } (p8 is the .p8 file's text)",
        "setting the Sign in with Apple key",
      );
    }
    return this.client.request<AppleSignInKey>(appleKeyPath(projectId), {
      method: "POST",
      body: { team_id: key.teamId, key_id: key.keyId, private_key: key.p8 },
      projectKeyFallback: projectId,
      context: "setting the Sign in with Apple key",
    });
  }

  /** Sign in with Apple on a project: the key's public fields, the phone apps, the notification URL, what is missing, and the web. */
  async appleKeyStatus(projectId: string): Promise<AppleSignInStatus> {
    // local-check: argument — appleKeyStatus needs the projectId for its URL
    if (!projectId) throw new LocalError("auth.appleKeyStatus requires a projectId", "reading Sign in with Apple");
    return this.client.request<AppleSignInStatus>(appleKeyPath(projectId), {
      projectKeyFallback: projectId,
      context: "reading Sign in with Apple",
    });
  }

  /**
   * Sign people in with Apple on the project's websites: the Services ID, and
   * the host Apple returns to (`PATCH /projects/v1/:project_id/auth/providers/apple`).
   * The project must hold its Sign in with Apple key first
   * (`run402 auth apple-key set`), which signs for the Services ID too. A
   * website then links to `/auth/sign-in/oauth/apple/start?returnTo=…` on its
   * own host. `servicesId: null` turns it off.
   */
  async setAppleWebClient(projectId: string, client: AppleWebClientInput): Promise<AppleWebClientSet> {
    // local-check: argument — setAppleWebClient needs the projectId for its URL
    if (!projectId) throw new LocalError("auth.setAppleWebClient requires a projectId", "setting the Apple web client");
    if (client?.servicesId === undefined && client?.callbackHost === undefined) {
      // local-check: argument — setAppleWebClient needs something to change
      throw new LocalError("auth.setAppleWebClient requires { servicesId } or { callbackHost } (servicesId: null turns it off)", "setting the Apple web client");
    }
    const body: Record<string, string | null> = {};
    if (client.servicesId !== undefined) body.services_id = client.servicesId;
    if (client.callbackHost !== undefined) body.callback_host = client.callbackHost;
    return this.client.request<AppleWebClientSet>(appleKeyPath(projectId), {
      method: "PATCH",
      body,
      projectKeyFallback: projectId,
      context: "setting the Apple web client",
    });
  }

  /** Remove the project's Sign in with Apple key, and with it the web's Services ID. `{ removed: false }` when none was set. */
  async removeAppleKey(projectId: string): Promise<{ removed: boolean }> {
    // local-check: argument — removeAppleKey needs the projectId for its URL
    if (!projectId) throw new LocalError("auth.removeAppleKey requires a projectId", "removing the Sign in with Apple key");
    return this.client.request<{ removed: boolean }>(appleKeyPath(projectId), {
      method: "DELETE",
      projectKeyFallback: projectId,
      context: "removing the Sign in with Apple key",
    });
  }

  /**
   * Give Run402 the project's own Google web client, replacing any
   * (`POST /projects/v1/:project_id/auth/providers/google`). Web Google
   * sign-in then runs through it, so Google's screen shows the app's own name,
   * logo and policy links. Run402 checks the pair with Google before storing
   * it, holds the secret encrypted, and never returns it. It consumes a
   * secret, so the MCP sandbox refuses it with `SECRET_REQUIRES_CLI` naming
   * `run402 auth google-client set`.
   */
  async setGoogleClient(projectId: string, client: GoogleClientInput): Promise<GoogleClient> {
    gateSecret(this.client, "auth.setGoogleClient", projectId);
    // local-check: argument — setGoogleClient needs the projectId for its URL
    if (!projectId) throw new LocalError("auth.setGoogleClient requires a projectId", "setting the Google client");
    if (!client || typeof client.clientId !== "string" || typeof client.clientSecret !== "string") {
      // local-check: argument — setGoogleClient needs { clientId, clientSecret } strings
      throw new LocalError(
        "auth.setGoogleClient requires { clientId, clientSecret } (web.client_id and web.client_secret of the downloaded JSON)",
        "setting the Google client",
      );
    }
    const body: Record<string, string> = { client_id: client.clientId, client_secret: client.clientSecret };
    if (client.callbackHost !== undefined) body.callback_host = client.callbackHost;
    return this.client.request<GoogleClient>(googleClientPath(projectId), {
      method: "POST",
      body,
      projectKeyFallback: projectId,
      context: "setting the Google client",
    });
  }

  /** Web Google sign-in on a project: the client's public fields, the redirect URIs to register, and the next step. */
  async googleClientStatus(projectId: string): Promise<GoogleClientStatus> {
    // local-check: argument — googleClientStatus needs the projectId for its URL
    if (!projectId) throw new LocalError("auth.googleClientStatus requires a projectId", "reading the Google client");
    return this.client.request<GoogleClientStatus>(googleClientPath(projectId), {
      projectKeyFallback: projectId,
      context: "reading the Google client",
    });
  }

  /** Remove the project's Google client; web sign-in returns to Run402's shared client. `{ removed: false }` when none was set. */
  async removeGoogleClient(projectId: string): Promise<{ removed: boolean }> {
    // local-check: argument — removeGoogleClient needs the projectId for its URL
    if (!projectId) throw new LocalError("auth.removeGoogleClient requires a projectId", "removing the Google client");
    return this.client.request<{ removed: boolean }>(googleClientPath(projectId), {
      method: "DELETE",
      projectKeyFallback: projectId,
      context: "removing the Google client",
    });
  }

  /** List configured auth providers for a project. Uses the project's anon key. */
  async providers(projectId: string): Promise<AuthProvidersResult> {
    const project = await requireProjectCredentials(this.client, projectId, "listing auth providers");

    const result = await this.client.request<Omit<AuthProvidersResult, "magic_link"> & {
      magic_link: { enabled: boolean; delivery_modes?: EmailAuthDelivery[] };
    }>("/auth/v1/providers", {
      headers: {
        apikey: project.anon_key,
        Authorization: `Bearer ${project.anon_key}`,
      },
      context: "listing auth providers",
      withAuth: false,
    });
    return {
      ...result,
      magic_link: {
        enabled: result.magic_link.enabled,
        deliveryModes: result.magic_link.delivery_modes ?? ["link"],
      },
    };
  }

  /** Promote a user (by email) to `project_admin`. Requires service key. */
  async promote(projectId: string, email: string): Promise<void> {
    const project = await requireProjectCredentials(this.client, projectId, "promoting user");

    await this.client.request<unknown>(
      `/projects/v1/admin/${projectId}/promote-user`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${project.service_key}` },
        body: { email },
        context: "promoting user",
      },
    );
  }

  /** Demote a user (by email) from `project_admin` back to the default role. */
  async demote(projectId: string, email: string): Promise<void> {
    const project = await requireProjectCredentials(this.client, projectId, "demoting user");

    await this.client.request<unknown>(
      `/projects/v1/admin/${projectId}/demote-user`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${project.service_key}` },
        body: { email },
        context: "demoting user",
      },
    );
  }
}
