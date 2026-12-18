/**
 * SIWX (Sign-In With X, EIP-4361) headers for the Run402 API, with no Node
 * import: the message to sign and the `SIGN-IN-WITH-X` header it becomes.
 * The signature comes from the caller (`PersonalMessageSigner`), so this runs
 * anywhere: the CLI's keystore, a signer-backed wallet, or a function that
 * holds its own key. `wallet-auth.ts` re-exports it for the Node side.
 */

import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export interface SIWxAuthHeaders {
  "SIGN-IN-WITH-X": string;
}

/** Signs an EIP-191 personal message for `address`; resolves to a 65-byte 0x hex signature. */
export type PersonalMessageSigner = (message: string) => Promise<string>;

export interface SIWEMessageOpts {
  domain: string;
  uri: string;
  statement: string;
  version?: string;
  chainId: number | string;
  nonce: string;
  issuedAt: string;
  expirationTime?: string;
  resources?: string[];
}

/**
 * A SIWX header waiting for its signature: `message` is the exact EIP-4361
 * text to sign (EIP-191), `finish` turns the signature into the header. This
 * is how a signer-backed wallet, whose signature is asynchronous, signs in.
 */
export interface PreparedSIWx {
  message: string;
  finish(signature: string): SIWxAuthHeaders;
}

/** The chain Run402's sign-in names. */
export const RUN402_SIWX_CHAIN_ID = "eip155:84532";

/**
 * EIP-55 mixed-case checksum encoding.
 */
export function toChecksumAddress(address: string): string {
  const lower = address.toLowerCase().replace("0x", "");
  const hash = bytesToHex(keccak_256(new TextEncoder().encode(lower)));
  let checksummed = "0x";
  for (let i = 0; i < lower.length; i++) {
    checksummed += parseInt(hash[i]!, 16) >= 8 ? lower[i]!.toUpperCase() : lower[i];
  }
  return checksummed;
}

/** The sign-in Run402 asks for `path` on `apiBase`: five minutes, a fresh nonce. */
export function run402SIWxOptions(apiBase: string, path: string, now: Date = new Date()): SIWEMessageOpts {
  const nonce = new Uint8Array(16);
  globalThis.crypto.getRandomValues(nonce);
  return {
    domain: new URL(apiBase).hostname,
    uri: `${apiBase}${path}`,
    statement: "Sign in to Run402",
    chainId: RUN402_SIWX_CHAIN_ID,
    nonce: bytesToHex(nonce),
    issuedAt: now.toISOString(),
    expirationTime: new Date(now.getTime() + 5 * 60 * 1000).toISOString(),
  };
}

export function prepareSIWx(opts: SIWEMessageOpts & { address: string; type?: "eip191" }): PreparedSIWx {
  const message = formatSIWEMessage(opts, opts.address);
  return {
    message,
    finish(signature: string): SIWxAuthHeaders {
      const payload: Record<string, unknown> = {
        domain: opts.domain,
        address: toChecksumAddress(opts.address),
        statement: opts.statement,
        uri: opts.uri,
        version: opts.version ?? "1",
        chainId: payloadChainId(opts.chainId),
        type: opts.type ?? "eip191",
        nonce: opts.nonce,
        issuedAt: opts.issuedAt,
        expirationTime: opts.expirationTime,
        signature,
      };
      if (opts.resources !== undefined) {
        payload.resources = opts.resources;
      }
      return {
        "SIGN-IN-WITH-X": encodeBase64Text(JSON.stringify(payload)),
      };
    },
  };
}

/**
 * The `SIGN-IN-WITH-X` header for a request to `path`, signed by `sign` for
 * `address`: the message and header exactly as the CLI makes them.
 */
export async function siwxHeaders(opts: {
  address: string;
  sign: PersonalMessageSigner;
  path: string;
  apiBase?: string;
}): Promise<SIWxAuthHeaders> {
  const prepared = prepareSIWx({ ...run402SIWxOptions(opts.apiBase ?? "https://api.run402.com", opts.path), address: opts.address });
  return prepared.finish(await opts.sign(prepared.message));
}

/**
 * Format an EIP-4361 (SIWE) message. Must be byte-for-byte compatible
 * with the `siwe` library's message format used server-side for verification.
 */
export function formatSIWEMessage(opts: SIWEMessageOpts, address: string): string {
  const checksummed = toChecksumAddress(address);
  const lines = [
    `${opts.domain} wants you to sign in with your Ethereum account:`,
    checksummed,
    "",
    opts.statement,
    "",
    `URI: ${opts.uri}`,
    `Version: ${opts.version ?? "1"}`,
    `Chain ID: ${messageChainId(opts.chainId)}`,
    `Nonce: ${opts.nonce}`,
    `Issued At: ${opts.issuedAt}`,
  ];
  if (opts.expirationTime) {
    lines.push(`Expiration Time: ${opts.expirationTime}`);
  }
  if (opts.resources && opts.resources.length > 0) {
    lines.push("Resources:");
    for (const resource of opts.resources) lines.push(`- ${resource}`);
  }
  return lines.join("\n");
}

function messageChainId(chainId: number | string): string {
  if (typeof chainId === "number") return String(chainId);
  const match = /^eip155:(\d+)$/.exec(chainId);
  return match ? match[1]! : chainId;
}

function payloadChainId(chainId: number | string): string {
  return typeof chainId === "number" ? `eip155:${chainId}` : chainId;
}

/** Standard base64 of the UTF-8 text, made with the web's `btoa` so the root entry runs outside Node. */
function encodeBase64Text(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}
