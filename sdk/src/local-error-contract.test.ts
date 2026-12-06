import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  Run402,
  isLocalError,
  isRun402Error,
  type CredentialsProvider,
  type ProjectKeys,
} from "./index.js";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

const PLAIN_ERROR_ALLOWLIST = [
  {
    file: "node/canonicalize.ts",
    snippet: 'throw new Error("canonicalizeJson: unsupported value type");',
    reason:
      "Internal canonicalizer guard for non-JSON JS values; public deploy validation wraps user-facing spec failures in Run402DeployError before this helper runs.",
  },
] as const;

test("local SDK validation failures throw structured LocalError", async () => {
  const r = clientWithProject();

  await assertLocalError(
    r.wallets.create(),
    "creating wallet",
    "This credential provider does not support wallet creation. Use @run402/sdk/node for local wallet management.",
  );
  await assertLocalError(
    r.billing.createCheckout("", { product: "tier", tier: "hobby" }),
    "creating checkout",
    "orgId must be a non-empty string.",
  );
  await assertLocalError(
    r.email.send("prj_test", null as never),
    "sending email",
    "r.email.send(projectId, opts) requires an opts object as the 2nd argument.",
  );
  await assertLocalError(
    r.assets.put("prj_test", "bundle.js", {
      content: "console.log('hi')",
      bytes: new Uint8Array([1]),
    }),
    "uploading blob",
    "Provide exactly one of `content` or `bytes` in BlobPutSource.",
  );
  await assertLocalError(
    r.projects.use("prj_test"),
    "setting active project",
    "This credential provider does not support setActiveProject",
  );
});

test("public SDK source does not throw plain Error", () => {
  const findings = sourceFiles(SRC_DIR)
    .flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return text
        .split("\n")
        .map((line, index) => ({ file, line, lineNumber: index + 1 }))
        .filter(({ line }) => line.includes("throw new Error("));
    })
    .filter(({ file, line }) => !isPlainErrorAllowed(file, line));

  assert.deepEqual(
    findings.map(({ file, lineNumber, line }) => `${relative(SRC_DIR, file)}:${lineNumber}: ${line.trim()}`),
    [],
    "New public SDK plain Error throws must use Run402Error subclasses or be allowlisted with a justification.",
  );
});

// specs/run402/sdk-structured-local-errors.md "Every local refusal states its
// kind": the SDK refuses locally only what it alone knows (vision #13); every
// rule about what the API accepts is the gateway's. The comment names which
// local knowledge a refusal rests on, so a copy of a gateway rule cannot pass
// as one.
const LOCAL_CHECK_KINDS = ["argument", "local_state", "protects_local", "sdk_normalization"] as const;
const LOCAL_CHECK_COMMENT = new RegExp(`^// local-check: (${LOCAL_CHECK_KINDS.join("|")}) — \\S`);

test("every LocalError the SDK builds states which local knowledge it rests on", () => {
  const findings = sourceFiles(SRC_DIR).flatMap((file) => {
    const lines = readFileSync(file, "utf8").split("\n");
    return lines.flatMap((line, index) => {
      if (!line.includes("new LocalError(")) return [];
      // The comment sits above the statement that builds the error: walk up
      // through the statement's earlier lines (an `if (…)` with no braces, a
      // ternary) to the first statement boundary.
      for (let at = index - 1; at >= 0; at -= 1) {
        const above = lines[at]!.trim();
        if (LOCAL_CHECK_COMMENT.test(above)) return [];
        if (above === "" || /[;{}]$/.test(above)) break;
      }
      return [`${relative(SRC_DIR, file)}:${index + 1}: ${line.trim()}`];
    });
  });

  // Every site is listed in the message: a deepEqual diff truncates a long list.
  assert.equal(
    findings.length,
    0,
    `${findings.length} new LocalError(...) site(s) lack "// local-check: <${LOCAL_CHECK_KINDS.join(" | ")}> — <why>" on the line above. A rule about what the API accepts belongs to the gateway, not the SDK (specs/run402/sdk-structured-local-errors.md, vision #13):\n${findings.join("\n")}`,
  );
});

function clientWithProject(): Run402 {
  const keys: ProjectKeys = {
    anon_key: "anon_test",
    service_key: "service_test",
  };
  const credentials: CredentialsProvider = {
    async getAuth() {
      return null;
    },
    async getProjectCredentials(id) {
      return id === "prj_test" ? keys : null;
    },
  };

  return new Run402({
    apiBase: "https://api.test.run402.local",
    credentials,
    fetch: async () => new Response("{}", { status: 200 }),
  });
}

async function assertLocalError(
  promise: Promise<unknown>,
  context: string,
  messageIncludes: string,
): Promise<void> {
  try {
    await promise;
    assert.fail("Expected promise to reject");
  } catch (err) {
    assert.ok(isRun402Error(err), "expected a Run402Error");
    assert.ok(isLocalError(err), "expected a LocalError");
    assert.equal(err.kind, "local_error");
    assert.equal(err.context, context);
    assert.match(err.message, new RegExp(escapeRegExp(messageIncludes)));
    assert.equal(err.toJSON().kind, "local_error");
    assert.equal(JSON.parse(JSON.stringify(err)).context, context);
  }
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    // `vendor/` holds third-party code kept as published upstream (each
    // directory's VENDORED.md lists its only local edits). Its errors are not
    // the SDK's contract: the Run402 module that calls it maps them at the
    // boundary (`node/lightning-x402-lnbtc.ts` → `LightningPaymentError`).
    if (entry.isDirectory() && entry.name === "vendor") return [];
    if (entry.isDirectory()) return sourceFiles(path);
    // `*.test-helper.ts` is test-only support code: excluded from
    // `sdk/tsconfig.json` and therefore never compiled into `dist`, so it is
    // not part of the public SDK surface this contract governs. A plain
    // `Error` there is the right thing — it is a test harness failing loudly,
    // not an SDK method refusing a caller.
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts") || entry.name.endsWith(".test-helper.ts")) {
      return [];
    }
    return [path];
  });
}

function isPlainErrorAllowed(file: string, line: string): boolean {
  const rel = relative(SRC_DIR, file);
  return PLAIN_ERROR_ALLOWLIST.some((allowed) =>
    allowed.file === rel &&
    line.includes(allowed.snippet),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
