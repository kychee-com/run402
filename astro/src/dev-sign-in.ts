/**
 * A real project user's session under `astro dev`: `run402 dev --login <email>`.
 *
 * `run402 dev --login` signs the developer in through the project's own
 * sign-in ceremony (the emailed code) and stores what the token endpoint
 * answered in a file under the CLI's config directory, readable only by its
 * owner. The dev server is handed the file's path in one environment
 * variable, never a token: Astro can outlive the `run402 dev` that started
 * it, and the access token lives an hour, so the server reads the file on
 * each request and refreshes it itself with the user's own refresh token.
 *
 * Refresh tokens are single-use. Two dev servers of one project share one
 * file, so a refresh happens under a lock file and re-reads the session
 * first: whoever comes second finds it already fresh and spends nothing.
 *
 * Nothing here reaches the browser, and no service key takes part.
 */

import { closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";

import type { DevTestSession } from "./dev-session.js";

/** The environment variable `run402 dev --login` sets for the `astro dev` child: a path. */
export const DEV_SESSION_FILE_ENV = "RUN402_DEV_SESSION_FILE";

/** Refresh when the access token has less than this left. */
const REFRESH_AHEAD_MS = 120_000;
/** A lock file older than this belonged to a server that died mid-refresh. */
const STALE_LOCK_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 50;

/** What `run402 dev --login` stores. Field names are the CLI's contract with this adapter. */
export interface DevSignIn {
  version: 1;
  project_id: string;
  api_base: string;
  /** Where local code writes: the live project, or a branch of it. */
  target: "live" | "branch";
  user: { id: string; email: string; email_verified: boolean };
  access_token: string;
  refresh_token: string;
  /** ISO-8601. */
  access_expires_at: string;
  /** ISO-8601. */
  signed_in_at: string;
}

/** Parse a stored sign-in; `null` for anything `run402 dev --login` did not write. */
export function parseDevSignIn(raw: string): DevSignIn | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const v = value as Partial<DevSignIn> | null;
  const ok =
    !!v &&
    v.version === 1 &&
    typeof v.project_id === "string" &&
    typeof v.api_base === "string" &&
    (v.target === "live" || v.target === "branch") &&
    typeof v.user?.id === "string" &&
    typeof v.user.email === "string" &&
    typeof v.access_token === "string" &&
    typeof v.refresh_token === "string" &&
    typeof v.access_expires_at === "string" &&
    !Number.isNaN(Date.parse(v.access_expires_at));
  return ok ? (v as DevSignIn) : null;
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
 * The stored sign-in in the shape the dev-session handler runs requests with.
 * Whether the user is a test user is what the token says, never assumed.
 */
export function signInSession(signIn: DevSignIn, actorToken?: string): DevTestSession {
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
    // What db() forwards. The caller passes the gateway's actor token; the
    // sign-in's own access token is the fallback only for tests of this shape.
    access_token: actorToken ?? signIn.access_token,
    expires_at: signIn.access_expires_at,
    is_test: claims.is_test === true,
  };
}

export interface SignInSource {
  /** The stored sign-in with a usable access token, or `null` when there is none and it cannot be refreshed. */
  current(): Promise<DevSignIn | null>;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Write the session beside itself and rename over it, so a reader never sees half a file. */
export function writeDevSignIn(path: string, signIn: DevSignIn): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(signIn, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * The session file as a source that keeps itself fresh. `fetchImpl`, `now`
 * and `wait` are passed in so the refresh and its lock can be tested without
 * a network or a clock.
 */
export function createSignInSource(opts: {
  path: string;
  anonKey: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}): SignInSource {
  const now = opts.now ?? Date.now;
  const wait = opts.wait ?? sleep;
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  const lockPath = `${opts.path}.lock`;
  let inflight: Promise<DevSignIn | null> | null = null;
  /** The refresh token the gateway refused; a new sign-in writes a different one. */
  let refused: string | null = null;

  const read = (): DevSignIn | null => {
    try {
      return parseDevSignIn(readFileSync(opts.path, "utf8"));
    } catch {
      return null;
    }
  };
  const fresh = (s: DevSignIn) => Date.parse(s.access_expires_at) - now() > REFRESH_AHEAD_MS;
  const usable = (s: DevSignIn) => Date.parse(s.access_expires_at) > now();

  async function lock(): Promise<() => void> {
    const deadline = now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        closeSync(openSync(lockPath, "wx", 0o600));
        return () => {
          try {
            unlinkSync(lockPath);
          } catch {
            // already gone
          }
        };
      } catch {
        let stale = false;
        try {
          stale = now() - statSync(lockPath).mtimeMs > STALE_LOCK_MS;
        } catch {
          // the holder released between our open and our stat: try again
          continue;
        }
        if (stale || now() >= deadline) {
          try {
            unlinkSync(lockPath);
          } catch {
            // someone else took it over
          }
          continue;
        }
        await wait(LOCK_POLL_MS);
      }
    }
  }

  async function refresh(): Promise<DevSignIn | null> {
    const release = await lock();
    try {
      const stored = read();
      if (!stored) return null;
      // Another dev server of this project refreshed while we waited for the lock.
      if (fresh(stored)) return stored;
      if (stored.refresh_token === refused) return usable(stored) ? stored : null;
      let res: Awaited<ReturnType<FetchLike>>;
      try {
        res = await fetchImpl(`${stored.api_base}/auth/v1/token?grant_type=refresh_token`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            apikey: opts.anonKey,
            authorization: `Bearer ${opts.anonKey}`,
          },
          body: JSON.stringify({ refresh_token: stored.refresh_token }),
        });
      } catch {
        // The network, not the session: keep serving while the access token lasts.
        return usable(stored) ? stored : null;
      }
      if (res.status === 400 || res.status === 401) {
        refused = stored.refresh_token;
        return usable(stored) ? stored : null;
      }
      if (!res.ok) return usable(stored) ? stored : null;
      const body = (await res.json()) as {
        access_token?: unknown;
        refresh_token?: unknown;
        expires_in?: unknown;
        user?: { email_verified_at?: unknown };
      };
      if (typeof body.access_token !== "string" || typeof body.refresh_token !== "string") {
        return usable(stored) ? stored : null;
      }
      const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 3600;
      const next: DevSignIn = {
        ...stored,
        access_token: body.access_token,
        refresh_token: body.refresh_token,
        access_expires_at: new Date(now() + expiresIn * 1000).toISOString(),
        user: {
          ...stored.user,
          email_verified: body.user ? body.user.email_verified_at != null : stored.user.email_verified,
        },
      };
      writeDevSignIn(opts.path, next);
      return next;
    } finally {
      release();
    }
  }

  return {
    async current() {
      const stored = read();
      if (!stored) return null;
      if (fresh(stored)) return stored;
      inflight ??= refresh().finally(() => {
        inflight = null;
      });
      return inflight;
    },
  };
}

/** Ask for the next actor token when the cached one has less than this left. */
const ACTOR_TOKEN_AHEAD_MS = 15_000;

export interface ActorTokenSource {
  /**
   * The data-plane token for this sign-in: what the gateway hands a deployed
   * function for the same user (`POST /auth/v1/actor-token`), role always
   * `authenticated`. `null` when the gateway did not answer with one.
   */
  tokenFor(signIn: DevSignIn): Promise<string | null>;
}

/**
 * The sign-in's access token is never forwarded to the data plane: a project
 * admin's carries the `project_admin` role, which the deployed site never
 * reads the database as. Each minute the dev server exchanges it for the
 * token the gateway mints for a deployed function, and forwards that.
 */
export function createActorTokenSource(opts: {
  anonKey: string;
  fetchImpl?: FetchLike;
  now?: () => number;
}): ActorTokenSource {
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  let cached: { for: string; token: string; expiresAt: number } | null = null;
  let inflight: { for: string; promise: Promise<string | null> } | null = null;

  async function exchange(signIn: DevSignIn): Promise<string | null> {
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await fetchImpl(`${signIn.api_base}/auth/v1/actor-token`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          apikey: opts.anonKey,
          authorization: `Bearer ${signIn.access_token}`,
        },
        body: "{}",
      });
    } catch {
      return null;
    }
    if (!res.ok) return null;
    const body = (await res.json()) as { actor_token?: unknown; expires_in?: unknown };
    if (typeof body.actor_token !== "string") return null;
    const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 60;
    cached = { for: signIn.access_token, token: body.actor_token, expiresAt: now() + expiresIn * 1000 };
    return body.actor_token;
  }

  return {
    async tokenFor(signIn) {
      if (cached && cached.for === signIn.access_token && cached.expiresAt - now() > ACTOR_TOKEN_AHEAD_MS) {
        return cached.token;
      }
      if (!inflight || inflight.for !== signIn.access_token) {
        const promise = exchange(signIn).finally(() => {
          if (inflight?.promise === promise) inflight = null;
        });
        inflight = { for: signIn.access_token, promise };
      }
      return inflight.promise;
    },
  };
}
