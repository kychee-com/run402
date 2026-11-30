/**
 * Astro middleware entry for `run402 dev --as <label>` (see dev-session.ts)
 * and `run402 dev --login <email>` (see dev-sign-in.ts).
 *
 * Registered by the adapter only under `astro dev`. The `import.meta.env.DEV`
 * check is a second fence: Vite sets it to `false` in every build, so even a
 * build that somehow reached this module would serve requests untouched.
 */

import { runWithContext } from "@run402/functions";

import {
  createDevSessionHandler,
  DEV_TEST_SESSION_ENV,
  parseDevTestSession,
  type RunWithContext,
} from "./dev-session.js";
import { createActorTokenSource, createSignInSource, DEV_SESSION_FILE_ENV, signInSession } from "./dev-sign-in.js";

const isDev = (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;
const raw = process.env[DEV_TEST_SESSION_ENV];
const file = process.env[DEV_SESSION_FILE_ENV];
const run = runWithContext as unknown as RunWithContext;

function signedIn(path: string) {
  const anonKey = process.env.RUN402_ANON_KEY ?? "";
  const source = createSignInSource({ path, anonKey });
  const actorTokens = createActorTokenSource({ anonKey });
  let again: string | undefined;
  return createDevSessionHandler({
    runWithContext: run,
    get signInAgain() {
      return again;
    },
    source: async () => {
      const signIn = await source.current();
      if (!signIn) return null;
      again = `run402 dev --login ${signIn.user.email} --${signIn.target}`;
      // db() never forwards the sign-in's own access token: see createActorTokenSource.
      const actorToken = await actorTokens.tokenFor(signIn);
      if (!actorToken) {
        return { unavailable: `the gateway gave no data-plane token for ${signIn.user.email} (POST /auth/v1/actor-token)` };
      }
      return {
        session: signInSession(signIn, actorToken),
        headers: { user: signIn.user.email, target: signIn.target },
      };
    },
  });
}

const handle = !isDev
  ? null
  : file
    ? signedIn(file)
    : raw
      ? createDevSessionHandler({ session: parseDevTestSession(raw), runWithContext: run })
      : null;

export function onRequest(
  context: { request: Request },
  next: () => Promise<Response>,
): Promise<Response> {
  return handle ? handle(context.request, next) : next();
}
