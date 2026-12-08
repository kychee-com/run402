/**
 * Node credential provider — wraps the local project-key cache + SIWX auth.
 * Reads `credentials/project-keys.v1.json` (or an explicit `keystorePath`),
 * signs SIWX headers from the wallet private key, and serves project
 * anon/service keys from disk only for operations classified as credential-
 * required.
 */

import { randomBytes, createECDH } from "node:crypto";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  getProject as coreGetProject,
  loadKeyStore as coreLoadKeyStore,
  saveProject as coreSaveProject,
  updateProject as coreUpdateProject,
  removeProject as coreRemoveProject,
} from "../../core-dist/keystore.js";
import {
  clearActiveProjectId,
  getActiveOrgId,
  getActiveProjectId,
  setActiveProjectId,
} from "../../core-dist/profile-state.js";
import { getWalletAuthHeadersAsync } from "../../core-dist/wallet-auth.js";
import { personalMessageSignerFor, resolveWalletAccount } from "./signers/index.js";
import { readWallet as coreReadWallet, saveWallet as coreSaveWallet } from "../../core-dist/wallet.js";
import {
  getWalletPath as coreGetWalletPath,
  getActiveProfile,
  getApiBase,
  getProfileStatePath as coreGetProfileStatePath,
  getProjectCredentialsPath as coreGetProjectCredentialsPath,
} from "../../core-dist/config.js";
import { readMeta } from "../../core-dist/profiles.js";
import { loadLiveControlPlaneSession } from "../../core-dist/control-plane-session.js";
import { loadLiveApproval, hashControlPlaneSession } from "../../core-dist/write-approvals.js";
import type { WalletData, AuthRequestMeta, CredentialsProvider, ProjectKeys, WalletIdentity } from "../credentials.js";
import { GRANT_KEY_CREDENTIALS, grantKeyFromEnv } from "../grant-key-credentials.js";
import { LocalError } from "../errors.js";

/**
 * Where credential resolution runs — selects the default `authMode`.
 * `sandbox` is an MCP `run` snippet: wallet-only credentials like `mcp`, and
 * the client additionally refuses methods that would return a one-time
 * secret (`capabilities.returnSecrets: false`).
 */
export type CredentialSurface = "cli" | "mcp" | "sdk" | "sandbox";
/** How a request's credentials are chosen. `auto` = wallet, else the sign-in session. */
export type AuthMode = "auto" | "wallet" | "session" | "grant_key" | "none";

export interface NodeCredentialsOptions {
  walletPath?: string;
  /** Local project-key credential cache path. Defaults to credentials/project-keys.v1.json. */
  keystorePath?: string;
  /** Non-secret profile state path for active project pointers. Defaults to state.json. */
  profileStatePath?: string;
  /** Default is `wallet` (no ambient sign-in session authority); `cli` opts into `auto`; `mcp` and `sandbox` stay `wallet`. */
  surface?: CredentialSurface;
  /** Explicit override; otherwise derived from `surface`. */
  authMode?: AuthMode;
  /**
   * A grant-key bearer (kind `run402_agent_key`). When present — here or in
   * `RUN402_GRANT_KEY` — it is the credential class for every request and
   * nothing else is consulted. See `../grant-key-credentials.ts`.
   */
  grantKey?: string;
}

export class NodeCredentialsProvider implements CredentialsProvider {
  constructor(private readonly options: NodeCredentialsOptions = {}) {}

  /**
   * Marks this provider as grant-key-backed so apikey-attaching helpers stand
   * down (identical treatment to a CI session — the bearer already authorizes
   * the apikey-gated CAS routes, and mixing the two families on one request is
   * exactly what the kernel's credential-atomicity rule forbids).
   */
  get [GRANT_KEY_CREDENTIALS](): boolean {
    return this.resolveGrantKey() !== undefined;
  }

  /** Explicit option wins over the environment; blank env values are ignored. */
  private resolveGrantKey(): string | undefined {
    const explicit = this.options.grantKey?.trim();
    if (explicit) return explicit;
    return grantKeyFromEnv();
  }

  /** Effective credential mode. Explicit `authMode` wins; else `cli → auto`, everything else → `wallet`. */
  private resolveAuthMode(): AuthMode {
    return this.options.authMode ?? (this.options.surface === "cli" ? "auto" : "wallet");
  }

  /**
   * Deterministic credential resolution — selects exactly one credential class
   * and never silently falls back to another after a failure.
   *
   * - `wallet` (default; the MCP, sandbox, and agent path): only the SIWX wallet. NEVER
   *   reads the sign-in session or write-approval caches, so a person's
   *   ambient authority cannot leak into an agent tool call.
   * - `auto` (CLI): SIWX wallet if present; otherwise the live control-plane
   *   sign-in session, plus an `X-Run402-Write-Approval` approval ONLY when the request's
   *   `(capability, target)` exactly matches a cached, origin/session-bound
   *   approval. A gated write with no match is sent cp-bearer-only and fails
   *   closed with `WRITE_APPROVAL_REQUIRED`.
   * - `session`: only the sign-in session (plus a matching write approval).
   */
  async getAuth(path: string, metadata?: AuthRequestMeta): Promise<Record<string, string> | null> {
    const mode = this.resolveAuthMode();
    if (mode === "none") return null;

    // A grant key is an EXPLICIT credential class: presenting one is a
    // deliberate act (an env var or an option), so it wins outright and never
    // falls back to a wallet or control-plane session. If it is revoked or
    // expired the request fails closed, which is the intended behaviour — a
    // silent downgrade to ambient authority would defeat the point of handing
    // an agent a scoped credential in the first place.
    const grantKey = this.resolveGrantKey();
    if (grantKey) return { Authorization: `Bearer ${grantKey}` };
    if (mode === "grant_key") return null;

    // A key-backed wallet signs locally; a signer-backed one (KMS) through its signer.
    const wallet = await getWalletAuthHeadersAsync(path, this.options.walletPath, (w) => personalMessageSignerFor(w));
    if (mode === "wallet") return wallet ? { ...wallet } : null;
    if (mode === "auto" && wallet) return { ...wallet };

    // session mode, or auto with no wallet: the sign-in session principal.
    const cp = loadLiveControlPlaneSession();
    if (!cp) return wallet ? { ...wallet } : null;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${cp.control_plane_session_token}`,
    };
    // Capability+target-matched approval attachment (never blanket).
    if (metadata?.capability && metadata.target) {
      const approval = loadLiveApproval({
        apiOrigin: this.apiOrigin(),
        cpSessionHash: hashControlPlaneSession(cp.control_plane_session_token),
        capability: metadata.capability,
        target: metadata.target,
      });
      if (approval) headers["X-Run402-Write-Approval"] = `Bearer ${approval.write_approval_token}`;
    }
    return headers;
  }

  /** API origin used to bind/look-up approvals (matches the ceremony's mint origin). */
  private apiOrigin(): string {
    try {
      return new URL(getApiBase()).origin;
    } catch {
      return getApiBase();
    }
  }

  async getProjectCredentials(id: string): Promise<ProjectKeys | null> {
    const p = coreGetProject(id, this.options.keystorePath);
    return p ?? null;
  }

  async listProjectCredentials(): Promise<Record<string, ProjectKeys>> {
    return coreLoadKeyStore(this.options.keystorePath).projects;
  }

  async saveProject(id: string, project: ProjectKeys): Promise<void> {
    coreSaveProject(id, project, this.options.keystorePath);
  }

  async updateProject(id: string, patch: Partial<ProjectKeys>): Promise<void> {
    coreUpdateProject(id, patch, this.options.keystorePath);
  }

  async removeProject(id: string): Promise<void> {
    coreRemoveProject(id, this.options.keystorePath);
    // The key cache and the active-project pointer are separate files. With an
    // explicit keystore path the cache removal leaves the pointer alone, so
    // clear it here, in the same scope `setActiveProject` writes: a removed
    // project must not stay active. Falls back to the previously active one.
    clearActiveProjectId(id, this.options.profileStatePath, this.activeScope());
  }

  async setActiveProject(id: string): Promise<void> {
    setActiveProjectId(id, this.options.profileStatePath, this.activeScope());
  }

  async getActiveProject(): Promise<string | null> {
    return getActiveProjectId(this.options.profileStatePath, this.activeScope()) ?? null;
  }

  /**
   * The profile's current organization (`run402 orgs use`). The CLI's
   * org-context resolver writes and reads it per profile WITHOUT a principal
   * (the "unknown" bucket), so that bucket is the authoritative one; the
   * principal-scoped bucket is consulted first only so a provider that wrote
   * it scoped like the active project is honoured too.
   */
  async getActiveOrg(): Promise<string | null> {
    return getActiveOrgId(this.options.profileStatePath, this.activeScope())
      ?? getActiveOrgId(this.options.profileStatePath)
      ?? null;
  }

  async readWallet(): Promise<WalletData | null> {
    return coreReadWallet(this.options.walletPath) ?? null;
  }

  async signPersonalMessage(message: string): Promise<{ address: string; signature: string }> {
    const localWallet = coreReadWallet(this.options.walletPath);
    if (!localWallet) {
      // local-check: local_state — no local wallet to sign with
      throw new LocalError(
        "No active wallet is available for EIP-191 signing",
        "signing EIP-191 identity-link proof",
        { code: "IDENTITY_LINK_EOA_SIGNER_REQUIRED" },
      );
    }
    const account = await resolveWalletAccount(localWallet);
    const signature = await account.signMessage({ message });
    return { address: account.address, signature };
  }

  async saveWallet(data: WalletData): Promise<void> {
    coreSaveWallet(data, this.options.walletPath);
  }

  async createWallet(): Promise<WalletData> {
    const privateKeyBytes = randomBytes(32);
    const privateKey = `0x${privateKeyBytes.toString("hex")}`;

    const ecdh = createECDH("secp256k1");
    ecdh.setPrivateKey(privateKeyBytes);
    const uncompressedPubKey = ecdh.getPublicKey();
    // Strip the 04 uncompressed-point prefix before hashing.
    const pubKeyBody = uncompressedPubKey.subarray(1);
    const hash = keccak_256(pubKeyBody);
    const addressBytes = hash.slice(-20);
    const address = `0x${Buffer.from(addressBytes).toString("hex")}`;

    return {
      address,
      privateKey,
      created: new Date().toISOString(),
      funded: false,
    };
  }

  getWalletPath(): string {
    return this.options.walletPath ?? coreGetWalletPath();
  }

  getProjectCredentialCacheInfo() {
    const profile = getActiveProfile();
    return {
      source: "local_cache" as const,
      cache_path: this.options.keystorePath ?? coreGetProjectCredentialsPath(),
      wallet: profile,
      profile,
    };
  }

  getProfileStatePath(): string {
    return this.options.profileStatePath ?? coreGetProfileStatePath();
  }

  private activeScope() {
    const localWallet = coreReadWallet(this.options.walletPath);
    return {
      api_base: getApiBase(),
      profile: getActiveProfile(),
      principal: localWallet?.address ?? null,
    };
  }

  async getWalletIdentity(): Promise<WalletIdentity | null> {
    const name = getActiveProfile();
    const meta = readMeta(name);
    let address = meta?.address ?? null;
    if (!address) {
      address = coreReadWallet(this.options.walletPath)?.address ?? null;
    }
    return { name, address, label: meta?.label ?? null };
  }
}
