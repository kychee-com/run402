/**
 * run402 assets — direct-to-S3 storage CLI.
 *
 * Usage:
 *   run402 assets put <file> [files...] [--project <project_id>] [--key <dest>] [--content-type <mime>] [--private] [--immutable] [--stream]
 *   run402 assets get <key> --output <file> [--project <project_id>]
 *   run402 assets ls [--project <project_id>] [--prefix <p>] [--limit <n>] [--cursor <c>]
 *   run402 assets rm <key> [--project <project_id>]
 *   run402 assets sign <key> [keys...] [--project <project_id>] [--ttl <seconds>] [--variant <kind>[,<kind>...]] [--index <n>[,<n>...]]
 *
 * `put` delegates to `sdk.assets.put` (unified apply); the gateway never
 * carries upload bytes — PUTs go straight to S3 from the client.
 */

import {
  statSync,
  mkdirSync,
  existsSync,
  createWriteStream,
} from "node:fs";
import { basename, dirname, resolve as resolvePath } from "node:path";
import { pipeline } from "node:stream/promises";

import { resolveProjectIdAllowingLegacyEnv } from "./config.mjs";
import { getSdk } from "./sdk.mjs";
import { file } from "#sdk/node";
import { reportSdkError, fail } from "./sdk-errors.mjs";
import { assertKnownFlags, hasHelp, normalizeArgv, parseIntegerArg, failUnknownSubcommand } from "./argparse.mjs";
import { toWireAssetRef } from "./asset-wire.mjs";

const HELP = `run402 blob — Direct-to-S3 blob storage

Usage:
  run402 assets put <file> [files...] [options]
  run402 assets get <key> --output <file> [options]
  run402 assets ls [options]
  run402 assets rm <key> [options]
  run402 assets sign <key> [keys...] [options]
  run402 assets diagnose <url> [options]

Options:
  --project <project_id>      Project ID (defaults to active project from 'run402 projects use')
  --key <dest>        Destination key (put only; defaults to file basename)
  --content-type <mime>  MIME override for blob put (defaults to extension inference)
  --private           Upload as private (not served by CDN; apikey required to read)
  --immutable         Append a content-hash suffix to the URL so overwrites produce distinct URLs.
  --meta <k=v>        v1.50: attach caller-supplied metadata to the upload (repeatable). Number
                      coercion on pure digits; comma-split into string[]; "true"/"false" → boolean.
  --exif-policy keep|strip  v1.50: EXIF retention policy for image uploads (default keep).
  --stream            NDJSON per-file progress events (for agent consumption).
                      Without --stream, only the final results array is
                      printed.
  --prefix <p>        Prefix filter (ls only)
  --limit <n>         Max results (ls only; default 100, max 1000)
  --cursor <c>        ls only: the next_cursor of the previous page, echoed as is.
  --sort <key>        v1.50 ls only: key:asc | createdAt:asc | createdAt:desc (default key:asc).
  --filter <k=v>      v1.50 ls only: media-picker filter (repeatable). Keys: uploaded_by, tag,
                      format, is_image, min_width, max_width, min_height, max_height.
  --ttl <seconds>     Signed-URL TTL (sign only; default 3600, min 60, max 604800)
  --variant <kinds>   Sign image variants or a prepared video's outputs instead
                      of the original (sign only; comma-separated thumb | medium |
                      large | display_jpeg | video_web | video_poster |
                      video_transcript | video_stills | video_still)
  --index <n>         With --variant video_still: which stills (sign only;
                      comma-separated, 0 to video.stills.count - 1)

Examples:
  run402 assets put ./artifact.tgz --project prj_abc123
  run402 assets put ./hero.jpg --project prj_abc123 --meta uploaded_by=agent_abc --meta tags=hero,banner --exif-policy strip
  run402 assets put ./dist/**/*.png --project prj_abc123 --key assets/
  run402 assets put huge.bin --project prj_abc123 --immutable
  run402 assets get images/logo.png --output /tmp/logo.png --project prj_abc123
  run402 assets ls --project prj_abc123 --prefix images/ --sort createdAt:desc --filter is_image=true --filter min_width=320
  run402 assets rm images/logo.png --project prj_abc123
  run402 assets sign images/logo.png --project prj_abc123 --ttl 600

Note: the CLI delegates to sdk.assets.put, which routes through unified
apply; resume semantics live at the apply-plan level (24h plan TTL).
`;

const SUB_HELP = {
  put: `run402 assets put — Upload one or more files to blob storage

Usage:
  run402 assets put <file> [files...] [options]

Arguments:
  <file>              Path to a file (or glob); pass multiple files to batch-upload

Options:
  --project <project_id>      Project ID (defaults to active project from 'run402 projects use')
  --key <dest>        Destination key; defaults to file basename. Use trailing '/' as prefix.
  --content-type <mime>  MIME override; defaults to inferring from the destination key extension
  --private           Upload as private (not served by CDN; apikey required to read)
  --immutable         Append content-hash suffix so overwrites produce distinct URLs
  --meta <k=v>        v1.50: attach metadata (repeatable). Coercion rules:
                        - pure digits (with optional '-' / '.') → number
                        - 'true' / 'false' → boolean
                        - value containing ',' → string[]
                        - everything else → string
                      Examples: --meta uploaded_by=agent_abc --meta version=3 --meta tags=hero,banner
  --exif-policy keep|strip  v1.50: EXIF retention policy. Default 'keep'. 'strip' discards EXIF
                      from the stored bytes and the image_exif response field.
  --stream            Emit NDJSON per-file progress events on stdout (for
                      agent consumption). Default: emit only the final
                      results array (also JSON).

Examples:
  run402 assets put ./artifact.tgz --project prj_abc123
  run402 assets put ./dist/**/*.png --project prj_abc123 --key assets/
  run402 assets put ./asset --project prj_abc123 --key assets/logo --content-type image/svg+xml
  run402 assets put huge.bin --project prj_abc123 --immutable
  run402 assets put ./hero.jpg --project prj_abc123 --meta uploaded_by=agent_abc --meta tags=hero,banner --exif-policy strip
`,
  get: `run402 assets get — Download a blob by key

Usage:
  run402 assets get <key> --output <file> [options]

Arguments:
  <key>               Blob key to download

Options:
  --output <file>     Local destination path (required)
  --project <project_id>      Project ID (defaults to active project)

Examples:
  run402 assets get images/logo.png --output /tmp/logo.png --project prj_abc123
`,
  ls: `run402 assets ls — List blob keys in a project

Usage:
  run402 assets ls [options]

Options:
  --project <project_id>      Project ID (defaults to active project)
  --prefix <p>        Only list keys starting with this prefix
  --limit <n>         Max results (default 100, max 1000)
  --cursor <c>        Next page: pass the previous page's next_cursor unchanged
                      (opaque). Repeat while has_more is true.
  --sort <key>        v1.50: key:asc (default) | createdAt:asc | createdAt:desc.
                      Cursor is sort-pinned — a cursor reused under another sort returns
                      the first page with "reset": true.
  --filter <k=v>      v1.50: media-picker filter (repeatable). Allowed keys:
                        - uploaded_by, tag, format (exact string match)
                        - is_image (true|false)
                        - min_width, max_width, min_height, max_height (non-negative int)
                      Unknown keys are rejected client-side with INVALID_FILTER_KEY.

Examples:
  run402 assets ls --project prj_abc123
  run402 assets ls --project prj_abc123 --prefix images/ --limit 500
  run402 assets ls --project prj_abc123 --prefix images/ --limit 1000 --cursor <next_cursor>
  run402 assets ls --project prj_abc123 --sort createdAt:desc --filter is_image=true --filter min_width=320
  run402 assets ls --project prj_abc123 --filter uploaded_by=agent_abc --filter tag=hero
`,
  rm: `run402 assets rm — Delete a blob

Usage:
  run402 assets rm <key> [options]

Arguments:
  <key>               Blob key to delete

Options:
  --project <project_id>      Project ID (defaults to active project)

Examples:
  run402 assets rm images/logo.png --project prj_abc123
`,
  sign: `run402 assets sign — Create signed download URLs for blobs

Usage:
  run402 assets sign <key> [keys...] [options]

Arguments:
  <key>               Blob key to sign; several keys are signed in one request

Options:
  --project <project_id>      Project ID (defaults to active project)
  --ttl <seconds>     Signed-URL TTL (default 3600, min 60, max 604800)
  --variant <kinds>   Sign an image's encoded variants instead of the
                      original: thumb | medium | large (WebP) or display_jpeg
                      (HEIC sources); or a prepared video's video_web |
                      video_poster | video_transcript | video_stills (the
                      stills manifest) | video_still (one still, with
                      --index). Comma-separated for several. How a private
                      image's variants are served.
  --index <n>         With --variant video_still: which stills, 0 to the
                      video's stills.count - 1. Comma-separated for several.

Output:
  One key and at most one variant prints { signed_url, expires_at,
  expires_in, variant?, index? }. Several keys or variants are signed in one
  request (POST /storage/v1/blobs/sign, up to 1000 URLs, every key times
  every variant, each still of --index) and print { items, expires_at,
  expires_in }: items in order, each { key, variant?, index?, signed_url }
  or { key, variant?, index?, error } for a key, variant or still the
  project lacks.

  Each signed_url is a CloudFront link signed for that one object: any
  web page can read it, it answers Range requests, and deleting or
  overwriting the blob revokes it within a minute.

Examples:
  run402 assets sign reports/2025-q4.pdf --project prj_abc123 --ttl 600
  run402 assets sign family/photo.jpg --variant medium --ttl 3600
  run402 assets sign family/a.jpg family/b.jpg --variant thumb,medium,large
  run402 assets sign albums/page1.mp4 --variant video_still --index 0,1,2
`,
  diagnose: `run402 assets diagnose — Inspect the live CDN state for a public blob URL

Usage:
  run402 assets diagnose <url> [options]

Arguments:
  <url>               Full blob URL (e.g. https://app.run402.com/_blob/avatar.png)

Options:
  --project <project_id>      Project ID (defaults to active project)

Output:
  - Prints the JSON envelope on stdout (parseable by agent shell loops).
  - Vantage caveat ("# probed once from gateway-us-east-1; not a global view")
    on stderr — visible to a person at a TTY, ignored by piped consumers.

Exit codes:
  0   observed SHA matches the gateway's expected SHA
  1   observed SHA does not match (or probe returned no SHA)

Agent loop pattern:
  until run402 assets diagnose <url>; do sleep 1; done

Examples:
  run402 assets diagnose https://app.run402.com/_blob/avatar.png
`,
};

function die(msg, exit_code = 1) {
  fail({ code: "BAD_USAGE", message: msg, exit_code });
}

function parseArgs(rawArgs) {
  const args = normalizeArgv(rawArgs);
  const valueFlags = [
    "--project", "--key", "--content-type", "--prefix",
    "--limit", "--output", "-o", "--ttl", "--variant", "--index",
    "--meta", "--exif-policy", "--sort", "--filter", "--cursor",
  ];
  assertKnownFlags(args, [
    "--project",
    "--key",
    "--content-type",
    "--private",
    "--immutable",
    "--stream",
    "--prefix",
    "--limit",
    "--output",
    "-o",
    "--ttl",
    "--variant",
    "--index",
    "--meta",
    "--exif-policy",
    "--sort",
    "--filter",
    "--cursor",
    "--help",
    "-h",
  ], valueFlags);
  const out = { positional: [], project: null, key: null, private: false, immutable: false,
                 stream: false, prefix: null, limit: null,
                 output: null, ttl: null, variant: null, contentType: null,
                 metadata: null, exifPolicy: null, sort: null, filter: null, cursor: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--project") out.project = args[++i];
    else if (a === "--key") out.key = args[++i];
    else if (a === "--content-type") out.contentType = parseContentTypeFlag("--content-type", args[++i]);
    else if (a === "--private") out.private = true;
    else if (a === "--immutable") out.immutable = true;
    else if (a === "--stream") out.stream = true;
    else if (a === "--prefix") out.prefix = args[++i];
    else if (a === "--limit") out.limit = parseIntegerArg("--limit", args[++i]);
    else if (a === "--output" || a === "-o") out.output = args[++i];
    else if (a === "--ttl") out.ttl = parseIntegerArg("--ttl", args[++i]);
    else if (a === "--variant") out.variants = parseVariantFlag(args[++i]);
    else if (a === "--index") out.indexes = parseIndexFlag(args[++i]);
    // Repeatable --meta key=value (number-coerce on pure digits,
    // comma-split into string[] when value contains ',', "true"/"false"
    // → boolean, else string). Multiple --meta flags accumulate into a
    // single flat metadata object.
    else if (a === "--meta") {
      if (out.metadata === null) out.metadata = {};
      applyMetaFlag(out.metadata, args[++i]);
    }
    else if (a === "--exif-policy") out.exifPolicy = parseExifPolicyFlag(args[++i]);
    // ls --sort and repeatable --filter k=v.
    else if (a === "--cursor") out.cursor = args[++i];
    else if (a === "--sort") out.sort = parseSortFlag(args[++i]);
    else if (a === "--filter") {
      if (out.filter === null) out.filter = {};
      applyFilterFlag(out.filter, args[++i]);
    }
    else if (!a.startsWith("--")) out.positional.push(a);
  }
  return out;
}

/** Parses a single `--meta key=value` token. Coerces value:
 *    - numeric digits (with optional leading `-` / decimal) → number
 *    - "true" / "false" → boolean
 *    - commas → string[] (each segment stays a string; agents wanting
 *      mixed-type arrays should use the SDK directly)
 *    - everything else → string
 */
function applyMetaFlag(metadata, raw) {
  if (typeof raw !== "string") {
    fail({ code: "BAD_FLAG", message: "--meta requires a key=value argument" });
  }
  const eq = raw.indexOf("=");
  if (eq <= 0) {
    fail({
      code: "BAD_FLAG",
      message: `--meta requires key=value form, got: ${raw}`,
      details: { flag: "--meta", value: raw },
    });
  }
  const key = raw.slice(0, eq).trim();
  if (key.length === 0) {
    fail({
      code: "BAD_FLAG",
      message: `--meta key must be non-empty, got: ${raw}`,
      details: { flag: "--meta", value: raw },
    });
  }
  const rawValue = raw.slice(eq + 1);
  metadata[key] = coerceMetaValue(rawValue);
}

function coerceMetaValue(value) {
  if (value.includes(",")) {
    return value.split(",").map((s) => s);
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (value.length > 0 && /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return value;
}

// --exif-policy and --sort pass through as given; the gateway judges the value.
function parseExifPolicyFlag(raw) {
  return raw;
}

function parseSortFlag(raw) {
  return raw;
}

const VALID_FILTER_KEYS = new Set([
  "uploaded_by", "tag", "format", "is_image",
  "min_width", "max_width", "min_height", "max_height",
]);
function applyFilterFlag(filter, raw) {
  if (typeof raw !== "string") {
    fail({ code: "BAD_FLAG", message: "--filter requires a key=value argument" });
  }
  const eq = raw.indexOf("=");
  if (eq <= 0) {
    fail({
      code: "BAD_FLAG",
      message: `--filter requires key=value form, got: ${raw}`,
      details: { flag: "--filter", value: raw },
    });
  }
  const key = raw.slice(0, eq).trim();
  const value = raw.slice(eq + 1);
  if (!VALID_FILTER_KEYS.has(key)) {
    fail({
      code: "INVALID_FILTER_KEY",
      message: `--filter key ${key} not in: ${[...VALID_FILTER_KEYS].join(", ")}`,
      details: { flag: "--filter", key },
    });
  }
  if (key === "is_image") {
    if (value !== "true" && value !== "false") {
      fail({
        code: "INVALID_FILTER_KEY",
        message: `--filter is_image must be 'true' or 'false', got: ${value}`,
      });
    }
    filter[key] = value === "true";
  } else if (key === "min_width" || key === "max_width" || key === "min_height" || key === "max_height") {
    const n = Number(value);
    if (value.trim() === "" || !Number.isSafeInteger(n)) {
      fail({
        code: "INVALID_FILTER_KEY",
        message: `--filter ${key} must be an integer, got: ${value}`,
      });
    }
    filter[key] = n;
  } else {
    filter[key] = value;
  }
}

function parseContentTypeFlag(name, value) {
  if (value === undefined || value === null) {
    fail({
      code: "BAD_FLAG",
      message: `${name} requires a MIME type value`,
      details: { flag: name },
    });
  }
  return String(value).trim();
}

// ---------------------------------------------------------------------------
// put
// ---------------------------------------------------------------------------

async function putOne(projectId, filePath, opts) {
  const stat = statSync(filePath);
  if (!stat.isFile()) {
    die(`Not a regular file: ${filePath}`);
  }
  const destKey = computeDestKey(filePath, opts.key);

  // The CLI delegates to `sdk.assets.put`, which routes through the
  // unified-apply hero (apply/v1/plans -> content/v1/plans -> S3 PUT ->
  // commit). It hands over the file, not its bytes: the SDK hashes it by
  // streaming and uploads it part by part from disk (16 MiB parts above
  // 64 MiB, a failed part resent alone), so a file up to 10 GiB needs one part
  // of memory.
  log(opts, { event: "start", key: destKey, size_bytes: stat.size });
  const result = await getSdk().assets.put(projectId, destKey, file(filePath), {
    contentType: opts.contentType ?? guessContentType(destKey),
    visibility: opts.private ? "private" : "public",
    immutable: opts.immutable,
    // Threads caller-supplied metadata + EXIF policy through. The
    // SDK validates each value with the same error code (INVALID_ASSET_
    // METADATA / INVALID_EXIF_POLICY) the gateway returns, so a bad
    // --meta / --exif-policy fails fast without an HTTP roundtrip.
    ...(opts.metadata ? { metadata: opts.metadata } : {}),
    ...(opts.exifPolicy ? { exifPolicy: opts.exifPolicy } : {}),
  });
  // Canonical wire shape only on stdout: snake_case keys, no camelCase
  // duplicates (the SDK's AssetRef carries both; toWireAssetRef projects).
  const wire = toWireAssetRef(result);
  log(opts, { event: "done", ...wire });
  return wire;
}

function computeDestKey(filePath, keyOpt) {
  if (!keyOpt) return basename(filePath);
  if (keyOpt.endsWith("/")) return keyOpt + basename(filePath);
  return keyOpt;
}

async function put(argv) {
  const opts = parseArgs(argv);
  const resolvedId = resolveProjectIdAllowingLegacyEnv(opts.project);

  if (opts.positional.length === 0) die("At least one file path is required");
  if (opts.positional.length > 1 && opts.key && !opts.key.endsWith("/")) {
    die("--key across multiple files requires a directory prefix (ending with /)");
  }

  const results = [];
  for (const filePath of opts.positional) {
    if (!existsSync(filePath)) die(`File not found: ${filePath}`);
    try {
      const r = await putOne(resolvedId, filePath, opts);
      results.push({ file: filePath, ...r });
    } catch (err) {
      reportSdkError(err);
    }
  }
  if (!opts.stream) console.log(JSON.stringify(results, null, 2));
}

// ---------------------------------------------------------------------------
// get
// ---------------------------------------------------------------------------

async function get(argv) {
  const opts = parseArgs(argv);
  const resolvedId = resolveProjectIdAllowingLegacyEnv(opts.project);
  if (opts.positional.length === 0) die("Key required");
  if (opts.positional.length > 1) die("blob get expects exactly one key");
  if (!opts.output) die("--output <file> required");
  const key = opts.positional[0];

  let res;
  try {
    res = await getSdk().assets.get(resolvedId, key);
  } catch (err) {
    reportSdkError(err);
    return;
  }
  if (!res.body) die("Empty response body");

  mkdirSync(dirname(resolvePath(opts.output)), { recursive: true });
  await pipeline(res.body, createWriteStream(opts.output));
  console.log(JSON.stringify({ key, project_id: resolvedId, output: opts.output }));
}

// ---------------------------------------------------------------------------
// ls
// ---------------------------------------------------------------------------

async function ls(argv) {
  const opts = parseArgs(argv);
  const resolvedId = resolveProjectIdAllowingLegacyEnv(opts.project);

  try {
    const data = await getSdk().assets.ls(resolvedId, {
      prefix: opts.prefix ?? undefined,
      limit: opts.limit ?? undefined,
      // The cursor is opaque and the gateway's: forwarded unchanged, and an
      // unusable one comes back as the first page with `reset: true`.
      ...(opts.cursor ? { cursor: opts.cursor } : {}),
      ...(opts.sort ? { sort: opts.sort } : {}),
      ...(opts.filter ? { filter: opts.filter } : {}),
    });
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

// ---------------------------------------------------------------------------
// rm
// ---------------------------------------------------------------------------

async function rm(argv) {
  const opts = parseArgs(argv);
  const resolvedId = resolveProjectIdAllowingLegacyEnv(opts.project);
  if (opts.positional.length === 0) die("Key required");
  if (opts.positional.length > 1) die("blob rm expects exactly one key");
  const key = opts.positional[0];

  try {
    const result = await getSdk().assets.rm(resolvedId, key);
    console.log(JSON.stringify({ project_id: resolvedId, ...result }));
  } catch (err) {
    reportSdkError(err);
  }
}

// ---------------------------------------------------------------------------
// sign
// ---------------------------------------------------------------------------

async function diagnose(argv) {
  const opts = parseArgs(argv);
  const resolvedId = resolveProjectIdAllowingLegacyEnv(opts.project);
  if (opts.positional.length === 0) die("URL required");
  if (opts.positional.length > 1) die("blob diagnose expects exactly one URL");
  const url = opts.positional[0];

  try {
    const env = await getSdk().assets.diagnoseUrl(resolvedId, url);
    // Always print the JSON envelope for agent consumption (parseable).
    console.log(JSON.stringify(toCliDiagnoseEnvelope(env), null, 2));
    // Vantage caveat to stderr so a person at a TTY sees it; agent shell loops
    // that pipe stdout into another tool aren't affected.
    process.stderr.write(
      `\n# probed once from ${env.vantage}; not a global view\n`,
    );
    // Exit code: 0 if observed === expected, 1 otherwise. Lets agents
    // shell-script `until run402 assets diagnose <url>; do sleep 1; done`.
    if (env.observedSha256 && env.observedSha256 === env.expectedSha256) {
      process.exit(0);
    }
    process.exit(1);
  } catch (err) {
    reportSdkError(err);
  }
}

function toCliDiagnoseEnvelope(env) {
  return {
    project_id: env.projectId,
    key: env.key,
    expected_sha256: env.expectedSha256,
    observed_sha256: env.observedSha256,
    vantage: env.vantage,
    probe_method: env.probeMethod,
    accept_encoding: env.acceptEncoding,
    observed_at: env.observedAt,
    probe_may_have_warmed_cache: env.probeMayHaveWarmedCache,
    canonical_url: env.canonicalUrl,
    path_kind: env.pathKind,
    cache: {
      x_cache: env.cache?.xCache ?? null,
      age_seconds: env.cache?.ageSeconds ?? null,
      cache_kind: env.cache?.cacheKind ?? null,
    },
    invalidation: env.invalidation,
    hint: env.hint,
  };
}

async function sign(argv) {
  const opts = parseArgs(argv);
  const resolvedId = resolveProjectIdAllowingLegacyEnv(opts.project);
  if (opts.positional.length === 0) die("Key required");
  const keys = opts.positional;
  const variants = opts.variants ?? [undefined];
  // --index multiplies the video_still items; with no video_still it rides every
  // item, so the gateway refuses it by name rather than the CLI dropping it.
  const indexes = opts.indexes ?? [undefined];
  const takesIndex = (variant) => variant === "video_still" || !variants.includes("video_still");
  const items = keys.flatMap((key) => variants.flatMap((variant) =>
    (takesIndex(variant) ? indexes : [undefined]).map((index) => ({
      key,
      ...(variant !== undefined ? { variant } : {}),
      ...(index !== undefined ? { index } : {}),
    }))));

  try {
    // One URL keeps the single-key route and its shape; more go in one batch.
    const data = items.length === 1
      ? await getSdk().assets.sign(resolvedId, items[0].key, {
        ttl_seconds: opts.ttl ?? undefined,
        variant: items[0].variant,
        index: items[0].index,
      })
      : await getSdk().assets.signMany(resolvedId, items, { ttl_seconds: opts.ttl ?? undefined });
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    reportSdkError(err);
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function parseVariantFlag(value) {
  const kinds = typeof value === "string" ? value.split(",").map((v) => v.trim()).filter(Boolean) : [];
  if (kinds.length === 0) {
    fail({
      code: "BAD_FLAG",
      message: "--variant requires a value (a variant name, or a comma-separated list)",
      details: { flag: "--variant" },
    });
  }
  return [...new Set(kinds)];
}

function parseIndexFlag(value) {
  const parts = typeof value === "string" ? value.split(",").map((v) => v.trim()).filter(Boolean) : [];
  if (parts.length === 0 || parts.some((p) => !/^\d+$/.test(p))) {
    fail({
      code: "BAD_FLAG",
      message: "--index requires a still number, or a comma-separated list of them",
      details: { flag: "--index" },
    });
  }
  return [...new Set(parts.map(Number))];
}

export function guessContentType(key) {
  const ext = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  const map = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    svg: "image/svg+xml", webp: "image/webp",
    avif: "image/avif", heic: "image/heic", heif: "image/heif",
    html: "text/html", css: "text/css", js: "text/javascript", json: "application/json",
    txt: "text/plain", md: "text/markdown", pdf: "application/pdf",
    mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
    ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", weba: "audio/webm",
    m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", aac: "audio/aac",
    zip: "application/zip", tgz: "application/gzip", gz: "application/gzip",
  };
  return map[ext] ?? "application/octet-stream";
}

function log(opts, event) {
  if (opts.stream) console.log(JSON.stringify(event));
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export async function run(sub, args) {
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(HELP);
    process.exit(0);
  }
  args = normalizeArgv(args);
  if (Array.isArray(args) && hasHelp(args)) {
    console.log(SUB_HELP[sub] || HELP);
    process.exit(0);
  }
  switch (sub) {
    case "put":      await put(args); break;
    case "get":      await get(args); break;
    case "ls":       await ls(args); break;
    case "rm":       await rm(args); break;
    case "sign":     await sign(args); break;
    case "diagnose": await diagnose(args); break;
    default:
      failUnknownSubcommand("assets", sub);
  }
}
