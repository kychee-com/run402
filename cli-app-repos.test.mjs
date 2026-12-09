import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const CLI_PATH = fileURLToPath(new URL("./cli/cli.mjs", import.meta.url));
const tempDir = mkdtempSync(join(tmpdir(), "run402-app-repos-cli-"));
const configDir = join(tempDir, "config");
const API = "https://test-api.run402.com";

process.env.RUN402_CONFIG_DIR = configDir;
process.env.RUN402_API_BASE = API;

const TEST_PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SERVICE_KEY = "svc_secret_kiwi_123";
const BASE = `${API}/projects/v1/prj_kiwi/app-repos`;
const HEAD = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalError = console.error;
const originalExit = process.exit;
const originalCwd = process.cwd();

let calls = [];
let stdout = [];
let stderr = [];
let run;
let credentialTarget;
let parseCredentialInput;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function repo(name) {
  return {
    repo_name: name,
    head: HEAD,
    seq: 2,
    commit_count: 2,
    size_bytes: 512,
    size: "512 B",
    clone_url: `${BASE}/${name}.git`,
    created_at: "2026-10-27T08:00:00.000Z",
    updated_at: "2026-10-27T09:00:00.000Z",
  };
}

const LOG = {
  commits: [{
    commit: HEAD,
    parent: null,
    seq: 2,
    author: { name: "Ada", email: "u_1@users.prj_kiwi.run402.com" },
    committer: { name: "kiwi", email: "prj_kiwi@app-repos.run402.com" },
    message: "Update people/p-x.json\n\nRun402-Actor: u_1",
    committed_at: "2026-10-27T09:00:00.000Z",
    paths: ["people/p-x.json"],
    paths_total: 1,
    actor_user_id: "u_1",
  }],
  head: HEAD,
  has_more: true,
  next_cursor: "cur_2",
};

const USDC_BALANCE_HEX = "0x" + "0".repeat(58) + "03d090";

async function mockFetch(input, init) {
  const isRequest = input instanceof Request;
  const url = isRequest ? input.url : String(input);
  const method = ((isRequest ? input.method : init?.method) || "GET").toUpperCase();
  const headers = Object.fromEntries(new Headers(isRequest ? input.headers : (init?.headers ?? {})).entries());
  if (!url.startsWith(API)) {
    return json({ jsonrpc: "2.0", id: 1, result: USDC_BALANCE_HEX });
  }
  const rawBody = isRequest ? await input.clone().text() : init?.body;
  const body = rawBody ? JSON.parse(rawBody) : undefined;
  calls.push({ url, method, headers, body });
  if (url === BASE && method === "GET") return json({ app_repos: [repo("default")] });
  if (url === BASE && method === "POST") return json(repo(body.repo_name), 201);
  if (url === `${BASE}/taken` && method === "GET") return json(repo("taken"));
  if (url === `${BASE}/user-42?confirm=user-42` && method === "DELETE") return json({ deleted: true, repo_name: "user-42" });
  if (url === `${BASE}/default?confirm=default` && method === "DELETE") {
    return json({ code: "APP_REPO_DEFAULT_UNDELETABLE", message: "The default app repo cannot be deleted." }, 403);
  }
  if (url.startsWith(`${BASE}/default/commits`) && method === "GET") return json(LOG);
  if (url === `${BASE}/default/files/site.json` || url === `${BASE}/notes/files/site.json?at=${HEAD}`) {
    return new Response('{"title":"Kiwi"}\n', { status: 200, headers: { "content-type": "application/json", etag: '"b1"', "x-run402-commit": HEAD } });
  }
  if (url === `${BASE}/default/files/logo.bin`) {
    return new Response(new Uint8Array([0xff, 0x00, 0xfe]), { status: 200, headers: { "content-type": "application/octet-stream", etag: '"b2"', "x-run402-commit": HEAD } });
  }
  if (url === `${BASE}/default/files/missing.txt`) {
    return json({ code: "APP_REPO_PATH_NOT_FOUND", message: "No file at missing.txt" }, 404);
  }
  if (url.startsWith(`${BASE}/default/tree`) || url.startsWith(`${BASE}/notes/tree`)) {
    return json({ commit: HEAD, path: "people", entries: [{ name: "p-x.json", path: "people/p-x.json", type: "file", size: 20, oid: "b3" }] });
  }
  if (url === `${BASE}/user-42/tokens` && method === "POST") {
    return json({ token_id: "t1", token: "art1_x", repo_name: "user-42", access: body.access, clone_url: `${BASE}/user-42.git`, expires_at: "2026-11-04T12:00:00.000Z", expires_in: body.ttl_seconds ?? 3600, next_actions: [] }, 201);
  }
  if (url === `${BASE}/user-42/tokens/t1` && method === "DELETE") {
    return json({ revoked: true, token_id: "t1", revoked_at: "2026-11-04T12:00:00.000Z" });
  }
  if (url.startsWith(`${BASE}/nope`)) {
    return json({ code: "APP_REPO_NOT_FOUND", message: "No app repo nope in this project.", next_actions: [{ type: "create_app_repo" }] }, 404);
  }
  return json({ error: `unexpected ${method} ${url}` }, 500);
}

function captureStart() {
  stdout = [];
  stderr = [];
  console.log = (...args) => stdout.push(args.join(" "));
  console.error = (...args) => stderr.push(args.join(" "));
}

function captureStop() {
  console.log = originalLog;
  console.error = originalError;
}

async function runCaptured(sub, args) {
  captureStart();
  let threw = null;
  try {
    await run(sub, args);
  } catch (err) {
    threw = err;
  } finally {
    captureStop();
  }
  return { threw, out: stdout.join("\n"), err: stderr.join("\n") };
}

function writeKeystore(dir) {
  mkdirSync(join(dir, "credentials"), { recursive: true });
  writeFileSync(join(dir, "credentials", "project-keys.v1.json"), JSON.stringify({
    version: 1,
    source: "local_cache",
    projects: { prj_kiwi: { anon_key: "anon_kiwi", service_key: SERVICE_KEY } },
  }));
}

before(async () => {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "wallet.json"), JSON.stringify({ address: TEST_ADDRESS, privateKey: TEST_PRIVATE_KEY }));
  writeKeystore(configDir);
  process.chdir(tempDir);
  globalThis.fetch = mockFetch;
  process.exit = (code) => { throw new Error(`process.exit(${code})`); };
  ({ run, credentialTarget, parseCredentialInput } = await import("./cli/lib/app-repos.mjs"));
});

after(() => {
  process.chdir(originalCwd);
  captureStop();
  globalThis.fetch = originalFetch;
  process.exit = originalExit;
  delete process.env.RUN402_CONFIG_DIR;
  delete process.env.RUN402_API_BASE;
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  calls = [];
  captureStop();
});

describe("run402 app-repos (control plane)", () => {
  it("list prints the project's repos", async () => {
    const { threw, out, err } = await runCaptured("list", ["--project", "prj_kiwi"]);
    assert.equal(threw, null, err);
    assert.equal(calls[0].url, BASE);
    assert.equal(JSON.parse(out).app_repos[0].repo_name, "default");
  });

  it("create POSTs the name and --from", async () => {
    const { threw, out, err } = await runCaptured("create", ["user-42", "--from", "template", "--project", "prj_kiwi"]);
    assert.equal(threw, null, err);
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].body, { repo_name: "user-42", from: "template" });
    assert.equal(JSON.parse(out).repo_name, "user-42");
  });

  it("create without a name is BAD_USAGE before any request", async () => {
    const { threw, err } = await runCaptured("create", ["--project", "prj_kiwi"]);
    assert.equal(threw?.message, "process.exit(1)");
    assert.equal(calls.length, 0);
    assert.ok(/BAD_USAGE/.test(err));
  });

  it("delete needs --confirm naming the repo", async () => {
    const refused = await runCaptured("delete", ["user-42", "--project", "prj_kiwi"]);
    assert.equal(refused.threw?.message, "process.exit(1)");
    assert.equal(calls.length, 0);
    assert.ok(/CONFIRMATION_REQUIRED/.test(refused.err));
    const { threw, out } = await runCaptured("delete", ["user-42", "--confirm", "user-42", "--project", "prj_kiwi"]);
    assert.equal(threw, null);
    assert.equal(calls[0].method, "DELETE");
    assert.deepEqual(JSON.parse(out), { deleted: true, repo_name: "user-42" });
  });

  it("delete default surfaces the gateway's refusal", async () => {
    const { threw, err } = await runCaptured("delete", ["default", "--confirm", "default", "--project", "prj_kiwi"]);
    assert.equal(threw?.message, "process.exit(1)");
    assert.ok(/APP_REPO_DEFAULT_UNDELETABLE/.test(err), err);
  });

  it("tokens create POSTs access and ttl with the service key, and prints the token", async () => {
    const { threw, out, err } = await runCaptured("tokens", ["create", "user-42", "--access", "read", "--ttl", "900", "--project", "prj_kiwi"]);
    assert.equal(threw, null, err);
    assert.equal(calls[0].url, `${BASE}/user-42/tokens`);
    assert.deepEqual(calls[0].body, { access: "read", ttl_seconds: 900 });
    assert.equal(calls[0].headers.authorization, `Bearer ${SERVICE_KEY}`);
    assert.equal(JSON.parse(out).token, "art1_x");
  });

  it("tokens create needs a name and a whole-number --ttl, before any request", async () => {
    for (const args of [["create", "--access", "read"], ["create", "user-42", "--access", "read", "--ttl", "soon"]]) {
      const { threw, err } = await runCaptured("tokens", [...args, "--project", "prj_kiwi"]);
      assert.notEqual(threw, null, args.join(" "));
      assert.match(err, /BAD_USAGE/);
    }
    assert.equal(calls.length, 0);
  });

  it("tokens revoke DELETEs by id, and an unknown verb is refused", async () => {
    const { threw, out, err } = await runCaptured("tokens", ["revoke", "t1", "--repo", "user-42", "--project", "prj_kiwi"]);
    assert.equal(threw, null, err);
    assert.equal(calls[0].method, "DELETE");
    assert.equal(JSON.parse(out).revoked, true);
    assert.notEqual((await runCaptured("tokens", ["list", "--project", "prj_kiwi"])).threw, null);
  });

  it("log defaults to the default repo and passes --path/--cursor/--limit", async () => {
    const { threw, out } = await runCaptured("log", ["--path", "people/p-x.json", "--cursor", "cur_1", "--limit", "5", "--project", "prj_kiwi"]);
    assert.equal(threw, null);
    assert.equal(calls[0].url, `${BASE}/default/commits?path=people%2Fp-x.json&cursor=cur_1&limit=5`);
    const printed = JSON.parse(out);
    assert.equal(printed.commits[0].actor_user_id, "u_1");
    assert.equal(printed.next_cursor, "cur_2");
  });

  it("log passes a --limit through for the gateway to judge, and refuses a non-integer locally", async () => {
    const passed = await runCaptured("log", ["--limit", "500", "--project", "prj_kiwi"]);
    assert.equal(passed.threw, null, passed.err);
    assert.match(calls[0].url, /limit=500/);
    calls.length = 0;
    const { threw, err } = await runCaptured("log", ["--limit", "many", "--project", "prj_kiwi"]);
    assert.equal(threw?.message, "process.exit(1)");
    assert.equal(calls.length, 0);
    assert.ok(/BAD_FLAG/.test(err));
  });

  it("cat <path> reads the default repo and prints text", async () => {
    const { threw, out } = await runCaptured("cat", ["site.json", "--project", "prj_kiwi"]);
    assert.equal(threw, null);
    assert.equal(calls[0].url, `${BASE}/default/files/site.json`);
    const printed = JSON.parse(out);
    assert.equal(printed.text, '{"title":"Kiwi"}\n');
    assert.equal(printed.commit, HEAD);
    assert.equal(printed.oid, "b1");
  });

  it("cat <name> <path> --at reads a named repo at a commit", async () => {
    const { threw, out } = await runCaptured("cat", ["notes", "site.json", "--at", HEAD, "--project", "prj_kiwi"]);
    assert.equal(threw, null);
    assert.equal(calls[0].url, `${BASE}/notes/files/site.json?at=${HEAD}`);
    assert.equal(JSON.parse(out).repo_name, "notes");
  });

  it("cat prints base64 for bytes that are not UTF-8", async () => {
    const { threw, out } = await runCaptured("cat", ["logo.bin", "--project", "prj_kiwi"]);
    assert.equal(threw, null);
    const printed = JSON.parse(out);
    assert.equal(printed.encoding, "base64");
    assert.equal(printed.base64, "/wD+");
    assert.equal(printed.text, undefined);
  });

  it("cat of a missing file is APP_REPO_PATH_NOT_FOUND, exit 1", async () => {
    const { threw, out, err } = await runCaptured("cat", ["missing.txt", "--project", "prj_kiwi"]);
    assert.equal(threw?.message, "process.exit(1)");
    assert.equal(out, "");
    assert.ok(/APP_REPO_PATH_NOT_FOUND/.test(err));
  });

  it("ls <name> <dir> lists a directory; --repo and --path are the flag forms", async () => {
    const a = await runCaptured("ls", ["default", "people", "--project", "prj_kiwi"]);
    assert.equal(a.threw, null);
    const b = await runCaptured("ls", ["--repo", "notes", "--path", "people", "--at", HEAD, "--project", "prj_kiwi"]);
    assert.equal(b.threw, null);
    assert.deepEqual(calls.map((c) => c.url), [`${BASE}/default/tree/people`, `${BASE}/notes/tree/people?at=${HEAD}`]);
    assert.equal(JSON.parse(a.out).entries[0].type, "file");
  });

  it("a missing repo surfaces APP_REPO_NOT_FOUND with its next action", async () => {
    const { threw, err } = await runCaptured("log", ["nope", "--project", "prj_kiwi"]);
    assert.equal(threw?.message, "process.exit(1)");
    assert.ok(/APP_REPO_NOT_FOUND/.test(err));
    assert.ok(/create_app_repo/.test(err));
  });

  it("an unknown subcommand is UNKNOWN_SUBCOMMAND naming the verbs", async () => {
    const { threw, err } = await runCaptured("lst", ["--project", "prj_kiwi"]);
    assert.equal(threw?.message, "process.exit(1)");
    const envelope = JSON.parse(err.split("\n").find((line) => line.startsWith("{")));
    assert.equal(envelope.code, "UNKNOWN_SUBCOMMAND");
    assert.deepEqual(envelope.details.known_subcommands, ["cat", "clone", "create", "delete", "list", "log", "ls", "tokens"]);
  });

  it("rejects an unknown flag before calling the gateway", async () => {
    const { threw, err } = await runCaptured("list", ["--projct", "prj_kiwi"]);
    assert.equal(threw?.message, "process.exit(1)");
    assert.equal(calls.length, 0);
    assert.ok(/UNKNOWN_FLAG/.test(err));
  });
});

describe("run402 app-repos credential (pure parsing)", () => {
  it("parses git's key=value lines up to the blank line", () => {
    assert.deepEqual(parseCredentialInput("protocol=https\nhost=api.run402.com\npath=a/b\n\nignored=1\n"), {
      protocol: "https", host: "api.run402.com", path: "a/b",
    });
  });

  it("matches only app-repo paths on the configured API base", () => {
    const base = "https://api.run402.com";
    assert.deepEqual(
      credentialTarget({ protocol: "https", host: "api.run402.com", path: "projects/v1/prj_kiwi/app-repos/default.git" }, base),
      { projectId: "prj_kiwi", repoName: "default" },
    );
    assert.deepEqual(
      credentialTarget({ protocol: "https", host: "api.run402.com", path: "projects/v1/prj_kiwi/app-repos/user-42.git/info/refs" }, base),
      { projectId: "prj_kiwi", repoName: "user-42" },
    );
    assert.equal(credentialTarget({ protocol: "https", host: "github.com", path: "projects/v1/prj_kiwi/app-repos/default.git" }, base), null);
    assert.equal(credentialTarget({ protocol: "http", host: "api.run402.com", path: "projects/v1/prj_kiwi/app-repos/default.git" }, base), null);
    assert.equal(credentialTarget({ protocol: "https", host: "api.run402.com", path: "vaults/v1/x" }, base), null);
    assert.equal(credentialTarget({ protocol: "https", host: "api.run402.com" }, base), null);
    assert.deepEqual(
      credentialTarget({ protocol: "http", host: "127.0.0.1:4022", path: "projects/v1/prj_a/app-repos/default.git" }, "http://127.0.0.1:4022"),
      { projectId: "prj_a", repoName: "default" },
    );
  });
});

// ── Subprocess: the helper as git runs it, and clone with a stand-in git ────

const gitAvailable = spawnSync("git", ["--version"]).status === 0;

function runCli(argv, { env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...argv], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("exit", (code) => resolve({ code, out, err }));
    child.stdin.end(input ?? "");
  });
}

describe("run402 app-repos credential (git's credential-helper protocol)", () => {
  let server;
  let apiBase;
  let subConfig;

  before(async () => {
    server = createServer((req, res) => {
      if (req.url === "/projects/v1/prj_kiwi/app-repos/default" || req.url === "/projects/v1/prj_other/app-repos/default") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(repo("default")));
        return;
      }
      res.statusCode = 500;
      res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    apiBase = `http://127.0.0.1:${server.address().port}`;
    subConfig = mkdtempSync(join(tmpdir(), "run402-app-repos-sub-"));
    writeFileSync(join(subConfig, "wallet.json"), JSON.stringify({ address: TEST_ADDRESS, privateKey: TEST_PRIVATE_KEY }));
    writeKeystore(subConfig);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(subConfig, { recursive: true, force: true });
  });

  function subEnv(extra = {}) {
    return { RUN402_CONFIG_DIR: subConfig, RUN402_API_BASE: apiBase, HOME: subConfig, RUN402_GRANT_KEY: "", ...extra };
  }

  it("get prefers the clone's wallet over a cached service key (principal-first)", async () => {
    const host = new URL(apiBase).host;
    const { code, out, err } = await runCli(["app-repos", "credential", "get"], {
      env: subEnv(),
      input: `protocol=http\nhost=${host}\npath=projects/v1/prj_kiwi/app-repos/default.git\n\n`,
    });
    assert.equal(code, 0, err);
    assert.ok(out.startsWith("username=siwx\npassword="), out);
    assert.ok(!out.includes(SERVICE_KEY), "a cached key never outranks the wallet");
  });

  it("get prints the cached service key on a machine with no wallet, and nothing else", async () => {
    const host = new URL(apiBase).host;
    const keyOnly = mkdtempSync(join(tmpdir(), "run402-app-repos-keyonly-"));
    try {
      writeKeystore(keyOnly);
      const { code, out, err } = await runCli(["app-repos", "credential", "get"], {
        env: subEnv({ RUN402_CONFIG_DIR: keyOnly, HOME: keyOnly }),
        input: `protocol=http\nhost=${host}\npath=projects/v1/prj_kiwi/app-repos/default.git\n\n`,
      });
      assert.equal(code, 0, err);
      assert.equal(out, `username=run402\npassword=${SERVICE_KEY}\n`);
      assert.ok(!err.includes(SERVICE_KEY));
    } finally {
      rmSync(keyOnly, { recursive: true, force: true });
    }
  });

  it("get with --use-service-key prints the cached key even with a wallet", async () => {
    const host = new URL(apiBase).host;
    const { code, out, err } = await runCli(["--use-service-key", "app-repos", "credential", "get"], {
      env: subEnv(),
      input: `protocol=http\nhost=${host}\npath=projects/v1/prj_kiwi/app-repos/default.git\n\n`,
    });
    assert.equal(code, 0, err);
    assert.equal(out, `username=run402\npassword=${SERVICE_KEY}\n`);
  });

  it("get prefers RUN402_GRANT_KEY when it is set", async () => {
    const host = new URL(apiBase).host;
    const { code, out } = await runCli(["app-repos", "credential", "get"], {
      env: subEnv({ RUN402_GRANT_KEY: "gk_live_abc" }),
      input: `protocol=http\nhost=${host}\npath=projects/v1/prj_kiwi/app-repos/default.git\n\n`,
    });
    assert.equal(code, 0);
    assert.equal(out, "username=run402\npassword=gk_live_abc\n");
  });

  it("get prints nothing for another host, or a project with no key here", async () => {
    const other = await runCli(["app-repos", "credential", "get"], {
      env: subEnv(),
      input: "protocol=https\nhost=github.com\npath=projects/v1/prj_kiwi/app-repos/default.git\n\n",
    });
    assert.equal(other.code, 0);
    assert.equal(other.out, "");
    const host = new URL(apiBase).host;
    const bare = mkdtempSync(join(tmpdir(), "run402-app-repos-bare-"));
    try {
      const unknown = await runCli(["app-repos", "credential", "get"], {
        env: subEnv({ RUN402_CONFIG_DIR: bare, HOME: bare }),
        input: `protocol=http\nhost=${host}\npath=projects/v1/prj_other/app-repos/default.git\n\n`,
      });
      assert.equal(unknown.code, 0);
      assert.equal(unknown.out, "");
      assert.match(unknown.err, /no key or wallet for project prj_other/);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("get signs with the wallet, username siwx, when there is no key for the project", async () => {
    const host = new URL(apiBase).host;
    const { code, out, err } = await runCli(["app-repos", "credential", "get"], {
      env: subEnv(),
      input: `protocol=http\nhost=${host}\npath=projects/v1/prj_other/app-repos/default.git\n\n`,
    });
    assert.equal(code, 0, err);
    const lines = out.split("\n");
    assert.equal(lines[0], "username=siwx");
    assert.ok(lines[1].startsWith("password="));
    assert.equal(lines.length, 3, "two lines and the final newline, nothing else");
    const payload = JSON.parse(Buffer.from(lines[1].slice("password=".length), "base64").toString("utf8"));
    assert.equal(payload.address.toLowerCase(), TEST_ADDRESS.toLowerCase());
    assert.equal(payload.uri, `${apiBase}/projects/v1/prj_other/app-repos/default.git`);
    assert.ok(payload.signature, "signed");
    assert.ok(Date.parse(payload.expirationTime) > Date.now(), "fresh");
    const again = await runCli(["app-repos", "credential", "get"], {
      env: subEnv(),
      input: `protocol=http\nhost=${host}\npath=projects/v1/prj_other/app-repos/default.git\n\n`,
    });
    assert.notEqual(again.out, out, "each get signs afresh");
  });

  it("store and erase are no-ops", async () => {
    for (const op of ["store", "erase"]) {
      const { code, out } = await runCli(["app-repos", "credential", op], { env: subEnv(), input: "protocol=https\nhost=x\npassword=y\n\n" });
      assert.equal(code, 0);
      assert.equal(out, "");
    }
  });

  it("git credential fill reaches the wallet's signature through the URL-scoped helper", { skip: !gitAvailable && "git is not installed" }, () => {
    const url = `${apiBase}/projects/v1/prj_kiwi/app-repos/default.git`;
    const helper = `!"${process.execPath}" "${CLI_PATH}" app-repos credential`;
    const result = spawnSync("git", [
      "-c", `credential.${url}.helper=`,
      "-c", `credential.${url}.helper=${helper}`,
      "-c", `credential.${url}.useHttpPath=true`,
      "credential", "fill",
    ], {
      input: `url=${url}\n\n`,
      encoding: "utf8",
      cwd: subConfig,
      env: { ...process.env, ...subEnv(), GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /username=siwx/);
    assert.doesNotMatch(result.stdout, new RegExp(`password=${SERVICE_KEY}`));
  });

  it("clone runs git with the helper scoped to the repo URL and no secret in the URL", async () => {
    const bin = mkdtempSync(join(tmpdir(), "run402-fake-git-"));
    const record = join(bin, "args.json");
    writeFileSync(join(bin, "git"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("git version 2.45.0"); process.exit(0); }
if (!args.includes("clone")) process.exit(0);
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(args));
fs.mkdirSync(args[args.length - 1], { recursive: true });
`);
    chmodSync(join(bin, "git"), 0o755);
    const dest = join(bin, "content");
    try {
      const { code, out, err } = await runCli(["app-repos", "clone", "default", dest, "--project", "prj_kiwi"], {
        env: subEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }),
      });
      assert.equal(code, 0, err);
      const printed = JSON.parse(out);
      const url = `${apiBase}/projects/v1/prj_kiwi/app-repos/default.git`;
      assert.equal(printed.clone_url, url);
      assert.equal(printed.dir, dest);
      const args = JSON.parse(readFileSync(record, "utf8"));
      // An empty repo has no branch to check out: the clone starts on main,
      // the only branch a push lands on, whatever this machine defaults to.
      assert.deepEqual(args.slice(0, 3), ["-c", "init.defaultBranch=main", "clone"]);
      assert.deepEqual(args.slice(-2), [url, dest]);
      assert.ok(args.includes(`credential.${url}.helper=`), JSON.stringify(args));
      assert.ok(args.some((a) => a.startsWith(`credential.${url}.helper=!`) && a.endsWith("app-repos credential")), JSON.stringify(args));
      assert.ok(args.includes(`credential.${url}.useHttpPath=true`));
      assert.ok(!JSON.stringify(args).includes(SERVICE_KEY));
      assert.ok(!out.includes(SERVICE_KEY) && !err.includes(SERVICE_KEY));
      // A full clone: git is given no depth, and the result names none
      assert.ok(!args.includes("--depth"), JSON.stringify(args));
      assert.equal("depth" in printed, false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("clone --depth passes the depth to git and reports it; a bad depth is refused before git runs", async () => {
    const bin = mkdtempSync(join(tmpdir(), "run402-fake-git-"));
    const record = join(bin, "args.json");
    writeFileSync(join(bin, "git"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("git version 2.45.0"); process.exit(0); }
if (!args.includes("clone")) process.exit(0);
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(args));
fs.mkdirSync(args[args.length - 1], { recursive: true });
`);
    chmodSync(join(bin, "git"), 0o755);
    const env = subEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` });
    try {
      for (const bad of ["0", "-1", "x", "1.5", "99999999999"]) {
        const refused = await runCli(["app-repos", "clone", "default", join(bin, `bad-${bad}`), "--depth", bad, "--project", "prj_kiwi"], { env });
        assert.notEqual(refused.code, 0, `--depth ${bad}`);
        const envelope = JSON.parse(refused.err);
        assert.equal(envelope.code, "BAD_USAGE");
        assert.match(envelope.message, /--depth/);
        assert.equal(existsSync(record), false, `git ran for --depth ${bad}`);
      }
      const dest = join(bin, "content");
      const { code, out, err } = await runCli(["app-repos", "clone", "default", dest, "--depth", "1", "--project", "prj_kiwi"], { env });
      assert.equal(code, 0, err);
      const printed = JSON.parse(out);
      assert.equal(printed.depth, 1);
      const args = JSON.parse(readFileSync(record, "utf8"));
      assert.deepEqual(args.slice(0, 5), ["-c", "init.defaultBranch=main", "clone", "--depth", "1"]);
      assert.deepEqual(args.slice(-2), [`${apiBase}/projects/v1/prj_kiwi/app-repos/default.git`, dest]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("the help gives the helper's credential order: grant key, then wallet, then the cached service key", async () => {
    const { code, out } = await runCli(["app-repos", "--help"], { env: subEnv() });
    assert.equal(code, 0);
    const text = out.replace(/\s+/g, " ");
    const grant = text.indexOf("RUN402_GRANT_KEY when it is set");
    const wallet = text.indexOf("else a fresh signature of your wallet");
    const key = text.indexOf("the project's service key from this machine's keystore");
    assert.ok(grant !== -1 && wallet !== -1 && key !== -1, text);
    assert.ok(grant < wallet && wallet < key, "the wallet is asked before the cached service key");
    assert.match(text, /--use-service-key/);
  });

  // Real git against an empty repo that, like the app repo host, does not say
  // which branch an empty repo is on. The stand-in git only swaps the URL for
  // the local bare repo; `oldGit` also drops the `-c` pair, as a git that
  // ignores init.defaultBranch on clone would.
  async function cloneEmptyWithRealGit({ oldGit }) {
    const realGit = process.env.PATH.split(delimiter).map((d) => join(d, "git")).find((p) => existsSync(p));
    const work = mkdtempSync(join(tmpdir(), "run402-real-git-"));
    const bare = join(work, "empty.git");
    const globalConfig = join(work, "gitconfig");
    writeFileSync(globalConfig, "[init]\n\tdefaultBranch = trunk\n[user]\n\tname = Test\n\temail = test@example.com\n");
    const gitEnv = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args) => spawnSync(realGit, args, { encoding: "utf8", env: { ...process.env, ...gitEnv } });
    assert.equal(git("init", "-q", "--bare", bare).status, 0);
    assert.equal(git("-C", bare, "config", "lsrefs.unborn", "ignore").status, 0);
    const bin = join(work, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!${process.execPath}
const { spawnSync } = require("node:child_process");
let args = process.argv.slice(2);
const at = args.indexOf("clone");
if (at !== -1) {
  args[args.length - 2] = ${JSON.stringify(bare)};
  if (${JSON.stringify(oldGit)}) args = args.slice(at);
}
const r = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(r.status ?? 1);
`);
    chmodSync(join(bin, "git"), 0o755);
    const dest = join(work, "content");
    try {
      const { code, err } = await runCli(["app-repos", "clone", "default", dest, "--project", "prj_kiwi"], {
        env: subEnv({ PATH: `${bin}${delimiter}${process.env.PATH}`, ...gitEnv }),
      });
      assert.equal(code, 0, err);
      assert.equal(git("-C", dest, "symbolic-ref", "--short", "HEAD").stdout.trim(), "main");
      writeFileSync(join(dest, "site.json"), "{}\n");
      assert.equal(git("-C", dest, "add", "site.json").status, 0);
      assert.equal(git("-C", dest, "commit", "-q", "-m", "first").status, 0);
      const push = git("-C", dest, "push", "-q", "origin", "main");
      assert.equal(push.status, 0, push.stderr);
      assert.equal(git("-C", bare, "rev-parse", "--verify", "-q", "refs/heads/main").status, 0);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  it("a clone of an empty repo is on main, so the first git push origin main lands", { skip: !gitAvailable && "git is not installed" }, async () => {
    await cloneEmptyWithRealGit({ oldGit: false });
  });

  it("a clone of an empty repo is put on main when git left it on another branch", { skip: !gitAvailable && "git is not installed" }, async () => {
    await cloneEmptyWithRealGit({ oldGit: true });
  });

  it("clone needs no key when a wallet is configured, and refuses with neither", async () => {
    const bin = mkdtempSync(join(tmpdir(), "run402-fake-git-"));
    writeFileSync(join(bin, "git"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("git version 2.45.0"); process.exit(0); }
if (!args.includes("clone")) process.exit(0);
fs.mkdirSync(args[args.length - 1], { recursive: true });
`);
    chmodSync(join(bin, "git"), 0o755);
    const bare = mkdtempSync(join(tmpdir(), "run402-app-repos-bare-"));
    try {
      const env = subEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` });
      const ok = await runCli(["app-repos", "clone", "default", join(bin, "content"), "--project", "prj_other"], { env });
      assert.equal(ok.code, 0, ok.err);
      assert.equal(JSON.parse(ok.out).clone_url, `${apiBase}/projects/v1/prj_other/app-repos/default.git`);
      const none = await runCli(["app-repos", "clone", "default", join(bin, "other"), "--project", "prj_other"], {
        env: { ...env, RUN402_CONFIG_DIR: bare, HOME: bare },
      });
      assert.equal(none.code, 1);
      assert.match(none.err, /PROJECT_CREDENTIAL_NOT_FOUND/);
    } finally {
      rmSync(bin, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
    }
  });

  // The helper must run the CLI that ran the clone: a stale global run402
  // without app-repos would answer git with "Unknown command".
  async function cloneHelperWith(run402OnPath) {
    const bin = mkdtempSync(join(tmpdir(), "run402-fake-git-"));
    const record = join(bin, "args.json");
    writeFileSync(join(bin, "git"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("git version 2.45.0"); process.exit(0); }
if (!args.includes("clone")) process.exit(0);
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(args));
fs.mkdirSync(args[args.length - 1], { recursive: true });
`);
    chmodSync(join(bin, "git"), 0o755);
    run402OnPath(join(bin, "run402"));
    try {
      const { code, out, err } = await runCli(["app-repos", "clone", "default", join(bin, "content"), "--project", "prj_kiwi"], {
        env: subEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }),
      });
      assert.equal(code, 0, err);
      const url = `${apiBase}/projects/v1/prj_kiwi/app-repos/default.git`;
      const helper = JSON.parse(readFileSync(record, "utf8")).find((a) => a.startsWith(`credential.${url}.helper=!`));
      return { helper, printed: JSON.parse(out) };
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }

  it("clone's helper runs this CLI, not a different run402 on PATH", async () => {
    const { helper, printed } = await cloneHelperWith((path) => {
      writeFileSync(path, "#!/bin/sh\necho stale\n");
      chmodSync(path, 0o755);
    });
    assert.ok(helper.includes(CLI_PATH), helper);
    assert.ok(!/[! ]run402 app-repos credential$/.test(helper), helper);
    assert.equal(printed.next_actions?.[0]?.type, "install_cli");
  });

  it("clone's helper names run402 when run402 on PATH is this CLI", async () => {
    const { helper, printed } = await cloneHelperWith((path) => symlinkSync(CLI_PATH, path));
    assert.ok(/[! ]run402 app-repos credential$/.test(helper), helper);
    assert.ok(!helper.includes(CLI_PATH), helper);
    assert.equal(printed.next_actions, undefined);
  });

  it("clone refuses an existing destination before running git", async () => {
    const { code, err } = await runCli(["app-repos", "clone", "default", subConfig, "--project", "prj_kiwi"], { env: subEnv() });
    assert.equal(code, 1);
    assert.ok(/already exists/.test(err));
    assert.ok(existsSync(subConfig));
  });
});
