/**
 * cli-subscriptions-binding.test.mjs — `run402 subscriptions add` with no
 * --binding reads the caller's channels and sends the rule to the one ACTIVE
 * Telegram binding (notification-channel-routing, "A rule with no binding
 * goes to the caller's one Telegram binding"). An unverified contact email,
 * no binding, or more than one, is refused before any rule is made; and
 * `contacts list` says when an unverified email is why it lists no chat.
 *
 * Run (after `npm run build`, which the root `npm test` does first):
 *   node --test cli-subscriptions-binding.test.mjs
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const tempDir = mkdtempSync(join(tmpdir(), "run402-subscriptions-cli-"));
const configDir = join(tempDir, "config");
const API = "https://test-api.run402.com";

process.env.RUN402_CONFIG_DIR = configDir;
process.env.RUN402_API_BASE = API;

const TEST_PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalError = console.error;
const originalExit = process.exit;
const originalCwd = process.cwd();

let calls = [];
let telegram = [];
let email = { address: "ops@example.com", verified: true };
let stdout = [];
let stderr = [];
let run;
let contacts;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function binding(id, status = "active", label = null) {
  return { id, recipient_email: "ops@example.com", status, chat_id: 1, chat_type: "private", chat_title: "Ops", label, consecutive_failures: 0, disabled_at: null, code_expires_at: null, created_at: "2026-12-01T00:00:00.000Z", activated_at: "2026-12-01T00:05:00.000Z" };
}

async function mockFetch(input, init) {
  const isRequest = input instanceof Request;
  const url = isRequest ? input.url : String(input);
  const method = ((isRequest ? input.method : init?.method) || "GET").toUpperCase();
  const rawBody = isRequest ? await input.clone().text() : init?.body;
  const body = rawBody ? JSON.parse(String(rawBody)) : null;
  // The wallet's balance read, on public chain endpoints: an empty wallet (an
  // error here would be retried for seconds on each of them).
  if (!url.startsWith(API)) {
    const answer = (c) => ({ jsonrpc: "2.0", id: c.id, result: `0x${"0".repeat(64)}` });
    return json(Array.isArray(body) ? body.map(answer) : answer(body));
  }
  calls.push({ url, method, body });
  if (url === `${API}/agent/v1/notifications/channels` && method === "GET") {
    return json({ email, webhook: { configured: false, url: null, secret_configured: false }, telegram });
  }
  if (url === `${API}/agent/v1/notifications/rules` && method === "POST") {
    return json({ id: "rule_1", telegram_binding_id: body.telegram_binding_id, event_types: body.event_types ?? null, enabled: true }, 201);
  }
  return json({ error: `unexpected ${method} ${url}` }, 500);
}

async function runCaptured(args, command = () => run("add", args)) {
  stdout = [];
  stderr = [];
  console.log = (...a) => stdout.push(a.join(" "));
  console.error = (...a) => stderr.push(a.join(" "));
  let threw = null;
  try {
    await command();
  } catch (err) {
    threw = err;
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { threw, out: stdout.join("\n"), err: stderr.join("\n") };
}

const rulesPosted = () => calls.filter((c) => c.url.endsWith("/agent/v1/notifications/rules") && c.method === "POST");

before(async () => {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "wallet.json"), JSON.stringify({ address: TEST_ADDRESS, privateKey: TEST_PRIVATE_KEY }));
  process.chdir(tempDir);
  globalThis.fetch = mockFetch;
  process.exit = (code) => { throw new Error(`process.exit(${code})`); };
  ({ run } = await import("./cli/lib/subscriptions.mjs"));
  ({ run: contacts } = await import("./cli/lib/contacts.mjs"));
});

after(() => {
  process.chdir(originalCwd);
  globalThis.fetch = originalFetch;
  process.exit = originalExit;
  delete process.env.RUN402_CONFIG_DIR;
  delete process.env.RUN402_API_BASE;
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  calls = [];
  telegram = [];
  email = { address: "ops@example.com", verified: true };
});

describe("run402 subscriptions add with no --binding", () => {
  it("sends the rule to the one active Telegram binding and names it on stderr", async () => {
    telegram = [binding("bnd_old", "revoked"), binding("bnd_1", "active", "alerts"), binding("bnd_new", "pending")];
    const r = await runCaptured(["--project", "prj_1", "--source", "app", "--type", "source_search_broken"]);
    assert.equal(r.threw, null, r.err);
    const posted = rulesPosted();
    assert.equal(posted.length, 1);
    assert.equal(posted[0].body.telegram_binding_id, "bnd_1");
    assert.deepEqual(posted[0].body.event_types, ["source_search_broken"]);
    assert.match(r.err, /sending to your Telegram binding bnd_1 \(alerts\)/);
    assert.equal(JSON.parse(r.out).telegram_binding_id, "bnd_1");
  });

  it("refuses with no active binding, and makes no rule", async () => {
    telegram = [binding("bnd_old", "revoked")];
    const r = await runCaptured(["--type", "x"]);
    assert.match(String(r.threw), /process\.exit\(1\)/);
    const env = JSON.parse(r.err.trim().split("\n").pop());
    assert.equal(env.code, "NO_ACTIVE_TELEGRAM_BINDING");
    assert.equal(env.next_actions[0].command, "run402 contacts connect telegram");
    assert.equal(rulesPosted().length, 0);
  });

  // The gateway lists no chat for an address the wallet has not proved, so the
  // empty list says nothing about whether the person has one.
  it("an address not verified yet is what it says, never a missing chat, and makes no rule", async () => {
    email = { address: "ops@example.com", verified: false };
    const r = await runCaptured(["--type", "x"]);
    assert.match(String(r.threw), /process\.exit\(1\)/);
    const env = JSON.parse(r.err.trim().split("\n").pop());
    assert.equal(env.code, "CONTACT_EMAIL_NOT_VERIFIED");
    assert.match(env.message, /ops@example\.com/);
    assert.deepEqual(env.details, { email: "ops@example.com", verified: false });
    assert.deepEqual(env.next_actions.map((a) => a.command), ["run402 agent verify-email", "run402 agent status"]);
    assert.doesNotMatch(r.err, /connect telegram/);
    assert.equal(rulesPosted().length, 0);
  });

  it("a wallet with no address is told to register one, and makes no rule", async () => {
    email = { address: null, verified: false };
    const r = await runCaptured(["--type", "x"]);
    assert.match(String(r.threw), /process\.exit\(1\)/);
    const env = JSON.parse(r.err.trim().split("\n").pop());
    assert.equal(env.code, "CONTACT_EMAIL_NOT_VERIFIED");
    assert.deepEqual(env.details, { email: null, verified: false });
    assert.match(env.next_actions[0].command, /^run402 agent contact --name \S+ --email \S+$/);
    assert.doesNotMatch(r.err, /connect telegram/);
    assert.equal(rulesPosted().length, 0);
  });

  it("refuses with several active bindings, listing their ids, and makes no rule", async () => {
    telegram = [binding("bnd_1", "active", "alerts"), binding("bnd_2")];
    const r = await runCaptured(["--type", "x"]);
    assert.match(String(r.threw), /process\.exit\(1\)/);
    const env = JSON.parse(r.err.trim().split("\n").pop());
    assert.equal(env.code, "TELEGRAM_BINDING_AMBIGUOUS");
    assert.deepEqual(env.details.bindings.map((b) => b.id), ["bnd_1", "bnd_2"]);
    assert.equal(rulesPosted().length, 0);
  });

  it("a named --binding is sent as given, with no read of the channels", async () => {
    const r = await runCaptured(["--binding", "bnd_9", "--type", "x"]);
    assert.equal(r.threw, null, r.err);
    assert.equal(rulesPosted()[0].body.telegram_binding_id, "bnd_9");
    assert.equal(calls.some((c) => c.url.endsWith("/notifications/channels")), false);
  });

  it("a bad flag is refused before the channels are read", async () => {
    telegram = [binding("bnd_1")];
    const r = await runCaptured(["--type", "x", "--window", "soon"]);
    assert.match(String(r.threw), /process\.exit\(1\)/);
    assert.equal(calls.length, 0);
  });

  it("--binding with --escalate-to-level is still refused: one destination", async () => {
    const r = await runCaptured(["--binding", "bnd_9", "--escalate-to-level", "1", "--project", "prj_1"]);
    assert.match(String(r.threw), /process\.exit\(1\)/);
    assert.equal(JSON.parse(r.err.trim().split("\n").pop()).code, "BAD_USAGE");
    assert.equal(calls.length, 0);
  });
});

describe("run402 contacts list and the wallet's own address", () => {
  const listed = async () => JSON.parse((await runCaptured([], () => contacts("list", []))).out);

  it("says why no chat is listed while the address is not verified", async () => {
    email = { address: "ops@example.com", verified: false };
    const { contacts: rows, warnings } = await listed();
    assert.deepEqual(rows, []);
    assert.match(warnings.join("\n"), /ops@example\.com is not verified.*run402 agent verify-email/);
  });

  it("says so when the wallet has no address", async () => {
    email = { address: null, verified: false };
    assert.match((await listed()).warnings.join("\n"), /no contact email.*run402 agent contact/);
  });

  it("says nothing of it once the address is verified", async () => {
    telegram = [binding("bnd_1")];
    const { contacts: rows, warnings } = await listed();
    assert.deepEqual(rows.map((r) => [r.kind, r.id]), [["telegram", "bnd_1"]]);
    assert.doesNotMatch((warnings ?? []).join("\n"), /verif|contact email/);
  });
});

describe("run402 subscriptions add --email", () => {
  it("makes an email rule and reads no channel: the address is the caller's own", async () => {
    const r = await runCaptured(["--email", "--project", "prj_1", "--source", "app", "--type", "circle_up,first_find", "--group-by", "lang", "--window", "86400"]);
    assert.equal(r.threw, null, r.err);
    assert.deepEqual(rulesPosted().map((c) => c.body), [{
      channel: "email", project_id: "prj_1", source: "app", event_types: ["circle_up", "first_find"], group_by: ["lang"], window_seconds: 86400,
    }]);
    assert.equal(calls.some((c) => c.url.endsWith("/notifications/channels")), false);
  });

  it("is one destination: beside --binding or --escalate-to-level it is refused before any request", async () => {
    for (const other of [["--binding", "bnd_1"], ["--escalate-to-level", "1", "--project", "prj_1"]]) {
      const r = await runCaptured(["--email", "--window", "86400", ...other]);
      assert.ok(r.threw);
      assert.match(r.err, /BAD_USAGE/);
      assert.equal(calls.length, 0);
    }
  });

  it("leaves the window to the gateway, which says why an email rule needs one", async () => {
    await runCaptured(["--email"]);
    assert.deepEqual(rulesPosted().map((c) => c.body), [{ channel: "email" }]);
  });
});
