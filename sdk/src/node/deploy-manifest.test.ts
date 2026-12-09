import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";

import { LocalError } from "../errors.js";
import {
  assertLocalFileReferencesExist,
  collectLocalFileReferences,
  findMissingLocalFileReferences,
  loadDeployManifest,
  loadExecutableDeployConfig,
  normalizeDeployManifest,
} from "./deploy-manifest.js";
import { dir } from "./assets-node.js";

describe("Node deploy manifest helpers", () => {
  it("loads explicit executable TypeScript deploy configs", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-"));
    try {
      mkdirSync(join(root, "dist"), { recursive: true });
      mkdirSync(join(root, "db"), { recursive: true });
      mkdirSync(join(root, "functions"), { recursive: true });
      writeFileSync(join(root, "dist", "index.html"), "<h1>typed</h1>");
      writeFileSync(join(root, "db", "001_init.sql"), "select 1;\n");
      writeFileSync(join(root, "functions", "api.mjs"), "export default () => new Response('ok');\n");
      const helperUrl = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "config.ts")).href;
      const manifestPath = join(root, "run402.deploy.ts");
      writeFileSync(manifestPath, `
        import { defineConfig, dir, emailTrigger, file, nodeFunction, scheduleTrigger, sqlFile } from ${JSON.stringify(helperUrl)};
        export default defineConfig({
          project_id: "prj_typed",
          site: { replace: dir("./dist"), public_paths: { mode: "implicit" } },
          database: { migrations: [sqlFile("./db/001_init.sql")] },
          functions: { replace: { api: nodeFunction("./functions/api.mjs", {
            requireRole: {
              table: "members",
              idColumn: "user_id",
              roleColumn: "role",
              allowed: ["admin"],
              cacheTtl: 0,
            },
            triggers: [
              scheduleTrigger("maintenance_every_15m", "*/15 * * * *", {
                run: { event_type: "maintenance", payload: { sweep: true } },
              }),
              emailTrigger("mail_events", "signing-inbox", {
                events: ["reply_received"],
                run: { event_type: "email.event" },
              }),
            ],
          }) } },
          assets: { put: [{ key: "logo.txt", source: file("./dist/index.html") }] },
        });
      `);

      const normalized = await loadDeployManifest(manifestPath);
      assert.equal(normalized.spec.project_id, "prj_typed");
      assert.equal(normalized.manifestPath, manifestPath);
      assert.deepEqual(normalized.spec.site && "replace" in normalized.spec.site && normalized.spec.site.replace, {
        __source: "local-dir",
        path: join(root, "dist"),
      });
      assert.equal(normalized.spec.database?.migrations?.[0]?.sql, "select 1;\n");
      assert.equal(
        (normalized.spec.functions?.replace?.api.source as { path?: string }).path,
        join(root, "functions", "api.mjs"),
      );
      assert.deepEqual(normalized.spec.functions?.replace?.api.triggers, [
        {
          id: "maintenance_every_15m",
          type: "schedule",
          cron: "*/15 * * * *",
          run: { event_type: "maintenance", payload: { sweep: true } },
        },
        {
          id: "mail_events",
          type: "email",
          mailbox: "signing-inbox",
          events: ["reply_received"],
          run: { event_type: "email.event" },
        },
      ]);
      assert.deepEqual(normalized.spec.functions?.replace?.api.requireRole, {
        table: "members",
        idColumn: "user_id",
        roleColumn: "role",
        allowed: ["admin"],
        cacheTtl: 0,
      });
      assert.equal(
        (normalized.spec.assets?.put?.[0] as { source?: { path?: string } }).source?.path,
        join(root, "dist", "index.html"),
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("loads explicit executable TS, MTS, CJS, and MJS deploy configs", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-exts-"));
    try {
      const cases = [
        ["run402.deploy.ts", 'export default { project_id: "prj_ts", site: { public_paths: { mode: "implicit" } } };'],
        ["run402.deploy.mjs", 'export default { project_id: "prj_mjs", site: { public_paths: { mode: "implicit" } } };'],
        ["run402.deploy.cjs", 'module.exports = { project_id: "prj_cjs", site: { public_paths: { mode: "implicit" } } };'],
        ["run402.deploy.mts", 'export default { project_id: "prj_mts", site: { public_paths: { mode: "implicit" } } };'],
      ] as const;

      for (const [fileName, source] of cases) {
        const manifestPath = join(root, fileName);
        writeFileSync(manifestPath, source);
        const normalized = await loadDeployManifest(manifestPath);
        assert.equal(normalized.spec.project_id, `prj_${fileName.split(".").at(-1)}`);
        assert.equal(normalized.manifestPath, manifestPath);
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("loads content-tracked migrations from typed config sqlFile name options", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-content-migration-"));
    try {
      mkdirSync(join(root, "db"), { recursive: true });
      writeFileSync(join(root, "db", "seed.sql"), "insert into seed values (1);\n");
      const helperUrl = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "config.ts")).href;
      const manifestPath = join(root, "run402.deploy.ts");
      writeFileSync(manifestPath, `
        import { defineConfig, sqlFile } from ${JSON.stringify(helperUrl)};
        export default defineConfig({
          project_id: "prj_typed",
          database: { migrations: [sqlFile("./db/seed.sql", { name: "seed" })] },
        });
      `);

      const normalized = await loadDeployManifest(manifestPath);

      assert.deepEqual(normalized.spec.database?.migrations?.[0], {
        name: "seed",
        sql: "insert into seed values (1);\n",
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("rejects executable configs with missing or non-object exports", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-invalid-"));
    try {
      const cases = [
        ["missing.mjs", "export const unrelated = true;"],
        ["primitive.mjs", "export default 123;"],
      ] as const;
      for (const [fileName, source] of cases) {
        const manifestPath = join(root, fileName);
        writeFileSync(manifestPath, source);
        await assert.rejects(
          () => loadExecutableDeployConfig(manifestPath),
          (err: unknown) => err instanceof LocalError && err.code === "EXECUTABLE_CONFIG_INVALID_EXPORT",
        );
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("loads a CJS-context .ts manifest against an import-only exports map via the ESM sibling retry (GH-509b)", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-gh509b-"));
    try {
      // npm-init-default package.json (no "type": "module") + a stale fake
      // @run402/sdk whose exports declare only `import` conditions — the 4.11.0
      // shape. Before the ESM-sibling retry this combination threw
      // EXECUTABLE_CONFIG_LOAD_FAILED; now it must load.
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "gh509b-app", version: "1.0.0" }));
      const fakeSdk = join(root, "node_modules", "@run402", "sdk");
      mkdirSync(join(fakeSdk, "dist"), { recursive: true });
      writeFileSync(join(fakeSdk, "package.json"), JSON.stringify({
        name: "@run402/sdk",
        version: "4.11.0",
        type: "module",
        exports: { "./config": { import: "./dist/config.js" } },
      }));
      writeFileSync(join(fakeSdk, "dist", "config.js"), "export const defineConfig = (c) => c;\n");
      const manifestPath = join(root, "run402.deploy.ts");
      writeFileSync(
        manifestPath,
        'import { defineConfig } from "@run402/sdk/config";\nexport default defineConfig({ subdomains: { set: ["gh509b"] } });\n',
      );

      const config = await loadExecutableDeployConfig(manifestPath);
      assert.deepEqual((config as { subdomains?: { set?: string[] } }).subdomains?.set, ["gh509b"]);

      // The retry must not leave temp siblings behind in the user's project.
      const leftovers = readdirSync(root).filter((f) => f.includes("run402-esm-"));
      assert.deepEqual(leftovers, []);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("wraps executable config throw and rejection with a stable local code", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-throws-"));
    try {
      const cases = [
        ["throws.mjs", "export default () => { throw new Error('boom sync'); };"],
        ["rejects.mjs", "export default async () => { throw new Error('boom async'); };"],
      ] as const;
      for (const [fileName, source] of cases) {
        const manifestPath = join(root, fileName);
        writeFileSync(manifestPath, source);
        await assert.rejects(
          () => loadExecutableDeployConfig(manifestPath),
          (err: unknown) => {
            assert.ok(err instanceof LocalError);
            assert.equal(err.code, "EXECUTABLE_CONFIG_EVALUATION_FAILED");
            assert.match(err.message, /boom/);
            return true;
          },
        );
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("times out hanging executable config functions", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-timeout-"));
    try {
      const manifestPath = join(root, "run402.deploy.mjs");
      writeFileSync(manifestPath, "export default () => new Promise(() => {});");
      await assert.rejects(
        () => loadExecutableDeployConfig(manifestPath, { timeoutMs: 20 }),
        (err: unknown) => {
          assert.ok(err instanceof LocalError);
          assert.equal(err.code, "EXECUTABLE_CONFIG_TIMEOUT");
          assert.equal((err as LocalError).details?.timeout_ms, 20);
          return true;
        },
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("captures env helper metadata from executable configs", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-env-"));
    try {
      const manifestPath = join(root, "run402.deploy.mjs");
      writeFileSync(manifestPath, `
        export default ({ env, manifestPath, rootDir }) => ({
          project_id: env.required("RUN402_PROJECT_ID"),
          checks: [{ name: "root", url: env.get("RUN402_CHECK_URL") ?? rootDir }],
          site: { replace: { "meta.txt": { data: manifestPath } } },
        });
      `);
      const normalized = await loadDeployManifest(manifestPath, {
        env: {
          RUN402_PROJECT_ID: "prj_env",
          RUN402_CHECK_URL: "https://example.test/health",
        },
      });

      assert.equal(normalized.spec.project_id, "prj_env");
      assert.deepEqual(normalized.config?.env_accessed, ["RUN402_CHECK_URL", "RUN402_PROJECT_ID"]);
      assert.equal(normalized.spec.checks?.[0]?.url, "https://example.test/health");
      assert.equal(
        normalized.spec.site &&
          "replace" in normalized.spec.site &&
          normalized.spec.site.replace["meta.txt"],
        manifestPath,
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("throws a structured local error for missing required config env", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-env-required-"));
    try {
      const manifestPath = join(root, "run402.deploy.mjs");
      writeFileSync(manifestPath, `
        export default ({ env }) => ({
          project_id: env.required("RUN402_PROJECT_ID"),
        });
      `);

      await assert.rejects(
        () => loadExecutableDeployConfig(manifestPath, { env: {} }),
        (err: unknown) => {
          assert.ok(err instanceof LocalError);
          assert.equal(err.code, "CONFIG_ENV_REQUIRED");
          assert.deepEqual(err.details, { name: "RUN402_PROJECT_ID" });
          assert.equal(err.context, "evaluating executable deploy config");
          return true;
        },
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("rejects missing local sqlFile references during executable config normalization", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-missing-file-"));
    try {
      const helperUrl = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "config.ts")).href;
      const manifestPath = join(root, "run402.deploy.ts");
      writeFileSync(manifestPath, `
        import { defineConfig, sqlFile } from ${JSON.stringify(helperUrl)};
        export default defineConfig({
          project_id: "prj_missing",
          database: { migrations: [sqlFile("./db/missing.sql")] },
        });
      `);

      await assert.rejects(
        () => loadDeployManifest(manifestPath),
        (err: unknown) => {
          assert.ok(err instanceof LocalError);
          assert.match(err.message, /Failed to read migration sql_file/);
          assert.equal(err.code, "MANIFEST_FILE_MISSING");
          const details = err.details as { missing: Array<{ field_path: string; path: string; kind: string }> };
          assert.equal(details.missing[0].kind, "migration_sql");
          assert.equal(details.missing[0].field_path, "database.migrations[0].sql_file");
          assert.equal(details.missing[0].path, join(root, "db", "missing.sql"));
          assert.equal(err.nextActions?.[0]?.type, "create_file");
          assert.equal(err.nextActions?.[0]?.path, join(root, "db", "missing.sql"));
          return true;
        },
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("rejects unbundled TypeScript function sources in executable configs", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-exec-config-ts-fn-"));
    try {
      mkdirSync(join(root, "functions"), { recursive: true });
      writeFileSync(join(root, "functions", "api.ts"), "export default () => new Response('ok');\n");
      const helperUrl = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "config.ts")).href;
      const manifestPath = join(root, "run402.deploy.ts");
      writeFileSync(manifestPath, `
        import { defineConfig, nodeFunction } from ${JSON.stringify(helperUrl)};
        export default defineConfig({
          project_id: "prj_typed",
          functions: { replace: { api: nodeFunction("./functions/api.ts") } },
        });
      `);

      await assert.rejects(
        () => loadDeployManifest(manifestPath),
        (err) => err instanceof LocalError && err.code === "TYPESCRIPT_FUNCTION_REQUIRES_BUNDLE",
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("normalizes MCP/CLI manifest fields into an SDK ReleaseSpec", async () => {
    const normalized = await normalizeDeployManifest({
      $schema: "https://run402.com/schemas/release-spec.v1.json",
      project_id: "prj_manifest",
      idempotency_key: "idem_1",
      site: {
        replace: {
          "index.html": { data: "<h1>hi</h1>", encoding: "utf-8" },
          "logo.png": {
            data: "AAAA",
            encoding: "base64",
            content_type: "image/png",
          },
        },
      },
      functions: {
        replace: {
          api: {
            runtime: "node22",
            entrypoint: "index.mjs",
            files: {
              "index.mjs": "export default () => new Response('ok');",
            },
          },
        },
      },
      routes: {
        replace: [
          {
            pattern: "/api/*",
            methods: ["GET", "POST"],
            target: { type: "function", name: "api" },
          },
        ],
      },
    });

    assert.equal(normalized.spec.project_id, "prj_manifest");
    assert.equal("$schema" in normalized.spec, false);
    assert.equal(normalized.manifest.$schema, "https://run402.com/schemas/release-spec.v1.json");
    assert.equal(normalized.idempotencyKey, "idem_1");
    assert.equal(
      normalized.spec.site &&
        "replace" in normalized.spec.site &&
        normalized.spec.site.replace["index.html"],
      "<h1>hi</h1>",
    );
    const png =
      normalized.spec.site &&
      "replace" in normalized.spec.site &&
      normalized.spec.site.replace["logo.png"];
    assert.deepEqual(png, {
      data: new Uint8Array([0, 0, 0]),
      contentType: "image/png",
    });
    assert.equal(
      normalized.spec.functions?.replace?.api.files?.["index.mjs"],
      "export default () => new Response('ok');",
    );
    assert.deepEqual(normalized.spec.routes, {
      replace: [
        {
          pattern: "/api/*",
          methods: ["GET", "POST"],
          target: { type: "function", name: "api" },
        },
      ],
    });
  });

  it("drops an empty site, which declares nothing, and keeps an explicit empty site.replace", async () => {
    const empty = await normalizeDeployManifest({ project_id: "prj_manifest", site: {}, routes: null });
    assert.equal("site" in empty.spec, false);
    const offline = await normalizeDeployManifest({ project_id: "prj_manifest", site: { replace: {} } });
    assert.deepEqual(offline.spec.site, { replace: {} });
  });

  it("preserves routes:null through manifest normalization", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      routes: null,
      site: { patch: { delete: ["old.html"] } },
    });

    assert.equal(normalized.spec.routes, null);
  });

  it("strips app-kit omitted-feature evidence before deploy planning", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      "x-run402-omitted_features": [{
        resource: "functions.email-webhook",
        capability: "email.managed",
        reason: "Managed email is Cloud-only for this Core build.",
      }],
      site: { replace: { "index.html": "<h1>hi</h1>" } },
    });

    assert.equal("x-run402-omitted_features" in normalized.spec, false);
    assert.equal(Array.isArray(normalized.manifest["x-run402-omitted_features"]), true);
  });

  it("preserves static route targets through manifest normalization", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { replace: { "events.html": "<h1>events</h1>" } },
      routes: {
        replace: [
          {
            pattern: "/events",
            methods: ["GET", "HEAD"],
            target: { type: "static", file: "events.html" },
          },
        ],
      },
    });

    assert.deepEqual(normalized.spec.routes, {
      replace: [
        {
          pattern: "/events",
          methods: ["GET", "HEAD"],
          target: { type: "static", file: "events.html" },
        },
      ],
    });
  });

  it("maps repo route targets, accepting snake_case gate names", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      routes: {
        replace: [
          { pattern: "/data/*", target: { type: "repo", repo: "default", path: "public/" } },
          {
            pattern: "/members/*",
            methods: ["GET"],
            target: {
              type: "repo",
              repo: "members",
              require_auth: true,
              require_role: { table: "members", id_column: "user_id", role_column: "role", allowed: ["member"] },
            },
          },
        ],
      },
    });

    assert.deepEqual(normalized.spec.routes, {
      replace: [
        { pattern: "/data/*", target: { type: "repo", repo: "default", path: "public/" } },
        {
          pattern: "/members/*",
          methods: ["GET"],
          target: {
            type: "repo",
            repo: "members",
            requireAuth: true,
            requireRole: { table: "members", idColumn: "user_id", roleColumn: "role", allowed: ["member"] },
          },
        },
      ],
    });
  });

  it("carries a repo route target without a repo name for the gateway to judge", async () => {
    const normalized = await normalizeDeployManifest({ project_id: "prj_manifest", routes: { replace: [{ pattern: "/data/*", target: { type: "repo" } }] } });
    assert.deepEqual(normalized.spec.routes, { replace: [{ pattern: "/data/*", target: { type: "repo", repo: undefined } }] });
  });

  it("preserves a full i18n slice through manifest normalization", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { replace: { "index.html": "<h1>hi</h1>" } },
      i18n: {
        default_locale: "en",
        locales: ["en", "es", "fr", "zh-Hant"],
        detect: ["cookie:wl_locale", "accept-language"],
      },
    });

    assert.deepEqual(normalized.spec.i18n, {
      defaultLocale: "en",
      locales: ["en", "es", "fr", "zh-Hant"],
      detect: ["cookie:wl_locale", "accept-language"],
    });
  });

  it("preserves i18n: null (clear-the-slice) through manifest normalization", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      i18n: null,
    });
    assert.equal(normalized.spec.i18n, null);
  });

  it("accepts SDK-native camelCase i18n fields for typed config compatibility", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      i18n: {
        defaultLocale: "en",
        locales: ["en"],
      } as unknown as Parameters<typeof normalizeDeployManifest>[0]["i18n"],
    });

    assert.deepEqual(normalized.spec.i18n, {
      defaultLocale: "en",
      locales: ["en"],
    });
  });

  it("normalizes explicit site public paths", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: {
        replace: { "events.html": "<h1>events</h1>" },
        public_paths: {
          mode: "explicit",
          replace: {
            "/events": { asset: "events.html", cache_class: "html" },
          },
        },
      },
    });

    assert.equal(normalized.spec.project_id, "prj_manifest");
    assert.deepEqual(normalized.spec.site?.public_paths, {
      mode: "explicit",
      replace: {
        "/events": { asset: "events.html", cache_class: "html" },
      },
    });
  });

  it("normalizes implicit and public-path-only site manifests", async () => {
    const implicit = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { public_paths: { mode: "implicit" } },
    });
    assert.deepEqual(implicit.spec.site, {
      public_paths: { mode: "implicit" },
    });

    const noDirectPublicPaths = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { public_paths: { mode: "explicit", replace: {} } },
    });
    assert.deepEqual(noDirectPublicPaths.spec.site, {
      public_paths: { mode: "explicit", replace: {} },
    });
  });

  it("accepts site.sign_in_path alone, as null, and beside embedding", async () => {
    const only = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { sign_in_path: "/join" },
    });
    assert.deepEqual(only.spec.site, { sign_in_path: "/join" });

    const cleared = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { sign_in_path: null },
    });
    assert.deepEqual(cleared.spec.site, { sign_in_path: null });

    const both = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { public_paths: { mode: "implicit" }, embedding: { frame_ancestors: ["localhost"] }, sign_in_path: "/join" },
    });
    assert.deepEqual(both.spec.site, {
      public_paths: { mode: "implicit" },
      embedding: { frame_ancestors: ["localhost"] },
      sign_in_path: "/join",
    });

    // A value of the wrong type is carried as written; the gateway refuses it (INVALID_SPEC).
    const wrong = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { sign_in_path: 42 },
    } as unknown as Parameters<typeof normalizeDeployManifest>[0]);
    assert.deepEqual(wrong.spec.site, { sign_in_path: 42 });
  });

  it("accepts site.noindex alone as true, false, or null, and beside other site keys", async () => {
    for (const value of [true, false, null]) {
      const only = await normalizeDeployManifest({
        project_id: "prj_manifest",
        site: { noindex: value },
      });
      assert.deepEqual(only.spec.site, { noindex: value });
    }

    const both = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { public_paths: { mode: "implicit" }, sign_in_path: "/join", noindex: true },
    });
    assert.deepEqual(both.spec.site, {
      public_paths: { mode: "implicit" },
      sign_in_path: "/join",
      noindex: true,
    });

    // A value of the wrong type is carried as written; the gateway refuses it (INVALID_SPEC).
    for (const bad of ["true", 1]) {
      const carried = await normalizeDeployManifest({
        project_id: "prj_manifest",
        site: { noindex: bad },
      } as unknown as Parameters<typeof normalizeDeployManifest>[0]);
      assert.deepEqual(carried.spec.site, { noindex: bad });
    }
  });

  it("loads manifest files relative to their directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-deploy-manifest-test-"));
    try {
      writeFileSync(join(root, "index.html"), "<h1>from file</h1>");
      writeFileSync(join(root, "001_init.sql"), "select 1;");
      const manifestPath = join(root, "run402.deploy.json");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          project_id: "prj_file",
          database: {
            migrations: [{ id: "001_init", sql_path: "001_init.sql" }],
          },
          site: {
            replace: {
              "index.html": { path: "index.html", content_type: "text/html" },
            },
          },
        }),
      );

      const normalized = await loadDeployManifest(manifestPath);

      assert.equal(normalized.manifestPath, manifestPath);
      assert.equal(
        normalized.spec.database?.migrations?.[0]?.sql,
        "select 1;",
      );
      const source =
        normalized.spec.site &&
        "replace" in normalized.spec.site &&
        normalized.spec.site.replace["index.html"];
      assert.deepEqual(source, {
        __source: "fs-file",
        path: join(root, "index.html"),
        contentType: "text/html",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts content-tracked migration names and loads sql_path bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-deploy-manifest-name-test-"));
    try {
      writeFileSync(join(root, "seed.sql"), "insert into seed values (1);\n");
      const normalized = await normalizeDeployManifest({
        project_id: "prj_name",
        database: { migrations: [{ name: "seed", sql_path: "seed.sql" }] },
      }, { baseDir: root });

      assert.deepEqual(normalized.spec.database?.migrations?.[0], {
        name: "seed",
        sql: "insert into seed values (1);\n",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid content-tracked migration identity declarations", async () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ id: "001", name: "seed", sql: "select 1;" }, /both id and name/],
      [{ sql: "select 1;" }, /exactly one of id or name/],
      [{ name: "bad seed!", sql: "select 1;" }, /must match/],
    ];
    for (const [migration, pattern] of cases) {
      await assert.rejects(
        () =>
          normalizeDeployManifest({
            project_id: "prj_invalid",
            database: { migrations: [migration as never] },
          }),
        (err: unknown) => err instanceof LocalError && pattern.test(err.message),
      );
    }

    await assert.rejects(
      () =>
        normalizeDeployManifest({
          project_id: "prj_invalid",
          database: {
            migrations: [
              { name: "seed", sql: "select 1;" },
              { name: "seed", sql: "select 2;" },
            ],
          },
        }),
      (err: unknown) => err instanceof LocalError && /duplicates/.test(err.message),
    );
  });

  it("loads local-dir site refs relative to the manifest directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-deploy-manifest-dir-test-"));
    try {
      const manifestPath = join(root, "app.json");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          project_id: "prj_file",
          site: {
            replace: {
              __source: "local-dir",
              path: "dist/run402/client",
            },
            public_paths: { mode: "implicit" },
          },
        }),
      );

      const normalized = await loadDeployManifest(manifestPath);

      assert.deepEqual(normalized.spec.site, {
        replace: {
          __source: "local-dir",
          path: join(root, "dist/run402/client"),
        },
        public_paths: { mode: "implicit" },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads function source paths relative to the manifest directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-deploy-manifest-functions-test-"));
    try {
      const functionSource = "export default () => new Response('ok');\n";
      writeFileSync(join(root, "api.js"), functionSource);
      const manifestPath = join(root, "app.json");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          project_id: "prj_file",
          functions: {
            replace: {
              api: {
                runtime: "node22",
                source: { path: "api.js" },
              },
            },
          },
        }),
      );

      const normalized = await loadDeployManifest(manifestPath);

      assert.deepEqual(normalized.spec.functions?.replace?.api.source, {
        __source: "fs-file",
        path: join(root, "api.js"),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects unknown manifest fields instead of silently dropping them", async () => {
    for (const input of [
      {
        project_id: "prj_manifest",
        subdomain: "my-app",
        site: { replace: { "index.html": "hi" } },
      },
      {
        project_id: "prj_manifest",
        database: { migratoins: [{ id: "001", sql: "select 1;" }] },
      },
      {
        project_id: "prj_manifest",
        database: { migrations: [{ id: "001", sqlPath: "001.sql" }] },
      },
      {
        project_id: "prj_manifest",
        functions: { patch: { remove: ["api"] } },
      },
      {
        project_id: "prj_manifest",
        site: { public_paths: { mode: "explicit", patch: {} } },
      },
      {
        "$schema": "https://run402.com/schemas/release-spec.v1.json",
        project_id: "prj_manifest",
        site: { public_paths: { mode: "explicit", replace: { "/events": { headers: {} } } } },
      },
    ]) {
      await assert.rejects(
        () => normalizeDeployManifest(input as never),
        (err: unknown) => {
          assert.ok(err instanceof LocalError);
          assert.match((err as Error).message, /Unknown/);
          return true;
        },
      );
    }
  });

  it("detects project override conflicts before deploy.apply", async () => {
    await assert.rejects(
      () =>
        normalizeDeployManifest(
          { project_id: "prj_manifest", site: { replace: { "x.txt": "x" } } },
          { project: "prj_flag" },
        ),
      (err: unknown) => {
        assert.ok(err instanceof LocalError);
        assert.match((err as Error).message, /project conflict/);
        assert.match((err as Error).message, /prj_manifest/);
        assert.match((err as Error).message, /prj_flag/);
        return true;
      },
    );
  });

  it("rejects malformed route shapes with actionable messages", async () => {
    for (const [input, pattern] of [
      [
        { project_id: "prj_manifest", routes: { "/api/*": { function: "api" } } },
        /Path-keyed route maps|routes\.replace/,
      ],
      [
        { project_id: "prj_manifest", routes: { replace: { pattern: "/api/*" } } },
        /routes\.replace must be an array/,
      ],
      [
        {
          project_id: "prj_manifest",
          routes: { replace: [{ pattern: "/share/*", methods: ["GET"], target: { type: "function", name: "share" }, acknowledge_readonly: true }] },
        },
        /Unknown .*field: acknowledge_readonly/,
      ],
    ] as const) {
      await assert.rejects(
        () => normalizeDeployManifest(input as never),
        (err: unknown) => {
          assert.ok(err instanceof LocalError);
          assert.match((err as Error).message, pattern);
          return true;
        },
      );
    }
  });

  it("carries site and route values the gateway judges, as written", async () => {
    // Each of these is refused by the gateway (400 INVALID_SPEC), not by the
    // manifest adapter, so the normalized spec must carry the value unchanged.
    const routes = [
      { pattern: "/api/*", methods: [], target: { type: "function", name: "api" } },
      { pattern: "/api/*", methods: ["TRACE"], target: { type: "function", name: "api" } },
      { pattern: "/api/*", target: { function: "api" } },
      { pattern: "/events", methods: ["GET"], target: { type: "static", file: "/events.html" } },
      { pattern: "/events", methods: ["POST"], target: { type: "static", file: "events.html" } },
      { pattern: "/docs/*", methods: ["GET"], target: { type: "static", file: "docs/index.html" } },
      { pattern: "/api/*", methods: ["GET", "GET"], target: { type: "function", name: "api" } },
    ];
    for (const route of routes) {
      const normalized = await normalizeDeployManifest({ project_id: "prj_manifest", routes: { replace: [route] } } as never);
      assert.deepEqual(normalized.spec.routes, { replace: [route] });
    }

    const both = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { replace: { "index.html": "hi" }, patch: { delete: ["old.html"] } },
    } as never);
    assert.deepEqual((both.spec.site as { patch?: unknown }).patch, { delete: ["old.html"] });
    assert.ok((both.spec.site as { replace?: unknown }).replace);

    const implicit = await normalizeDeployManifest({
      project_id: "prj_manifest",
      site: { public_paths: { mode: "implicit", replace: { "/events": { asset: "events.html" } } } },
    } as never);
    assert.deepEqual(implicit.spec.site, {
      public_paths: { mode: "implicit", replace: { "/events": { asset: "events.html" } } },
    });
  });

  it("passes function-level auth gates (requireAuth, requireRole) through manifest normalization", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      functions: {
        replace: {
          authed: {
            runtime: "node22",
            source: { data: "export default async () => new Response('ok')" },
            require_auth: true,
          },
          admins: {
            runtime: "node22",
            source: { data: "export default async () => new Response('ok')" },
            require_role: {
              table: "members",
              id_column: "user_id",
              role_column: "role",
              allowed: ["admin"],
              cache_ttl: 30,
            },
          },
        },
        patch: {
          set: {
            cleared: {
              runtime: "node22",
              source: { data: "export default async () => new Response('ok')" },
              require_role: null,
            },
          },
        },
      },
    });

    const replaced = normalized.spec.functions?.replace;
    assert.equal(replaced?.authed.requireAuth, true);
    assert.deepEqual(replaced?.admins.requireRole, {
      table: "members",
      idColumn: "user_id",
      roleColumn: "role",
      allowed: ["admin"],
      cacheTtl: 30,
    });
    assert.equal(normalized.spec.functions?.patch?.set?.cleared.requireRole, null);
  });

  it("keeps a camelCase requireRole: null, which removes a gate", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      functions: { patch: { set: { cleared: { requireRole: null } } } },
      routes: { replace: [{ pattern: "/files/*", target: { type: "repo", repo: "docs", requireRole: null } }] },
    } as never);
    assert.equal(normalized.spec.functions?.patch?.set?.cleared.requireRole, null);
    const target = (normalized.spec.routes as { replace: Array<{ target: Record<string, unknown> }> }).replace[0]!.target;
    assert.equal(target.requireRole, null);
  });

  it("passes function capabilities through manifest normalization", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_manifest",
      functions: {
        replace: {
          ssr: {
            runtime: "node22",
            class: "ssr",
            capabilities: ["astro.ssr.v1"],
            source: { data: "export default async () => new Response('ok')" },
          },
        },
      },
    });

    const ssr = normalized.spec.functions?.replace?.ssr;
    assert.equal(ssr?.class, "ssr");
    assert.deepEqual(ssr?.capabilities, ["astro.ssr.v1"]);
  });

  // ── verify.http[] (authoring-only, item 5) ────────────────────────────────

  it("accepts top-level verify.http[], strips it from the wire spec, and returns it as metadata", async () => {
    const normalized = await normalizeDeployManifest({
      project_id: "prj_verify",
      site: { replace: { "index.html": { data: "<h1>x</h1>" } } },
      verify: {
        http: [
          { id: "home", path: "/", expect: { status: 200 } },
          { id: "api", url: "https://prj.test/health", expected_status: 204, retries: 3 },
        ],
      },
    });
    // Authoring-only: never on the wire ReleaseSpec.
    assert.equal("verify" in normalized.spec, false);
    assert.deepEqual(normalized.verify, {
      http: [
        { id: "home", path: "/", expect: { status: 200 } },
        { id: "api", url: "https://prj.test/health", expect: { status: 204 }, retries: 3 },
      ],
    });
  });

  it("loadDeployManifest carries verify metadata through for JSON manifests", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-manifest-verify-"));
    try {
      const manifestPath = join(root, "run402.deploy.json");
      writeFileSync(manifestPath, JSON.stringify({
        project_id: "prj_verify",
        site: { replace: { "index.html": { data: "<h1>x</h1>" } } },
        verify: { http: [{ id: "home", path: "/", expect: { status: 200 } }] },
      }));
      const normalized = await loadDeployManifest(manifestPath);
      assert.equal("verify" in normalized.spec, false);
      assert.deepEqual(normalized.verify, { http: [{ id: "home", path: "/", expect: { status: 200 } }] });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("rejects malformed verify shapes with the structured INVALID_VERIFY_SPEC error", async () => {
    const base = {
      project_id: "prj_verify",
      site: { replace: { "index.html": { data: "x" } } },
    };
    const cases: Array<{ verify: unknown; field: RegExp; message: RegExp }> = [
      { verify: [], field: /^verify$/, message: /verify must be a JSON object/ },
      { verify: { http: {} }, field: /^verify\.http$/, message: /verify\.http must be an array/ },
      { verify: { http: [{ path: "/", expect: { status: 200 } }] }, field: /verify\.http\[0\]\.id/, message: /id must be a non-empty string/ },
      {
        verify: { http: [
          { id: "dup", path: "/", expect: { status: 200 } },
          { id: "dup", path: "/x", expect: { status: 200 } },
        ] },
        field: /verify\.http\[1\]\.id/,
        message: /duplicates verify\.http\[0\]\.id/,
      },
      { verify: { http: [{ id: "a", expect: { status: 200 } }] }, field: /verify\.http\[0\]$/, message: /must declare `path`.*or `url`/ },
      { verify: { http: [{ id: "a", path: "/" }] }, field: /verify\.http\[0\]\.expect\.status/, message: /expected HTTP status/ },
      { verify: { http: [{ id: "a", path: "/", expect: { status: "200" } }] }, field: /verify\.http\[0\]\.expect\.status/, message: /must be an integer HTTP status/ },
      {
        verify: { http: [{ id: "a", path: "/", expect: { status: 200 }, expected_status: 204 }] },
        field: /verify\.http\[0\]\.expected_status/,
        message: /both expect\.status and expected_status/,
      },
      { verify: { http: [{ id: "a", path: "/", expect: { status: 200 }, retries: 0 }] }, field: /verify\.http\[0\]\.retries/, message: /retries must be a positive integer/ },
    ];
    for (const testCase of cases) {
      await assert.rejects(
        normalizeDeployManifest({ ...base, verify: testCase.verify } as never),
        (err: unknown) => {
          assert.ok(err instanceof LocalError, `expected LocalError, got ${String(err)}`);
          assert.equal(err.code, "INVALID_VERIFY_SPEC");
          assert.match(err.message, testCase.message);
          const details = err.details as { field?: string; hint?: string };
          assert.match(details.field ?? "", testCase.field);
          assert.match(details.hint ?? "", /"verify": \{ "http"/);
          return true;
        },
      );
    }
  });

  it("rejects unknown verify fields via the existing Unknown-field mechanism (method hint)", async () => {
    await assert.rejects(
      normalizeDeployManifest({
        project_id: "prj_verify",
        site: { replace: { "index.html": { data: "x" } } },
        verify: { http: [{ id: "a", path: "/", method: "POST", expect: { status: 200 } }] },
      } as never),
      /Unknown Deploy manifest verify\.http\[0\] field: method\..*always fetched with GET/,
    );
    await assert.rejects(
      normalizeDeployManifest({
        project_id: "prj_verify",
        site: { replace: { "index.html": { data: "x" } } },
        verify: { checks: [] },
      } as never),
      /Unknown Deploy manifest verify field: checks\..*Use `verify\.http`/,
    );
  });
});

describe("local filesystem references", () => {
  it("collects function sources, site files, dir() targets, and asset sources from a normalized spec", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-manifest-refs-"));
    try {
      const normalized = await normalizeDeployManifest({
        project_id: "prj_refs",
        functions: {
          replace: {
            api: { runtime: "node22", source: { path: "fn/api.mjs" } },
            multi: { runtime: "node22", files: { "index.mjs": { path: "fn/index.mjs" } }, entrypoint: "index.mjs" },
          },
        },
        site: { replace: { "index.html": { path: "site/index.html" }, "inline.html": { data: "x" } } },
        assets: { put: [{ key: "img/a.png", source: { path: "assets/a.png" } }] },
      } as never, { baseDir: root });
      const refs = collectLocalFileReferences(normalized.spec);
      assert.deepEqual(
        refs.map((ref) => [ref.field_path, ref.kind, ref.expects]),
        [
          ["functions.replace.api.source", "function_source", "file"],
          ['functions.replace.multi.files["index.mjs"]', "function_source", "file"],
          ['site.replace["index.html"]', "site_file", "file"],
          ["assets.put[0].source", "asset", "file"],
        ],
      );
      assert.equal(refs[0].path, join(root, "fn", "api.mjs"));

      const dirRefs = collectLocalFileReferences({ site: { replace: dir(join(root, "dist")) } });
      assert.equal(dirRefs.length, 1);
      assert.equal(dirRefs[0].kind, "site_dir");
      assert.equal(dirRefs[0].expects, "directory");
      assert.equal(dirRefs[0].field_path, "site.replace");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("accepts assets.put as a key-to-source map or a dir() reference and collects their references", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-manifest-asset-map-"));
    try {
      const mapped = await normalizeDeployManifest({
        project_id: "prj_refs",
        assets: { put: { "img/a.png": { path: "assets/a.png" }, "note.txt": { data: "hi" } } },
      } as never, { baseDir: root });
      assert.equal(Array.isArray(mapped.spec.assets?.put), false);
      assert.deepEqual(Object.keys(mapped.spec.assets?.put ?? {}), ["img/a.png", "note.txt"]);
      assert.deepEqual(
        collectLocalFileReferences(mapped.spec).map((ref) => [ref.field_path, ref.path, ref.kind, ref.expects]),
        [['assets.put["img/a.png"]', join(root, "assets", "a.png"), "asset", "file"]],
      );

      const fromDir = await normalizeDeployManifest({
        project_id: "prj_refs",
        assets: { put: dir("static") },
      } as never, { baseDir: root });
      assert.deepEqual(
        collectLocalFileReferences(fromDir.spec).map((ref) => [ref.field_path, ref.path, ref.kind, ref.expects]),
        [["assets.put", join(root, "static"), "asset", "directory"]],
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("reports only the references that are absent (or of the wrong kind)", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-manifest-refs-missing-"));
    try {
      mkdirSync(join(root, "fn"), { recursive: true });
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(join(root, "fn", "api.mjs"), "export default () => new Response('ok');\n");
      const normalized = await normalizeDeployManifest({
        project_id: "prj_refs",
        functions: { replace: { api: { runtime: "node22", source: { path: "fn/api.mjs" } } } },
        site: { replace: { "index.html": { path: "site/index.html" }, "dist-as-file": { path: "dist" } } },
      } as never, { baseDir: root });
      const missing = await findMissingLocalFileReferences(normalized.spec);
      assert.deepEqual(missing, [
        { field_path: 'site.replace["index.html"]', path: join(root, "site", "index.html"), kind: "site_file" },
        { field_path: 'site.replace["dist-as-file"]', path: join(root, "dist"), kind: "site_file" },
      ]);
      await assertLocalFileReferencesExist({
        functions: normalized.spec.functions,
        site: { replace: dir(join(root, "dist")) },
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("throws MANIFEST_FILE_MISSING naming the first missing file with one create_file action per file", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-manifest-refs-throw-"));
    try {
      const normalized = await normalizeDeployManifest({
        project_id: "prj_refs",
        functions: { replace: { api: { runtime: "node22", source: { path: "fn/api.mjs" } } } },
        site: { replace: { "index.html": { path: "site/index.html" } } },
      } as never, { baseDir: root });
      await assert.rejects(
        () => assertLocalFileReferencesExist(normalized.spec, { manifestPath: join(root, "run402.deploy.json") }),
        (err: unknown) => {
          assert.ok(err instanceof LocalError);
          assert.equal(err.code, "MANIFEST_FILE_MISSING");
          assert.match(err.message, /function source file that does not exist/);
          assert.ok(err.message.includes(join(root, "fn", "api.mjs")));
          assert.match(err.message, /and 1 more/);
          const details = err.details as { manifest_path: string; missing: Array<{ kind: string }> };
          assert.equal(details.manifest_path, join(root, "run402.deploy.json"));
          assert.equal(details.missing.length, 2);
          assert.equal(err.nextActions?.length, 3);
          assert.equal(err.nextActions?.[0]?.type, "create_file");
          assert.equal(err.nextActions?.[0]?.path, join(root, "fn", "api.mjs"));
          assert.equal(err.nextActions?.[0]?.field_path, "functions.replace.api.source");
          assert.equal(err.nextActions?.[1]?.path, join(root, "site", "index.html"));
          assert.equal(err.nextActions?.[2]?.type, "check_manifest");
          return true;
        },
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("answers an explicit missing manifest path with MANIFEST_NOT_FOUND and a create_manifest action", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-manifest-enoent-"));
    try {
      for (const name of ["missing.json", "missing.ts"]) {
        const path = join(root, name);
        await assert.rejects(
          () => loadDeployManifest(path),
          (err: unknown) => {
            assert.ok(err instanceof LocalError);
            assert.equal(err.code, "MANIFEST_NOT_FOUND");
            assert.deepEqual(err.details, { path });
            assert.equal(err.nextActions?.[0]?.type, "create_manifest");
            assert.equal(err.nextActions?.[0]?.path, path);
            return true;
          },
        );
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
