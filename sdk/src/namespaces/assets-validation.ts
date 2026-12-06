/**
 * v1.50 client-side shape checks for asset metadata, EXIF policy, and the
 * `Assets.list` (`assets.ls`) sort + filter surface. They refuse only what
 * the SDK itself needs: the JavaScript type of a value it serializes. What
 * the API accepts (key rules, the 4 KB metadata limit, the EXIF and sort
 * enums, the known filter keys and their ranges) is the gateway's to judge:
 * it answers `INVALID_ASSET_METADATA`, `INVALID_EXIF_POLICY`, `INVALID_SORT`,
 * `INVALID_FILTER_KEY` or `INVALID_FILTER_VALUE`, which the SDK surfaces.
 */

import { LocalError } from "../errors.js";
import {
  type AssetFilter,
  type AssetMetadata,
  type AssetMetadataValue,
} from "./assets.types.js";

/** v1.50: validate caller-supplied metadata bag. Throws {@link LocalError}
 *  with `code === "INVALID_ASSET_METADATA"` for any structural violation. */
export function assertAssetMetadata(
  value: unknown,
  context: string,
): asserts value is AssetMetadata {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    // local-check: argument — metadata is a plain object
    throw new LocalError(
      "metadata must be a plain object with string / number / boolean / string[] leaves.",
      context,
      { code: "INVALID_ASSET_METADATA" },
    );
  }
  const obj = value as Record<string, unknown>;
  for (const [k, leaf] of Object.entries(obj)) {
    if (!isAssetMetadataValue(leaf)) {
      // local-check: argument — metadata leaves are string/number/boolean/string[]
      throw new LocalError(
        `metadata.${k} must be a string, number, boolean, or string[] — got ${describe(leaf)}.`,
        context,
        { code: "INVALID_ASSET_METADATA", details: { key: k } },
      );
    }
  }
  try {
    JSON.stringify(obj);
  } catch (err) {
    // local-check: sdk_normalization — the SDK serializes metadata to JSON
    throw new LocalError(
      "metadata must be JSON-serializable.",
      context,
      { code: "INVALID_ASSET_METADATA", details: { cause: String(err) } },
    );
  }
}

/** v1.50: the EXIF policy is a string; which values it takes is the gateway's (`INVALID_EXIF_POLICY`). */
export function assertExifPolicy(
  value: unknown,
  context: string,
): asserts value is string {
  if (typeof value !== "string") {
    // local-check: argument — exifPolicy is a string
    throw new LocalError(
      `exifPolicy must be a string such as "keep" or "strip" — got ${describe(value)}.`,
      context,
      { code: "INVALID_EXIF_POLICY", details: { value } },
    );
  }
}

/** v1.50: the sort key is a string; which keys exist is the gateway's (`INVALID_SORT`). */
export function assertAssetSortKey(
  value: unknown,
  context: string,
): asserts value is string {
  if (typeof value !== "string") {
    // local-check: argument — sort is a string the SDK puts in the query
    throw new LocalError(
      `sort must be a string such as "key:asc" — got ${describe(value)}.`,
      context,
      { code: "INVALID_SORT", details: { value } },
    );
  }
}

/** v1.50: the filter is a plain object; known string/boolean keys are type-checked.
 *  Unknown keys and value ranges are the gateway's (`INVALID_FILTER_KEY` / `INVALID_FILTER_VALUE`). */
export function assertAssetFilter(
  value: unknown,
  context: string,
): asserts value is AssetFilter {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    // local-check: argument — filter is a plain object
    throw new LocalError(
      "filter must be a plain object.",
      context,
      { code: "INVALID_FILTER_KEY" },
    );
  }
  const obj = value as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    switch (k) {
      case "is_image":
        if (typeof v !== "boolean") {
          // local-check: argument — filter.is_image is a boolean (the SDK renders it as "true"/"false")
          throw new LocalError(
            `filter.${k} must be a boolean — got ${describe(v)}.`,
            context,
            { code: "INVALID_FILTER_KEY", details: { key: k, value: v } },
          );
        }
        break;
      case "uploaded_by":
      case "tag":
      case "format":
        if (typeof v !== "string" || (v as string).length === 0) {
          // local-check: argument — string filters are non-empty strings
          throw new LocalError(
            `filter.${k} must be a non-empty string — got ${describe(v)}.`,
            context,
            { code: "INVALID_FILTER_KEY", details: { key: k, value: v } },
          );
        }
    }
  }
}

/**
 * v1.50: serialize a validated filter bag as query parameters. The wire
 * convention is `filter_<key>=<value>` (openapi.json `GET /storage/v1/blobs`);
 * the gateway ignores `filter[<key>]` and rejects `filter.<key>`. Booleans
 * render as `"true"` / `"false"`; numbers render verbatim; string arrays are
 * not allowed on filter values.
 */
export function appendAssetFilterTo(
  qs: URLSearchParams,
  filter: AssetFilter,
): void {
  for (const [k, v] of Object.entries(filter)) {
    if (v === undefined) continue;
    if (typeof v === "boolean") qs.set(`filter_${k}`, v ? "true" : "false");
    else qs.set(`filter_${k}`, String(v));
  }
}

function isAssetMetadataValue(v: unknown): v is AssetMetadataValue {
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
    return true;
  }
  if (Array.isArray(v)) {
    for (const item of v) if (typeof item !== "string") return false;
    return true;
  }
  return false;
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

