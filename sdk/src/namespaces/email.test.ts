/**
 * Unit tests for the `email` namespace. Locks the SDK's runtime shape against
 * what the gateway actually returns.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Run402 } from "../index.js";
import { ApiError, LocalError } from "../errors.js";
import type { CredentialsProvider } from "../credentials.js";

function mailboxRecord(slug: string, id = `mbx_${slug}`) {
  return {
    mailbox_id: id,
    address: `${slug}@prj-known.mail.run402.com`,
    managed_address: `${slug}@prj-known.mail.run402.com`,
    slug,
    project_id: "prj_known",
    status: "active" as const,
    sends_today: 0,
    unique_recipients: 0,
    created_at: "2026-05-01T00:00:00.000Z",
    updated_at: "2026-05-01T00:00:00.000Z",
    domain_kind: "managed",
    address_domain: "prj-known.mail.run402.com",
    managed_domain: "prj-known.mail.run402.com",
    custom_domain_ready: false,
    can_receive: true,
  };
}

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

function makeCreds(
  overrides: Partial<CredentialsProvider> = {},
): CredentialsProvider {
  return {
    async getAuth() {
      return { "SIGN-IN-WITH-X": "test-siwx" };
    },
    async getProjectCredentials(id: string) {
      if (id === "prj_known") {
        return {
          anon_key: "anon_xxx",
          service_key: "service_xxx",
          mailbox_id: "mbx_known",
        };
      }
      return null;
    },
    ...overrides,
  };
}

function makeSdk(
  creds: CredentialsProvider,
  fetchImpl: typeof globalThis.fetch,
): Run402 {
  return new Run402({
    apiBase: "https://api.example.test",
    credentials: creds,
    fetch: fetchImpl,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const GATEWAY_REFUSAL = {
  message: "The gateway refused the value.",
  code: "VALIDATION_FAILED",
  next_actions: [{ type: "edit_request", why: "The gateway refused the value." }],
};

/** The gateway's 400 reaches the caller as an ApiError with its code and next_actions. */
function isGatewayRefusal(err: unknown): boolean {
  assert.ok(err instanceof ApiError);
  assert.equal(err.status, 400);
  assert.equal(err.code, "VALIDATION_FAILED");
  assert.deepEqual(err.nextActions, GATEWAY_REFUSAL.next_actions);
  return true;
}

describe("email.createMailbox", () => {
  it("returns the full mailbox record with project_id, sends_today, unique_recipients, created_at, updated_at", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        mailbox_id: "mbx_abc",
        address: "qatest456@prj-known.mail.run402.com",
        managed_address: "qatest456@prj-known.mail.run402.com",
        slug: "qatest456",
        project_id: "prj_known",
        status: "active",
        sends_today: 0,
        unique_recipients: 0,
        created_at: "2026-05-01T16:51:56.760Z",
        updated_at: "2026-05-01T16:51:56.760Z",
        domain_kind: "managed",
        address_domain: "prj-known.mail.run402.com",
        managed_domain: "prj-known.mail.run402.com",
        custom_domain_ready: false,
        can_receive: true,
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.createMailbox("prj_known", "qatest456");

    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(result.mailbox_id, "mbx_abc");
    assert.equal(result.address, "qatest456@prj-known.mail.run402.com");
    assert.equal(result.managed_address, "qatest456@prj-known.mail.run402.com");
    assert.equal(result.slug, "qatest456");
    assert.equal(result.project_id, "prj_known");
    assert.equal(result.status, "active");
    assert.equal(result.sends_today, 0);
    assert.equal(result.unique_recipients, 0);
    assert.equal(result.created_at, "2026-05-01T16:51:56.760Z");
    assert.equal(result.updated_at, "2026-05-01T16:51:56.760Z");
    assert.equal(result.domain_kind, "managed");
    assert.equal(result.custom_domain_ready, false);
    assert.equal(result.can_receive, true);
  });

  it("normalizes the new create envelope with mailbox_settings and next_actions", async () => {
    const { fetch } = mockFetch(() =>
      jsonResponse({
        mailbox: {
          mailbox_id: "mbx_new",
          address: "new@prj-known.mail.run402.com",
          managed_address: "new@prj-known.mail.run402.com",
          slug: "new",
          project_id: "prj_known",
          status: "active",
          sends_today: 0,
          unique_recipients: 0,
          created_at: "2026-05-01T00:00:00.000Z",
          updated_at: "2026-05-01T00:00:00.000Z",
          is_default_outbound: false,
          is_auth_sender: false,
          can_send: true,
          send_blocked_reason: null,
          domain_kind: "managed",
          address_domain: "prj-known.mail.run402.com",
          managed_domain: "prj-known.mail.run402.com",
          custom_domain_ready: false,
          can_receive: true,
        },
        mailbox_settings: {
          default_outbound_mailbox_id: null,
          auth_sender_mailbox_id: null,
        },
        next_actions: [{ type: "set_mailbox_defaults" }],
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.createMailbox("prj_known", "new");

    assert.equal(result.mailbox_id, "mbx_new");
    assert.equal(result.mailbox_settings?.default_outbound_mailbox_id, null);
    assert.equal(result.next_actions?.[0]?.type, "set_mailbox_defaults");
  });
});

describe("email.getMailbox + listMailboxes wire shape", () => {
  it("getMailbox parses the canonical envelope { mailboxes: [...] }", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        mailboxes: [
          {
            mailbox_id: "mbx_envelope",
            address: "envelope@prj-known.mail.run402.com",
            managed_address: "envelope@prj-known.mail.run402.com",
            slug: "envelope",
            project_id: "prj_known",
            status: "active",
            sends_today: 1,
            unique_recipients: 1,
            created_at: "2026-05-01T00:00:00.000Z",
            updated_at: "2026-05-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const creds = makeCreds({
      async getProjectCredentials() {
        return { anon_key: "a", service_key: "s" };
      },
    });
    const sdk = makeSdk(creds, fetch);
    const mb = await sdk.email.getMailbox("prj_known");

    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1");
    assert.equal(mb.mailbox_id, "mbx_envelope");
    assert.equal(mb.address, "envelope@prj-known.mail.run402.com");
    assert.equal(mb.managed_address, "envelope@prj-known.mail.run402.com");
  });

  it("listMailboxes exposes settings and next_actions", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        mailboxes: [{
          ...mailboxRecord("support", "mbx_support"),
          is_default_outbound: true,
          is_auth_sender: false,
          can_send: true,
          send_blocked_reason: null,
          domain_kind: "managed",
        }],
        mailbox_settings: {
          default_outbound_mailbox_id: "mbx_support",
          auth_sender_mailbox_id: null,
        },
        provider_readiness: {
          status: "configured",
          provider: "ses",
        },
        next_actions: [{ type: "set_mailbox_defaults" }],
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.listMailboxes("prj_known");

    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1");
    assert.equal(result.mailboxes[0]!.mailbox_id, "mbx_support");
    assert.equal(result.mailboxes[0]!.managed_address, "support@prj-known.mail.run402.com");
    assert.equal(result.mailbox_settings?.default_outbound_mailbox_id, "mbx_support");
    assert.equal(result.provider_readiness?.status, "configured");
    assert.equal(result.provider_readiness?.provider, "ses");
    assert.equal(result.next_actions?.[0]?.type, "set_mailbox_defaults");
  });
});

describe("email.setMailboxDefaults", () => {
  it("PATCHes mailbox settings", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        mailboxes: [mailboxRecord("support", "mbx_support")],
        mailbox_settings: {
          default_outbound_mailbox_id: "mbx_support",
          auth_sender_mailbox_id: "mbx_support",
        },
        next_actions: [],
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.setMailboxDefaults("prj_known", {
      default_outbound_mailbox_id: "mbx_support",
      auth_sender_mailbox_id: "mbx_support",
    });

    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1/settings");
    assert.equal(calls[0]!.method, "PATCH");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      default_outbound_mailbox_id: "mbx_support",
      auth_sender_mailbox_id: "mbx_support",
    });
    assert.equal(result.mailbox_settings?.auth_sender_mailbox_id, "mbx_support");
  });

  it("sends a slug as the default and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "Mailbox support not found",
      code: "RESOURCE_NOT_FOUND",
      next_actions: [{ type: "edit_request", why: "List the project's mailboxes and pass an mbx_ id." }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 404));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.email.setMailboxDefaults("prj_known", {
        default_outbound_mailbox_id: "support",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 404);
        assert.equal(err.code, "RESOURCE_NOT_FOUND");
        assert.deepEqual(err.nextActions, envelope.next_actions);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { default_outbound_mailbox_id: "support" });
  });

  it("sends an empty defaults update and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "Provide default_outbound_mailbox_id and/or auth_sender_mailbox_id",
      code: "VALIDATION_FAILED",
      next_actions: [{ type: "edit_request", why: "Provide default_outbound_mailbox_id and/or auth_sender_mailbox_id" }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.email.setMailboxDefaults("prj_known", {}),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "VALIDATION_FAILED",
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {});
  });
});

describe("email.updateMailbox", () => {
  it("PATCHes footer_policy on a mailbox id", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        ...mailboxRecord("support", "mbx_support"),
        footer_policy: "none",
        effective_footer_policy: "none",
        footer_policy_locked_reason: null,
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.updateMailbox("prj_known", {
      mailbox: "mbx_support",
      footer_policy: "none",
    });

    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1/mbx_support");
    assert.equal(calls[0]!.method, "PATCH");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { footer_policy: "none" });
    assert.equal(result.footer_policy, "none");
    assert.equal(result.effective_footer_policy, "none");
    assert.equal(result.footer_policy_locked_reason, null);
  });

  it("resolves slug selectors before PATCHing", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.method === "GET") {
        return jsonResponse({ mailboxes: [mailboxRecord("support", "mbx_support")] });
      }
      return jsonResponse({
        ...mailboxRecord("support", "mbx_support"),
        footer_policy: "run402_transparency",
        effective_footer_policy: "run402_transparency",
        footer_policy_locked_reason: "prototype_tier",
      });
    });
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.updateMailbox("prj_known", {
      mailbox: "support",
      footer_policy: "run402_transparency",
    });

    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1");
    assert.equal(calls[1]!.url, "https://api.example.test/mailboxes/v1/mbx_support");
    assert.equal(result.footer_policy_locked_reason, "prototype_tier");
  });

  it("PATCHes inbound_policy and inbound_allowlist without a footer_policy", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        ...mailboxRecord("support", "mbx_support"),
        inbound_policy: "allowlist",
        inbound_allowlist: ["*@kysigned.com", "partner@example.com"],
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.updateMailbox("prj_known", {
      mailbox: "mbx_support",
      inbound_policy: "allowlist",
      inbound_allowlist: ["*@kysigned.com", "partner@example.com"],
    });

    assert.equal(calls[0]!.method, "PATCH");
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      inbound_policy: "allowlist",
      inbound_allowlist: ["*@kysigned.com", "partner@example.com"],
    });
    assert.equal(result.inbound_policy, "allowlist");
    assert.deepEqual(result.inbound_allowlist, ["*@kysigned.com", "partner@example.com"]);
  });

  it("sends an unknown inbound_policy and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      // @ts-expect-error — a value the gateway refuses
      sdk.email.updateMailbox("prj_known", { mailbox: "mbx_support", inbound_policy: "everyone" }),
      isGatewayRefusal,
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { inbound_policy: "everyone" });
  });

  it("sends an update that names no setting and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "Provide footer_policy, inbound_policy, and/or inbound_allowlist",
      code: "VALIDATION_FAILED",
      next_actions: [{ type: "edit_request", why: "Provide footer_policy, inbound_policy, and/or inbound_allowlist" }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.email.updateMailbox("prj_known", { mailbox: "mbx_support" }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.deepEqual(err.nextActions, envelope.next_actions);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {});
  });

  it("sends an unknown footer_policy and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      // @ts-expect-error — a value the gateway refuses
      sdk.email.updateMailbox("prj_known", { mailbox: "mbx_support", footer_policy: "bogus" }),
      isGatewayRefusal,
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { footer_policy: "bogus" });
  });
});

describe("email.deleteMailbox", () => {
  it("returns the deleted record { mailbox_id, address }", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        mailbox_id: "mbx_known",
        address: "old@prj-known.mail.run402.com",
        managed_address: "old@prj-known.mail.run402.com",
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.deleteMailbox("prj_known", "mbx_known");

    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1/mbx_known");
    assert.equal(calls[0]!.method, "DELETE");
    assert.equal(result.mailbox_id, "mbx_known");
    assert.equal(result.address, "old@prj-known.mail.run402.com");
    assert.equal(result.managed_address, "old@prj-known.mail.run402.com");
  });
});

describe("email.send", () => {
  it("returns { message_id, status, to, template, subject, sent_at }", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        message_id: "msg_1777660214904_erlta0",
        to: "user@example.invalid",
        template: null,
        subject: "test",
        status: "sent",
        sent_at: "2026-05-01T18:30:14.904Z",
        mailbox_id: "mbx_known",
        from_address: "known@prj-known.mail.run402.com",
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.send("prj_known", {
      to: "user@example.invalid",
      subject: "test",
      html: "<p>hi</p>",
      mailbox: "mbx_known",
    });

    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1/mbx_known/messages");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(result.message_id, "msg_1777660214904_erlta0");
    assert.equal(result.status, "sent");
    assert.equal(result.to, "user@example.invalid");
    assert.equal(result.template, null);
    assert.equal(result.subject, "test");
    assert.equal(result.sent_at, "2026-05-01T18:30:14.904Z");
    assert.equal(result.mailbox_id, "mbx_known");
    assert.equal(result.from_address, "known@prj-known.mail.run402.com");
  });

  it("passes from_address through to the send body only when set", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        message_id: "msg_1",
        to: "records@archive.example",
        template: null,
        subject: "Records request",
        status: "sent",
        sent_at: "2026-11-02T10:00:00.000Z",
        mailbox_id: "mbx_letters",
        from_address: "tal@kinvestigator.com",
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);

    const result = await sdk.email.send("prj_known", {
      to: "records@archive.example",
      subject: "Records request",
      html: "<p>hi</p>",
      from_name: "Tal Weiss",
      from_address: "tal@kinvestigator.com",
      mailbox: "mbx_letters",
    });
    await sdk.email.send("prj_known", {
      to: "records@archive.example",
      subject: "Records request",
      html: "<p>hi</p>",
      mailbox: "mbx_letters",
    });

    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      to: "records@archive.example",
      subject: "Records request",
      html: "<p>hi</p>",
      from_name: "Tal Weiss",
      from_address: "tal@kinvestigator.com",
    });
    assert.equal("from_address" in JSON.parse(calls[1]!.body as string), false);
    assert.equal(result.from_address, "tal@kinvestigator.com");
  });

  it("passes a send's own footer_policy through, and none when unset", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ message_id: "msg_1", to: "a@example.invalid", template: null, status: "sent", sent_at: "2026-12-23T10:00:00.000Z" }));
    const sdk = makeSdk(makeCreds(), fetch);
    const message = { to: "a@example.invalid", subject: "Hi", text: "From me", mailbox: "mbx_letters" };
    await sdk.email.send("prj_known", { ...message, footer_policy: "none" });
    await sdk.email.send("prj_known", message);
    assert.equal(JSON.parse(calls[0]!.body as string).footer_policy, "none");
    assert.equal("footer_policy" in JSON.parse(calls[1]!.body as string), false);
  });

  it("preserves explicit empty optional fields in the send body", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        message_id: "msg_1",
        to: "user@example.invalid",
        template: null,
        subject: "test",
        status: "sent",
        sent_at: "2026-05-01T18:30:14.904Z",
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.email.send("prj_known", {
      to: "user@example.invalid",
      subject: "test",
      html: "<p>hi</p>",
      text: "",
      from_name: "",
      in_reply_to: "",
      mailbox: "mbx_known",
    });

    // The `mailbox` selector is used only for resolution; it MUST NOT leak
    // into the send body.
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      to: "user@example.invalid",
      subject: "test",
      html: "<p>hi</p>",
      text: "",
      from_name: "",
      in_reply_to: "",
    });
  });

  it("sends a malformed recipient and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.email.send("prj_known", {
        to: "not an email",
        subject: "test",
        html: "<p>hi</p>",
        mailbox: "mbx_known",
      }),
      isGatewayRefusal,
    );
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0]!.body as string).to, "not an email");
  });

  it("includes attachments in the raw-mode send body", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ message_id: "msg_1", to: "user@example.invalid", template: null, subject: "test", status: "sent", sent_at: "2026-05-01T18:30:14.904Z" }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const attachments = [{ filename: "a.pdf", content_base64: "JVBERi0=", content_type: "application/pdf" }];
    await sdk.email.send("prj_known", {
      to: "user@example.invalid",
      subject: "test",
      html: "<p>hi</p>",
      attachments,
      mailbox: "mbx_known",
    });
    assert.deepEqual(JSON.parse(calls[0]!.body as string).attachments, attachments);
  });

  it("passes an inline image (content_id, no content_type) through unchanged, checking nothing itself", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ message_id: "msg_1", to: "user@example.invalid", template: null, subject: "Found", status: "sent", sent_at: "2026-05-01T18:30:14.904Z" }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    // The html names no cid on purpose: the gateway owns that check, never the SDK.
    const attachments = [{ filename: "family.jpg", content_base64: "/9j/4A==", content_id: "family-photo" }];
    await sdk.email.send("prj_known", { to: "user@example.invalid", subject: "Found", html: "<p>hi</p>", attachments, mailbox: "mbx_known" });
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string).attachments, attachments);
  });

  it("passes bcc through unchanged in raw and template mode and returns the echo", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ message_id: "msg_1", to: "user@example.invalid", bcc: [{ address: "archive@example.invalid", status: "sent", bounce_type: null }], template: null, subject: "test", status: "sent", sent_at: "2026-05-01T18:30:14.904Z" }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const result = await sdk.email.send("prj_known", {
      to: "user@example.invalid",
      bcc: "Archive@example.invalid",
      subject: "test",
      html: "<p>hi</p>",
      mailbox: "mbx_known",
    });
    await sdk.email.send("prj_known", {
      to: "user@example.invalid",
      bcc: ["a@example.invalid", "b@example.invalid"],
      template: "notification",
      variables: { project_name: "X", message: "hi" },
      mailbox: "mbx_known",
    });
    assert.equal(JSON.parse(calls[0]!.body as string).bcc, "Archive@example.invalid");
    assert.deepEqual(JSON.parse(calls[1]!.body as string).bcc, ["a@example.invalid", "b@example.invalid"]);
    assert.deepEqual(result.bcc, [{ address: "archive@example.invalid", status: "sent", bounce_type: null }]);
  });

  it("sends attachments in template mode and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "Attachments are not supported in template mode",
      code: "VALIDATION_FAILED",
      next_actions: [{ type: "edit_request", why: "Attachments are not supported in template mode" }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
    const sdk = makeSdk(makeCreds(), fetch);
    const attachments = [{ filename: "a.pdf", content_base64: "JVBERi0=", content_type: "application/pdf" }];
    await assert.rejects(
      sdk.email.send("prj_known", {
        to: "user@example.invalid",
        template: "notification",
        variables: { project_name: "X", message: "hi" },
        attachments,
        mailbox: "mbx_known",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.deepEqual(err.nextActions, envelope.next_actions);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string).attachments, attachments);
  });

  it("sends template and raw fields together, so the gateway judges the mode", async () => {
    const envelope = {
      message: "Provide template or raw fields, not both",
      code: "VALIDATION_FAILED",
      next_actions: [{ type: "edit_request", why: "Provide template or raw fields, not both" }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.email.send("prj_known", {
        to: "user@example.invalid",
        template: "notification",
        variables: { project_name: "X", message: "hi" },
        subject: "Hi",
        html: "<p>hi</p>",
        mailbox: "mbx_known",
      }),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "VALIDATION_FAILED",
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), {
      to: "user@example.invalid",
      template: "notification",
      variables: { project_name: "X", message: "hi" },
      subject: "Hi",
      html: "<p>hi</p>",
    });
  });

  it("sends a subject + text message with no html", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse({ message_id: "msg_1", to: "user@example.invalid", status: "sent" }));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.email.send("prj_known", {
      to: "user@example.invalid",
      subject: "Hi",
      text: "hi",
      mailbox: "mbx_known",
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]!.body as string), { to: "user@example.invalid", subject: "Hi", text: "hi" });
  });

  it("sends a message with neither template nor raw fields and surfaces the gateway's refusal", async () => {
    const envelope = {
      message: "Provide either 'template' + 'variables', or 'subject' + ('text' and/or 'html') for raw mode",
      code: "VALIDATION_FAILED",
      next_actions: [{ type: "edit_request", why: "Provide a template or a subject with text and/or html." }],
    };
    const { fetch, calls } = mockFetch(() => jsonResponse(envelope, 400));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.email.send("prj_known", { to: "user@example.invalid", mailbox: "mbx_known" }),
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "VALIDATION_FAILED",
    );
    assert.equal(calls.length, 1);
  });
});

describe("email message ids", () => {
  it("URL-encodes message ids for detail and raw reads", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/raw")) {
        return new Response("raw", { status: 200, headers: { "content-type": "message/rfc822" } });
      }
      return jsonResponse({ id: "msg", template: "notification", to: "user@example.com", status: "sent", variables: {}, created_at: "now" });
    });
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.email.get("prj_known", "msg_1/../../webhooks", { mailbox: "mbx_known" });
    await sdk.email.getRaw("prj_known", "msg_1/../../webhooks", { mailbox: "mbx_known" });

    assert.equal(
      calls[0]!.url,
      "https://api.example.test/mailboxes/v1/mbx_known/messages/msg_1%2F..%2F..%2Fwebhooks",
    );
    assert.equal(
      calls[1]!.url,
      "https://api.example.test/mailboxes/v1/mbx_known/messages/msg_1%2F..%2F..%2Fwebhooks/raw",
    );
  });

  it("normalizes Core message envelopes and message_id spelling", async () => {
    const { fetch } = mockFetch((call) => {
      if (call.url.endsWith("/messages/msg_core")) {
        return jsonResponse({
          message_id: "msg_core",
          mailbox_id: "mbx_known",
          from_address: "signing@example.com",
          to: "signer@example.invalid",
          subject: "Signature requested",
          status: "sent",
          delivery_state: "accepted",
          provider: "mock",
          provider_message_id: "mock-msg",
          attachments_meta: [{ filename: "agreement.pdf", content_type: "application/pdf", size_bytes: 12 }],
          created_at: "2026-06-30T00:00:00.000Z",
          updated_at: "2026-06-30T00:00:00.000Z",
          sent_at: "2026-06-30T00:00:01.000Z",
        });
      }
      return jsonResponse({
        messages: [{
          message_id: "msg_core",
          mailbox_id: "mbx_known",
          from_address: "signing@example.com",
          to: "signer@example.invalid",
          subject: "Signature requested",
          status: "sent",
          delivery_state: "accepted",
          provider: "mock",
          provider_message_id: "mock-msg",
          attachments_meta: [{ filename: "agreement.pdf", content_type: "application/pdf", size_bytes: 12 }],
          created_at: "2026-06-30T00:00:00.000Z",
          updated_at: "2026-06-30T00:00:00.000Z",
          sent_at: "2026-06-30T00:00:01.000Z",
        }],
        has_more: false,
        next_cursor: null,
      });
    });
    const sdk = makeSdk(makeCreds(), fetch);

    const list = await sdk.email.list("prj_known", { mailbox: "mbx_known" });
    assert.equal(list[0]!.id, "msg_core");
    assert.equal(list[0]!.message_id, "msg_core");
    assert.equal(list[0]!.direction, "outbound");
    assert.equal(list[0]!.attachments_meta?.[0]?.filename, "agreement.pdf");

    const detail = await sdk.email.get("prj_known", "msg_core", { mailbox: "mbx_known" });
    assert.equal(detail.id, "msg_core");
    assert.equal(detail.message_id, "msg_core");
    assert.equal(detail.template, null);
    assert.equal(detail.to_address, "signer@example.invalid");
    assert.equal(detail.delivery_state, "accepted");
  });

  it("gives a message and its replies the fields the gateway returns", async () => {
    const wire = (message_id: string, over: Record<string, unknown> = {}) => ({
      message_id, mailbox_id: "mbx_known", direction: "inbound", template: null, to_address: "desk@prj-known.mail.run402.com",
      from_address: "ann@elsewhere.io", subject: "Hours", body_text: "When do you open?", status: "received",
      created_at: "2026-12-23T16:00:00.000Z", attachments_meta: null, delivered_to: ["desk@prj-known.mail.run402.com"], in_reply_to_id: null, ...over,
    });
    const answer = wire("msg_answer", { direction: "outbound", status: "sent", from_address: "desk@prj-known.mail.run402.com", to_address: "ann@elsewhere.io", body_text: "At 9.", in_reply_to_id: "msg_asked" });
    const { fetch } = mockFetch((call) => jsonResponse(call.url.endsWith("/msg_asked") ? { ...wire("msg_asked"), replies: [answer] } : { messages: [wire("msg_asked")] }));
    const sdk = makeSdk(makeCreds(), fetch);

    const detail = await sdk.email.get("prj_known", "msg_asked", { mailbox: "mbx_known" });
    const reply = detail.replies![0]!;
    assert.deepEqual([reply.id, reply.message_id, reply.from_address, reply.to_address, reply.body_text, reply.created_at, reply.in_reply_to_id],
      ["msg_answer", "msg_answer", "desk@prj-known.mail.run402.com", "ann@elsewhere.io", "At 9.", "2026-12-23T16:00:00.000Z", "msg_asked"]);
    assert.deepEqual(detail, { ...wire("msg_asked"), id: "msg_asked", replies: [{ ...answer, id: "msg_answer" }] });
    const [row] = await sdk.email.list("prj_known", { mailbox: "mbx_known" });
    assert.deepEqual(row, { ...wire("msg_asked"), id: "msg_asked" });
  });
});

describe("email.webhooks", () => {
  it("URL-encodes webhook ids in path-based operations", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        webhook_id: "whk_1",
        url: "https://hooks.example.com/run402",
        events: ["delivery"],
        created_at: "2026-05-01T00:00:00.000Z",
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.email.webhooks.get("prj_known", "whk_1/../../messages", { mailbox: "mbx_known" });
    await sdk.email.webhooks.update("prj_known", "whk_1/../../messages", {
      events: ["delivery"],
      mailbox: "mbx_known",
    });
    await sdk.email.webhooks.delete("prj_known", "whk_1/../../messages", { mailbox: "mbx_known" });

    assert.equal(
      calls[0]!.url,
      "https://api.example.test/mailboxes/v1/mbx_known/webhooks/whk_1%2F..%2F..%2Fmessages",
    );
    assert.equal(
      calls[1]!.url,
      "https://api.example.test/mailboxes/v1/mbx_known/webhooks/whk_1%2F..%2F..%2Fmessages",
    );
    assert.equal(
      calls[2]!.url,
      "https://api.example.test/mailboxes/v1/mbx_known/webhooks/whk_1%2F..%2F..%2Fmessages",
    );
  });

  it("accepts sender_suspended as a webhook event", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({
        webhook_id: "whk_1",
        url: "https://hooks.example.com/run402",
        events: ["sender_suspended"],
        created_at: "2026-11-02T00:00:00.000Z",
      }),
    );
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.email.webhooks.register("prj_known", {
      url: "https://hooks.example.com/run402",
      events: ["sender_suspended", "mailbox_suspended"],
      mailbox: "mbx_known",
    });

    assert.deepEqual(JSON.parse(calls[0]!.body as string).events, ["sender_suspended", "mailbox_suspended"]);
  });

  it("sends webhook URLs and events as given and surfaces the gateway's refusal", async () => {
    const invalid = [
      (sdk: Run402) => sdk.email.webhooks.register("prj_known", { url: "javascript:alert(1)", events: ["delivery"], mailbox: "mbx_known" }),
      (sdk: Run402) => sdk.email.webhooks.register("prj_known", { url: "https://hooks.example.com/run402", events: ["bogus" as any], mailbox: "mbx_known" }),
      (sdk: Run402) => sdk.email.webhooks.update("prj_known", "whk_1", { url: "", mailbox: "mbx_known" }),
      (sdk: Run402) => sdk.email.webhooks.update("prj_known", "whk_1", { events: [], mailbox: "mbx_known" }),
    ];

    for (const runInvalid of invalid) {
      const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
      await assert.rejects(runInvalid(makeSdk(makeCreds(), fetch)), isGatewayRefusal);
      assert.equal(calls.length, 1);
    }
  });

  it("refuses non-array webhook events locally", async () => {
    const { fetch, calls } = mockFetch(() => {
      throw new Error("unexpected fetch for non-array events");
    });
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      sdk.email.webhooks.register("prj_known", { url: "https://hooks.example.com/run402", events: "delivery" as any }),
      (err: unknown) => err instanceof LocalError && err.context === "registering webhook",
    );
    assert.equal(calls.length, 0);
  });
});

describe("email.list", () => {
  it("GETs mailbox messages with limit and after query params", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse([]));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.email.list("prj_known", { limit: 1, after: "msg_prev", mailbox: "mbx_known" });

    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, "/mailboxes/v1/mbx_known/messages");
    assert.equal(url.searchParams.get("limit"), "1");
    assert.equal(url.searchParams.get("after"), "msg_prev");
  });

  it("sends invalid limits and surfaces the gateway's refusal", async () => {
    for (const limit of [0, -1, 1.5]) {
      const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
      const sdk = makeSdk(makeCreds(), fetch);

      await assert.rejects(sdk.email.list("prj_known", { limit, mailbox: "mbx_known" }), isGatewayRefusal);
      assert.equal(calls.length, 1);
      assert.equal(new URL(calls[0]!.url).searchParams.get("limit"), String(limit));
    }
  });

  it("omits the direction param by default (both inbound + outbound)", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse([]));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.email.list("prj_known", { mailbox: "mbx_known" });
    const url = new URL(calls[0]!.url);
    assert.equal(url.searchParams.get("direction"), null);
  });

  it("passes direction=inbound through as a query param", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse([]));
    const sdk = makeSdk(makeCreds(), fetch);
    await sdk.email.list("prj_known", { direction: "inbound", mailbox: "mbx_known" });
    const url = new URL(calls[0]!.url);
    assert.equal(url.searchParams.get("direction"), "inbound");
  });

  it("sends an unknown direction and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // @ts-expect-error — a value the gateway refuses
      sdk.email.list("prj_known", { direction: "sideways", mailbox: "mbx_known" }),
      isGatewayRefusal,
    );
    assert.equal(new URL(calls[0]!.url).searchParams.get("direction"), "sideways");
  });
});

describe("email.webhooks deliveries", () => {
  it("lists deliveries with a status filter", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ deliveries: [{ delivery_id: "d1", status: "failed_permanent" }], has_more: false, next_cursor: null }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const res = await sdk.email.webhooks.listDeliveries("prj_known", {
      status: "failed_permanent",
      mailbox: "mbx_known",
    });
    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, "/mailboxes/v1/mbx_known/webhooks/deliveries");
    assert.equal(url.searchParams.get("status"), "failed_permanent");
    assert.equal(res.deliveries[0]!.delivery_id, "d1");
  });

  it("sends an unknown status and surfaces the gateway's refusal", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(GATEWAY_REFUSAL, 400));
    const sdk = makeSdk(makeCreds(), fetch);
    await assert.rejects(
      // @ts-expect-error — a value the gateway refuses
      sdk.email.webhooks.listDeliveries("prj_known", { status: "nope", mailbox: "mbx_known" }),
      isGatewayRefusal,
    );
    assert.equal(new URL(calls[0]!.url).searchParams.get("status"), "nope");
  });

  it("redrives a delivery via POST", async () => {
    const { fetch, calls } = mockFetch(() =>
      jsonResponse({ status: "requeued", delivery: { delivery_id: "d1", status: "pending" } }),
    );
    const sdk = makeSdk(makeCreds(), fetch);
    const res = await sdk.email.webhooks.redriveDelivery("prj_known", "d1", { mailbox: "mbx_known" });
    assert.equal(calls[0]!.method, "POST");
    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, "/mailboxes/v1/mbx_known/webhooks/deliveries/d1/redrive");
    assert.equal(res.status, "requeued");
  });
});

describe("email mailbox selector (multi-mailbox)", () => {
  it("send with a mailbox id selector targets it directly without a list call", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/messages")) {
        return jsonResponse({ message_id: "msg_1", to: "u@example.com", template: null, subject: "s", status: "sent", sent_at: "now" });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.email.send("prj_known", { to: "u@example.com", subject: "s", html: "<p>x</p>", mailbox: "mbx_sign" });

    // Exactly one call — no GET /mailboxes/v1 list — and it targets the id.
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1/mbx_sign/messages");
  });

  it("send with a slug selector lists, then sends from the matching mailbox", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({ mailboxes: [mailboxRecord("notifications"), mailboxRecord("sign")] });
      }
      if (call.url.endsWith("/messages")) {
        return jsonResponse({ message_id: "msg_1", to: "u@example.com", template: null, subject: "s", status: "sent", sent_at: "now" });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds(), fetch);

    await sdk.email.send("prj_known", { to: "u@example.com", subject: "s", html: "<p>x</p>", mailbox: "sign" });

    assert.equal(calls[0]!.url, "https://api.example.test/mailboxes/v1");
    assert.equal(calls[1]!.url, "https://api.example.test/mailboxes/v1/mbx_sign/messages");
  });

  it("send with no selector and multiple mailboxes throws an ambiguity error and does not send", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({ mailboxes: [mailboxRecord("sign"), mailboxRecord("notifications"), mailboxRecord("support")] });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.email.send("prj_known", { to: "u@example.com", subject: "s", html: "<p>x</p>" }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 409 &&
        /sign/.test(err.message) && /notifications/.test(err.message) && /support/.test(err.message),
    );
    // Listed once to detect ambiguity; never POSTed a send.
    assert.equal(calls.filter((c) => c.url.endsWith("/messages")).length, 0);
  });

  it("send with no selector uses configured default_outbound_mailbox_id when settings are present", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({
          mailboxes: [
            { ...mailboxRecord("support", "mbx_support"), is_default_outbound: true, can_send: true },
            { ...mailboxRecord("auth", "mbx_auth"), is_auth_sender: true, can_send: true },
          ],
          mailbox_settings: {
            default_outbound_mailbox_id: "mbx_support",
            auth_sender_mailbox_id: "mbx_auth",
          },
          next_actions: [],
        });
      }
      if (call.url.endsWith("/messages")) {
        return jsonResponse({
          message_id: "msg_1",
          to: "u@example.com",
          template: null,
          subject: "s",
          status: "sent",
          sent_at: "now",
          mailbox_id: "mbx_support",
          from_address: "support@prj-known.mail.run402.com",
        });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds(), fetch);

    const result = await sdk.email.send("prj_known", { to: "u@example.com", subject: "s", html: "<p>x</p>" });

    assert.equal(calls[1]!.url, "https://api.example.test/mailboxes/v1/mbx_support/messages");
    assert.equal(result.mailbox_id, "mbx_support");
    assert.equal(result.from_address, "support@prj-known.mail.run402.com");
  });

  it("send with no selector fails with DEFAULT_MAILBOX_REQUIRED when settings exist but outbound default is unset", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({
          mailboxes: [mailboxRecord("only", "mbx_only")],
          mailbox_settings: {
            default_outbound_mailbox_id: null,
            auth_sender_mailbox_id: null,
          },
          next_actions: [{ type: "set_mailbox_defaults" }],
        });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.email.send("prj_known", { to: "u@example.com", subject: "s", html: "<p>x</p>" }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 400 &&
        err.code === "DEFAULT_MAILBOX_REQUIRED" &&
        Array.isArray(err.nextActions) &&
        err.nextActions[0]!.type === "set_mailbox_defaults",
    );
    assert.equal(calls.filter((c) => c.url.endsWith("/messages")).length, 0);
  });

  it("send with configured default fails with DEFAULT_MAILBOX_INVALID when the default cannot send", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({
          mailboxes: [{
            ...mailboxRecord("support", "mbx_support"),
            is_default_outbound: true,
            can_send: false,
            send_blocked_reason: "sender_domain_unverified",
          }],
          mailbox_settings: {
            default_outbound_mailbox_id: "mbx_support",
            auth_sender_mailbox_id: null,
          },
          next_actions: [{ type: "verify_sender_domain" }],
        });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.email.send("prj_known", { to: "u@example.com", subject: "s", html: "<p>x</p>" }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 409 &&
        err.code === "DEFAULT_MAILBOX_INVALID" &&
        /sender_domain_unverified/.test(err.message),
    );
    assert.equal(calls.filter((c) => c.url.endsWith("/messages")).length, 0);
  });

  it("send with no selector and a single mailbox uses it", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({ mailboxes: [mailboxRecord("only", "mbx_only")] });
      }
      if (call.url.endsWith("/messages")) {
        return jsonResponse({ message_id: "msg_1", to: "u@example.com", template: null, subject: "s", status: "sent", sent_at: "now" });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds({ async getProjectCredentials() { return { anon_key: "a", service_key: "s" }; } }), fetch);

    await sdk.email.send("prj_known", { to: "u@example.com", subject: "s", html: "<p>x</p>" });
    assert.equal(calls[1]!.url, "https://api.example.test/mailboxes/v1/mbx_only/messages");
  });

  it("send with no selector and no mailbox tells the caller to create one", async () => {
    const { fetch } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({ mailboxes: [] });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds({ async getProjectCredentials() { return { anon_key: "a", service_key: "s" }; } }), fetch);

    await assert.rejects(
      sdk.email.send("prj_known", { to: "u@example.com", subject: "s", html: "<p>x</p>" }),
      (err: unknown) => err instanceof ApiError && err.status === 404 && /create_mailbox/.test(err.message),
    );
  });

  it("rejects an unknown slug selector with a 404 and does not send", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({ mailboxes: [mailboxRecord("sign"), mailboxRecord("support")] });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.email.send("prj_known", { to: "u@example.com", subject: "s", html: "<p>x</p>", mailbox: "nope" }),
      (err: unknown) => err instanceof ApiError && err.status === 404 && /nope/.test(err.message),
    );
    assert.equal(calls.filter((c) => c.url.endsWith("/messages")).length, 0);
  });

  it("getMailbox with no selector and multiple mailboxes throws the ambiguity error", async () => {
    const { fetch } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({ mailboxes: [mailboxRecord("sign"), mailboxRecord("support")] });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds({ async getProjectCredentials() { return { anon_key: "a", service_key: "s" }; } }), fetch);

    await assert.rejects(
      sdk.email.getMailbox("prj_known"),
      (err: unknown) => err instanceof ApiError && err.status === 409 && /sign/.test(err.message),
    );
  });

  it("getMailbox with a slug selector returns that mailbox", async () => {
    const { fetch } = mockFetch((call) => {
      if (call.url.endsWith("/mailboxes/v1") && call.method === "GET") {
        return jsonResponse({ mailboxes: [mailboxRecord("sign"), mailboxRecord("support")] });
      }
      throw new Error(`unexpected call: ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds({ async getProjectCredentials() { return { anon_key: "a", service_key: "s" }; } }), fetch);

    const mb = await sdk.email.getMailbox("prj_known", "support");
    assert.equal(mb.mailbox_id, "mbx_support");
    assert.equal(mb.slug, "support");
  });
});

describe("email.createMailbox 409 handling", () => {
  it("surfaces a 409 verbatim and does NOT recover by returning another mailbox", async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.method === "POST" && call.url.endsWith("/mailboxes/v1")) {
        return jsonResponse({ error: "Slug already in use" }, 409);
      }
      // A list call here would indicate the old (now removed) recovery path.
      throw new Error(`unexpected call (recovery attempt?): ${call.method} ${call.url}`);
    });
    const sdk = makeSdk(makeCreds(), fetch);

    await assert.rejects(
      sdk.email.createMailbox("prj_known", "taken-slug"),
      (err: unknown) => err instanceof ApiError && err.status === 409,
    );
    // Exactly one call — the POST. No follow-up list/recovery.
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, "POST");
  });
});
