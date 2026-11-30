/**
 * A real project user's session under `astro dev`: `run402 dev --login <email>`.
 *
 * The session itself (its file, the refresh under a lock, the data-plane
 * token the gateway mints for the user) is owned by `@run402/sdk/node`'s
 * dev-session module; this package has no copy of it. `run402 dev --login`
 * hands the dev server two environment variables: the session file's path,
 * and the URL of the SDK module inside the CLI that wrote it, so the code
 * that reads the file is the code that wrote it and an app needs no SDK of
 * its own. Without the second, the `@run402/sdk` peer is used.
 *
 * What is here is the adapter's half: turning what the module answers into
 * the request context the dev-session handler runs a request with.
 */

import type { DevTestSession } from "./dev-session.js";

/** The environment variable `run402 dev --login` sets for the `astro dev` child: a path. */
export const DEV_SESSION_FILE_ENV = "RUN402_DEV_SESSION_FILE";
/** The URL of the dev-session module to load: the `@run402/sdk/node` inside the CLI that started the server. */
export const DEV_SESSION_MODULE_ENV = "RUN402_DEV_SESSION_MODULE";

/** The part of a stored sign-in this adapter reads. */
export interface DevSignIn {
  project_id: string;
  target: "live" | "branch";
  user: { id: string; email: string; email_verified: boolean };
  access_token: string;
  /** ISO-8601. */
  access_expires_at: string;
  /** ISO-8601. */
  signed_in_at: string;
}

/** What the module answers for one request. */
export type DevSessionAnswer = { signIn: DevSignIn; actorToken: string } | { unavailable: string } | null;

/** The part of `@run402/sdk/node` this module calls. */
export interface DevSessionModule {
  openDevSession(opts: { path: string; anonKey: string; serviceKey?: string }): { current(): Promise<DevSessionAnswer> };
}

/**
 * Load the dev-session module: the one `run402 dev` named, else the
 * `@run402/sdk` peer. Throws with what to do when neither is there.
 */
export async function loadDevSessionModule(
  env: Record<string, string | undefined>,
  load: (id: string) => Promise<unknown> = (id) => import(/* @vite-ignore */ id),
): Promise<DevSessionModule> {
  const named = env[DEV_SESSION_MODULE_ENV];
  let mod: unknown;
  try {
    mod = await load(named || "@run402/sdk/node");
  } catch (err) {
    throw new Error(
      named
        ? `the dev-session module run402 dev named could not be loaded (${named}): ${err instanceof Error ? err.message : String(err)}`
        : "no dev-session module: start the server with `run402 dev --login` (run402 4.163.0 or later), or install @run402/sdk",
    );
  }
  if (typeof (mod as Partial<DevSessionModule> | null)?.openDevSession !== "function") {
    throw new Error("the installed run402 has no dev-session module: update the run402 CLI (4.163.0 or later)");
  }
  return mod as DevSessionModule;
}

/** The access token's own claims. The gateway minted them; nothing here trusts them for access. */
export function tokenClaims(accessToken: string): Record<string, unknown> {
  const payload = accessToken.split(".")[1];
  if (!payload) return {};
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return claims && typeof claims === "object" ? (claims as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The sign-in in the shape the dev-session handler runs requests with. What
 * `db()` forwards is the gateway's actor token for the user, never the
 * user's own access token; whether the user is a test user is what their
 * token says, never assumed.
 */
export function signInSession(signIn: DevSignIn, actorToken: string): DevTestSession {
  const claims = tokenClaims(signIn.access_token);
  const amr = Array.isArray(claims.amr) ? claims.amr.filter((m): m is string => typeof m === "string") : [];
  const authTime = typeof claims.auth_time === "number" ? claims.auth_time * 1000 : Date.parse(signIn.signed_in_at);
  return {
    project_id: signIn.project_id,
    user: {
      id: signIn.user.id,
      label: signIn.user.email,
      email: signIn.user.email,
      email_verified: signIn.user.email_verified,
    },
    session: {
      session_id: `dev_${signIn.user.id}`,
      amr,
      auth_time: new Date(Number.isNaN(authTime) ? 0 : authTime).toISOString(),
    },
    access_token: actorToken,
    expires_at: signIn.access_expires_at,
    is_test: claims.is_test === true,
  };
}
