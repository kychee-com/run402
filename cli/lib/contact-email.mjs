import { nextAction } from "./next-actions.mjs";

/**
 * Why a wallet reads no Telegram bindings: they are kept by the person's
 * verified email, and `GET /agent/v1/notifications/channels` lists none until
 * the calling wallet's contact email is verified, saying so only in
 * `email.verified`. An empty list read without it looks like "you have no
 * chat" to a person who has one (`subscriptions add`, `contacts list`).
 *
 * Returns null when the address is verified, else the address (null when the
 * wallet has none), the reason in words, and the next actions that repair it.
 */
export function unverifiedContactEmail(channels) {
  const email = channels?.email;
  if (!email || email.verified !== false) return null;
  const check = nextAction("run_command", { command: "run402 agent status", why: "after replying to the email, check that email_verification_status is verified" });
  if (!email.address) {
    return {
      address: null,
      reason: "This wallet has no contact email",
      next_actions: [nextAction("edit_request", { command: "run402 agent contact --name <name> --email <email>", why: "register the address your Telegram is bound to, then reply to the email it is sent" }), check],
    };
  }
  return {
    address: email.address,
    reason: `This wallet's contact email ${email.address} is not verified`,
    next_actions: [nextAction("run_command", { command: "run402 agent verify-email", why: "resend the verification email, then reply to it" }), check],
  };
}
