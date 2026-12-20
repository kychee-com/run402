// Drift-protection for the CLI stdout output contract.
//
// Contract (see the cli-output-shape OpenSpec spec):
//   - Success-path stdout SHALL NOT contain a top-level `status` field.
//   - The stderr error envelope (in cli/lib/sdk-errors.mjs) DOES use
//     `status: "error"` as a sentinel; that is the allowlisted exception.
//   - Per-item `status` fields inside payload objects (e.g. doctor's
//     `checks[].status`) are NOT envelope statuses and are not matched
//     by this scanner (the regex only matches `JSON.stringify({ status:`).
//
// If you are tempted to add a new `JSON.stringify({ status: ... })` to a
// CLI subcommand handler, instead emit the raw payload. If the mutation
// has no natural payload, echo the affected resource identifiers plus an
// explicit boolean state field (e.g. `{ key, project_id, deleted: true }`).
//
// Contract for CLI-authored next actions:
//   - `next_actions[]` entries SHALL be typed objects with a `type` field.
//   - Bare string actions and invalid `{ action: ... }` objects are rejected.
//   - SDK/gateway-provided `next_actions` pass through at runtime; this scanner
//     targets literals authored in cli/lib source files.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_LIB_DIR = join(__dirname, "cli", "lib");
const CLI_PATH = join(__dirname, "cli", "cli.mjs");
const GROUPED_COMMANDS = [
  "admin",
  "agent",
  "ai",
  "app-repos",
  "apps",
  "archives",
  "assets",
  "auth",
  "billing",
  "cache",
  "cdn",
  "ci",
  "contracts",
  "credentials",
  "domains",
  "email",
  "errors",
  "events",
  "functions",
  "grants",
  "image",
  "jobs",
  "feedback",
  "deliveries",
  "contacts",
  "subscriptions",
  "orgs",
  "projects",
  "push",
  "secrets",
  "service",
  "sites",
  "stripe",
  "subdomains",
  "tier",
  "transfer",
  "wallets",
];

// Allowlist: file basenames whose `JSON.stringify({ status: ...` emissions
// are legitimately stderr-bound error envelopes.
const STDERR_ERROR_ENVELOPE_ALLOWLIST = new Set([
  "sdk-errors.mjs",
]);

// Match `JSON.stringify({ status: "<literal>"` allowing whitespace and
// newlines between paren, brace, and the `status` key. Multi-line tolerant.
const ENVELOPE_PATTERN = /JSON\.stringify\s*\(\s*\{\s*status\s*:\s*"([^"]+)"/g;

function extractNextActionArrays(source) {
  const arrays = [];
  let searchFrom = 0;
  while (searchFrom < source.length) {
    const keyIndex = source.indexOf("next_actions", searchFrom);
    if (keyIndex === -1) break;
    searchFrom = keyIndex + "next_actions".length;

    const colonIndex = source.indexOf(":", searchFrom);
    if (colonIndex === -1) continue;
    let cursor = colonIndex + 1;
    while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
    if (source[cursor] !== "[") continue;

    const end = findBalancedArrayEnd(source, cursor);
    if (end === -1) continue;
    arrays.push({ start: cursor, text: source.slice(cursor, end + 1) });
    searchFrom = end + 1;
  }
  return arrays;
}

function findBalancedArrayEnd(source, start) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (lineComment) {
      if (ch === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === "/" && next === "/") {
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockComment = true;
      i += 1;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "[") depth += 1;
    if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function lineNumberFor(source, offset) {
  return source.slice(0, offset).split("\n").length;
}

describe("CLI output contract drift protection", () => {
  it("no cli/lib/*.mjs file emits a top-level `status` field on success paths", () => {
    const files = readdirSync(CLI_LIB_DIR).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"));
    const violations = [];

    for (const file of files) {
      if (STDERR_ERROR_ENVELOPE_ALLOWLIST.has(file)) continue;
      const fullPath = join(CLI_LIB_DIR, file);
      const source = readFileSync(fullPath, "utf-8");
      const matches = source.matchAll(ENVELOPE_PATTERN);
      for (const match of matches) {
        const offset = match.index ?? 0;
        const lineNumber = source.slice(0, offset).split("\n").length;
        const statusValue = match[1];
        violations.push({ file, line: lineNumber, statusValue });
      }
    }

    if (violations.length > 0) {
      const summary = violations
        .map((v) => `  cli/lib/${v.file}:${v.line} → JSON.stringify({ status: "${v.statusValue}" ...`)
        .join("\n");
      assert.fail(
        `Found ${violations.length} disallowed top-level \`status\` emission${violations.length === 1 ? "" : "s"} ` +
        `in CLI success paths:\n${summary}\n\n` +
        `The CLI stdout envelope contract (cli-output-shape OpenSpec spec) forbids a top-level ` +
        `\`status\` field on success-path stdout. Emit the raw payload instead. For mutations with no natural ` +
        `payload, echo the affected resource identifiers plus an explicit boolean state field ` +
        `(e.g. \`{ key, project_id, deleted: true }\`). The only allowlisted emission is the stderr error ` +
        `envelope in cli/lib/sdk-errors.mjs.`,
      );
    }
  });

  it("the stderr error envelope in sdk-errors.mjs continues to use status: \"error\"", () => {
    // This is a positive assertion: sdk-errors.mjs MUST keep the
    // `status: "error"` sentinel on stderr so consumers can branch on it.
    const source = readFileSync(join(CLI_LIB_DIR, "sdk-errors.mjs"), "utf-8");
    assert.match(source, /status:\s*"error"/, "sdk-errors.mjs must keep the `status: \"error\"` sentinel for the stderr error envelope");
  });

  it("CLI-authored next_actions literals are typed objects, not strings or action keys", () => {
    const files = readdirSync(CLI_LIB_DIR).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"));
    const violations = [];

    for (const file of files) {
      const fullPath = join(CLI_LIB_DIR, file);
      const source = readFileSync(fullPath, "utf-8");
      for (const array of extractNextActionArrays(source)) {
        const body = array.text.slice(1, -1).trimStart();
        if (body.startsWith("\"") || body.startsWith("'") || body.startsWith("`")) {
          violations.push({
            file,
            line: lineNumberFor(source, array.start),
            reason: "bare string next_actions entry",
          });
          continue;
        }
        if (/[{,]\s*(?:"action"|'action'|action)\s*:/.test(array.text)) {
          violations.push({
            file,
            line: lineNumberFor(source, array.start),
            reason: "invalid action discriminator",
          });
        }
      }
    }

    if (violations.length > 0) {
      const summary = violations
        .map((v) => `  cli/lib/${v.file}:${v.line} -> ${v.reason}`)
        .join("\n");
      assert.fail(
        `Found ${violations.length} invalid CLI-authored next_actions shape${violations.length === 1 ? "" : "s"}:\n${summary}\n\n` +
        `CLI-authored next_actions must use typed objects such as ` +
        `\`{ type: "edit_request", command: "run402 ..." }\`. Preserve SDK/gateway-provided actions at runtime; ` +
        `do not author bare strings or \`{ action: ... }\` in cli/lib.`,
      );
    }
  });

  it("run402 status default output stays JSON-only even when a named wallet is selected", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "run402-status-output-"));
    try {
      const profileDir = join(tempDir, "profiles", "agent-a");
      mkdirSync(profileDir, { recursive: true });
      // Exists for fail-closed wallet selection, but reads as "no local wallet"
      // so status stays offline/hermetic.
      writeFileSync(join(profileDir, "wallet.json"), "{", { mode: 0o600 });

      const result = spawnSync(process.execPath, [CLI_PATH, "status"], {
        env: {
          ...process.env,
          RUN402_CONFIG_DIR: tempDir,
          RUN402_WALLET: "agent-a",
        },
        encoding: "utf-8",
        timeout: 10_000,
      });

      assert.equal(result.status, 0, `run402 status failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
      assert.equal(result.stderr, "", `stderr must stay empty for status success output; got ${JSON.stringify(result.stderr)}`);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.wallet, null);
      assert.equal(typeof parsed.target.kind, "string");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("run402 wallets current is JSON by default", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "run402-wallet-export-json-"));
    const address = "0x1111111111111111111111111111111111111111";
    try {
      writeFileSync(join(tempDir, "wallet.json"), JSON.stringify({
        address,
        privateKey: `0x${"2".repeat(64)}`,
        created: "2026-07-02T00:00:00.000Z",
      }), { mode: 0o600 });

      const result = spawnSync(process.execPath, [CLI_PATH, "wallets", "current"], {
        env: {
          ...process.env,
          RUN402_CONFIG_DIR: tempDir,
        },
        encoding: "utf-8",
        timeout: 10_000,
      });

      assert.equal(result.status, 0, `run402 wallets current failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
      assert.equal(result.stderr, "");
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.address, address);
      assert.equal(parsed.configured, true);
      assert.equal(parsed.local_label, "default");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("top-level projects help lists real subcommands only (GH-573)", () => {
    const result = spawnSync(process.execPath, [CLI_PATH, "--help"], {
      encoding: "utf-8",
      timeout: 10_000,
    });

    assert.equal(result.status, 0, `run402 --help failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    const projectsLine = result.stdout.split("\n").find((line) => line.trim().startsWith("projects"));
    assert.ok(projectsLine, `projects help line missing:\n${result.stdout}`);
    assert.match(projectsLine, /provision, list, get, sql, delete/);
    assert.doesNotMatch(projectsLine, /\bquery\b/);
    assert.doesNotMatch(projectsLine, /\binspect\b/);
  });

  it("unknown root commands emit a JSON error envelope only", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "run402-unknown-command-"));
    const env = { ...process.env, RUN402_CONFIG_DIR: tempDir };
    delete env.RUN402_WALLET;
    delete env.RUN402_PROFILE;
    let result;
    try {
      result = spawnSync(process.execPath, [CLI_PATH, "does-not-exist"], {
        env,
        encoding: "utf-8",
        timeout: 10_000,
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const parsed = JSON.parse(result.stderr);
    assert.equal(parsed.status, "error");
    assert.equal(parsed.code, "UNKNOWN_COMMAND");
    assert.equal(parsed.details.command, "does-not-exist");
  });

  it("unknown subcommands emit JSON envelopes instead of prose plus help", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "run402-unknown-subcommand-"));
    const env = { ...process.env, RUN402_CONFIG_DIR: tempDir };
    delete env.RUN402_WALLET;
    delete env.RUN402_PROFILE;
    let result;
    try {
      result = spawnSync(process.execPath, [CLI_PATH, "service", "does-not-exist"], {
        env,
        encoding: "utf-8",
        timeout: 10_000,
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const parsed = JSON.parse(result.stderr);
    assert.equal(parsed.status, "error");
    assert.equal(parsed.code, "UNKNOWN_SUBCOMMAND");
    assert.equal(parsed.details.command, "service");
    assert.equal(parsed.details.subcommand, "does-not-exist");
  });

  it("every grouped command reports unknown subcommands as JSON-only errors", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "run402-unknown-subcommands-"));
    const env = { ...process.env, RUN402_CONFIG_DIR: tempDir };
    delete env.RUN402_WALLET;
    delete env.RUN402_PROFILE;

    try {
      for (const command of GROUPED_COMMANDS) {
        const result = spawnSync(process.execPath, [CLI_PATH, command, "does-not-exist"], {
          env,
          encoding: "utf-8",
          timeout: 10_000,
        });

        assert.equal(result.status, 1, `${command} should exit 1 for unknown subcommand`);
        assert.equal(result.stdout, "", `${command} wrote stdout prose: ${JSON.stringify(result.stdout)}`);
        const parsed = JSON.parse(result.stderr);
        assert.equal(parsed.status, "error", `${command} stderr must be an error envelope`);
        assert.equal(parsed.code, "UNKNOWN_SUBCOMMAND", `${command} should use UNKNOWN_SUBCOMMAND`);
        assert.equal(parsed.details.subcommand, "does-not-exist", `${command} should echo the bad subcommand`);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("CLI lib unknown-command branches cannot reintroduce raw prose output", () => {
    const offenders = [];
    for (const entry of readdirSync(CLI_LIB_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".mjs")) continue;
      const file = join(CLI_LIB_DIR, entry.name);
      const source = readFileSync(file, "utf-8");
      if (/console\.error\(\s*(?:`|'|")Unknown/.test(source)) {
        offenders.push(`${entry.name}: raw console.error Unknown`);
      }
      if (/default:\s*[\s\S]{0,180}console\.log\(HELP\);\s*process\.exit\(1\)/.test(source)) {
        offenders.push(`${entry.name}: default branch prints HELP before exit(1)`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  it("npm start stays stdout-clean for stdio MCP hosts", () => {
    const npmrc = readFileSync(join(__dirname, ".npmrc"), "utf-8");
    assert.match(npmrc, /^loglevel=silent$/m, "root .npmrc must keep npm lifecycle banners off stdout");

    const tempDir = mkdtempSync(join(tmpdir(), "run402-npm-start-"));
    try {
      writeFileSync(
        join(tempDir, "package.json"),
        JSON.stringify({ name: "run402-mcp-stdio-smoke", scripts: { start: "node sleeper.js" } }, null, 2),
      );
      writeFileSync(join(tempDir, "sleeper.js"), "setTimeout(function () {}, 2000);\n");
      writeFileSync(join(tempDir, ".npmrc"), npmrc);

      const result = spawnSync("npm", ["start"], {
        cwd: tempDir,
        encoding: "utf-8",
        timeout: 500,
      });

      assert.equal(result.stdout, "", `npm start wrote pre-protocol stdout: ${JSON.stringify(result.stdout)}`);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
// CLI-wide dual-casing gate (item 8)
//
// The gateway wire shape is snake_case. The SDK's typed surfaces add
// camelCase conveniences, and the CLI must project them away before JSON
// stdout — the same value must never appear under two casings
// (`size_bytes` AND `size`… was observed live on `assets put`).
// `assertNoDualCaseKeys` recursively fails on any object level carrying
// both a camelCase key and its snake_case twin, and is applied to the
// stdout of the commands most likely to regress.
// ───────────────────────────────────────────────────────────────────────────

export function assertNoDualCaseKeys(value, path = "$") {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoDualCaseKeys(entry, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  const keys = Object.keys(value);
  const keySet = new Set(keys);
  for (const key of keys) {
    if (/[A-Z]/.test(key)) {
      const snakeTwin = key.replace(/[A-Z]+/g, (m) => `_${m.toLowerCase()}`);
      if (keySet.has(snakeTwin)) {
        assert.fail(
          `dual-cased key pair at ${path}: "${key}" + "${snakeTwin}" — emit the canonical snake_case key only ` +
          `(project SDK objects through toWireAssetRef or an equivalent projector before stdout)`,
        );
      }
    }
    assertNoDualCaseKeys(value[key], `${path}.${key}`);
  }
}

describe("CLI dual-case output gate (canonical snake_case stdout)", () => {
  const API = "https://test-api.run402.com";
  const gateDir = mkdtempSync(join(tmpdir(), "run402-dualcase-"));
  const savedEnv = {
    configDir: process.env.RUN402_CONFIG_DIR,
    apiBase: process.env.RUN402_API_BASE,
  };
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalError = console.error;
  const originalExit = process.exit;
  let stdoutLines = [];
  let stderrLines = [];

  function captureStart() {
    stdoutLines = [];
    stderrLines = [];
    console.log = (...args) => stdoutLines.push(args.map(String).join(" "));
    console.error = (...args) => stderrLines.push(args.map(String).join(" "));
  }

  function captureStop() {
    console.log = originalLog;
    console.error = originalError;
  }

  function stdoutJson() {
    const text = stdoutLines.join("\n");
    assert.ok(/^\s*[[{]/.test(text), `expected JSON stdout, got: ${text}\nstderr: ${stderrLines.join("\n")}`);
    return JSON.parse(text);
  }

  function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  async function runCaptured(fn) {
    captureStart();
    try {
      await fn();
    } catch (err) {
      err.message = `${err.message}\nstdout:\n${stdoutLines.join("\n")}\nstderr:\n${stderrLines.join("\n")}`;
      throw err;
    } finally {
      captureStop();
    }
  }

  // Happy-path unified-apply mock for `assets put`: plan → content plan →
  // S3 PUT → content commit → apply commit. Mirrors the SDK's
  // installApplyHandler fixture (sdk/src/namespaces/assets.test.ts); the
  // plan response asset_ref is the canonical snake_case gateway shape.
  function installAssetPutFetchMock({ splitAt, puts } = {}) {
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const rawBody = input instanceof Request ? await input.clone().text().catch(() => "") : init?.body;
      if (url.endsWith("/apply/v1/plans") && method === "POST") {
        const body = JSON.parse(String(rawBody));
        const put = body.spec.assets.put;
        const missing_content = put.map((e) => ({
          sha256: e.sha256, size: e.size_bytes, content_type: e.content_type, present: false,
        }));
        const asset_entries = put.map((e) => {
          const suffix = e.sha256.slice(0, 8);
          const dot = e.key.lastIndexOf(".");
          const suffixedKey = dot > 0 ? `${e.key.slice(0, dot)}-${suffix}${e.key.slice(dot)}` : `${e.key}-${suffix}`;
          const host = "pr-abc.run402.com";
          const urlField = `https://${host}/_blob/${e.key}`;
          const immutableUrl = e.immutable ? `https://${host}/_blob/${suffixedKey}` : null;
          const sriB64 = Buffer.from(e.sha256, "hex").toString("base64");
          return {
            key: e.key,
            sha256: e.sha256,
            size_bytes: e.size_bytes,
            content_type: e.content_type,
            visibility: e.visibility,
            immutable: e.immutable,
            status: "upload_pending",
            asset_ref: {
              key: e.key,
              sha256: e.sha256,
              size_bytes: e.size_bytes,
              content_type: e.content_type,
              visibility: e.visibility,
              immutable: e.immutable,
              url: urlField,
              immutable_url: immutableUrl,
              cdn_url: urlField,
              cdn_immutable_url: immutableUrl,
              sri: e.immutable ? `sha256-${sriB64}` : null,
              etag: `"sha256-${e.sha256}"`,
              content_digest: `sha-256=:${sriB64}:`,
            },
          };
        });
        return jsonResponse({
          plan_id: "plan_gate",
          operation_id: "op_gate",
          base_release_id: null,
          manifest_digest: "d".repeat(64),
          missing_content,
          asset_entries,
          diff: { resources: {} },
          warnings: [],
        });
      }
      if (url.endsWith("/content/v1/plans") && method === "POST") {
        const body = JSON.parse(String(rawBody));
        if (splitAt) {
          return jsonResponse({
            plan_id: "cplan_gate",
            expires_at: "2030-01-01T00:00:00Z",
            missing: body.content.map((c) => ({
              sha256: c.sha256,
              mode: "multipart",
              part_size_bytes: splitAt,
              part_count: 2,
              parts: [
                { part_number: 1, url: `https://s3.test/${c.sha256}/p1`, byte_start: 0, byte_end: splitAt - 1 },
                { part_number: 2, url: `https://s3.test/${c.sha256}/p2`, byte_start: splitAt, byte_end: c.size - 1 },
              ],
              upload_id: `u_${c.sha256.slice(0, 8)}`,
              staging_key: `_staging/u/${c.sha256}`,
              expires_at: "2030-01-01T00:00:00Z",
            })),
            entries: body.content.map((c) => ({ sha256: c.sha256, missing: true })),
          });
        }
        return jsonResponse({
          plan_id: "cplan_gate",
          expires_at: "2030-01-01T00:00:00Z",
          missing: body.content.map((c) => ({
            sha256: c.sha256,
            mode: "single",
            part_size_bytes: c.size,
            part_count: 1,
            parts: [{ part_number: 1, url: `https://s3.test/${c.sha256}/p1`, byte_start: 0, byte_end: c.size - 1 }],
            upload_id: `u_${c.sha256.slice(0, 8)}`,
            staging_key: `_staging/u/${c.sha256}`,
            expires_at: "2030-01-01T00:00:00Z",
          })),
          entries: body.content.map((c) => ({ sha256: c.sha256, missing: true })),
        });
      }
      if (url.startsWith("https://s3.test/") && method === "PUT") {
        if (puts) puts.push({ url, body: new Uint8Array(await input.clone().arrayBuffer().catch(() => new ArrayBuffer(0))) });
        return new Response("", { status: 200, headers: { etag: '"e"' } });
      }
      if (/\/content\/v1\/plans\/[^/]+\/commit$/.test(url) && method === "POST") {
        return jsonResponse({});
      }
      if (/\/apply\/v1\/plans\/[^/]+\/commit$/.test(url) && method === "POST") {
        return jsonResponse({
          operation_id: "op_gate",
          status: "ready",
          release_id: "rel_gate",
          urls: { project: "https://prj.run402.test", project_public_id: "abc" },
        });
      }
      throw new Error(`unexpected fetch in assets-put gate: ${method} ${url}`);
    };
  }

  before(async () => {
    process.env.RUN402_CONFIG_DIR = gateDir;
    process.env.RUN402_API_BASE = API;
    process.exit = (code) => { throw new Error(`process.exit(${code})`); };
    const { saveProject, setActiveProjectId } = await import("./cli/core-dist/keystore.js");
    saveProject("prj_test123", { anon_key: "anon_test_key", service_key: "svc_test_key" });
    setActiveProjectId("prj_test123");
    const { saveWallet } = await import("./cli/lib/config.mjs");
    saveWallet({
      address: "0x0000000000000000000000000000000000000001",
      privateKey: "0x" + "11".repeat(32),
      rail: "x402",
      funded: true,
      created: "2026-07-01T00:00:00.000Z",
    });
  });

  after(() => {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.error = originalError;
    process.exit = originalExit;
    if (savedEnv.configDir === undefined) delete process.env.RUN402_CONFIG_DIR;
    else process.env.RUN402_CONFIG_DIR = savedEnv.configDir;
    if (savedEnv.apiBase === undefined) delete process.env.RUN402_API_BASE;
    else process.env.RUN402_API_BASE = savedEnv.apiBase;
    rmSync(gateDir, { recursive: true, force: true });
  });

  it("assets put emits the canonical snake_case wire shape only (no camelCase duplicates)", async () => {
    const file = join(gateDir, "hello.txt");
    writeFileSync(file, "hello world\n");
    installAssetPutFetchMock();
    try {
      await runCaptured(async () => {
        const { run } = await import("./cli/lib/assets.mjs");
        await run("put", [file, "--project", "prj_test123", "--immutable"]);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    const results = stdoutJson();
    assert.equal(Array.isArray(results), true);
    const ref = results[0];
    assert.equal(ref.key, "hello.txt");
    // Canonical snake_case keys present.
    assert.equal(ref.size_bytes, 12);
    assert.match(ref.sha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(ref.content_type, "text/plain");
    assert.equal(ref.visibility, "public");
    assert.equal(ref.immutable, true);
    assert.ok(ref.url, "url present");
    assert.ok(ref.immutable_url, "immutable_url present");
    assert.ok(ref.cdn_url, "cdn_url present");
    assert.ok(ref.cdn_immutable_url, "cdn_immutable_url present");
    assert.ok(ref.sri, "sri present");
    assert.ok(ref.etag, "etag present");
    assert.ok(ref.content_digest, "content_digest present");
    // No camelCase duplicates or SDK-only conveniences.
    for (const banned of [
      "size", "contentSha256", "contentType", "immutableUrl", "cdnUrl",
      "cdnMutableUrl", "contentDigest", "cacheKind", "cdn", "thumbUrl", "displayUrl",
    ]) {
      assert.equal(banned in ref, false, `assets put stdout must not carry SDK key "${banned}"`);
    }
    assertNoDualCaseKeys(results);
  });

  it("assets put hands the SDK the file and never reads it whole (#1294)", async () => {
    const file = join(gateDir, "world.pmtiles");
    const fileBytes = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    writeFileSync(file, fileBytes);
    const puts = [];
    installAssetPutFetchMock({ splitAt: 16, puts });
    // A whole-file read of the upload is what refuses a file over 2 GiB; any
    // other file (the keystore, the wallet) reads as usual.
    const fs = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const realReadFileSync = fs.default.readFileSync;
    fs.default.readFileSync = (path, ...rest) => {
      if (String(path) === file) throw new Error("assets put read the whole file");
      return realReadFileSync(path, ...rest);
    };
    syncBuiltinESMExports();
    try {
      await runCaptured(async () => {
        const { run } = await import("./cli/lib/assets.mjs");
        await run("put", [file, "--project", "prj_test123", "--private", "--immutable"]);
      });
    } finally {
      fs.default.readFileSync = realReadFileSync;
      syncBuiltinESMExports();
      globalThis.fetch = originalFetch;
    }
    assert.equal(stdoutJson()[0].size_bytes, fileBytes.length);
    assert.equal(puts.length, 2);
    assert.deepEqual(Buffer.from(puts[0].body), fileBytes.subarray(0, 16));
    assert.deepEqual(Buffer.from(puts[1].body), fileBytes.subarray(16));
  });

  it("assets ls stdout has no dual-cased keys", async () => {
    globalThis.fetch = async () => jsonResponse({
      blobs: [{
        key: "hello.txt",
        size_bytes: 12,
        sha256: "a".repeat(64),
        content_type: "text/plain",
        visibility: "public",
        created_at: "2026-07-01T00:00:00.000Z",
      }],
      cursor: null,
    });
    try {
      await runCaptured(async () => {
        const { run } = await import("./cli/lib/assets.mjs");
        await run("ls", ["--project", "prj_test123"]);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    assertNoDualCaseKeys(stdoutJson());
  });

  it("projects sql stdout has no dual-cased keys", async () => {
    globalThis.fetch = async () => jsonResponse({
      rows: [{ n: 1 }],
      row_count: 1,
      fields: [{ name: "n" }],
    });
    try {
      await runCaptured(async () => {
        const { run } = await import("./cli/lib/projects.mjs");
        await run("sql", ["SELECT 1", "--project", "prj_test123"]);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    const out = stdoutJson();
    assert.equal(out.row_count, 1);
    assertNoDualCaseKeys(out);
  });

  it("secrets list stdout has no dual-cased keys", async () => {
    globalThis.fetch = async () => jsonResponse({
      secrets: [{ key: "API_KEY", created_at: "2026-07-01T00:00:00.000Z", updated_at: "2026-07-01T00:00:00.000Z" }],
    });
    try {
      await runCaptured(async () => {
        const { run } = await import("./cli/lib/secrets.mjs");
        await run("list", ["--project", "prj_test123"]);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    assertNoDualCaseKeys(stdoutJson());
  });

  it("deploy resolve stdout has no dual-cased keys", async () => {
    globalThis.fetch = async () => jsonResponse({
      hostname: "example.com",
      result: 200,
      match: "static_exact",
      authorized: true,
      authorization_result: "authorized",
      edge_propagation: { status: "settled", claimed_at: null, kvs_synced_at: null },
    });
    try {
      await runCaptured(async () => {
        const { runDeployV2 } = await import("./cli/lib/deploy-v2.mjs");
        await runDeployV2("resolve", ["--url", "https://example.com/", "--project", "prj_test123"]);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    assertNoDualCaseKeys(stdoutJson());
  });

  it("assets put infers audio types, so a voice note put by file name can be transcribed", async () => {
    const { guessContentType } = await import("./cli/lib/assets.mjs");
    for (const [key, type] of [
      ["voice.ogg", "audio/ogg"], ["voice.OPUS", "audio/ogg"], ["voice.oga", "audio/ogg"],
      ["voice.weba", "audio/webm"], ["voice.m4a", "audio/mp4"], ["voice.mp3", "audio/mpeg"],
      ["voice.wav", "audio/wav"], ["voice.flac", "audio/flac"], ["voice.aac", "audio/aac"],
      ["clip.webm", "video/webm"], ["raw.bin", "application/octet-stream"],
    ]) {
      assert.equal(guessContentType(key), type, key);
    }
  });

  it("toWireAssetRef strips every SDK camelCase alias and preserves unknown snake_case keys", async () => {
    const { toWireAssetRef } = await import("./cli/lib/asset-wire.mjs");
    const wire = toWireAssetRef({
      key: "x.png",
      size_bytes: 5,
      sha256: "b".repeat(64),
      visibility: "public",
      url: "https://h/_blob/x.png",
      immutable_url: "https://h/_blob/x-bbbbbbbb.png",
      // SDK camelCase conveniences + aliases (must be dropped/mapped).
      size: 5,
      contentSha256: "b".repeat(64),
      contentType: "image/png",
      immutableUrl: "https://h/_blob/x-bbbbbbbb.png",
      cdnUrl: "https://cdn/_blob/x-bbbbbbbb.png",
      cdnMutableUrl: "https://cdn/_blob/x.png",
      etag: '"sha256-b"',
      sri: "sha256-u/8=",
      contentDigest: "sha-256=:u/8=:",
      cacheKind: "immutable",
      cdn: { version: "blob-gateway-v2", invalidationId: null, invalidationStatus: null, ready: true, hint: "x" },
      thumbUrl: "https://cdn/t.webp",
      displayUrl: "https://cdn/d.png",
      display_url: "https://cdn/d.png",
      metadata: null,
      image_format: "png",
      // A hypothetical newer-gateway snake field must survive.
      future_snake_field: "keep-me",
      scriptTag() { return "<script>"; },
    });
    assert.equal(wire.content_type, "image/png");
    assert.equal(wire.cdn_url, "https://cdn/_blob/x.png");
    assert.equal(wire.cdn_immutable_url, "https://cdn/_blob/x-bbbbbbbb.png");
    assert.equal(wire.content_digest, "sha-256=:u/8=:");
    assert.equal(wire.immutable, true);
    assert.equal(wire.future_snake_field, "keep-me");
    assert.equal(wire.display_url, "https://cdn/d.png");
    for (const banned of ["size", "cdn", "cacheKind", "thumbUrl", "displayUrl", "contentType", "cdnUrl", "cdnMutableUrl", "immutableUrl", "contentSha256", "contentDigest", "scriptTag"]) {
      assert.equal(banned in wire, false, `toWireAssetRef must drop "${banned}"`);
    }
    assertNoDualCaseKeys(wire);
  });
});
