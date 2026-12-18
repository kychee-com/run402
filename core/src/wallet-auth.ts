/**
 * SIWX auth helper — generates SIWX (Sign-In With X / EIP-4361) headers for Run402 API.
 * Uses @noble/curves (lighter than viem) for signing.
 */

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isSignerWallet, readWallet } from "./wallet.js";
import { getApiBase } from "./config.js";
import {
  prepareSIWx,
  run402SIWxOptions,
  type PersonalMessageSigner,
  type SIWEMessageOpts,
  type SIWxAuthHeaders,
} from "./siwx.js";

export {
  formatSIWEMessage,
  prepareSIWx,
  run402SIWxOptions,
  siwxHeaders,
  toChecksumAddress,
  RUN402_SIWX_CHAIN_ID,
  type PersonalMessageSigner,
  type PreparedSIWx,
  type SIWEMessageOpts,
  type SIWxAuthHeaders,
} from "./siwx.js";
import type { WalletData } from "./wallet.js";

/**
 * EIP-191 personal_sign: sign a message with the wallet's private key.
 */
function personalSign(privateKeyHex: string, address: string, message: string): string {
  const msgBytes = new TextEncoder().encode(message);
  const prefix = new TextEncoder().encode(
    `\x19Ethereum Signed Message:\n${msgBytes.length}`,
  );
  const prefixed = new Uint8Array(prefix.length + msgBytes.length);
  prefixed.set(prefix);
  prefixed.set(msgBytes, prefix.length);

  const hash = keccak_256(prefixed);
  const pkHex = privateKeyHex.startsWith("0x")
    ? privateKeyHex.slice(2)
    : privateKeyHex;
  const pkBytes = Uint8Array.from(Buffer.from(pkHex, "hex"));
  const rawSig = secp256k1.sign(hash, pkBytes, { prehash: false });
  const sig = secp256k1.Signature.fromBytes(rawSig);

  // Determine recovery bit by trying both and matching the address
  let recovery = 0;
  for (const v of [0, 1]) {
    try {
      const recovered = sig.addRecoveryBit(v).recoverPublicKey(hash);
      const pubBytes = recovered.toBytes(false).slice(1); // uncompressed, drop 04 prefix
      const addrBytes = keccak_256(pubBytes).slice(-20);
      if ("0x" + bytesToHex(addrBytes) === address.toLowerCase()) {
        recovery = v;
        break;
      }
    } catch {
      continue;
    }
  }

  const r = sig.r.toString(16).padStart(64, "0");
  const s = sig.s.toString(16).padStart(64, "0");
  const vHex = (recovery + 27).toString(16).padStart(2, "0");
  return "0x" + r + s + vHex;
}

export interface SIWxAuthOptions extends SIWEMessageOpts {
  wallet: Pick<WalletData, "address" | "privateKey">;
  type?: "eip191";
}

/** SIWX headers signed with a local private key (synchronous). */
export function buildSIWxAuthHeaders(opts: SIWxAuthOptions): SIWxAuthHeaders {
  if (!opts.wallet.privateKey) {
    throw new SignerWalletError();
  }
  const prepared = prepareSIWx({ ...opts, address: opts.wallet.address });
  return prepared.finish(personalSign(opts.wallet.privateKey, opts.wallet.address, prepared.message));
}

/**
 * Thrown where a synchronous signature is required but the wallet signs
 * through a signer (`wallet.json` `signer`). Callers that can wait use
 * `getWalletAuthHeadersAsync` with the SDK's signer instead.
 */
export class SignerWalletError extends Error {
  readonly code = "SIGNER_WALLET_ASYNC";
  constructor() {
    super("This wallet signs through a signer (wallet.json 'signer'), which this synchronous path cannot use.");
    this.name = "SignerWalletError";
  }
}

function walletSIWxOptions(path: string): SIWEMessageOpts {
  return run402SIWxOptions(getApiBase(), path);
}

/**
 * SIWX headers for any wallet: a key-backed wallet signs locally; a
 * signer-backed one through `signerFor(wallet)`. Null when no wallet exists.
 */
export async function getWalletAuthHeadersAsync(
  path: string,
  walletPath: string | undefined,
  signerFor: (wallet: WalletData) => Promise<PersonalMessageSigner>,
): Promise<SIWxAuthHeaders | null> {
  const localWallet = readWallet(walletPath);
  if (!localWallet || !localWallet.address) return null;
  if (!isSignerWallet(localWallet)) return getWalletAuthHeaders(path, walletPath);
  const prepared = prepareSIWx({ ...walletSIWxOptions(path), address: localWallet.address });
  const sign = await signerFor(localWallet);
  return prepared.finish(await sign(prepared.message));
}

/**
 * Get SIWX auth headers for the Run402 API.
 * Returns null if no local wallet is configured.
 *
 * @param path - API path (e.g. "/projects/v1") used to build the SIWE uri field.
 */
export function getWalletAuthHeaders(path: string, walletPath?: string): SIWxAuthHeaders | null {
  // readWallet throws on a malformed-shape wallet file. The
  // CLI's higher-level readWallet wrapper surfaces this as a structured
  // BAD_WALLET_FILE envelope; here we preserve the public contract that
  // this helper returns SIWxAuthHeaders | null. Re-throw so callers above
  // the CLI's wrapper (e.g. SDK paid-fetch) can decide whether to swallow it.
  const localWallet = readWallet(walletPath);
  if (!localWallet || !localWallet.address) return null;
  if (isSignerWallet(localWallet)) throw new SignerWalletError();
  if (!localWallet.privateKey) return null;
  return buildSIWxAuthHeaders({ wallet: localWallet, ...walletSIWxOptions(path) });
}
