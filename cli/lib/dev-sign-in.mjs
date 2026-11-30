/**
 * run402 dev --login <email> — a real project user's sign-in for the local
 * dev server.
 *
 * The user signs in through the project's own emailed code; nothing is
 * minted with the service key. What the token endpoint answers is stored
 * under the CLI's base config directory (never the project directory), one
 * file per project and email, mode 0600. The @run402/astro dev-session
 * middleware is handed that file's path and keeps it fresh itself, so a
 * later `run402 dev --login` reuses it with no new ceremony.
 *
 * A branch is its own project with its own copied users, so a sign-in for
 * `--branch` is a separate file from the parent's.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigBaseDir } from "../core-dist/config.js";

/** The variable the @run402/astro adapter reads under `astro dev`: a path, never a token. */
export const DEV_SESSION_FILE_ENV = "RUN402_DEV_SESSION_FILE";

/** The one reusable branch `run402 dev --branch` finds, renews or creates. */
export const DEV_BRANCH_NAME = "dev";

/** A stored session is reused while its access token has at least this left; otherwise it is refreshed first. */
const REUSE_AHEAD_MS = 120_000;
/** Renew the dev branch when it would expire within this. */
const BRANCH_RENEW_AHEAD_MS = 24 * 3_600_000;

const emailKey = (email) => createHash("sha256").update(String(email).trim().toLowerCase()).digest("hex").slice(0, 16);

export function devSessionsDir(projectId) {
  return join(getConfigBaseDir(), "dev-sessions", projectId);
}
export function devSessionPath(projectId, email) {
  return join(devSessionsDir(projectId), `${emailKey(email)}.json`);
}
function pendingPath(projectId, email) {
  return join(devSessionsDir(projectId), `${emailKey(email)}.pending.json`);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function writePrivate(path, value) {
  const dir = join(path, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** A local failure with the CLI's error shape; `dev.mjs` hands it to `fail()`. */
export class DevSignInError extends Error {
  constructor(fields) {
    super(fields.message);
    this.fields = fields;
  }
}

function stored(path, projectId) {
  const v = readJson(path);
  const ok =
    v && v.version === 1 && v.project_id === projectId &&
    typeof v.access_token === "string" && typeof v.refresh_token === "string" &&
    typeof v.user?.id === "string" && typeof v.user?.email === "string" &&
    !Number.isNaN(Date.parse(v.access_expires_at));
  return ok ? v : null;
}

function fromTokens({ projectId, parentProjectId, apiBase, target, tokens, now, signedInAt }) {
  return {
    version: 1,
    project_id: projectId,
    // A branch's sign-in names the project it is a branch of, so `--logout` on the parent finds it.
    ...(parentProjectId ? { parent_project_id: parentProjectId } : {}),
    api_base: apiBase,
    target,
    user: {
      id: tokens.user.id,
      email: tokens.user.email,
      email_verified: tokens.user.email_verified_at != null,
    },
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    access_expires_at: new Date(now + (tokens.expires_in ?? 3600) * 1000).toISOString(),
    signed_in_at: signedInAt ?? new Date(now).toISOString(),
  };
}

const sameEmail = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/** The command that completes or repeats this sign-in, for hints and next actions. */
export function loginCommand({ email, target, branchProjectId, code }) {
  const where = target === "branch" ? (branchProjectId ? `--branch ${branchProjectId}` : "--branch") : "--live";
  return `run402 dev --login ${email} ${where}${code ? ` --code ${code}` : ""}`;
}

/**
 * Sign in, or reuse a stored sign-in. Returns
 *   { status: "signed_in", path, session, reused }           the dev server can start
 *   { status: "code_sent", email, command, challenge_id }     no terminal: run `command` with the code
 *
 * `prompt` is the terminal's question (absent when there is no terminal);
 * `code` is `--code`. The SDK client must carry the keys of `projectId`.
 */
export async function devSignIn({ sdk, projectId, parentProjectId, apiBase, email, target, branchProjectId, code, prompt, now = Date.now() }) {
  const path = devSessionPath(projectId, email);
  const pending = pendingPath(projectId, email);

  if (!code) {
    const kept = stored(path, projectId);
    if (kept && sameEmail(kept.user.email, email)) {
      if (Date.parse(kept.access_expires_at) - now > REUSE_AHEAD_MS) {
        const session = { ...kept, target };
        writePrivate(path, session);
        return { status: "signed_in", path, session, reused: true };
      }
      try {
        const tokens = await sdk.auth.refreshSession(projectId, kept.refresh_token);
        const session = fromTokens({ projectId, parentProjectId, apiBase, target, tokens, now, signedInAt: kept.signed_in_at });
        writePrivate(path, session);
        return { status: "signed_in", path, session, reused: true };
      } catch (err) {
        // The stored session is over (expired, revoked, or spent): a new ceremony replaces it.
        if (err?.status !== 400 && err?.status !== 401) throw err;
        rmSync(path, { force: true });
      }
    }
  }

  let challengeId;
  let theCode = code;
  if (theCode) {
    const waiting = readJson(pending);
    if (!waiting?.challenge_id) {
      throw new DevSignInError({
        code: "DEV_LOGIN_NO_PENDING_CODE",
        message: `No code is waiting for ${email} on ${projectId}.`,
        hint: `Send one first: ${loginCommand({ email, target, branchProjectId })}`,
        next_actions: [{ type: "authenticate", command: loginCommand({ email, target, branchProjectId }), why: "Sends the sign-in code to the address." }],
      });
    }
    challengeId = waiting.challenge_id;
  } else {
    const sent = await sdk.auth.requestMagicLink(projectId, { email, delivery: "code" });
    challengeId = sent.challengeId;
    if (!challengeId) {
      throw new DevSignInError({
        code: "DEV_LOGIN_CODE_UNAVAILABLE",
        message: `The project did not send a sign-in code to ${email}.`,
        hint: "The project's auth answers email sign-in with a link only. Emailed codes are what `run402 dev --login` signs in with.",
      });
    }
    writePrivate(pending, { challenge_id: challengeId, email, requested_at: new Date(now).toISOString() });
    if (!prompt) {
      const command = loginCommand({ email, target, branchProjectId, code: "<code>" });
      return { status: "code_sent", email, challenge_id: challengeId, command };
    }
    theCode = String(await prompt(`Code sent to ${email}: `)).trim();
  }

  const tokens = await sdk.auth.verifyEmailCode(projectId, { challengeId, code: theCode });
  rmSync(pending, { force: true });
  const session = fromTokens({ projectId, parentProjectId, apiBase, target, tokens, now });
  writePrivate(path, session);
  return { status: "signed_in", path, session, reused: false };
}

/**
 * End the stored sign-ins of a project and of its branches (one email, or
 * all): the refresh token stops working at the gateway and the file is
 * deleted. `sdkFor(projectId)` gives a client holding that project's keys. A
 * gateway failure still deletes the local file and is reported per entry.
 */
export async function devSignOut({ sdkFor, projectId, email }) {
  const root = join(getConfigBaseDir(), "dev-sessions");
  const dirs = existsSync(root) ? readdirSync(root) : [];
  const ended = [];
  for (const dir of dirs) {
    const names = readdirSync(join(root, dir)).filter((n) => n.endsWith(".json") && !n.endsWith(".pending.json"));
    for (const name of names) {
      const path = join(root, dir, name);
      const session = stored(path, dir);
      if (!session) continue;
      if (session.project_id !== projectId && session.parent_project_id !== projectId) continue;
      if (email && !sameEmail(session.user.email, email)) continue;
      let revoked = true;
      try {
        await sdkFor(session.project_id).auth.endSession(session.project_id, session.refresh_token);
      } catch {
        revoked = false;
      }
      rmSync(path, { force: true });
      rmSync(`${path}.lock`, { force: true });
      ended.push({ project_id: session.project_id, email: session.user.email, target: session.target, revoked });
    }
  }
  if (email) rmSync(pendingPath(projectId, email), { force: true });
  return ended;
}

/**
 * The branch `run402 dev --branch` runs against: the one named, else the
 * active branch called `dev` (renewed when it expires within a day), else a
 * new one from a fresh live capture. Returns its id, keys and expiry.
 *
 * `sdk` signs as the wallet (branches are an owner or developer action);
 * the branch's keys come from the create answer or the local keystore.
 */
export async function resolveDevBranch({ sdk, parentProjectId, branchProjectId, now = Date.now(), say = () => {} }) {
  const { branches } = await sdk.branches.list(parentProjectId);
  const active = branches.filter((b) => b.status === "active");
  let branch = branchProjectId
    ? active.find((b) => b.branch_project_id === branchProjectId)
    : active.find((b) => b.name === DEV_BRANCH_NAME);
  if (branchProjectId && !branch) {
    throw new DevSignInError({
      code: "DEV_BRANCH_NOT_FOUND",
      message: `${branchProjectId} is not an active branch of ${parentProjectId}.`,
      hint: `List them with 'run402 branches list --project ${parentProjectId}', or run 'run402 dev --branch' to use the '${DEV_BRANCH_NAME}' branch.`,
    });
  }
  let created = false;
  let keys = null;
  if (!branch) {
    say(`  branch: creating '${DEV_BRANCH_NAME}' from a fresh capture of ${parentProjectId} …`);
    const made = await sdk.branches.create(parentProjectId, { name: DEV_BRANCH_NAME });
    branch = made;
    keys = { anon_key: made.anon_key, service_key: made.service_key };
    created = true;
  } else if (Date.parse(branch.expires_at) - now < BRANCH_RENEW_AHEAD_MS) {
    branch = { ...branch, ...(await sdk.branches.renew(parentProjectId, branch.branch_project_id)) };
  }
  if (!keys) keys = await sdk.credentials?.getProjectCredentials?.(branch.branch_project_id) ?? null;
  if (!keys?.anon_key || !keys?.service_key) {
    throw new DevSignInError({
      code: "DEV_BRANCH_KEYS_MISSING",
      message: `This machine does not hold the keys of branch ${branch.branch_project_id}.`,
      hint: `Export them with 'run402 credentials project-keys export --project ${branch.branch_project_id} --reveal', or delete the branch ('run402 branches delete ${branch.branch_project_id} --project ${parentProjectId}') and run 'run402 dev --branch' again to create one here.`,
    });
  }
  return {
    branch_project_id: branch.branch_project_id,
    parent_project_id: parentProjectId,
    name: branch.name,
    expires_at: branch.expires_at,
    email_mode: branch.email_mode,
    created,
    keys: { anon_key: keys.anon_key, service_key: keys.service_key },
  };
}
