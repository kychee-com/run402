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
import { DEV_SESSION_FILE_ENV, loadDevSessionModule, signInSession } from "./dev-sign-in.js";

const isDev = (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;
const raw = process.env[DEV_TEST_SESSION_ENV];
const file = process.env[DEV_SESSION_FILE_ENV];
const run = runWithContext as unknown as RunWithContext;

function signedIn(path: string) {
  // One source for the life of the server. A module that cannot be loaded makes every request anonymous, said once.
  const source = loadDevSessionModule(process.env).then(
    (mod) => mod.openDevSession({ path, anonKey: process.env.RUN402_ANON_KEY ?? "", serviceKey: process.env.RUN402_SERVICE_KEY }),
    (err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }),
  );
  let again: string | undefined;
  return createDevSessionHandler({
    runWithContext: run,
    get signInAgain() {
      return again;
    },
    source: async () => {
      const opened = await source;
      if ("failed" in opened) return { unavailable: opened.failed };
      const now = await opened.current();
      if (!now || "unavailable" in now) return now;
      again = `run402 dev --login ${now.signIn.user.email} --${now.signIn.target}`;
      return {
        session: signInSession(now.signIn, now.actorToken),
        headers: { user: now.signIn.user.email, target: now.signIn.target },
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
