/**
 * Unit tests for the v1.50 client-side shape checks in
 * {@link ./assets-validation.ts}. They refuse only a value of the wrong
 * JavaScript type, with the gateway's code; what the API accepts (the 4 KB
 * limit, the EXIF and sort enums, known filter keys, ranges) passes through
 * to the gateway.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { LocalError } from "../errors.js";
import { ASSET_FILTER_KEYS } from "./assets.types.js";
import {
  appendAssetFilterTo,
  assertAssetFilter,
  assertAssetMetadata,
  assertAssetSortKey,
  assertExifPolicy,
} from "./assets-validation.js";

function catchLocal(fn: () => void): LocalError {
  try {
    fn();
  } catch (e) {
    if (e instanceof LocalError) return e;
    throw new Error(`Expected LocalError, got ${e}`);
  }
  throw new Error("Expected LocalError, got no throw");
}

describe("assertAssetMetadata", () => {
  it("accepts a flat object with string / number / boolean / string[] leaves", () => {
    assert.doesNotThrow(() =>
      assertAssetMetadata(
        {
          uploaded_by: "agent_abc",
          version: 3,
          published: true,
          tags: ["hero", "banner"],
        },
        "uploading asset",
      ),
    );
  });

  it("throws INVALID_ASSET_METADATA when value is null", () => {
    const e = catchLocal(() => assertAssetMetadata(null, "uploading asset"));
    assert.equal(e.code, "INVALID_ASSET_METADATA");
  });

  it("throws INVALID_ASSET_METADATA when value is an array", () => {
    const e = catchLocal(() => assertAssetMetadata([1, 2, 3], "uploading asset"));
    assert.equal(e.code, "INVALID_ASSET_METADATA");
  });

  it("throws INVALID_ASSET_METADATA when a leaf is a nested object", () => {
    const e = catchLocal(() =>
      assertAssetMetadata({ nested: { not: "allowed" } }, "uploading asset"),
    );
    assert.equal(e.code, "INVALID_ASSET_METADATA");
  });

  it("throws INVALID_ASSET_METADATA when a leaf is null", () => {
    const e = catchLocal(() =>
      assertAssetMetadata({ tags: null as unknown as string[] }, "uploading asset"),
    );
    assert.equal(e.code, "INVALID_ASSET_METADATA");
  });

  it("throws INVALID_ASSET_METADATA when a leaf is undefined", () => {
    const e = catchLocal(() =>
      assertAssetMetadata({ x: undefined as unknown as string }, "uploading asset"),
    );
    assert.equal(e.code, "INVALID_ASSET_METADATA");
  });

  it("throws INVALID_ASSET_METADATA when a string[] leaf contains a non-string", () => {
    const e = catchLocal(() =>
      assertAssetMetadata({ tags: ["ok", 7 as unknown as string] }, "uploading asset"),
    );
    assert.equal(e.code, "INVALID_ASSET_METADATA");
  });

  it("leaves the 4 KB size limit to the gateway", () => {
    assert.doesNotThrow(() => assertAssetMetadata({ huge: "x".repeat(4097) }, "uploading asset"));
  });

  it("accepts empty object", () => {
    assert.doesNotThrow(() => assertAssetMetadata({}, "uploading asset"));
  });
});

describe("assertExifPolicy", () => {
  it("accepts 'keep' and 'strip'", () => {
    assert.doesNotThrow(() => assertExifPolicy("keep", "uploading asset"));
    assert.doesNotThrow(() => assertExifPolicy("strip", "uploading asset"));
  });

  it("leaves the enum to the gateway: any string passes", () => {
    for (const value of ["", "drop", "KEEP"]) {
      assert.doesNotThrow(() => assertExifPolicy(value, "uploading asset"));
    }
  });

  it("rejects a non-string with INVALID_EXIF_POLICY", () => {
    for (const bad of [null, undefined, 0, true]) {
      const e = catchLocal(() =>
        assertExifPolicy(bad as unknown, "uploading asset"),
      );
      assert.equal(e.code, "INVALID_EXIF_POLICY");
    }
  });
});

describe("assertAssetSortKey", () => {
  it("accepts the three documented sort keys", () => {
    assert.doesNotThrow(() => assertAssetSortKey("key:asc", "listing assets"));
    assert.doesNotThrow(() => assertAssetSortKey("createdAt:asc", "listing assets"));
    assert.doesNotThrow(() => assertAssetSortKey("createdAt:desc", "listing assets"));
  });

  it("leaves the sort enum to the gateway: any string passes", () => {
    for (const value of ["", "size", "key:desc", "name:asc"]) {
      assert.doesNotThrow(() => assertAssetSortKey(value, "listing assets"));
    }
  });

  it("rejects a non-string sort with INVALID_SORT", () => {
    for (const bad of [null, undefined, 3]) {
      const e = catchLocal(() =>
        assertAssetSortKey(bad as unknown, "listing assets"),
      );
      assert.equal(e.code, "INVALID_SORT");
    }
  });
});

describe("assertAssetFilter", () => {
  it("accepts the 8 documented filter keys with correct value types", () => {
    assert.doesNotThrow(() =>
      assertAssetFilter(
        {
          uploaded_by: "agent_abc",
          tag: "hero",
          format: "webp",
          is_image: true,
          min_width: 100,
          max_width: 4096,
          min_height: 100,
          max_height: 4096,
        },
        "listing assets",
      ),
    );
  });

  it("documents exactly 8 filter keys", () => {
    assert.equal(ASSET_FILTER_KEYS.size, 8);
  });

  it("leaves unknown filter keys to the gateway", () => {
    assert.doesNotThrow(() => assertAssetFilter({ uploadedBy: "x" } as never, "listing assets"));
  });

  it("rejects boolean filter with non-boolean value", () => {
    const e = catchLocal(() =>
      assertAssetFilter({ is_image: "yes" as unknown as boolean }, "listing assets"),
    );
    assert.equal(e.code, "INVALID_FILTER_KEY");
  });

  it("leaves width/height ranges to the gateway", () => {
    assert.doesNotThrow(() => assertAssetFilter({ min_width: 1.5 }, "listing assets"));
    assert.doesNotThrow(() => assertAssetFilter({ max_height: -1 }, "listing assets"));
  });

  it("rejects empty-string string filter values", () => {
    const e = catchLocal(() =>
      assertAssetFilter({ uploaded_by: "" }, "listing assets"),
    );
    assert.equal(e.code, "INVALID_FILTER_KEY");
  });

  it("accepts empty filter object", () => {
    assert.doesNotThrow(() => assertAssetFilter({}, "listing assets"));
  });
});

describe("appendAssetFilterTo", () => {
  it("serializes filters as filter_<key> query params", () => {
    const qs = new URLSearchParams();
    appendAssetFilterTo(qs, {
      uploaded_by: "agent_abc",
      tag: "hero",
      is_image: true,
      min_width: 320,
    });
    assert.equal(qs.get("filter_uploaded_by"), "agent_abc");
    assert.equal(qs.get("filter_tag"), "hero");
    assert.equal(qs.get("filter_is_image"), "true");
    assert.equal(qs.get("filter_min_width"), "320");
  });

  it("renders booleans as 'true' / 'false'", () => {
    const qs = new URLSearchParams();
    appendAssetFilterTo(qs, { is_image: false });
    assert.equal(qs.get("filter_is_image"), "false");
  });

  it("skips undefined values", () => {
    const qs = new URLSearchParams();
    appendAssetFilterTo(qs, { tag: undefined });
    assert.equal(qs.toString(), "");
  });
});
