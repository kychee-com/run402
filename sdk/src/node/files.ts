/**
 * Node-only filesystem byte-source helpers for `apply`.
 *
 * `fileSetFromDir(path)` walks a directory and emits a path-keyed `FileSet`
 * of `FsFileSource` markers. The SDK normalizer reads each file's bytes
 * lazily during the plan/upload phases — never loaded into memory at
 * collection time. Suitable for multi-GB build outputs.
 */

import { readdir, lstat } from "node:fs/promises";
import { readdirSync, lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { LocalError } from "../errors.js";
import type { FileSet, FsFileSource } from "../namespaces/deploy.types.js";

const DEFAULT_IGNORE = new Set([".git", "node_modules", ".DS_Store"]);
const DEFAULT_SENSITIVE_IGNORE_NAMES = new Set([
  ".env",
  ".envrc",
  ".npmrc",
  ".pnpmrc",
  ".yarnrc",
  ".netrc",
  ".pypirc",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_rsa",
]);
const DEFAULT_SENSITIVE_IGNORE_SUFFIXES = [".key", ".pem", ".p12", ".pfx"];
const CONTEXT = "collecting files for deploy";

export interface FileSetFromDirOptions {
  /** Additional names to skip at any depth. Merged with the default ignore
   *  list (`.git`, `node_modules`, `.DS_Store`) and, unless
   *  `includeSensitive` is true, common secret-bearing filenames. */
  ignore?: Iterable<string>;
  /** Include dotenv, npmrc, and private-key-like files that are skipped by
   *  default. Use only when these files are intentional deploy artifacts. */
  includeSensitive?: boolean;
}

/**
 * Walk a directory and return a `FileSet` whose values are `FsFileSource`
 * markers. Each marker holds an absolute path and an extension-derived
 * content-type; the deploy normalizer hashes and uploads each file from
 * disk on demand.
 *
 * Skips `.git`, `node_modules`, `.DS_Store`, common secret-bearing filenames
 * like `.env`, `.npmrc`, and private-key material (plus any names in
 * `opts.ignore`) at every depth. Pass `{ includeSensitive: true }` to opt in
 * to collecting those sensitive filenames deliberately. Rejects symlinks.
 * Throws `LocalError` if the directory does not exist, is not a directory, or
 * contains no deployable files after the ignore list is applied.
 *
 * @example
 *   import { run402 } from "@run402/sdk/node";
 *   import { fileSetFromDir } from "@run402/sdk/node";
 *   const r = run402();
 *   await r.project(id).apply({
 *     project,
 *     site: { replace: fileSetFromDir("./dist") },
 *   });
 */
export async function fileSetFromDir(
  root: string,
  opts: FileSetFromDirOptions = {},
): Promise<FileSet> {
  const ignore = ignoreSetFor(opts);

  let rootStat;
  try {
    rootStat = await lstat(root);
  } catch (err) {
    throw unreadableDir(root, err);
  }
  assertWalkableRoot(root, rootStat);

  const out: Record<string, FsFileSource> = {};
  await walkInto(root, root, ignore, opts.includeSensitive === true, out);
  return nonEmpty(root, out);
}

/**
 * Synchronous twin of {@link fileSetFromDir}: the same ignore rules, symlink
 * refusal, and errors. For local previews that must not go async, such as the
 * `run402 up --check` site summary, so they count exactly what deploy uploads.
 */
export function fileSetFromDirSync(
  root: string,
  opts: FileSetFromDirOptions = {},
): FileSet {
  const ignore = ignoreSetFor(opts);

  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch (err) {
    throw unreadableDir(root, err);
  }
  assertWalkableRoot(root, rootStat);

  const out: Record<string, FsFileSource> = {};
  walkIntoSync(root, root, ignore, opts.includeSensitive === true, out);
  return nonEmpty(root, out);
}

function ignoreSetFor(opts: FileSetFromDirOptions): Set<string> {
  const ignore = new Set<string>(DEFAULT_IGNORE);
  if (opts.ignore) for (const name of opts.ignore) ignore.add(name);
  return ignore;
}

function unreadableDir(path: string, err: unknown): LocalError {
  // local-check: local_state — local directory unreadable
  return new LocalError(
    `cannot read directory ${path}: ${(err as Error).message}`,
    CONTEXT,
    err,
  );
}

function assertWalkableRoot(root: string, rootStat: { isSymbolicLink(): boolean; isDirectory(): boolean }): void {
  if (rootStat.isSymbolicLink()) {
    // local-check: local_state — local root is a symlink
    throw new LocalError(
      `symlink found at ${root} (following symlinks is not supported)`,
      CONTEXT,
    );
  }
  if (!rootStat.isDirectory()) {
    // local-check: local_state — local path is not a directory
    throw new LocalError(`path ${root} is not a directory`, CONTEXT);
  }
}

function nonEmpty(root: string, out: Record<string, FsFileSource>): FileSet {
  if (Object.keys(out).length === 0) {
    // local-check: local_state — local directory has no files
    throw new LocalError(
      `directory ${root} contains no deployable files`,
      CONTEXT,
    );
  }
  return out;
}

interface DirEntryLike {
  name: string;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** What one directory entry means for the walk; shared by both walkers. */
function classifyEntry(
  entry: DirEntryLike,
  current: string,
  ignore: Set<string>,
  includeSensitive: boolean,
): { kind: "skip" } | { kind: "dir" | "file"; fullPath: string } {
  if (ignore.has(entry.name)) return { kind: "skip" };
  if (!includeSensitive && isSensitiveIgnoredName(entry.name)) return { kind: "skip" };
  const fullPath = join(current, entry.name);
  if (entry.isSymbolicLink()) {
    // local-check: local_state — symlink inside the local directory
    throw new LocalError(
      `symlink found at ${fullPath} (following symlinks is not supported)`,
      CONTEXT,
    );
  }
  if (entry.isDirectory()) return { kind: "dir", fullPath };
  if (entry.isFile()) return { kind: "file", fullPath };
  return { kind: "skip" };
}

async function walkInto(
  root: string,
  current: string,
  ignore: Set<string>,
  includeSensitive: boolean,
  out: Record<string, FsFileSource>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch (err) {
    throw unreadableDir(current, err);
  }
  for (const entry of entries) {
    const found = classifyEntry(entry, current, ignore, includeSensitive);
    if (found.kind === "dir") await walkInto(root, found.fullPath, ignore, includeSensitive, out);
    else if (found.kind === "file") out[normalizeRelPath(relative(root, found.fullPath))] = { __source: "fs-file", path: found.fullPath };
  }
}

function walkIntoSync(
  root: string,
  current: string,
  ignore: Set<string>,
  includeSensitive: boolean,
  out: Record<string, FsFileSource>,
): void {
  let entries;
  try {
    entries = readdirSync(current, { withFileTypes: true });
  } catch (err) {
    throw unreadableDir(current, err);
  }
  for (const entry of entries) {
    const found = classifyEntry(entry, current, ignore, includeSensitive);
    if (found.kind === "dir") walkIntoSync(root, found.fullPath, ignore, includeSensitive, out);
    else if (found.kind === "file") out[normalizeRelPath(relative(root, found.fullPath))] = { __source: "fs-file", path: found.fullPath };
  }
}

function isSensitiveIgnoredName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith(".env.") ||
    DEFAULT_SENSITIVE_IGNORE_NAMES.has(lower) ||
    DEFAULT_SENSITIVE_IGNORE_SUFFIXES.some((suffix) => lower.endsWith(suffix))
  );
}

/** Normalize a relative path to POSIX forward slashes. Exposed for tests. */
export function normalizeRelPath(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/");
}
