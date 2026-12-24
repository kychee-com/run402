import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Run402 } from "../index.js";
import { ApiError, NotAuthorizedError } from "../errors.js";
import type { CredentialsProvider } from "../credentials.js";

function creds(): CredentialsProvider {
  return {
    async getAuth() { return { "SIGN-IN-WITH-X": "t" }; },
    async getProjectCredentials() { return null; },
  };
}

function json(b: unknown, s = 200): Response {
  return new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
}

describe("archives.download", () => {
  it("asks the gateway even when the archive is not ready, and surfaces its refusal", async () => {
    const urls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/download")) {
        return json({
          code: "INVALID_STATE",
          message: "Archive is not ready for download",
          details: { archive_id: "arc_1", status: "running" },
          next_actions: [{ type: "retry", why: "wait for the export" }],
        }, 409);
      }
      return json({ archive_id: "arc_1", project_id: "prj_k", status: "running" });
    };
    const r = new Run402({ apiBase: "https://api.test", credentials: creds(), fetch });
    await assert.rejects(r.archives.download("prj_k", "arc_1"), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 409);
      assert.equal(err.code, "INVALID_STATE");
      assert.deepEqual(err.nextActions, [{ type: "retry", why: "wait for the export" }]);
      return true;
    });
    assert.equal(urls.at(-1), "https://api.test/projects/v1/prj_k/archives/arc_1/download");
  });

  it("refused for want of a role is NotAuthorizedError and names the role", async () => {
    const fetch: typeof globalThis.fetch = async (input) =>
      String(input).endsWith("/download")
        ? json({ code: "FORBIDDEN", message: "Not authorized for this project action", details: { required_role: "developer", required_capability: "export" } }, 403)
        : json({ archive_id: "arc_1", project_id: "prj_k", status: "completed" });
    const r = new Run402({ apiBase: "https://api.test", credentials: creds(), fetch });
    await assert.rejects(r.archives.download("prj_k", "arc_1"), (err: unknown) => {
      assert.ok(err instanceof NotAuthorizedError);
      assert.equal(err.requiredRole, "developer");
      return true;
    });
  });
});
