/**
 * Unit tests for the `blobs` namespace. Covers all 5 methods, including
 * the multi-step upload flow (init → PUT parts → complete) and the
 * streaming Response return from `get()`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Run402 } from "../index.js";
import { ProjectCredentialNotFound, ApiError, LocalError } from "../errors.js";
import type { CredentialsProvider } from "../credentials.js";
import { guessContentType } from "./deploy.js";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { file } from "../config.js";

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function mockFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const call: FetchCall = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ?? null,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetch: fetchImpl, calls };
}

function makeCreds(): CredentialsProvider {
  return {
    async getAuth() { return { "SIGN-IN-WITH-X": "test" }; },
    async getProjectCredentials(id: string) {
      if (id === "prj_known") return { anon_key: "anon_k", service_key: "svc_k" };
      return null;
    },
  };
}

function makeSdk(fetchImpl: typeof globalThis.fetch): Run402 {
  return new Run402({
    apiBase: "https://api.example.test",
    credentials: makeCreds(),
    fetch: fetchImpl,
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The gateway's refusal of a value it judges: 400 with code, message and next_actions. */
function gateway400(code: string, message: string): Response {
  return json({ code, message, next_actions: [{ type: "edit_request", why: message }] }, 400);
}

/** The SDK surfaces the gateway's refusal as its usual ApiError, code and next_actions intact. */
function isGateway400(code: string) {
  return (err: unknown) =>
    err instanceof ApiError &&
    err.status === 400 &&
    err.code === code &&
    Array.isArray(err.nextActions) &&
    err.nextActions.length > 0;
}

/**
 * Helper: install a happy-path apply-flow handler on a mockFetch.
 *
 * v1.48 unified-apply: r.assets.put(projectId, key, source, opts) routes
 * through Deploy.apply, which issues this sequence:
 *
 *   1. POST /apply/v1/plans      → PlanResponse with missing_content + asset_entries
 *   2. POST /content/v1/plans    → ContentPlanResponse with presigned PUTs (if missing)
 *   3. PUT  to each presigned URL → 200 from S3
 *   4. POST /content/v1/plans/:id/commit → 200 (CAS promotion)
 *   5. POST /apply/v1/plans/:plan_id/commit  → CommitResponse status: "ready"
 *
 * The helper takes an `entries` array (one per asset key the test wants
 * the plan response to acknowledge) and a `missing` flag (whether the
 * sha is in CAS already). It also lets the caller customize the
 * asset_ref URL fields via per-entry overrides.
 */
interface ApplyAssetEntry {
  key: string;
  size_bytes: number;
  content_type?: string;
  visibility?: "public" | "private";
  immutable?: boolean;
  missing?: boolean;
  asset_ref_overrides?: Partial<{
    url: string | null;
    immutable_url: string | null;
    cdn_url: string | null;
    cdn_immutable_url: string | null;
    sri: string | null;
    etag: string;
    content_digest: string;
  }>;
  /**
   * v1.49+ image-variant overrides. When set, the mocked plan-response
   * `asset_ref` carries the listed fields (so the SDK widening flow can be
   * exercised end-to-end against image responses). When absent (default),
   * the asset_ref omits all image fields — emulating a non-image upload.
   */
  image?: {
    width_px?: number;
    height_px?: number;
    blurhash?: string;
    variant_spec_version?: string;
    display_url?: string;
    display_immutable_url?: string;
    variants?: {
      thumb?: { url: string; cdn_url: string; width_px: number; height_px: number; format: "webp" | "jpeg"; sha256: string };
      medium?: { url: string; cdn_url: string; width_px: number; height_px: number; format: "webp" | "jpeg"; sha256: string };
      large?: { url: string; cdn_url: string; width_px: number; height_px: number; format: "webp" | "jpeg"; sha256: string };
      display_jpeg?: { url: string; cdn_url: string; width_px: number; height_px: number; format: "webp" | "jpeg"; sha256: string };
    };
  };
}

async function applySha256Hex(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function installApplyHandler(
  fetch: { calls: FetchCall[] },
  entries: ApplyAssetEntry[],
  shas: Map<string, string>,
): (call: FetchCall) => Response | Promise<Response> {
  return async (call: FetchCall): Promise<Response> => {
    if (call.url.endsWith("/apply/v1/plans") && call.method === "POST") {
      // Each entry's SHA comes from the spec the SDK normalizer sent.
      // The body is { spec: { ..., assets: { put: [...] } } }.
      const body = JSON.parse(call.body as string);
      const putEntries = body.spec.assets.put as Array<{ key: string; sha256: string; size_bytes: number; content_type: string; visibility: "public" | "private"; immutable: boolean }>;
      for (const e of putEntries) shas.set(e.key, e.sha256);
      const missing_content = putEntries
        .filter((e) => entries.find((m) => m.key === e.key)?.missing !== false)
        .map((e) => ({ sha256: e.sha256, size: e.size_bytes, content_type: e.content_type, present: false }));
      const asset_entries = putEntries.map((e) => {
        const cfg = entries.find((m) => m.key === e.key)!;
        const sha = e.sha256;
        const suffix = sha.slice(0, 8);
        const dotIdx = e.key.lastIndexOf(".");
        const suffixedKey = dotIdx > 0
          ? `${e.key.slice(0, dotIdx)}-${suffix}${e.key.slice(dotIdx)}`
          : `${e.key}-${suffix}`;
        const isPublic = e.visibility === "public";
        const isImmutable = e.immutable === true;
        const host = "pr-abc.run402.com";
        const url = cfg.asset_ref_overrides?.url ?? (isPublic ? `https://${host}/_blob/${e.key}` : null);
        const immutableUrl = cfg.asset_ref_overrides?.immutable_url ?? (isPublic && isImmutable ? `https://${host}/_blob/${suffixedKey}` : null);
        const sri = cfg.asset_ref_overrides?.sri ?? (isImmutable ? `sha256-${Buffer.from(sha, "hex").toString("base64")}` : null);
        const asset_ref: Record<string, unknown> = {
          key: e.key,
          sha256: sha,
          size_bytes: e.size_bytes,
          content_type: e.content_type,
          visibility: e.visibility,
          immutable: e.immutable,
          url,
          immutable_url: immutableUrl,
          cdn_url: cfg.asset_ref_overrides?.cdn_url ?? url,
          cdn_immutable_url: cfg.asset_ref_overrides?.cdn_immutable_url ?? immutableUrl,
          sri,
          etag: cfg.asset_ref_overrides?.etag ?? `"sha256-${sha}"`,
          content_digest: cfg.asset_ref_overrides?.content_digest ?? `sha-256=:${Buffer.from(sha, "hex").toString("base64")}:`,
        };
        // v1.49+ image-variant fields. Only emit when the fixture
        // declared an `image` override — non-image uploads keep the
        // pre-v1.49 shape.
        if (cfg.image) {
          if (cfg.image.width_px !== undefined) asset_ref.width_px = cfg.image.width_px;
          if (cfg.image.height_px !== undefined) asset_ref.height_px = cfg.image.height_px;
          if (cfg.image.blurhash !== undefined) asset_ref.blurhash = cfg.image.blurhash;
          if (cfg.image.variant_spec_version !== undefined) {
            asset_ref.variant_spec_version = cfg.image.variant_spec_version;
          }
          if (cfg.image.display_url !== undefined) asset_ref.display_url = cfg.image.display_url;
          if (cfg.image.display_immutable_url !== undefined) {
            asset_ref.display_immutable_url = cfg.image.display_immutable_url;
          }
          if (cfg.image.variants !== undefined) asset_ref.variants = cfg.image.variants;
        }
        return {
          key: e.key,
          sha256: sha,
          size_bytes: e.size_bytes,
          content_type: e.content_type,
          visibility: e.visibility,
          immutable: e.immutable,
          status: cfg.missing !== false ? "upload_pending" : "present",
          asset_ref,
        };
      });
      return json({
        plan_id: "plan_x",
        operation_id: "op_x",
        base_release_id: null,
        manifest_digest: "digest_x",
        missing_content,
        asset_entries,
        diff: { resources: {} },
        warnings: [],
      });
    }
    if (call.url.endsWith("/content/v1/plans") && call.method === "POST") {
      const body = JSON.parse(call.body as string);
      const content = body.content as Array<{ sha256: string; size: number; content_type?: string }>;
      return json({
        plan_id: "cplan_x",
        expires_at: "2030-01-01T00:00:00Z",
        missing: content.map((c) => ({
          sha256: c.sha256,
          mode: "single",
          part_size_bytes: c.size,
          part_count: 1,
          parts: [{ part_number: 1, url: `https://s3.test/${c.sha256}/p1`, byte_start: 0, byte_end: c.size - 1 }],
          upload_id: `u_${c.sha256.slice(0, 8)}`,
          staging_key: `_staging/u/${c.sha256}`,
          expires_at: "2030-01-01T00:00:00Z",
        })),
        entries: content.map((c) => ({ sha256: c.sha256, missing: true })),
      });
    }
    if (call.url.startsWith("https://s3.test/") && call.method === "PUT") {
      return new Response("", { status: 200, headers: { etag: '"e"' } });
    }
    if (call.url.match(/\/content\/v1\/plans\/[^/]+\/commit$/) && call.method === "POST") {
      return json({});
    }
    if (call.url.match(/\/apply\/v1\/plans\/[^/]+\/commit$/) && call.method === "POST") {
      return json({
        operation_id: "op_x",
        status: "ready",
        release_id: "rel_x",
        urls: { project: "https://prj.run402.test", project_public_id: "abc" },
      });
    }
    throw new Error("unexpected call: " + call.method + " " + call.url);
  };
}

describe("assets.put (v2.1.0 — routes through apply hero)", () => {
  it("routes through /apply/v1/plans, uploads bytes via /content/v1/plans, commits, returns AssetRef", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      { key: "hello.txt", size_bytes: 12, content_type: "text/plain", visibility: "public", immutable: true, missing: true },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);

    const result = await sdk.assets.put("prj_known", "hello.txt", { content: "hello world\n" });

    // Verify path traversal: apply/v1/plans → content/v1/plans → S3 PUT → content/v1/plans/:id/commit → apply/v1/plans/:id/commit
    const paths = calls.map((c) => c.url.replace("https://api.example.test", ""));
    assert.ok(paths.some((p) => p === "/apply/v1/plans"), "POST /apply/v1/plans was issued");
    assert.ok(paths.some((p) => p === "/content/v1/plans"), "POST /content/v1/plans was issued");
    assert.ok(paths.some((p) => p.startsWith("https://s3.test/")), "S3 PUT was issued");
    assert.ok(paths.some((p) => p.match(/\/content\/v1\/plans\/[^/]+\/commit$/)), "content commit was issued");
    assert.ok(paths.some((p) => p.match(/\/apply\/v1\/plans\/[^/]+\/commit$/)), "apply commit was issued");
    // No legacy uploads route is hit.
    assert.equal(paths.filter((p) => p.includes("/storage/v1/uploads")).length, 0);

    assert.equal(result.key, "hello.txt");
    assert.ok(result.cdnUrl, "cdnUrl populated");
    assert.ok(result.sri, "sri populated");
  });

  it("defaults to immutable: true (v1.45) — sha256 computed + cdnUrl + sri populated", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      { key: "hello.txt", size_bytes: 3, content_type: "text/plain", visibility: "public", immutable: true, missing: true },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);

    const asset = await sdk.assets.put("prj_known", "hello.txt", { content: "abc" });
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"));
    const planBody = JSON.parse(planCall!.body as string);
    const entry = planBody.spec.assets.put[0];
    assert.equal(entry.immutable, true);
    assert.equal(entry.sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

    assert.ok(asset.cdnUrl, "cdnUrl populated by default");
    assert.ok(asset.sri, "sri populated by default");
    const tag = asset.scriptTag();
    assert.match(tag, /integrity="sha256-/);
  });

  it("accepts a bare string as a polymorphic source (GH-126)", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      { key: "blob.txt", size_bytes: 10, content_type: "text/plain", visibility: "public", immutable: false, missing: true },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);

    const result = await sdk.assets.put("prj_known", "blob.txt", "hello blob", { immutable: false });
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"));
    const planBody = JSON.parse(planCall!.body as string);
    assert.equal(planBody.spec.assets.put[0].size_bytes, 10);
    assert.equal(result.key, "blob.txt");
  });

  it("accepts a bare Uint8Array as a polymorphic source (GH-126)", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      { key: "raw.bin", size_bytes: 5, content_type: "application/octet-stream", visibility: "public", immutable: false, missing: true },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);

    const result = await sdk.assets.put("prj_known", "raw.bin", new TextEncoder().encode("bytes"), { immutable: false });
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"));
    const planBody = JSON.parse(planCall!.body as string);
    assert.equal(planBody.spec.assets.put[0].size_bytes, 5);
    assert.equal(result.key, "raw.bin");
  });

  it("takes file(path) from @run402/sdk/node and uploads the file's bytes from disk (#1294)", async () => {
    const root = mkdtempSync(join(tmpdir(), "run402-put-file-"));
    try {
      const fileBytes = new Uint8Array([0, 1, 2, 250, 251, 252, 9, 8]);
      const path = join(root, "world.pmtiles");
      writeFileSync(path, fileBytes);
      let outerCalls: FetchCall[] = [];
      const shas = new Map<string, string>();
      const entries: ApplyAssetEntry[] = [
        { key: "maps/world.pmtiles", size_bytes: 8, content_type: "application/vnd.pmtiles", visibility: "private", immutable: true, missing: true },
      ];
      const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
      outerCalls = calls;
      const sdk = makeSdk(fetch);

      const source = file(path, { contentType: "application/vnd.pmtiles" });
      assert.deepEqual(source, { __source: "fs-file", path, contentType: "application/vnd.pmtiles" });
      const result = await sdk.assets.put("prj_known", "maps/world.pmtiles", source, { visibility: "private" });

      const planBody = JSON.parse(calls.find((c) => c.url.endsWith("/apply/v1/plans"))!.body as string);
      const entry = planBody.spec.assets.put[0];
      assert.equal(entry.sha256, createHash("sha256").update(fileBytes).digest("hex"));
      assert.equal(entry.size_bytes, 8);
      assert.equal(entry.content_type, "application/vnd.pmtiles");
      const put = calls.find((c) => c.url.startsWith("https://s3.test/") && c.method === "PUT")!;
      assert.deepEqual([...(put.body as Uint8Array)], [...fileBytes]);
      assert.equal(result.key, "maps/world.pmtiles");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("infers image/heic, image/heif, and image/avif so the gateway encodes them", async () => {
    for (const [key, contentType] of [
      ["photo.heic", "image/heic"],
      ["photo.HEIF", "image/heif"],
      ["art.avif", "image/avif"],
    ] as const) {
      let outerCalls: FetchCall[] = [];
      const shas = new Map<string, string>();
      const entries: ApplyAssetEntry[] = [
        { key, size_bytes: 5, content_type: contentType, visibility: "public", immutable: true, missing: true },
      ];
      const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
      outerCalls = calls;
      const sdk = makeSdk(fetch);

      await sdk.assets.put("prj_known", key, new Uint8Array([1, 2, 3, 4, 5]));
      const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"));
      const planBody = JSON.parse(planCall!.body as string);
      assert.equal(planBody.spec.assets.put[0].content_type, contentType, key);
    }
  });

  it("deploy's content-type guess covers the same encodable image types", () => {
    assert.equal(guessContentType("site/photo.heic"), "image/heic");
    assert.equal(guessContentType("site/photo.heif"), "image/heif");
    assert.equal(guessContentType("site/art.AVIF"), "image/avif");
  });

  it("infers audio types, so a voice note put by key can be transcribed (audio/* only)", async () => {
    const audio = [
      ["notes/voice.ogg", "audio/ogg"],
      ["notes/voice.OPUS", "audio/ogg"],
      ["notes/voice.oga", "audio/ogg"],
      ["notes/voice.weba", "audio/webm"],
      ["notes/voice.m4a", "audio/mp4"],
      ["notes/voice.mp3", "audio/mpeg"],
      ["notes/voice.wav", "audio/wav"],
      ["notes/voice.flac", "audio/flac"],
      ["notes/voice.aac", "audio/aac"],
    ] as const;
    for (const [key, contentType] of audio) {
      let outerCalls: FetchCall[] = [];
      const shas = new Map<string, string>();
      const entries: ApplyAssetEntry[] = [
        { key, size_bytes: 5, content_type: contentType, visibility: "public", immutable: true, missing: true },
      ];
      const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
      outerCalls = calls;
      const sdk = makeSdk(fetch);

      await sdk.assets.put("prj_known", key, new Uint8Array([1, 2, 3, 4, 5]));
      const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"));
      const planBody = JSON.parse(planCall!.body as string);
      assert.equal(planBody.spec.assets.put[0].content_type, contentType, key);
      assert.equal(guessContentType(key), contentType, `deploy: ${key}`);
    }
  });

  it("rejects a string source for an inferred binary MIME before any HTTP call (GH-520)", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch");
    });
    const sdk = makeSdk(fetch);

    await assert.rejects(
      sdk.assets.put("prj_known", "logo.png", "\ufffdPNG\r\n\u001a\n"),
      (err: unknown) =>
        err instanceof LocalError &&
        err.code === "BINARY_CONTENT_REQUIRES_BYTES" &&
        /read the file without an encoding/i.test(err.message),
    );
    assert.equal(calls.length, 0);
  });

  it("allows string sources for textual image formats", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      { key: "logo.svg", size_bytes: 11, content_type: "image/svg+xml", visibility: "public", immutable: true, missing: false },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);

    const result = await sdk.assets.put("prj_known", "logo.svg", "<svg></svg>");
    assert.equal(result.key, "logo.svg");
  });

  it("throws when both content and bytes are provided", async () => {
    const { fetch } = mockFetch(() => json({}));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.assets.put("prj_known", "x", { content: "a", bytes: new Uint8Array(1) }),
      (err: unknown) => err instanceof Error && /exactly one/.test((err as Error).message),
    );
  });

  it("throws when neither content nor bytes are provided", async () => {
    const { fetch } = mockFetch(() => json({}));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.assets.put("prj_known", "x", {}),
      (err: unknown) => err instanceof Error && /exactly one/.test((err as Error).message),
    );
  });

  it("rejects 1 MB+ content shorthand pre-network", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    const sdk = makeSdk(fetch);
    // 1.1 MB of "a"s — exceeds the 1 MB content shorthand cap.
    const big = "a".repeat(1_100_000);
    await assert.rejects(
      sdk.assets.put("prj_known", "x.txt", { content: big }),
      (err: unknown) => err instanceof Error && /limited to 1 MB/.test((err as Error).message),
    );
    assert.equal(calls.length, 0);
  });
});

describe("blobs.get", () => {
  it("GETs the project's storage blob route and returns the raw Response", async () => {
    const { fetch, calls } = mockFetch(() =>
      new Response("hello", { status: 200, headers: { "content-type": "text/plain" } })
    );
    const sdk = makeSdk(fetch);
    const res = await sdk.assets.get("prj_known", "hello.txt");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/storage/blob/hello.txt");
    // The caller's principal goes, not the cached service key (principal-first).
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test");
    assert.equal(calls[0]!.headers["Authorization"], undefined);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "hello");
  });

  it("encodes key segments", async () => {
    const { fetch, calls } = mockFetch(() => new Response("x", { status: 200 }));
    const sdk = makeSdk(fetch);
    await sdk.assets.get("prj_known", "foo/a b.png");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/storage/blob/foo/a%20b.png");
  });

  it("throws ApiError on 404", async () => {
    const { fetch } = mockFetch(() => new Response("not found", { status: 404 }));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.assets.get("prj_known", "missing.txt"),
      (err: unknown) => err instanceof ApiError && (err as ApiError).status === 404,
    );
  });
});

describe("blobs.ls", () => {
  it("GETs the project's blob listing with prefix/limit/cursor", async () => {
    const { fetch, calls } = mockFetch(() => json({ blobs: [], next_cursor: null }));
    const sdk = makeSdk(fetch);
    await sdk.assets.ls("prj_known", { prefix: "images/", limit: 50, cursor: "c1" });
    const u = new URL(calls[0]!.url);
    assert.equal(u.pathname, "/projects/v1/prj_known/storage/blobs");
    assert.equal(u.searchParams.get("prefix"), "images/");
    assert.equal(u.searchParams.get("limit"), "50");
    assert.equal(u.searchParams.get("cursor"), "c1");
  });

  it("omits query string when no options", async () => {
    const { fetch, calls } = mockFetch(() => json({ blobs: [], next_cursor: null }));
    const sdk = makeSdk(fetch);
    await sdk.assets.ls("prj_known");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/storage/blobs");
  });

  it("sends limit as given and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => gateway400("INVALID_QUERY_PARAM", "Invalid limit: must be at least 1"));
    const sdk = makeSdk(fetch);
    await assert.rejects(sdk.assets.ls("prj_known", { limit: 0 }), isGateway400("INVALID_QUERY_PARAM"));
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]!.url).searchParams.get("limit"), "0");
  });
});

describe("blobs.rm", () => {
  it("DELETEs the project's storage blob route", async () => {
    const { fetch, calls } = mockFetch(() => json({ status: "ok" }));
    const sdk = makeSdk(fetch);
    await sdk.assets.rm("prj_known", "old.txt");
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/storage/blob/old.txt");
    assert.equal(calls[0]!.method, "DELETE");
  });
});

describe("blobs.sign", () => {
  it("POSTs the project's blob sign route with optional ttl_seconds", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({ signed_url: "https://s3.test/signed", expires_at: "2026-04-24T00:00:00Z", expires_in: 3600 }),
    );
    const sdk = makeSdk(fetch);
    const result = await sdk.assets.sign("prj_known", "secret.bin", { ttl_seconds: 900 });
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/storage/blob/secret.bin/sign");
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { ttl_seconds: 900 });
    assert.equal(result.expires_in, 3600);
  });

  it("sends variant and returns the variant signed", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({ signed_url: "https://s3.test/variant", expires_at: "2026-04-24T00:00:00Z", expires_in: 600, variant: "medium" }),
    );
    const sdk = makeSdk(fetch);
    const result = await sdk.assets.sign("prj_known", "family/photo.jpg", { variant: "medium", ttl_seconds: 600 });
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/storage/blob/family/photo.jpg/sign");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { ttl_seconds: 600, variant: "medium" });
    assert.equal(result.variant, "medium");
  });

  it("sends a still's index with video_still and returns the index signed", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({ signed_url: "https://cdn.test/s", expires_at: "2026-04-24T00:00:00Z", expires_in: 3600, variant: "video_still", index: 3 }),
    );
    const sdk = makeSdk(fetch);
    const result = await sdk.assets.sign("prj_known", "albums/page1.mp4", { variant: "video_still", index: 3 });
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { variant: "video_still", index: 3 });
    assert.equal(result.index, 3);
  });

  it("sends an unknown variant and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => gateway400("VALIDATION_FAILED", "variant must be one of: thumb, medium, large"));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.assets.sign("prj_known", "photo.jpg", { variant: "huge" as never }),
      isGateway400("VALIDATION_FAILED"),
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { variant: "huge" });
  });

  it("sends ttl_seconds as given and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => gateway400("VALIDATION_FAILED", "ttl_seconds must be an integer ≥ 60"));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.assets.sign("prj_known", "secret.bin", { ttl_seconds: 59 }),
      isGateway400("VALIDATION_FAILED"),
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { ttl_seconds: 59 });
  });
});

describe("assets.signMany", () => {
  it("POSTs the project's blobs/sign once with every item and the ttl", async () => {
    const answer = {
      items: [
        { key: "family/a.jpg", variant: "thumb", signed_url: "https://s3.test/t" },
        { key: "gone.jpg", error: { code: "RESOURCE_NOT_FOUND", message: "Blob gone.jpg not found", details: { field: "key" } } },
      ],
      expires_at: "2026-04-24T00:00:00Z",
      expires_in: 600,
    };
    const { fetch, calls } = mockFetch(() => json(answer));
    const sdk = makeSdk(fetch);
    const result = await sdk.assets.signMany(
      "prj_known",
      [{ key: "family/a.jpg", variant: "thumb" }, { key: "gone.jpg" }],
      { ttl_seconds: 600 },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/projects/v1/prj_known/storage/blobs/sign");
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      items: [{ key: "family/a.jpg", variant: "thumb" }, { key: "gone.jpg" }],
      ttl_seconds: 600,
    });
    assert.deepEqual(result, answer);
  });

  it("passes a still's index on its item", async () => {
    const { fetch, calls } = mockFetch(() => json({ items: [], expires_at: "2026-04-24T00:00:00Z", expires_in: 3600 }));
    const sdk = makeSdk(fetch);
    await sdk.assets.signMany("prj_known", [{ key: "albums/page1.mp4", variant: "video_still", index: 0 }]);
    assert.deepEqual(JSON.parse(calls[0]!.body as string).items, [{ key: "albums/page1.mp4", variant: "video_still", index: 0 }]);
  });

  it("rejects a non-array or a keyless item locally", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch");
    });
    const sdk = makeSdk(fetch);
    const cases: Array<[Parameters<typeof sdk.assets.signMany>[1], RegExp]> = [
      ["a.jpg" as never, /items must be an array/],
      [[{ key: "" }], /items\[0\]\.key/],
    ];
    for (const [items, pattern] of cases) {
      await assert.rejects(
        sdk.assets.signMany("prj_known", items),
        (err: unknown) => err instanceof LocalError && err.context === "signing blob URLs" && pattern.test(err.message),
      );
    }
    assert.equal(calls.length, 0);
  });

  it("sends empty, oversized, unknown-variant and bad-ttl requests and surfaces the gateway's refusal", async () => {
    const cases: Array<[Parameters<Run402["assets"]["signMany"]>[1], Parameters<Run402["assets"]["signMany"]>[2]]> = [
      [[], undefined],
      [Array.from({ length: 1001 }, (_, i) => ({ key: `k${i}` })), undefined],
      [[{ key: "a.jpg", variant: "huge" as never }], undefined],
      [[{ key: "a.jpg" }], { ttl_seconds: 30 }],
    ];
    for (const [items, opts] of cases) {
      const { fetch, calls } = mockFetch(() => gateway400("VALIDATION_FAILED", "items must be 1 to 1000 { key, variant? }"));
      const sdk = makeSdk(fetch);
      await assert.rejects(sdk.assets.signMany("prj_known", items, opts), isGateway400("VALIDATION_FAILED"));
      assert.equal(calls.length, 1);
      const body = JSON.parse(calls[0]!.body as string) as { items: unknown[]; ttl_seconds?: number };
      assert.equal(body.items.length, items.length);
      if (opts?.ttl_seconds !== undefined) assert.equal(body.ttl_seconds, opts.ttl_seconds);
    }
  });
});

// ---------------------------------------------------------------------------
// v1.45 — AssetRef widened return + diagnoseUrl + waitFresh
// ---------------------------------------------------------------------------

describe("blobs.put — AssetRef widening (v1.45)", () => {
  it("populates camelCase aliases + integrity fields for immutable upload", async () => {
    // sha256 of "abc"
    const SHA = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      { key: "x.txt", size_bytes: 3, content_type: "text/plain", visibility: "public", immutable: true, missing: true },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);
    const result = await sdk.assets.put("prj_known", "x.txt", { content: "abc" }, { immutable: true });

    // Legacy snake_case fields stay populated for back-compat.
    assert.equal(result.size_bytes, 3);
    assert.equal(result.sha256, SHA);
    assert.equal(result.url, "https://pr-abc.run402.com/_blob/x.txt");
    assert.equal(result.immutable_url, "https://pr-abc.run402.com/_blob/x-ba7816bf.txt");
    // New camelCase aliases.
    assert.equal(result.size, 3);
    assert.equal(result.contentSha256, SHA);
    assert.equal(result.immutableUrl, "https://pr-abc.run402.com/_blob/x-ba7816bf.txt");
    assert.equal(result.contentType, "text/plain");
    // v1.45 cdn-reachable URLs (auto-subdomain, guaranteed-working).
    assert.equal(result.cdnUrl, "https://pr-abc.run402.com/_blob/x-ba7816bf.txt");
    assert.equal(result.cdnMutableUrl, "https://pr-abc.run402.com/_blob/x.txt");
    // Integrity fields derived from the SHA.
    assert.equal(result.etag, `"sha256-${SHA}"`);
    assert.match(result.sri ?? "", /^sha256-[A-Za-z0-9+/]+={0,2}$/);
    assert.match(result.contentDigest ?? "", /^sha-256=:[A-Za-z0-9+/]+={0,2}:$/);
    // Cache kind + cdn envelope.
    assert.equal(result.cacheKind, "immutable");
    assert.equal(result.cdn.version, "blob-gateway-v2");
    assert.equal(result.cdn.ready, true);
    assert.match(result.cdn.hint ?? "", /Use cdnUrl/);
  });

  it("scriptTag/linkTag/imgTag emit ready-to-paste tags with SRI + crossorigin", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      { key: "app.js", size_bytes: 3, content_type: "text/javascript", visibility: "public", immutable: true, missing: true },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);
    const asset = await sdk.assets.put("prj_known", "app.js", { content: "abc" }, { immutable: true });

    // Default scriptTag — emits `defer` by default (modern best practice).
    const tag = asset.scriptTag();
    assert.match(tag, /^<script /);
    assert.match(tag, /src="https:\/\/pr-abc\.run402\.com\/_blob\/app-ba7816bf\.js"/);
    assert.match(tag, /\bdefer\b/);
    assert.match(tag, /integrity="sha256-[A-Za-z0-9+/]+={0,2}"/);
    assert.match(tag, /crossorigin/);
    // No async by default.
    assert.equal(/\basync\b/.test(tag), false);

    // Explicit defer: false opts out.
    const noDefer = asset.scriptTag({ defer: false });
    assert.equal(/\bdefer\b/.test(noDefer), false);

    // Module + explicit defer.
    const moduleTag = asset.scriptTag({ type: "module", defer: true });
    assert.match(moduleTag, /type="module"/);
    assert.match(moduleTag, /\bdefer\b/);

    // async: true overrides defer (mutually exclusive per HTML spec).
    const asyncTag = asset.scriptTag({ async: true });
    assert.match(asyncTag, /\basync\b/);
    assert.equal(/\bdefer\b/.test(asyncTag), false);

    // Default linkTag (stylesheet).
    const link = asset.linkTag();
    assert.match(link, /^<link /);
    assert.match(link, /rel="stylesheet"/);
    assert.match(link, /href="https:\/\/pr-abc\.run402\.com\/_blob\/app-ba7816bf\.js"/);
    assert.match(link, /integrity="sha256-/);
    assert.match(link, /crossorigin/);

    // Custom rel + as (preload). crossorigin still emitted (required for
    // SRI to be enforced AND for preload-fetch deduping).
    const preload = asset.linkTag({ rel: "preload", as: "font" });
    assert.match(preload, /rel="preload"/);
    assert.match(preload, /as="font"/);
    assert.match(preload, /crossorigin/);

    // imgTag — emits loading="lazy" + decoding="async" by default.
    const img = asset.imgTag("Company logo");
    assert.match(img, /^<img /);
    assert.match(img, /src="https:\/\/pr-abc\.run402\.com\/_blob\/app-ba7816bf\.js"/);
    assert.match(img, /alt="Company logo"/);
    assert.match(img, /loading="lazy"/);
    assert.match(img, /decoding="async"/);
    // No SRI on <img> per HTML spec.
    assert.equal(/integrity=/.test(img), false);
  });

  it("tag emitters escape HTML special chars in alt + url + sri", async () => {
    // URL with characters that need attribute escaping.
    const HOSTILE_URL = "https://pr-abc.run402.com/_blob/a&b\"c<d>.png";
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      {
        key: 'a&b"c<d>.png',
        size_bytes: 3,
        content_type: "image/png",
        visibility: "public",
        immutable: true,
        missing: true,
        asset_ref_overrides: {
          url: HOSTILE_URL,
          immutable_url: HOSTILE_URL,
          cdn_url: HOSTILE_URL,
          cdn_immutable_url: HOSTILE_URL,
        },
      },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);
    const asset = await sdk.assets.put("prj_known", 'a&b"c<d>.png', { bytes: new TextEncoder().encode("abc") }, { immutable: true });
    const img = asset.imgTag('Bad <alt> "quoted"');
    assert.match(img, /alt="Bad &lt;alt&gt; &quot;quoted&quot;"/);
    assert.match(img, /a&amp;b&quot;c&lt;d&gt;\.png/);
  });

  it("tag emitters throw on non-immutable uploads with an actionable hint", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      // immutable: false → asset_ref.cdn_immutable_url is null → tag emitters throw.
      { key: "x.png", size_bytes: 3, content_type: "image/png", visibility: "public", immutable: false, missing: true },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);
    const asset = await sdk.assets.put("prj_known", "x.png", { bytes: new TextEncoder().encode("abc") }, { immutable: false });
    assert.throws(() => asset.scriptTag(), /immutable: true/);
    assert.throws(() => asset.linkTag(), /immutable: true/);
    assert.throws(() => asset.imgTag(), /immutable: true/);
  });

  it("leaves integrity fields null when completion omits immutable URL/SHA", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      // immutable: false + override sri/etag/digest to null/non-sha to assert
      // the SDK widening drops integrity fields when the asset isn't
      // content-addressed. (Without the override the helper would still
      // synthesize URLs from the SHA; this test pins null-passthrough.)
      {
        key: "y.txt",
        size_bytes: 3,
        content_type: "text/plain",
        visibility: "public",
        immutable: false,
        missing: true,
        asset_ref_overrides: {
          url: "https://pr-abc.run402.com/_blob/y.txt",
          immutable_url: null,
          cdn_url: "https://pr-abc.run402.com/_blob/y.txt",
          cdn_immutable_url: null,
          sri: null,
        },
      },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);
    const result = await sdk.assets.put("prj_known", "y.txt", { content: "abc" }, { immutable: false });
    // For non-immutable uploads, the SDK's widening helper:
    // - leaves cdnUrl null (cdn_immutable_url is the source field — null when
    //   immutable: false in the apply spec).
    // - marks cacheKind: "mutable" and cdn.ready: false.
    // - In v2.1.0 the SDK ALWAYS knows the SHA (computed at submission time),
    //   so etag/sri/contentDigest are populated even on non-immutable puts —
    //   they describe the bytes, not the URL contract. That's a deliberate
    //   change from v1.x where the SDK got the SHA back from the gateway.
    assert.equal(result.cdnUrl, null);
    assert.equal(result.cacheKind, "mutable");
    assert.equal(result.cdn.ready, false);
    assert.match(result.cdn.hint ?? "", /asynchronous|cdnUrl/);
  });

  // The "propagates a gateway-emitted cdn envelope verbatim when present"
  // test was dropped in v2.1.0 — the apply path's plan response doesn't
  // carry a `cdn` envelope (CDN invalidation IDs land in the operation
  // status events, not the AssetRef). The legacy cdn envelope is
  // synthesized from local information by buildAssetRef.
});

describe("blobs.diagnoseUrl", () => {
  it("GETs the project's blobs/diagnose with the URL query-encoded", async () => {
    const { fetch, calls } = mockFetch(() =>
      json({
        project_id: "prj_known",
        key: "avatar.png",
        expected_sha256: "abc",
        observed_sha256: "abc",
        vantage: "gateway-us-east-1",
        probe_method: "GET_RANGE_0_0",
        accept_encoding: "identity",
        observed_at: "2026-04-27T00:00:00Z",
        probe_may_have_warmed_cache: true,
        canonical_url: "https://app.run402.com/_blob/avatar.png",
        path_kind: "blob-mutable",
        cache: { x_cache: "Hit from cloudfront", age_seconds: 5, cache_kind: "mutable" },
        invalidation: { id: null, status: null },
        hint: "CDN is serving the current SHA.",
      }),
    );
    const sdk = makeSdk(fetch);
    const env = await sdk.assets.diagnoseUrl(
      "prj_known",
      "https://app.run402.com/_blob/avatar.png",
    );
    assert.equal(env.observedSha256, "abc");
    assert.equal(env.vantage, "gateway-us-east-1");
    assert.equal(env.probeMethod, "GET_RANGE_0_0");
    assert.equal(env.probeMayHaveWarmedCache, true);
    assert.equal(env.cache.xCache, "Hit from cloudfront");
    assert.equal(env.cache.ageSeconds, 5);
    assert.equal(env.cache.cacheKind, "mutable");
    assert.match(
      calls[0]!.url,
      /\/projects\/v1\/prj_known\/storage\/blobs\/diagnose\?url=https%3A%2F%2Fapp\.run402\.com%2F_blob%2Favatar\.png/,
    );
  });

  it("goes as the caller's principal with no cached key", async () => {
    const { fetch, calls } = mockFetch(() => json({ url: "x", project_id: "prj_missing" }));
    const sdk = makeSdk(fetch);
    await sdk.assets.diagnoseUrl("prj_missing", "https://app.run402.com/_blob/x");
    assert.equal(calls[0]!.headers["SIGN-IN-WITH-X"], "test");
  });

  it("an explicit service-key request with no cached key is ProjectCredentialNotFound, before any request", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    const sdk = new Run402({ apiBase: "https://api.example.test", credentials: makeCreds(), fetch, projectAuth: "service_key" });
    await assert.rejects(
      sdk.assets.diagnoseUrl("prj_missing", "https://app.run402.com/_blob/x"),
      ProjectCredentialNotFound,
    );
    assert.equal(calls.length, 0);
  });
});

describe("blobs.waitFresh", () => {
  function envelope(observed: string | null) {
    return {
      projectId: "prj_known",
      key: "k",
      expectedSha256: "ff",
      observedSha256: observed,
      vantage: "gateway-us-east-1" as const,
      probeMethod: "GET_RANGE_0_0" as const,
      acceptEncoding: "identity",
      observedAt: "2026-04-27T00:00:00Z",
      probeMayHaveWarmedCache: true as const,
      canonicalUrl: "https://app.run402.com/_blob/k",
      pathKind: "blob-mutable" as const,
      cache: { xCache: null, ageSeconds: null, cacheKind: "mutable" as const },
      invalidation: { id: null, status: null },
      hint: "",
    };
  }

  it("returns fresh: true once observedSha256 matches expected", async () => {
    let calls = 0;
    const { fetch } = mockFetch(() => {
      calls++;
      // First two calls return the old SHA, third returns the new one.
      return json(envelope(calls < 3 ? "00".repeat(32) : "ff"));
    });
    const sdk = makeSdk(fetch);
    const result = await sdk.assets.waitFresh("prj_known", {
      url: "https://app.run402.com/_blob/k",
      sha256: "ff",
      timeoutMs: 5_000,
    });
    assert.equal(result.fresh, true);
    assert.equal(result.observedSha256, "ff");
    assert.ok(result.attempts >= 3);
    assert.equal(result.vantage, "gateway-us-east-1");
  });

  it("returns fresh: false on timeout (no exception thrown)", async () => {
    const { fetch } = mockFetch(() => json(envelope("00".repeat(32))));
    const sdk = makeSdk(fetch);
    const result = await sdk.assets.waitFresh("prj_known", {
      url: "https://app.run402.com/_blob/k",
      sha256: "ff",
      timeoutMs: 250,
    });
    assert.equal(result.fresh, false);
    assert.ok(result.attempts >= 1);
    assert.ok(result.elapsedMs >= 250 - 50);
  });

  it("an explicit service-key request with no cached key throws ProjectCredentialNotFound at once, sending nothing", async () => {
    const { fetch, calls } = mockFetch(() => json({}));
    const sdk = new Run402({ apiBase: "https://api.example.test", credentials: makeCreds(), fetch, projectAuth: "service_key" });
    await assert.rejects(
      sdk.assets.waitFresh("prj_missing", { url: "https://app.run402.com/_blob/k", sha256: "ff", timeoutMs: 5000 }),
      ProjectCredentialNotFound,
    );
    assert.equal(calls.length, 0);
  });

  it("throws LocalError and does not diagnose for invalid timeoutMs", async () => {
    const invalidTimeouts = [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1];

    for (const timeoutMs of invalidTimeouts) {
      const { fetch, calls } = mockFetch(() => {
        throw new Error(`unexpected fetch for timeoutMs ${String(timeoutMs)}`);
      });
      const sdk = makeSdk(fetch);

      await assert.rejects(
        sdk.assets.waitFresh("prj_known", {
          url: "https://app.run402.com/_blob/k",
          sha256: "ff",
          timeoutMs,
        }),
        (err: unknown) =>
          err instanceof LocalError &&
          err.context === "waiting for CDN freshness" &&
          /timeoutMs.*positive safe integer/i.test(err.message),
      );
      assert.equal(calls.length, 0, `timeoutMs ${String(timeoutMs)} should not request`);
    }
  });
});

// ─── v1.49+ image variants ───────────────────────────────────────────────────

/**
 * Helper: run `sdk.assets.put` with an asset_ref that carries the image
 * fields described by `image`. Returns the widened AssetRef.
 */
async function putWithImageOverrides(
  key: string,
  image: ApplyAssetEntry["image"],
  opts: { contentType?: string } = {},
) {
  let outerCalls: FetchCall[] = [];
  const shas = new Map<string, string>();
  const entries: ApplyAssetEntry[] = [
    {
      key,
      size_bytes: 16,
      content_type: opts.contentType ?? "image/jpeg",
      visibility: "public",
      immutable: true,
      missing: true,
      image,
    },
  ];
  const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
  outerCalls = calls;
  const sdk = makeSdk(fetch);
  // Bytes content doesn't have to match the "real" image — the SDK just
  // SHA-256s whatever we hand it and the mock plan handler accepts that SHA.
  return sdk.assets.put("prj_known", key, new Uint8Array([1, 2, 3, 4]), {
    contentType: opts.contentType ?? "image/jpeg",
  });
}

describe("assets.put — v1.49 image-variant widening", () => {
  it("(JPEG with variants) populates width/height/blurhash/variants + thumbUrl points at thumb cdn_url", async () => {
    const ref = await putWithImageOverrides(
      "hero.jpg",
      {
        width_px: 4032,
        height_px: 3024,
        blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
        variant_spec_version: "v1",
        display_url: "https://pr-abc.run402.com/_blob/hero-3a7fc02e.jpg",
        display_immutable_url: "https://pr-abc.run402.com/_blob/hero-3a7fc02e.jpg",
        variants: {
          thumb: { url: "https://h/_blob/hero-3a7fc02e-v1-thumb-9b21fa.webp", cdn_url: "https://cdn/_blob/hero-3a7fc02e-v1-thumb-9b21fa.webp", width_px: 320, height_px: 240, format: "webp", sha256: "9b21fa" + "0".repeat(58) },
          medium: { url: "https://h/_blob/hero-3a7fc02e-v1-medium-ab19c4.webp", cdn_url: "https://cdn/_blob/hero-3a7fc02e-v1-medium-ab19c4.webp", width_px: 800, height_px: 600, format: "webp", sha256: "ab19c4" + "0".repeat(58) },
          large: { url: "https://h/_blob/hero-3a7fc02e-v1-large-7e2c11.webp", cdn_url: "https://cdn/_blob/hero-3a7fc02e-v1-large-7e2c11.webp", width_px: 1920, height_px: 1440, format: "webp", sha256: "7e2c11" + "0".repeat(58) },
        },
      },
    );

    assert.equal(ref.width_px, 4032);
    assert.equal(ref.height_px, 3024);
    assert.equal(ref.blurhash, "LEHV6nWB2yk8pyo0adR*.7kCMdnj");
    assert.equal(ref.variant_spec_version, "v1");
    assert.ok(ref.variants, "variants populated");
    assert.equal(ref.variants!.thumb!.format, "webp");
    assert.equal(ref.variants!.thumb!.width_px, 320);
    // Convenience getters: thumbUrl should be the thumb cdn_url for a
    // ref with variants; displayUrl should be the gateway display_url.
    assert.equal(ref.thumbUrl, "https://cdn/_blob/hero-3a7fc02e-v1-thumb-9b21fa.webp");
    assert.equal(ref.displayUrl, "https://pr-abc.run402.com/_blob/hero-3a7fc02e.jpg");
  });

  it("(HEIC) displayUrl differs from cdn_url and is the JPEG variant", async () => {
    const ref = await putWithImageOverrides(
      "photo.heic",
      {
        width_px: 4032,
        height_px: 3024,
        blurhash: "LEHV6nWB",
        variant_spec_version: "v1",
        display_url: "https://pr-abc.run402.com/_blob/photo-abcd1234-v1-display-deadbeef.jpg",
        display_immutable_url: "https://pr-abc.run402.com/_blob/photo-abcd1234-v1-display-deadbeef.jpg",
        variants: {
          thumb: { url: "https://h/_blob/t.webp", cdn_url: "https://cdn/_blob/t.webp", width_px: 320, height_px: 240, format: "webp", sha256: "1".repeat(64) },
          medium: { url: "https://h/_blob/m.webp", cdn_url: "https://cdn/_blob/m.webp", width_px: 800, height_px: 600, format: "webp", sha256: "2".repeat(64) },
          large: { url: "https://h/_blob/l.webp", cdn_url: "https://cdn/_blob/l.webp", width_px: 1920, height_px: 1440, format: "webp", sha256: "3".repeat(64) },
          display_jpeg: { url: "https://h/_blob/dj.jpg", cdn_url: "https://cdn/_blob/dj.jpg", width_px: 4032, height_px: 3024, format: "jpeg", sha256: "4".repeat(64) },
        },
      },
      { contentType: "image/heic" },
    );

    // For HEIC sources cdn_url is the HEIC bytes (browsers can't render)
    // and display_url is the JPEG transcode (browsers can).
    assert.notEqual(ref.cdnUrl, ref.displayUrl);
    assert.match(ref.displayUrl!, /\.jpg$/);
    assert.equal(ref.variants!.display_jpeg!.format, "jpeg");
  });

  it("(sub-320 PNG, no variants) populates dimensions + blurhash but thumbUrl falls back to displayUrl", async () => {
    const ref = await putWithImageOverrides(
      "icon.png",
      {
        width_px: 200,
        height_px: 200,
        blurhash: "L00000",
        variant_spec_version: "v1",
        display_url: "https://pr-abc.run402.com/_blob/icon-abc.png",
        display_immutable_url: "https://pr-abc.run402.com/_blob/icon-abc.png",
        // No `variants` — sub-320 sources skip the WebP set per gateway D3.
      },
      { contentType: "image/png" },
    );

    assert.equal(ref.width_px, 200);
    assert.equal(ref.blurhash, "L00000");
    assert.equal(ref.variants, undefined);
    // No thumb variant — thumbUrl should fall through to displayUrl
    // (which IS the renderable URL at this small size).
    assert.equal(ref.thumbUrl, ref.displayUrl);
    assert.equal(ref.thumbUrl, "https://pr-abc.run402.com/_blob/icon-abc.png");
  });

  it("(non-image, e.g. PDF) thumbUrl and displayUrl are undefined — TypeScript narrows accordingly", async () => {
    // No `image` override = gateway omits all image fields, mirroring
    // the wire shape for a PDF / JSON / video upload.
    const ref = await putWithImageOverrides("doc.pdf", undefined, { contentType: "application/pdf" });

    assert.equal(ref.width_px, undefined);
    assert.equal(ref.height_px, undefined);
    assert.equal(ref.blurhash, undefined);
    assert.equal(ref.variants, undefined);
    assert.equal(ref.thumbUrl, undefined);
    assert.equal(ref.displayUrl, undefined);
  });
});

describe("assets.put — v1.49 imgTag (HEIC-aware, opportunistic width/height)", () => {
  it("(JPEG) src is cdn_url (display_url === cdn_url for non-HEIC) + width/height emitted", async () => {
    const ref = await putWithImageOverrides(
      "hero.jpg",
      {
        width_px: 1600,
        height_px: 1200,
        variant_spec_version: "v1",
        // Gateway sets display_url === cdn_url for non-HEIC images.
        display_url: ref_cdnImmutableLike("hero", "jpg"),
        display_immutable_url: ref_cdnImmutableLike("hero", "jpg"),
      },
    );

    const tag = ref.imgTag("Hero");
    assert.match(tag, /<img /);
    assert.match(tag, /alt="Hero"/);
    assert.match(tag, /width="1600"/);
    assert.match(tag, /height="1200"/);
    assert.match(tag, /loading="lazy"/);
    assert.match(tag, /decoding="async"/);
  });

  it("(HEIC) src is display_url, not cdn_url (cdn_url serves unrenderable HEIC bytes)", async () => {
    const ref = await putWithImageOverrides(
      "photo.heic",
      {
        width_px: 4032,
        height_px: 3024,
        variant_spec_version: "v1",
        display_url: "https://pr-abc.run402.com/_blob/photo-abcd1234-v1-display-deadbeef.jpg",
        display_immutable_url: "https://pr-abc.run402.com/_blob/photo-abcd1234-v1-display-deadbeef.jpg",
      },
      { contentType: "image/heic" },
    );

    const tag = ref.imgTag();
    // src must be the JPEG transcode URL, not the HEIC cdn_url
    assert.match(tag, /src="https:\/\/pr-abc\.run402\.com\/_blob\/photo-abcd1234-v1-display-deadbeef\.jpg"/);
    assert.doesNotMatch(tag, /\.heic"/);
  });

  it("(non-image) no width/height attrs, no throw", async () => {
    const ref = await putWithImageOverrides("doc.pdf", undefined, { contentType: "application/pdf" });

    const tag = ref.imgTag();
    assert.match(tag, /<img /);
    assert.doesNotMatch(tag, /width="/);
    assert.doesNotMatch(tag, /height="/);
  });
});

describe("assets.put — v1.49 imgTagWithSrcSet (foolproof guards + <picture> output)", () => {
  function jpegRef() {
    return putWithImageOverrides(
      "hero.jpg",
      {
        width_px: 4032,
        height_px: 3024,
        variant_spec_version: "v1",
        display_url: ref_cdnImmutableLike("hero", "jpg"),
        display_immutable_url: ref_cdnImmutableLike("hero", "jpg"),
        variants: {
          thumb: { url: "https://h/_blob/t.webp", cdn_url: "https://cdn/_blob/t.webp", width_px: 320, height_px: 240, format: "webp", sha256: "1".repeat(64) },
          medium: { url: "https://h/_blob/m.webp", cdn_url: "https://cdn/_blob/m.webp", width_px: 800, height_px: 600, format: "webp", sha256: "2".repeat(64) },
          large: { url: "https://h/_blob/l.webp", cdn_url: "https://cdn/_blob/l.webp", width_px: 1920, height_px: 1440, format: "webp", sha256: "3".repeat(64) },
        },
      },
    );
  }

  it("throws when called with no opts", async () => {
    const ref = await jpegRef();
    assert.throws(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (ref as any).imgTagWithSrcSet(),
      (err: unknown) => err instanceof LocalError && /requires opts\.sizes/.test(err.message),
    );
  });

  it("throws when opts.sizes is the empty string", async () => {
    const ref = await jpegRef();
    assert.throws(
      () => ref.imgTagWithSrcSet({ sizes: "" }),
      (err: unknown) => err instanceof LocalError && /requires opts\.sizes/.test(err.message),
    );
  });

  it("throws when opts.sizes is whitespace-only", async () => {
    const ref = await jpegRef();
    assert.throws(
      () => ref.imgTagWithSrcSet({ sizes: "   " }),
      (err: unknown) => err instanceof LocalError && /requires opts\.sizes/.test(err.message),
    );
  });

  it("throws on a non-image ref (no variants)", async () => {
    const ref = await putWithImageOverrides("doc.pdf", undefined, { contentType: "application/pdf" });
    assert.throws(
      () => ref.imgTagWithSrcSet({ sizes: "100vw" }),
      (err: unknown) => err instanceof LocalError && /Use imgTag\(\) instead/.test(err.message),
    );
  });

  it("throws on a sub-320 image ref (image fields present, variants absent)", async () => {
    const ref = await putWithImageOverrides(
      "icon.png",
      {
        width_px: 200,
        height_px: 200,
        variant_spec_version: "v1",
        display_url: "https://cdn/_blob/icon.png",
        display_immutable_url: "https://cdn/_blob/icon.png",
      },
      { contentType: "image/png" },
    );
    assert.throws(
      () => ref.imgTagWithSrcSet({ sizes: "100vw" }),
      (err: unknown) => err instanceof LocalError && /Use imgTag\(\) instead/.test(err.message),
    );
  });

  it("(JPEG) emits the expected <picture> HTML with WebP-only source, srcset, sizes, and <img> fallback", async () => {
    const ref = await jpegRef();
    const html = ref.imgTagWithSrcSet({
      alt: "Hero",
      sizes: "(max-width: 800px) 100vw, 1920px",
    });

    assert.match(html, /^<picture>/);
    assert.match(html, /<\/picture>$/);
    assert.match(html, /<source type="image\/webp"/);
    assert.match(html, /srcset="https:\/\/cdn\/_blob\/t\.webp 320w, https:\/\/cdn\/_blob\/m\.webp 800w, https:\/\/cdn\/_blob\/l\.webp 1920w"/);
    assert.match(html, /sizes="\(max-width: 800px\) 100vw, 1920px"/);
    assert.match(html, /<img /);
    assert.match(html, /alt="Hero"/);
    assert.match(html, /width="4032"/);
    assert.match(html, /height="3024"/);
    assert.match(html, /loading="lazy"/);
    assert.match(html, /decoding="async"/);
  });

  it("(HEIC) <img src> is display_url, not cdn_url (HEIC bytes are unrenderable)", async () => {
    const ref = await putWithImageOverrides(
      "photo.heic",
      {
        width_px: 4032,
        height_px: 3024,
        variant_spec_version: "v1",
        display_url: "https://pr-abc.run402.com/_blob/photo-abcd1234-v1-display-deadbeef.jpg",
        display_immutable_url: "https://pr-abc.run402.com/_blob/photo-abcd1234-v1-display-deadbeef.jpg",
        variants: {
          thumb: { url: "https://h/_blob/t.webp", cdn_url: "https://cdn/_blob/t.webp", width_px: 320, height_px: 240, format: "webp", sha256: "1".repeat(64) },
          medium: { url: "https://h/_blob/m.webp", cdn_url: "https://cdn/_blob/m.webp", width_px: 800, height_px: 600, format: "webp", sha256: "2".repeat(64) },
          large: { url: "https://h/_blob/l.webp", cdn_url: "https://cdn/_blob/l.webp", width_px: 1920, height_px: 1440, format: "webp", sha256: "3".repeat(64) },
          display_jpeg: { url: "https://h/_blob/dj.jpg", cdn_url: "https://cdn/_blob/dj.jpg", width_px: 4032, height_px: 3024, format: "jpeg", sha256: "4".repeat(64) },
        },
      },
      { contentType: "image/heic" },
    );

    const html = ref.imgTagWithSrcSet({ sizes: "100vw" });
    assert.match(html, /src="https:\/\/pr-abc\.run402\.com\/_blob\/photo-abcd1234-v1-display-deadbeef\.jpg"/);
    assert.doesNotMatch(html, /src="[^"]*\.heic"/);
  });

  it("never emits an AVIF <source> element (footgun deferred)", async () => {
    const ref = await jpegRef();
    const html = ref.imgTagWithSrcSet({ sizes: "100vw" });
    assert.doesNotMatch(html, /image\/avif/);
  });

  it("loading: 'eager' override propagates to the <img>", async () => {
    const ref = await jpegRef();
    const html = ref.imgTagWithSrcSet({ sizes: "100vw", loading: "eager" });
    assert.match(html, /loading="eager"/);
    assert.doesNotMatch(html, /loading="lazy"/);
  });
});

/** Build a synthetic immutable CDN URL for the test fixtures. */
function ref_cdnImmutableLike(stem: string, ext: string): string {
  return `https://pr-abc.run402.com/_blob/${stem}-deadbeef.${ext}`;
}

// ---------------------------------------------------------------------------
// v1.50 — metadata + EXIF policy + media-picker queries
// ---------------------------------------------------------------------------

describe("assets.put — v1.50 metadata + exifPolicy round-trip", () => {
  it("threads validated metadata + exifPolicy onto the wire AssetPutEntry", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      { key: "hero.jpg", size_bytes: 9, content_type: "image/jpeg", visibility: "public", immutable: true, missing: true },
    ];
    const { fetch, calls } = mockFetch((call) =>
      installApplyHandler({ calls: outerCalls }, entries, shas)(call),
    );
    outerCalls = calls;
    const sdk = makeSdk(fetch);

    await sdk.assets.put(
      "prj_known",
      "hero.jpg",
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]),
      {
        contentType: "image/jpeg",
        metadata: { uploaded_by: "agent_abc", tags: ["hero", "banner"] },
        exifPolicy: "strip",
      },
    );
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"))!;
    const planBody = JSON.parse(planCall.body as string);
    const entry = planBody.spec.assets.put[0];
    assert.deepEqual(entry.metadata, { uploaded_by: "agent_abc", tags: ["hero", "banner"] });
    assert.equal(entry.exif_policy, "strip");
    // The camelCase SDK-input field MUST be stripped from the wire shape.
    assert.equal(entry.exifPolicy, undefined);
  });

  it("rejects nested metadata with INVALID_ASSET_METADATA before any HTTP call", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch");
    });
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.assets.put("prj_known", "x.txt", { content: "x" }, {
        metadata: { nested: { not: "allowed" } } as unknown as Record<string, string>,
      }),
      (err: unknown) =>
        err instanceof LocalError && (err as LocalError).code === "INVALID_ASSET_METADATA",
    );
    assert.equal(calls.length, 0);
  });

  it("sends an unknown exifPolicy and surfaces the gateway's INVALID_EXIF_POLICY", async () => {
    const envelope = {
      code: "INVALID_EXIF_POLICY",
      phase: "validate",
      resource: "assets.put[0].exif_policy",
      message: "exifPolicy must be 'keep' or 'strip'; got \"drop\"",
      retryable: false,
      next_actions: [{ type: "edit_request", why: "exifPolicy must be 'keep' or 'strip'" }],
    };
    const { fetch, calls } = mockFetch(() => json(envelope, 400));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.assets.put("prj_known", "x.txt", { content: "x" }, {
        exifPolicy: "drop" as unknown as "keep",
      }),
      (err: unknown) =>
        !(err instanceof LocalError) && (err as { code?: string }).code === "INVALID_EXIF_POLICY",
    );
    const planCall = calls.find((c) => c.url.endsWith("/apply/v1/plans"));
    assert.ok(planCall, "the plan request carrying the policy is sent");
    assert.equal(JSON.parse(planCall.body as string).spec.assets.put[0].exif_policy, "drop");
  });
});

describe("assets.ls — v1.50 sort + filter surface", () => {
  it("serializes documented sort + filter into the query string", async () => {
    const { fetch, calls } = mockFetch(() => json({ blobs: [], next_cursor: null }));
    const sdk = makeSdk(fetch);
    await sdk.assets.ls("prj_known", {
      sort: "createdAt:desc",
      filter: {
        uploaded_by: "agent_abc",
        is_image: true,
        min_width: 320,
        format: "webp",
      },
    });
    const u = new URL(calls[0]!.url);
    assert.equal(u.pathname, "/projects/v1/prj_known/storage/blobs");
    assert.equal(u.searchParams.get("sort"), "createdAt:desc");
    assert.equal(u.searchParams.get("filter_uploaded_by"), "agent_abc");
    assert.equal(u.searchParams.get("filter_is_image"), "true");
    assert.equal(u.searchParams.get("filter_min_width"), "320");
    assert.equal(u.searchParams.get("filter_format"), "webp");
  });

  it("sends an unknown filter key and surfaces the gateway's INVALID_FILTER_KEY", async () => {
    const envelope = {
      message: "Unknown filter key 'filter_uploadedBy'",
      code: "INVALID_FILTER_KEY",
      next_actions: [{ type: "edit_request", why: "Use one of the documented filter_<key> parameters." }],
    };
    const { fetch, calls } = mockFetch(() => json(envelope, 400));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.assets.ls("prj_known", {
        filter: { uploadedBy: "x" } as unknown as Record<string, never>,
      }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "INVALID_FILTER_KEY");
        assert.deepEqual(err.nextActions, envelope.next_actions);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]!.url).searchParams.get("filter_uploadedBy"), "x");
  });

  it("sends an unknown sort and surfaces the gateway's INVALID_SORT", async () => {
    const envelope = {
      message: "Invalid sort value 'size:asc'",
      code: "INVALID_SORT",
      next_actions: [{ type: "edit_request", why: "Use key:asc, createdAt:asc or createdAt:desc." }],
    };
    const { fetch, calls } = mockFetch(() => json(envelope, 400));
    const sdk = makeSdk(fetch);
    await assert.rejects(
      sdk.assets.ls("prj_known", { sort: "size:asc" as unknown as "key:asc" }),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "INVALID_SORT",
    );
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]!.url).searchParams.get("sort"), "size:asc");
  });

  it("threads new ls response fields (metadata + image_format + image_info + image_exif + image_exif_policy) through", async () => {
    const responseRow = {
      key: "hero.jpg",
      size_bytes: 1234,
      content_type: "image/jpeg",
      visibility: "public",
      created_at: "2026-05-20T00:00:00Z",
      metadata: { uploaded_by: "agent_abc", tags: ["hero"] },
      image_format: "jpeg",
      image_info: { has_alpha: false, color_space: "srgb", orientation: 1 },
      image_exif: { Make: "Canon" },
      image_exif_policy: "keep",
      width_px: 1920,
      height_px: 1080,
      blurhash: "L9AB*A%MfQ%M-;ofWBay~qof%Mt7",
    };
    const { fetch } = mockFetch(() =>
      json({ blobs: [responseRow], next_cursor: null }),
    );
    const sdk = makeSdk(fetch);
    const data = await sdk.assets.ls("prj_known");
    const row = data.blobs[0]!;
    assert.deepEqual(row.metadata, { uploaded_by: "agent_abc", tags: ["hero"] });
    assert.equal(row.image_format, "jpeg");
    assert.deepEqual(row.image_info, { has_alpha: false, color_space: "srgb", orientation: 1 });
    assert.deepEqual(row.image_exif, { Make: "Canon" });
    assert.equal(row.image_exif_policy, "keep");
    assert.equal(row.width_px, 1920);
    assert.equal(row.height_px, 1080);
    assert.equal(row.blurhash, "L9AB*A%MfQ%M-;ofWBay~qof%Mt7");
  });
});

// ─── re-plan merge must not drop the image-shape fields ─────────────────────
//
// On a fresh image upload, the FIRST `/apply/v1/plans` happens before the blob
// row exists, so the asset_ref has no image fields. After commit, the SDK
// re-plans (`dry_run=true`) to pick up post-commit variant data — at which
// point the gateway's read-side fix surfaces
// all v1.50 + v1.54 fields. The SDK's merge then has to actually copy those
// fields onto the existing manifest entry; otherwise they fall off and
// `buildAssetRef`'s `?? null` widens them back to null in the final result.

describe("assets.put — issue #415 — re-plan merge threads v1.50 + v1.54 fields", () => {
  it("post-commit re-plan response surfacing image_format / image_info / image_exif_policy / metadata / blurhash_data_url / asset_schema is preserved on the returned AssetRef", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    // The mock differentiates the two plan calls by `dry_run=true` in the URL:
    //   - First plan (no dry_run): asset_ref has only base fields (the blob
    //     row doesn't exist yet at plan time for a fresh upload).
    //   - Re-plan (dry_run=true): asset_ref carries v1.49 + v1.50 + v1.54
    //     fields because the gateway has now committed the row.
    const handler = async (call: FetchCall): Promise<Response> => {
      if (call.url.includes("/apply/v1/plans") && call.method === "POST" && !/\/commit$/.test(call.url)) {
        const body = JSON.parse(call.body as string);
        const putEntries = body.spec.assets.put as Array<{
          key: string;
          sha256: string;
          size_bytes: number;
          content_type: string;
          visibility: "public" | "private";
          immutable: boolean;
        }>;
        for (const e of putEntries) shas.set(e.key, e.sha256);
        const isReplan = call.url.includes("dry_run=true");
        const missing_content = isReplan
          ? []
          : putEntries.map((e) => ({
              sha256: e.sha256,
              size: e.size_bytes,
              content_type: e.content_type,
              present: false,
            }));
        const asset_entries = putEntries.map((e) => {
          const sha = e.sha256;
          const suffix = sha.slice(0, 8);
          const dotIdx = e.key.lastIndexOf(".");
          const suffixedKey =
            dotIdx > 0
              ? `${e.key.slice(0, dotIdx)}-${suffix}${e.key.slice(dotIdx)}`
              : `${e.key}-${suffix}`;
          const host = "pr-abc.run402.com";
          const url = `https://${host}/_blob/${e.key}`;
          const immutableUrl = `https://${host}/_blob/${suffixedKey}`;
          const base: Record<string, unknown> = {
            key: e.key,
            sha256: sha,
            size_bytes: e.size_bytes,
            content_type: e.content_type,
            visibility: e.visibility,
            immutable: e.immutable,
            url,
            immutable_url: immutableUrl,
            cdn_url: url,
            cdn_immutable_url: immutableUrl,
            sri: `sha256-${Buffer.from(sha, "hex").toString("base64")}`,
            etag: `"sha256-${sha}"`,
            content_digest: `sha-256=:${Buffer.from(sha, "hex").toString("base64")}:`,
          };
          if (isReplan) {
            base.width_px = 1024;
            base.height_px = 1024;
            base.blurhash = "LcK-B.aK_Nt6~DR*-;xao}kCMyWC";
            base.variant_spec_version = "v1";
            base.display_url = url;
            base.display_immutable_url = immutableUrl;
            base.variants = {
              thumb: {
                url: `https://${host}/_blob/thumb.webp`,
                cdn_url: `https://${host}/_blob/thumb.webp`,
                width_px: 320,
                height_px: 320,
                format: "webp",
                sha256: "1".repeat(64),
              },
              medium: {
                url: `https://${host}/_blob/medium.webp`,
                cdn_url: `https://${host}/_blob/medium.webp`,
                width_px: 800,
                height_px: 800,
                format: "webp",
                sha256: "2".repeat(64),
              },
              large: {
                url: `https://${host}/_blob/large.webp`,
                cdn_url: `https://${host}/_blob/large.webp`,
                width_px: 1024,
                height_px: 1024,
                format: "webp",
                sha256: "3".repeat(64),
              },
            };
            base.image_format = "jpeg";
            base.image_info = {
              has_alpha: false,
              color_space: "srgb",
              animated: false,
              orientation: 1,
            };
            base.image_exif = { Make: "Apple" };
            base.image_exif_policy = "keep";
            base.metadata = { caption: "rooftop", tags: ["sunset"] };
            base.blurhash_data_url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA";
            base.asset_schema = "v1.54";
          }
          return {
            key: e.key,
            sha256: sha,
            size_bytes: e.size_bytes,
            content_type: e.content_type,
            visibility: e.visibility,
            immutable: e.immutable,
            status: isReplan ? "present" : "upload_pending",
            asset_ref: base,
          };
        });
        return json({
          plan_id: "plan_x",
          operation_id: "op_x",
          base_release_id: null,
          manifest_digest: "digest_x",
          missing_content,
          asset_entries,
          diff: { resources: {} },
          warnings: [],
        });
      }
      if (call.url.endsWith("/content/v1/plans") && call.method === "POST") {
        const body = JSON.parse(call.body as string);
        const content = body.content as Array<{
          sha256: string;
          size: number;
          content_type?: string;
        }>;
        return json({
          plan_id: "cplan_x",
          expires_at: "2030-01-01T00:00:00Z",
          missing: content.map((c) => ({
            sha256: c.sha256,
            mode: "single",
            part_size_bytes: c.size,
            part_count: 1,
            parts: [
              {
                part_number: 1,
                url: `https://s3.test/${c.sha256}/p1`,
                byte_start: 0,
                byte_end: c.size - 1,
              },
            ],
            upload_id: `u_${c.sha256.slice(0, 8)}`,
            staging_key: `_staging/u/${c.sha256}`,
            expires_at: "2030-01-01T00:00:00Z",
          })),
          entries: content.map((c) => ({ sha256: c.sha256, missing: true })),
        });
      }
      if (call.url.startsWith("https://s3.test/") && call.method === "PUT") {
        return new Response("", { status: 200, headers: { etag: '"e"' } });
      }
      if (call.url.match(/\/content\/v1\/plans\/[^/]+\/commit$/) && call.method === "POST") {
        return json({});
      }
      if (call.url.match(/\/apply\/v1\/plans\/[^/]+\/commit$/) && call.method === "POST") {
        return json({
          operation_id: "op_x",
          status: "ready",
          release_id: "rel_x",
          urls: { project: "https://prj.run402.test", project_public_id: "abc" },
        });
      }
      throw new Error("unexpected call: " + call.method + " " + call.url);
    };
    const { fetch, calls } = mockFetch((call) => handler(call));
    outerCalls = calls;
    void outerCalls;
    const sdk = makeSdk(fetch);

    const ref = await sdk.assets.put(
      "prj_known",
      "issue-415/portrait.jpg",
      new Uint8Array([1, 2, 3, 4]),
      { contentType: "image/jpeg" },
    );

    // The user's reported bug: these were all null on the returned AssetRef.
    assert.equal(ref.image_format, "jpeg");
    assert.deepEqual(ref.image_info, {
      has_alpha: false,
      color_space: "srgb",
      animated: false,
      orientation: 1,
    });
    assert.deepEqual(ref.image_exif, { Make: "Apple" });
    assert.equal(ref.image_exif_policy, "keep");
    assert.deepEqual(ref.metadata, { caption: "rooftop", tags: ["sunset"] });
    assert.equal(
      ref.blurhash_data_url,
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA",
    );
    assert.equal(ref.asset_schema, "v1.54");
    // v1.49 regression guard — these already worked before the fix.
    assert.equal(ref.width_px, 1024);
    assert.equal(ref.blurhash, "LcK-B.aK_Nt6~DR*-;xao}kCMyWC");
    assert.ok(ref.variants?.thumb, "thumb variant copied through");
  });
});

// ─── AssetRef alias-consistency gate (canonical snake ↔ camelCase) ───────────
//
// The gateway wire shape is snake_case; the SDK's AssetRef adds camelCase
// conveniences for typed consumers (e.g. @run402/astro reads `cdnUrl`).
// This gate pins two invariants:
//   (a) every documented camelCase alias STRICTLY equals its canonical
//       snake-cased source value, and
//   (b) the AssetRef exposes NO camelCase data key outside the documented
//       set below — a new field added only-camel, or dual-cased with
//       diverging values, fails here.
describe("AssetRef alias consistency (never-regress gate)", () => {
  // Documented camelCase surface on AssetRef, enumerated from buildAssetRef
  // in assets.ts. Two groups:
  //   aliases  — camel key duplicating a canonical wire value
  //   conveniences — SDK-only computed fields with no snake twin by design
  const DOCUMENTED_CAMEL_ALIASES = new Set([
    "size",           // ↔ size_bytes (lowercase, still an alias)
    "contentSha256",  // ↔ sha256
    "contentType",    // ↔ wire content_type
    "immutableUrl",   // ↔ immutable_url
    "cdnUrl",         // ↔ wire cdn_immutable_url (immutable CDN form)
    "cdnMutableUrl",  // ↔ wire cdn_url (mutable CDN form)
    "contentDigest",  // ↔ wire content_digest
    "displayUrl",     // ↔ display_url (image refs only)
  ]);
  const DOCUMENTED_CAMEL_CONVENIENCES = new Set([
    "cacheKind", // semantic cache-kind hint (no snake twin on the wire)
    "thumbUrl",  // variants.thumb.cdn_url ?? displayUrl (image refs only)
  ]);

  it("every camelCase alias strictly equals its snake twin and no undocumented camelCase key exists", async () => {
    const ref = await putWithImageOverrides("alias-hero.jpg", {
      width_px: 4032,
      height_px: 3024,
      blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
      variant_spec_version: "v1",
      display_url: "https://pr-abc.run402.com/_blob/alias-hero-3a7fc02e.jpg",
      display_immutable_url: "https://pr-abc.run402.com/_blob/alias-hero-3a7fc02e.jpg",
      variants: {
        thumb: { url: "https://h/t.webp", cdn_url: "https://cdn/t.webp", width_px: 320, height_px: 240, format: "webp", sha256: "9b21fa" + "0".repeat(58) },
        medium: { url: "https://h/m.webp", cdn_url: "https://cdn/m.webp", width_px: 800, height_px: 600, format: "webp", sha256: "ab19c4" + "0".repeat(58) },
        large: { url: "https://h/l.webp", cdn_url: "https://cdn/l.webp", width_px: 1920, height_px: 1440, format: "webp", sha256: "7e2c11" + "0".repeat(58) },
      },
    });
    const sha = await applySha256Hex(new Uint8Array([1, 2, 3, 4]));
    const sriBase64 = Buffer.from(sha, "hex").toString("base64");

    // (a) alias values strictly equal their canonical snake source.
    assert.equal(ref.size, ref.size_bytes);
    assert.equal(ref.contentSha256, ref.sha256);
    assert.equal(ref.immutableUrl, ref.immutable_url);
    assert.equal(ref.displayUrl, ref.display_url);
    // The mock gateway sets cdn_immutable_url = immutable_url and
    // cdn_url = url, so the CDN aliases must land on those wire values.
    assert.equal(ref.cdnUrl, ref.immutable_url);
    assert.equal(ref.cdnMutableUrl, ref.url);
    // contentType echoes the effective content type.
    assert.equal(ref.contentType, "image/jpeg");
    // Integrity fields must agree with the canonical SHA (same derivation
    // the gateway uses for wire sri/etag/content_digest).
    assert.equal(ref.etag, `"sha256-${sha}"`);
    assert.equal(ref.sri, `sha256-${sriBase64}`);
    assert.equal(ref.contentDigest, `sha-256=:${sriBase64}:`);

    // (b) never-regress: no camelCase data key outside the documented set.
    const documented = new Set([...DOCUMENTED_CAMEL_ALIASES, ...DOCUMENTED_CAMEL_CONVENIENCES]);
    const undocumented = Object.entries(ref)
      .filter(([, value]) => typeof value !== "function")
      .map(([key]) => key)
      .filter((key) => /[A-Z]/.test(key) && !documented.has(key));
    assert.deepEqual(
      undocumented,
      [],
      `AssetRef grew undocumented camelCase key(s): ${undocumented.join(", ")}. ` +
      "Either add the canonical snake_case field (preferred) or extend the documented alias map here AND in cli/lib/asset-wire.mjs.",
    );
  });

  it("non-image refs carry the same alias guarantees (no image conveniences)", async () => {
    let outerCalls: FetchCall[] = [];
    const shas = new Map<string, string>();
    const entries: ApplyAssetEntry[] = [
      { key: "report.pdf", size_bytes: 3, content_type: "application/pdf", visibility: "public", immutable: true, missing: true },
    ];
    const { fetch, calls } = mockFetch((call) => installApplyHandler({ calls: outerCalls }, entries, shas)(call));
    outerCalls = calls;
    const sdk = makeSdk(fetch);
    const ref = await sdk.assets.put("prj_known", "report.pdf", { bytes: new TextEncoder().encode("abc") }, { immutable: true });

    assert.equal(ref.size, ref.size_bytes);
    assert.equal(ref.contentSha256, ref.sha256);
    assert.equal(ref.immutableUrl, ref.immutable_url);
    assert.equal(ref.cdnUrl, ref.immutable_url);
    assert.equal(ref.cdnMutableUrl, ref.url);
    assert.equal(ref.thumbUrl, undefined);
    assert.equal(ref.displayUrl, undefined);
  });
});

describe("assets — the actedAs of a refusal", () => {
  it("lifts X-Run402-Acted-As onto the thrown error", async () => {
    const { fetch } = mockFetch(() => new Response(JSON.stringify({ code: "FORBIDDEN", message: "Not authorized for this project action", details: { caller_role: "viewer" } }), {
      status: 403,
      headers: { "content-type": "application/json", "x-run402-acted-as": "credential=siwx_eoa; principal=prn_1; role=viewer" },
    }));
    const sdk = makeSdk(fetch);
    await assert.rejects(sdk.assets.rm("prj_known", "a.png"), (err: unknown) => {
      assert.equal((err as { actedAs?: string }).actedAs, "credential=siwx_eoa; principal=prn_1; role=viewer");
      return true;
    });
  });
});
