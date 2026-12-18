/**
 * `@run402/sdk/node` — zero-config Node entry point.
 *
 * Wires the isomorphic SDK kernel with:
 *   - default API base from `RUN402_API_BASE` (via core/config)
 *   - {@link NodeCredentialsProvider} backed by the local keystore + wallet
 *   - an x402-wrapped fetch built lazily on first request
 *   - {@link NodeSites}: the `sites` namespace enriched with `deployDir(dir)`
 *
 * Usage:
 * ```ts
 * import { run402 } from "@run402/sdk/node";
 * const r = run402();
 * const project = await r.projects.provision({ name: "my-site" });
 * await r.sites.deployDir({ project: project.project_id, dir: "./my-site" });
 * ```
 *
 * `deployDir` is a thin wrapper over `r.project(id).apply` — bytes ride through
 * the unified CAS substrate, so only files the gateway doesn't already have
 * are uploaded. Re-deploying an unchanged tree issues no S3 PUTs.
 */

import { gateSecret } from "../secret-gate.js";
import { readFileSync } from "node:fs";
export { fundingRecovery, fundingBlocksBootstrap, type FundingRecovery } from "./funding-recovery.js";
export {
  ALL_ON_CHAIN_BALANCE_KEYS,
  railBalanceKeys,
  readOnChainBalances,
  sumOnChainBalances,
  type BalanceReader,
  type OnChainBalanceKey,
  type OnChainBalances,
} from "./onchain-balances.js";
export { PATH_USD, TEMPO_MAINNET, TEMPO_MODERATO, requestTempoFaucet, type TempoChain, type TempoFaucetOutcome } from "./tempo.js";
export {
  adoptKmsKey,
  personalMessageSignerFor,
  resolveWalletAccount,
  walletCanSign,
  walletSignerKind,
  type AdoptedKmsKey,
  type ResolveWalletAccountOptions,
  type WalletSignerKind,
} from "./signers/index.js";
import {
  DEFAULT_API_BASE,
  getApiBase,
  getApiBaseSource,
  getActiveProfile,
  getApiTargetKind,
} from "../../core-dist/config.js";
import { Run402, type PayExecutor, type ProjectAuthMode, type Run402Options } from "../index.js";
import { installNodeVaultAeadBackend, installNodeVaultHashBackend } from "./vault-native-crypto.js";
import { installFunctionToolLifter } from "../function-tools.js";
import { liftFunctionTools } from "./tool-declarations.js";
import { sdkFetch } from "./http-dispatcher.js";

// vault-native-bulk-crypto (design D1): the bulk frame AEAD is sync and
// isomorphic, so Node's faster OpenSSL implementation of the SAME construction
// can only be INSTALLED at the entry point, never sniffed from the core. A
// build whose OpenSSL lacks the cipher keeps the `@noble/ciphers` default —
// correct, just slower — so this is deliberately not asserted.
installNodeVaultAeadBackend();
// vault-native-hash: same doctrine, second slot — the protocol SHA-256
// moves to `node:crypto` after a live probe; any failure keeps `@noble`.
installNodeVaultHashBackend();
// A function's MCP tools ride its release entry, and reading the `tool` /
// `tools` export beside a handler means parsing JavaScript, which is
// Node-only. Installed here, the same way: `apply` then fills
// `functions.<name>.tools` from every function source it reads.
installFunctionToolLifter(liftFunctionTools);
import type { CredentialsProvider } from "../credentials.js";
import { LocalError } from "../errors.js";
import type { Client, Run402ClientMetadata } from "../kernel.js";
import { NodeCredentialsProvider } from "./credentials.js";
import type { AuthMode, CredentialSurface } from "./credentials.js";
import {
  createLazyPaidFetch,
  type EvmPaymentSignerProvider,
  type LazyPaidFetch,
  type PaymentPayerProvenance,
} from "./paid-fetch.js";
import { NodeSites } from "./sites-node.js";
import { NodeAssets } from "./assets-node.js";
import { NodeArchives } from "./archives-node.js";
import { NodeActions, type NodeActionTargetKind } from "./actions-node.js";
import { NodeWallets } from "./wallets.js";
import { NodeOrgs } from "./org-context.js";
import { Diagnostics } from "./diagnostics.js";
import { NodeBuzz } from "./buzz-doctor.js";
import { runDoctor, type DoctorOptions, type DoctorReport } from "./doctor.js";
import { initApiTarget, runInit, type InitOptions, type InitSummary, type InitTargetSummary } from "./init.js";
import { runStatus, type StatusResult } from "./status.js";

export interface NodeRun402Options {
  /** Override the API base URL. Defaults to `getApiBase()` (env var or production URL). */
  apiBase?: string;
  /** Override the local project-key cache path. Defaults to credentials/project-keys.v1.json. */
  keystorePath?: string;
  /** Override the non-secret profile state path. Defaults to state.json. */
  profileStatePath?: string;
  /** Override the wallet file path. Defaults to the standard location. */
  walletPath?: string;
  /** Override the credentials provider. Defaults to the local Node keystore + wallet provider. */
  credentials?: CredentialsProvider;
  /**
   * A grant-key bearer minted by a project owner (`run402 grants create --key`).
   * When set — here or via `RUN402_GRANT_KEY` — it becomes the sole
   * credential class, so a process with no wallet and no cached project keys
   * can still deploy. See `../grant-key-credentials.ts`.
   */
  grantKey?: string;
  /**
   * Explicit async x402 signer (for example KMS/HSM backed). The provider
   * exposes only a public address plus signing operations, never a raw key.
   * Mutually exclusive with `walletPath`. Auth still comes from
   * `credentials`, so the authenticated principal and payer may differ.
   */
  paymentSigner?: EvmPaymentSignerProvider;
  /**
   * Which surface is constructing the client — selects the default credential
   * mode, the client metadata `surface`, and the client capabilities. `"cli"`
   * opts into `auto` (wallet, else the sign-in session); `"mcp"` / `"sdk"` /
   * `"sandbox"` stay `wallet`-only so a human's approval never leaks into
   * agent tool calls (credential mode is ignored when `credentials` is
   * supplied). `"sandbox"` (an MCP `run` snippet) also sets
   * `capabilities.returnSecrets: false`, so every method that would return or
   * consume a one-time secret refuses with `SECRET_REQUIRES_CLI`.
   */
  surface?: CredentialSurface;
  /** Explicit credential mode override (otherwise derived from `surface`). */
  authMode?: AuthMode;
  /**
   * Skip x402 payment wrapping and use `globalThis.fetch` directly. Useful in
   * tests or when the caller pre-wraps fetch with a custom scheme.
   */
  disablePaidFetch?: boolean;
  /**
   * How project operations that accept a principal or the project's service
   * key authenticate: `"principal"` (default, the selected wallet or session;
   * the cached key only with neither) or `"service_key"` (the cached key; the
   * CLI's `--use-service-key`).
   */
  projectAuth?: ProjectAuthMode;
  /** Fully custom fetch implementation. Takes precedence over `disablePaidFetch`. */
  fetch?: typeof globalThis.fetch;
  /** Override the arbitrary-URL x402 buyer used by `pay.fetch`. */
  payExecutor?: PayExecutor;
  /** Override or disable the bounded Run402-Client metadata header. */
  clientMetadata?: Run402ClientMetadata | false;
  /** Client package version to report; defaults to the SDK package version. */
  clientVersion?: string;
  /** SDK package version to report; defaults to the SDK package version. */
  sdkVersion?: string;
}

/** Run402 instance with Node-only helpers wired in: `sites.deployDir`
 *  (v1.34 unified-deploy convenience) and `assets.uploadDir` /
 *  `assets.syncDir` / `assets.prepareDir` / `assets.putMany`
 *  (v1.48 unified-apply ergonomics). */
export type NodeRun402 = Omit<Run402, "sites" | "assets" | "archives" | "wallets" | "orgs" | "buzz"> & {
  sites: NodeSites;
  assets: NodeAssets;
  archives: NodeArchives;
  /** The local wallet, its server-side label, and the named-wallet (profile) management verbs. */
  wallets: NodeWallets;
  /** The org collection and identity, plus the local organization context and its one resolver. */
  orgs: NodeOrgs;
  /** Buzz workflows, plus the zero-mutation setup preflight `doctor()`. */
  buzz: NodeBuzz;
  /** Anonymous reachability probes (`probeOrigin`). */
  diagnostics: Diagnostics;
  /** Local health and configuration diagnostics: `{ ok, blocking[], warnings[], checks[] }`. */
  doctor(opts?: DoctorOptions): Promise<DoctorReport>;
  /**
   * Set up this machine: wallet on its rail, funding, voucher, Lightning,
   * tier, projects, vault remote, orgs, next step. With `apiBase`, configure
   * the API target instead and return.
   */
  init(opts: InitOptions & { apiBase: string }): Promise<InitTargetSummary>;
  init(opts?: InitOptions): Promise<InitSummary>;
  /** The organization's state as the active wallet sees it (the local view; never key material). */
  status(): Promise<StatusResult>;
  actions: NodeActions;
  up: NodeActions["up"];
  /** Public address/source selected for automatic payment; never includes keys or signed proofs. */
  paymentPayer(): Promise<PaymentPayerProvenance | null>;
};

/**
 * Construct a Run402 client wired with Node defaults.
 *
 * Behavior matches today's `run402-mcp` / `run402` CLI: reads keystore and
 * wallet from disk, signs SIWX headers, and retries 402 responses via
 * `@x402/fetch` when the wallet has USDC balance.
 *
 * The returned instance's `sites` namespace is a {@link NodeSites}, which
 * exposes the `deployDir({ dir })` helper.
 */
export function run402(opts: NodeRun402Options = {}): NodeRun402 {
  if (opts.paymentSigner && opts.walletPath) {
    // local-check: argument — conflicting local payment sources
    throw new LocalError(
      "Configure exactly one explicit payment source: paymentSigner or walletPath",
      "constructing client",
      {
        code: "PAYMENT_SOURCE_CONFLICT",
        details: { fields: ["paymentSigner", "walletPath"] },
      },
    );
  }
  const apiBase = opts.apiBase ?? getApiBase();
  const credentials = opts.credentials ?? new NodeCredentialsProvider({
    walletPath: opts.walletPath,
    keystorePath: opts.keystorePath,
    profileStatePath: opts.profileStatePath,
    surface: opts.surface,
    authMode: opts.authMode,
    grantKey: opts.grantKey,
  });
  let lazyPaidFetch: LazyPaidFetch | undefined;
  if (!opts.fetch && !opts.disablePaidFetch) {
    lazyPaidFetch = createLazyPaidFetch({
      walletPath: opts.walletPath,
      credentials: opts.credentials ? credentials : undefined,
      paymentSigner: opts.paymentSigner,
      apiBase,
    });
  }
  const runOpts: Run402Options = {
    apiBase,
    credentials,
    fetch:
      opts.fetch ??
      (opts.disablePaidFetch
        ? // The owned dispatcher (vault-owned-dispatcher): single
          // multiplexed API connection + persisted TLS resumption; defers to
          // an overridden globalThis.fetch so test seams keep working.
          sdkFetch
        : lazyPaidFetch!),
    payExecutor: opts.payExecutor ?? lazyPaidFetch?.pay,
    clientMetadata: nodeClientMetadata(opts),
    capabilities: { returnSecrets: opts.surface !== "sandbox" },
    ...(opts.projectAuth ? { projectAuth: opts.projectAuth } : {}),
  };
  const base = new Run402(runOpts);

  // Upgrade `sites` to the Node-aware variant, sharing the kernel `Client`
  // that the isomorphic Sites was constructed with. Access to `client` goes
  // through a cast because it is `private` on `Sites` — runtime still exposes
  // the field; this keeps a single Client per instance (no divergent state).
  const client = (base.sites as unknown as { client: Client }).client;
  (base as unknown as { sites: NodeSites }).sites = new NodeSites(client);
  // v1.48 unified-apply: upgrade `assets` to the Node-aware variant.
  // Same single-Client pattern as the sites upgrade above.
  (base as unknown as { assets: NodeAssets }).assets = new NodeAssets(client);
  (base as unknown as { archives: NodeArchives }).archives = new NodeArchives(client);
  (base as unknown as { orgs: NodeOrgs }).orgs = new NodeOrgs(client);
  const diagnostics = new Diagnostics();
  (base as unknown as { diagnostics: Diagnostics }).diagnostics = diagnostics;
  (base as unknown as { buzz: NodeBuzz }).buzz = new NodeBuzz(client, diagnostics);
  // Named-wallet management; the label push signs as the TARGET wallet, so it
  // builds a sibling client over that wallet's own files.
  (base as unknown as { wallets: NodeWallets }).wallets = new NodeWallets(client, {
    clientFor: ({ walletPath, keystorePath }) =>
      run402({ ...opts, credentials: undefined, paymentSigner: undefined, walletPath, keystorePath }),
  });
  const explicitApiBase = opts.apiBase !== undefined || getApiBaseSource() === "env";
  const actions = new NodeActions(base, {
    targetKind: inferTargetKind(apiBase, explicitApiBase),
    profile: getActiveProfile(),
  });
  (base as unknown as { actions: NodeActions }).actions = actions;
  (base as unknown as { up: NodeActions["up"] }).up = actions.up.bind(actions);
  (base as unknown as { doctor: NodeRun402["doctor"] }).doctor = async (doctorOpts) => {
    gateSecret(client, "doctor", doctorOpts);
    return runDoctor(base, doctorOpts);
  };
  (base as unknown as { init: (o?: InitOptions) => Promise<InitSummary | InitTargetSummary> }).init = async (initOpts = {}) => {
    if (initOpts.apiBase) {
      return initApiTarget(
        (o) => run402({ ...opts, credentials: undefined, paymentSigner: undefined, walletPath: undefined, ...o }),
        initOpts.apiBase,
        initOpts.onLine,
      );
    }
    return runInit(base as unknown as NodeRun402, client, initOpts);
  };
  (base as unknown as { status: NodeRun402["status"] }).status = () => runStatus(base);
  (base as unknown as { paymentPayer: NodeRun402["paymentPayer"] }).paymentPayer = async () =>
    lazyPaidFetch?.getPayer() ?? null;

  return base as unknown as NodeRun402;
}

function inferTargetKind(apiBase: string, explicitApiBase: boolean): NodeActionTargetKind {
  const configured = getApiTargetKind();
  if (!explicitApiBase && configured !== "unknown") return configured;
  if (stripSlash(apiBase) === stripSlash(DEFAULT_API_BASE)) return "cloud";
  try {
    return new URL(apiBase).protocol === "http:" ? "core" : "cloud";
  } catch {
    return "unknown";
  }
}

function stripSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

const SDK_PACKAGE_VERSION = readSdkPackageVersion();

function nodeClientMetadata(opts: NodeRun402Options): Run402ClientMetadata | false {
  if (opts.clientMetadata === false) return false;
  const base = opts.clientMetadata && typeof opts.clientMetadata === "object" ? opts.clientMetadata : {};
  const version = opts.clientVersion ?? base.version ?? SDK_PACKAGE_VERSION;
  const sdkVersion = opts.sdkVersion ?? base.sdkVersion ?? SDK_PACKAGE_VERSION;
  return {
    surface: base.surface ?? opts.surface ?? "sdk",
    ...(version ? { version } : {}),
    ...(sdkVersion ? { sdkVersion } : {}),
  };
}

function readSdkPackageVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

export { NodeSites } from "./sites-node.js";
export type {
  DeployDirOptions,
  DeployEvent as DeployDirEvent,
} from "./sites-node.js";
export { fileSetFromDir, normalizeRelPath } from "./files.js";
export type { FileSetFromDirOptions } from "./files.js";
// The one reader of `export const tool` / `export const tools`: source in,
// release entries or one refusal out, by parsing and never by running.
// `@run402/astro` calls it for every server-rendered endpoint file.
export { endpointToolPath, extractToolDeclarations, liftFunctionTools } from "./tool-declarations.js";
export type {
  EndpointToolContext,
  ExtractToolDeclarationsOptions,
  ToolExtraction,
} from "./tool-declarations.js";
// v1.48 unified-apply: Node-only `assets.{uploadDir,syncDir,prepareDir,
// putMany}` ergonomics + `dir(path)` LocalDirRef helper. The
// `dir(path)` call is synchronous (per design D12); the filesystem
// walk happens at apply() submission time.
export { NodeAssets, dir, PruneConfirmationRequired } from "./assets-node.js";
export type {
  AssetManifest,
  AssetManifestEntry,
  AssetManifestTotals,
  DirOptions,
  LocalDirRef,
  PutManyItem,
  UploadDirOptions,
  SyncDirOptions,
  PrepareDirOptions,
} from "./assets-node.js";
export {
  assertLocalFileReferencesExist,
  collectLocalFileReferences,
  findMissingLocalFileReferences,
  loadDeployManifest,
  loadExecutableDeployConfig,
  manifestFileMissingError,
  manifestNotFoundError,
  normalizeDeployManifest,
} from "./deploy-manifest.js";
export {
  defineConfig,
  emailTrigger,
  file,
  nodeFunction,
  scheduleTrigger,
  sqlFile,
} from "../config.js";
export type {
  Run402ConfigContext,
  Run402DirConfigOptions,
  Run402EmailTriggerOptions,
  Run402ExecutableConfigExport,
  Run402ExecutionMode,
  Run402FileConfigOptions,
  Run402FileConfigSource,
  Run402NodeFunctionConfigOptions,
  Run402ReleaseConfig,
  Run402ReviewedPlanRequirement,
  Run402ScheduleTriggerOptions,
  Run402SqlFileConfigMigration,
  Run402SqlFileConfigOptions,
} from "../config.js";
export type {
  DeployManifestDatabaseSpec,
  DeployManifestFileEntry,
  DeployManifestFileSet,
  DeployManifestFunctionsSpec,
  DeployManifestFunctionSpec,
  DeployManifestInput,
  DeployManifestMigrationSpec,
  DeployManifestSiteSpec,
  DeployManifestVerifyHttpCheck,
  DeployManifestVerifySpec,
  LoadDeployManifestOptions,
  LocalFileReference,
  LocalFileReferenceKind,
  MissingLocalFileReference,
  NormalizedDeployManifest,
  NormalizedDeployManifestVerify,
  NormalizeDeployManifestOptions,
} from "./deploy-manifest.js";
export { resolveRun402TargetProfile } from "./target-profile.js";
export type {
  ResolveRun402TargetProfileOptions,
  Run402TargetKind,
  Run402TargetProfile,
  Run402TargetProfileEnvAliases,
  Run402TargetProfileSources,
  Run402TargetRequirement,
} from "./target-profile.js";
// vault (r402s/v0) — Node-only: the principal keystore (§5.1) and the
// six-stage creation journal (§5.2). The isomorphic crypto core is re-exported
// at the bottom of this file so Node consumers need a single import.
export {
  VaultKeystore,
  getVaultKeystoreRoot,
  readFileNoFollow,
  writeFileAtomic0600,
} from "./vault-keystore.js";
export type {
  VaultAuditEntry,
  VaultAuditEvent,
  VaultHeadPin,
  VaultIdentityFile,
  VaultKeystoreOptions,
  VaultKeystoreState,
  VaultLockOptions,
  VaultPermissionFinding,
  VaultRepoFile,
} from "./vault-keystore.js";
export {
  VAULT_CREATION_STAGES,
  VaultCreation,
  createVault,
  findResumableVaultJournal,
  findResumablePushToCreateJournal,
  vaultDoctorRecoveryText,
  vaultJournalPath,
  listIncompleteVaultJournals,
  readVaultJournal,
} from "./vault-creation-journal.js";
export type {
  VaultAdmitGenesisRequest,
  VaultAdmitGenesisResult,
  VaultAllocateRequest,
  VaultCreationJournal,
  VaultCreationOptions,
  VaultCreationResult,
  VaultCreationStage,
  VaultCreationTransport,
  VaultDoctorRecoveryText,
  VaultJournaledObject,
  VaultObjectReceipt,
  VaultPushToCreateAddress,
  VaultPutObjectRequest,
} from "./vault-creation-journal.js";
export {
  VAULT_DEPLOY_REF,
  VAULT_HANDOFF_SENSITIVE_DENYLIST,
  VAULT_MAX_GIT_OBJECT_BYTES,
  VAULT_MIN_GIT_VERSION,
  HARDENED_GIT_ARGV_PREFIX,
  captureHandoffSnapshot,
  captureSnapshot,
  capturedSetDigest,
  capturedSetUnchanged,
  deriveCapturedSet,
  detectActiveFilters,
  diffCapturedSets,
  discoverGlobalExcludes,
  findOversizeObjects,
  vaultCommitLine,
  globMatchesGitPath,
  hardenedGit,
  hardenedGitEnv,
  run402PassthroughEnv,
  networkTrustPassthroughEnv,
  hasObject,
  inspectRepository,
  isAncestor,
  isHandoffSensitivePath,
  materializeSnapshot,
  parseGitConfigAsData,
  probeGitVersion,
  resolveGitInvocationRepo,
  snapshotCommitment,
} from "./vault-snapshot.js";
export type {
  GitConfigDiscoveryEnv,
  GitInvocationRepo,
  VaultCapturedFile,
  VaultCapturedSetDrift,
  VaultHandoffCaptureOptions,
  VaultHandoffCaptureStats,
  VaultHandoffSnapshot,
  VaultRepositoryInspection,
  VaultRepositoryRefusalCode,
  VaultSnapshot,
  VaultSnapshotOptions,
  VaultSnapshotRefusalPath,
  GlobalExcludesDiscovery,
  GlobalExcludesRefusal,
  HardenedGitOptions,
  HardenedGitResult,
  ParsedGitConfigEntry,
} from "./vault-snapshot.js";
export {
  VAULT_INLINE_UPLOAD_MAX_OBJECT_BYTES,
  VAULT_INLINE_UPLOAD_MAX_REQUEST_BYTES,
  VAULT_MAX_CANONICAL_REFS,
  VAULT_MAX_CHECKPOINT_PACKS,
  VAULT_MAX_CHECKPOINT_TOTAL_STORED_BYTES,
  VAULT_MAX_HEADS_PER_LISTING_PAGE,
  VAULT_MAX_REF_STATE_OBJECT_BYTES,
  VAULT_MAX_REF_UPDATES_PER_TRANSACTION,
  VAULT_MAX_REPAIR_ADDED_ROOTS,
  VAULT_MAX_RETENTION_ROOT_ENTRIES,
  VAULT_MAX_WAL_RECEIPTS_PER_HEAD,
  VAULT_MULTI_OBJECT_PACK_TARGET_BYTES,
  VAULT_PUSH_CONFLICT_RETRIES,
  VAULT_R402_REF_NAMESPACE,
  VAULT_RETAIN_REF_PREFIX,
  VAULT_RETENTION_MIN_DAYS,
  VAULT_VERIFICATION_BUDGET_HEADS,
  Vault,
  assertNoTransition,
  assertRefMapCardinality,
  bigIntToGeneration,
  captureBinding,
  checkChainLink,
  checkClaimSetEquality,
  checkGenerationRegression,
  checkOpenBinding,
  compareRoots,
  createVaultHttpTransport,
  deployRefTransaction,
  effectiveAdmittedAt,
  evaluateRefTransaction,
  evolveRetentionRoots,
  generationToBigInt,
  vaultInlineUploadEligible,
  vaultPaths,
  vaultRetainedRefName,
  isRootEligibleForRemoval,
  nextGeneration,
  nextListingRequest,
  vaultLedgerId,
  vaultManifestEntry,
  vaultWireRefForPath,
  openBindingDigest,
  reconcileRetainedTipRefs,
  validateHeadsListingRequest,
  verifyHeadsListingPage,
  readVaultRestoreMarker,
  VAULT_AUTO_GC_GENERATIONS_DEFAULT,
  readVaultAutoGcThreshold,
  writeVaultAutoGcThreshold,
} from "./vault-publication.js";
export type {
  VaultAdmitHeadRequest,
  VaultAdmitHeadResult,
  VaultBuiltCheckpoint,
  VaultChainLinkInput,
  VaultCutoffOptions,
  VaultDroppedTip,
  VaultEvaluateRefTransactionOptions,
  VaultEvolveRootsOptions,
  VaultHttpTransportOptions,
  VaultListingProgress,
  VaultMaintenanceLease,
  VaultMaintenanceLeaseRequest,
  VaultObjectReadRequest,
  VaultResourceBinding,
  VaultRecord,
  VaultState,
  VaultWireRef,
  VaultMaterializedState,
  VaultOpenBindingRecord,
  VaultPublishResult,
  VaultPushOptions,
  VaultPushPlan,
  VaultRefMap,
  VaultRefTransactionEvaluation,
  VaultRefUpdateFailure,
  VaultRestoreMarker,
  VaultRetainedRefsReconcileResult,
  VaultRetentionCutoffIssued,
  VaultTransport,
  VaultUploadObject,
  VaultUploadReceipt,
  VaultOptions,
  VaultVerifiedState,
  VaultCompactionGrant,
} from "./vault-publication.js";
export {
  VAULT_DEPLOY_OUTCOMES,
  SNAPSHOT_MOVED_DURING_DEPLOY,
  checkActivationTokenBinding,
  checkAuthorizationEpoch,
  drainOverrideJournals,
  listPendingOverrideJournals,
  matchCaptureReceipt,
  overrideJournalDir,
  overrideJournalPath,
  readOverrideJournal,
  runVaultDeploy,
  writeOverrideJournal,
} from "./vault-deploy.js";
export type {
  VaultCaptureReceiptMatch,
  VaultDeployError,
  VaultDeployLane,
  VaultDeployLaneCommitInput,
  VaultDeployLanePlan,
  VaultDeployLanePlanInput,
  VaultDeployNextAction,
  VaultDeployOptions,
  VaultDeployOutcome,
  VaultDeployResult,
  VaultOverrideDrainReport,
  VaultOverrideJournal,
  VaultSnapshotMovedDetails,
} from "./vault-deploy.js";
// kygit-handoff (design D3) — the Handoff Key: assemble/parse, HKDF
// derivations, the sealed envelope, the note schema + client-side secret
// scan. `Repos.handoff`/`.resume` delegate to this. kygit-invite (design
// D3) widens the SAME module to a second row, `kgi1_` — the Invite Key —
// sharing the one parser/HKDF/envelope/scan machinery by kind.
export {
  HANDOFF_ENVELOPE_KIND,
  HANDOFF_KEY_PREFIXES,
  HANDOFF_ENVELOPE_V2_KIND,
  INVITE_ENVELOPE_V2_KIND,
  assembleHandoffKey,
  assembleInviteKey,
  assertHandoffNoteHasNoSecret,
  assertInviteNoteHasNoSecret,
  deriveHandoffSecrets,
  deriveInviteSecrets,
  isKygitHandoffNote,
  isKygitInviteNote,
  openHandoffEnvelope,
  openHandoffEnvelopeV2,
  openInviteEnvelope,
  parseRedeemKey,
  parseHandoffKey,
  parseInviteKey,
  scanHandoffNoteForSecrets,
  scanInviteNoteForSecrets,
  sealHandoffEnvelope,
  sealHandoffEnvelopeV2,
  sealInviteEnvelope,
  uuidToBytes,
} from "./vault-handoff.js";
// add-room-invite (design D3) — the Room Invite Key: `kri1_`, its own
// registry row, and its own (single-secret, envelope-free) HKDF derivation.
// Lives directly in `bearer-redeem-key.ts` rather than riding the vault-
// shaped `vault-handoff.js` re-export above, since a room invite is not a
// vault kind. `r.rooms.invite`/`.join` delegate to this module internally.
export {
  assembleRoomInviteKey,
  computeRoomInviteAuthHash,
  deriveRoomInviteAuthSecret,
  parseRoomInviteKey,
  randomRedeemId,
} from "./bearer-redeem-key.js";
export type { RoomInviteKeyParts } from "./bearer-redeem-key.js";
export type {
  RedeemKeyParts,
  RedeemKind,
  HandoffEnvelopePayload,
  HandoffEnvelopePayloadV2,
  HandoffKeyParts,
  HandoffKeyPrefixEntry,
  HandoffNoteSecretFinding,
  HandoffSecrets,
  InviteEnvelopePayloadV2,
  InviteKeyParts,
  KygitHandoffNote,
  KygitHandoffNoteCapture,
  KygitInviteNote,
} from "./vault-handoff.js";
// vault-multi-writer (rev 47, task 5.4/5.10) — the writer-admission grant
// chain: mint an admission seed from a handoff's own master_secret (never
// auth_secret/wrap_key), the grantor-signed grant, and the two-signature
// acceptance a redeemer builds. `Repos.handoff`/`.resume` delegate to
// these; exported here so an external programmatic consumer can build or
// verify the SAME objects without reaching into the node-only module path.
export {
  HANDOFF_WRITER_ACCEPT_DOMAIN,
  buildWriterAcceptance,
  buildWriterAdmissionGrant,
  deriveRedeemWriterAdmissionSeed,
  deriveInviteWriterAdmissionSeed,
  deriveWriterAdmissionSeed,
  verifyWriterAcceptance,
  verifyWriterAdmissionGrant,
} from "./vault-handoff.js";
export type {
  BuildWriterAcceptanceInput,
  BuildWriterAdmissionGrantInput,
  VaultWriterMintedRole,
  HandoffWriterAcceptStatement,
  WriterAcceptance,
  WriterAdmissionGrant,
} from "./vault-handoff.js";
// vault-multi-writer (rev 47, task 5.1/5.10) — the writer set as CHAIN
// STATE (protocol §4.15), the pure cryptographic half of `add_writer_key` /
// `rotate_epoch{writer_set_update}` admission (§4.16-§4.18). Deliberately
// isomorphic (no Node-only APIs) despite living under `node/` — a
// recovering client, the browser viewer, and `r402s-verify` all replay
// writer state from nothing but genesis + admitted chain objects using
// these SAME functions; `Vault`'s own writer-door/handoff-door
// admission and reconcile methods delegate to this module already.
// `WriterChainState` is this module's own name for what the task list
// calls `VaultWriterState` — exported under its established name rather
// than introduced as a redundant alias.
export {
  MAX_VAULT_WRITERS,
  ORG_ROLE_RANK,
  WRITER_ELIGIBLE_ROLE_RANK,
  applyAddWriterKey,
  applyWriterSetUpdate,
  buildAddWriterKeyActivationPayload,
  buildWriterDoorAddWriterKeyPayload,
  initialWriterState,
  meetsWriterEligibleRole,
  predictMintedRole,
  replayWriterState,
  resolveActiveWriter,
  validateAddWriterKeyPayload,
  validateWriterSetUpdate,
  writerKeyIdOf,
  writerSetSha256,
} from "./vault-writer-state.js";
export type {
  AddWriterKeyPayload,
  AdmittedWriterTransition,
  WriterChainState,
  WriterKeyEntry,
  WriterSetUpdatePayload,
  WriterStateRefusalCode,
  WriterStateVerdict,
} from "./vault-writer-state.js";
// kygit-handoff (design D1) — restore: `git clone` at the base then
// `git stash apply --index <oid>`. `Repos.resume`/`.join` delegate to
// this. kygit-invite (design D3/D5) adds the `.git/info/exclude` write both
// verbs share.
export { applyHandoffCheckpoint, cloneVaultRemote, ensureCheckpointObjects, excludeMessagingCacheFromGit, isMessagingCacheExcludedFromGit, readGitCommitMessage, resolveResumeTargetDir } from "./vault-restore.js";
export type { VaultHandoffRestoreOptions, VaultHandoffRestoreResult } from "./vault-restore.js";
// vault D2 (repo-first-onramp task 2.2) — lazy allocation on first push;
// the orchestration `Repos.openOrCreate` delegates to.
export { openOrCreateVault } from "./vault-open-or-create.js";
export type { OpenOrCreateVaultOptions, OpenOrCreateVaultResult } from "./vault-open-or-create.js";
// vault D6 — push-to-create (repo-first-onramp task 4.4/4.5), the
// orchestration `Repos.resolveOrCreateAddress` delegates to.
export { pushToCreateVault } from "./vault-push-to-create.js";
export type { PushToCreateVaultOptions, PushToCreateVaultResult } from "./vault-push-to-create.js";
// vault D6 — named-address resolution + id-pinning (repo-first-onramp
// task 4.5): local git-config pin read/write, and the resolve-or-create
// orchestrator `Repos.resolveOrCreateAddress` delegates to.
export { readPinnedVaultRepo, pinVaultRepo, resolveVaultAddress, pinRoomBinding, readPinnedRoomBinding } from "./vault-address.js";
export type { VaultPinnedRepo, VaultAddressResolution, ResolveVaultAddressOptions } from "./vault-address.js";
export { prewarmVaultConnection, predialVaultObjectStore, predialVaultObjectStoreForProject } from "./vault-prewarm.js";
// vault cross-profile repo-key scan — shared by
// every keystore-miss enrichment point; see the module doc for why this is
// a directory/filename read, never key material.
export { findLocalProfilesHoldingVaultRepo, crossProfileVaultHint } from "./vault-profile-scan.js";
// The deploy lane the interface above was always missing (change
// `vault-deploy-lane`): apply-v1 plan + commit driven through `Deploy`,
// and the entry point that engages it only for a `required` project.
export { applyWithVault, createApplyDeployLane } from "./vault-apply.js";
export type {
  ApplyDeployLane,
  ApplyDeployLaneOptions,
  ApplyWithVaultOptions,
  ApplyWithVaultResult,
  VaultApplyMode,
} from "./vault-apply.js";
export * from "../namespaces/vault.crypto.js";
export { signCiDelegation } from "./ci.js";
export type { SignCiDelegationOptions } from "./ci.js";
export { signOrgAdopt, adoptOrg } from "./org-adopt.js";
export type { SignOrgAdoptOptions, AdoptOrgOptions } from "./org-adopt.js";
export {
  importArchiveToCore,
  inspectArchive,
  NodeArchives,
  readEnvFile,
  verifyArchive,
} from "./archives-node.js";
export { NodeCredentialsProvider } from "./credentials.js";
export {
  ACTIVE_WALLET_CONTEXT_ENV,
  NodeWallets,
  WalletSelectionError,
  assertWalletExists,
  findWalletBinding,
  readActiveWalletContext,
  resolveWalletSelection,
  selectWallet,
} from "./wallets.js";
export { Diagnostics, classifyTransportFailure } from "./diagnostics.js";
export type { OriginClassification, OriginProbeResult, ProbeOriginOptions } from "./diagnostics.js";
export {
  BUZZ_DOCTOR_MAX_RESPONSE_BYTES,
  BUZZ_DOCTOR_MIN_NODE_MAJOR,
  BUZZ_DOCTOR_MIN_RUN402_VERSION,
  BUZZ_DOCTOR_REPAIR_MATRIX,
  BUZZ_DOCTOR_TIMEOUT_MS,
  NodeBuzz,
  buildBuzzDoctorReport,
  defaultPinnedRelayRead,
  isPublicAddress,
  normalizeNostrSubject,
  pinnedLookup,
} from "./buzz-doctor.js";
export type { BuzzDoctorOptions, BuzzDoctorRun402CliHooks } from "./buzz-doctor.js";
export {
  BUZZ_CLI_CAPABILITIES,
  BUZZ_DOCTOR_ACTION_SURFACES,
  BUZZ_DOCTOR_CHECK_ORDER,
  BUZZ_DOCTOR_CONTRACT,
  BUZZ_DOCTOR_CONTRACT_ID,
  BUZZ_DOCTOR_MAX_AGE_MS,
  BUZZ_DOCTOR_STATUSES,
  validateBuzzDoctorAction,
  validateBuzzDoctorReport,
} from "./buzz-doctor-contract.js";
export { initApiTarget, resolveScaffoldProject, runInit } from "./init.js";
export type { InitOptions, InitRail, InitSummary, InitTargetSummary, InitWalletSummary } from "./init.js";
export { runStatus } from "./status.js";
export type { LocalOnlyStatus, StatusResult, StatusTarget, WalletStatus } from "./status.js";
export {
  LIGHTNING_MINT_TIMEOUT_MS,
  describeLightning,
  ensureLightningWallet,
  readLightningBalance,
  revokeLightningWallet,
} from "./lightning-wallet.js";
export type { EnsureLightningResult, LightningBalance, LightningDescription, LightningOutcome } from "./lightning-wallet.js";
export { payX402Lightning, readX402LightningOffer } from "./lightning-x402-lnbtc.js";
export type {
  PayX402LightningOptions,
  X402LnbtcErrorFactory,
  X402LnbtcOffer,
  X402LnbtcRequirements,
  X402LnbtcWallet,
} from "./lightning-x402-lnbtc.js";
export { DOCTOR_CHECK_NAMES, assertDoctorCheckNames, buildDoctorReport, runDoctor } from "./doctor.js";
export type { DoctorCheck, DoctorCheckName, DoctorOptions, DoctorReport, DoctorReportCheck, DoctorSeverity } from "./doctor.js";
export {
  DEV_BRANCH_NAME,
  DEV_SESSION_FILE_ENV,
  DEV_SESSION_MODULE_ENV,
  createDevSessionSource,
  devLoginCommand,
  devSessionPath,
  devSessionsDir,
  devSignIn,
  devSignOut,
  ensureDevBranch,
  openDevSession,
  parseDevSignIn,
  writeDevSignIn,
} from "./dev-session.js";
export type {
  DevBranch,
  DevSessionAuth,
  DevSessionNow,
  DevSessionSource,
  DevSignIn,
  DevSignInOptions,
  DevSignInResult,
  DevSignOutEntry,
} from "./dev-session.js";
export { repoOwnVaultTarget, resolveVaultTarget } from "./vault-target.js";
export type { RepoOwnVaultTarget, VaultTarget } from "./vault-target.js";
export {
  NodeOrgs,
  ORG_ENV,
  ORG_ID_RE,
  PROJECT_ENV,
  ROOM_ENV,
  assertOrgIdShape,
  listOrgsAction,
  orgProvenance,
  orgRequiredActions,
  orgRequiredError,
} from "./org-context.js";
export type {
  CurrentOrgResult,
  OrgBindResult,
  OrgProvenance,
  OrgSource,
  OrgUnbindResult,
  ResolveOrgInput,
  ResolveOrgOptions,
  ResolvedOrg,
} from "./org-context.js";
export type {
  ActiveWalletContext,
  CreatedWalletProfile,
  CurrentWalletResult,
  ResolveWalletSelectionOptions,
  SelectWalletOptions,
  WalletBindResult,
  WalletDescriptor,
  WalletFlag,
  WalletRail,
  WalletSelection,
  WalletSelectionSource,
  WalletUnbindResult,
  WalletWarning,
} from "./wallets.js";
export type { AuthMode, CredentialSurface, NodeCredentialsOptions } from "./credentials.js";
export { NodeActions, resolveDeploymentTarget } from "./actions-node.js";
export type { NodeActionTargetKind, NodeActionsOptions } from "./actions-node.js";
export { setupPaidFetch, createLazyPaidFetch, X402BalanceError } from "./paid-fetch.js";
export type {
  EvmPaymentSigner,
  EvmPaymentSignerProvider,
  ConfiguredPaidFetch,
  LazyPaidFetch,
  PaidFetchOptions,
  PaymentPayerProvenance,
  PaymentPayerSource,
  PaymentPublicClient,
  X402BalanceErrorCode,
  X402PaymentNetwork,
} from "./paid-fetch.js";
export {
  listPaymentAttempts,
  readPaymentAttempt,
  PAYMENT_ATTEMPT_HEADER,
} from "./payment-attempts.js";
export type {
  PaymentAttemptJournalState,
  PaymentAttemptRecord,
} from "./payment-attempts.js";
export { Run402Action } from "../actions.js";
export * from "../app-up.js";
export type * from "../index.js";
// Re-export the isomorphic surface so Node consumers don't need two imports.
export {
  Run402,
  Run402Error,
  PaymentRequired,
  ProjectCredentialNotFound,
  ProjectNotFound,
  Unauthorized,
  NotAuthorizedError,
  StepUpRequiredError,
  ApiError,
  NetworkError,
  PaymentAttemptError,
  PaymentBuyerError,
  PaymentPolicyError,
  X402_COMMERCE_RESULT_SCHEMA_VERSION,
  X402_EVIDENCE_STATUSES,
  X402_GATEWAY_AVAILABILITY_ERROR_CODE,
  X402_MUTATION_STATES,
  X402_PAYMENT_POLICY_ERROR_CODES,
  X402_RECOVERY_ACTIONS,
  LocalError,
  SecretRequiresCliError,
  ValueTransferRequiresCliError,
  Run402DeployError,
  EMPTY_STATIC_MANIFEST_METADATA,
  FUNCTION_TOOL_METHODS,
  ROUTE_HTTP_METHODS,
  findDuplicateToolName,
  isValidMcpToolName,
  Ci,
  Deploy,
  CI_SESSION_CREDENTIALS,
  Orgs,
  ScopedOrg,
  Grants,
  PROJECT_CREDENTIAL_ERROR_CODES,
  PROJECT_OPERATION_AUTH_CLASSIFICATIONS,
  files,
  CI_AUDIENCE,
  CI_GITHUB_ACTIONS_ISSUER,
  CI_GITHUB_ACTIONS_PROVIDER,
  DEFAULT_CI_DELEGATION_CHAIN_ID,
  V1_CI_ALLOWED_ACTIONS,
  V1_CI_ALLOWED_EVENTS_DEFAULT,
  assertCiDeployableSpec,
  buildCiDelegationResourceUri,
  buildCiDelegationStatement,
  buildDeployResolveSummary,
  createCiSessionCredentials,
  githubActionsCredentials,
  isRun402Error,
  isPaymentRequired,
  isProjectCredentialError,
  isProjectCredentialExpired,
  isProjectCredentialInvalid,
  isProjectCredentialNotFound,
  isProjectCredentialProjectMismatch,
  isProjectNotFound,
  isUnauthorized,
  isNotAuthorized,
  isStepUpRequired,
  isWriteApprovalRequired,
  isApiError,
  isNetworkError,
  isPaymentAttemptError,
  isPaymentBuyerError,
  isPaymentPolicyError,
  isLocalError,
  isSecretRequiresCli,
  SECRET_RETURNING_METHODS,
  isDeployError,
  isRetryableRun402Error,
  isCiSessionCredentials,
  isGrantKeyCredentials,
  grantKeyFromEnv,
  GRANT_KEY_ENV,
  projectOperationAuthClassification,
  isDeployResolveRouteHit,
  isDeployResolveStaticHit,
  normalizeCiRouteScopes,
  normalizeCiDelegationValues,
  normalizeDeployResolveRequest,
  normalizeStaticManifestMetadata,
  summarizeDeployResult,
  validateCiNonce,
  validateCiRouteScope,
  validateCiSubjectMatch,
  withRetry,
  paymentOffers,
  siwxHeaders,
  prepareSIWx,
} from "../index.js";

// mpp-lightning-over-nwc: the agent's Lightning wallet client and the rail's buyer.
export { NwcWallet, NwcError, closeNwcConnections, parseNwcUri } from "./nwc.js";
export type { NwcConnection } from "./nwc.js";
export {
  createLightningFetch,
  readLightningChallenge,
  isLightningChargedRequest,
  LightningPaymentError,
  RUN402_MPP_LIGHTNING_PROFILE,
  LIGHTNING_MAX_DEBIT_SATS,
} from "./lightning-paid-fetch.js";
export type { LightningFetchOptions, LightningWalletLike } from "./lightning-paid-fetch.js";

export { scanFileContent, scanSourceTree, scanSourceFiles, resolveScanRoot, readDeclaredCapabilities, SCAN_SEVERITY, _testOnly_hallucinatedNames, _testOnly_authProperties } from "./source-scan.js";
export { resolveApplicationScope, loadApplicationScanInput } from "./app-scope.js";
export { scanDeploymentSources } from "./source-scan.js";
export { describeLocalPreflight } from "./preflight.js";
export { serializeDeployManifest } from "./manifest-export.js";

export { prepareWorkflowOutput } from "./workflow-output.js";

export { readRemoteStatus } from "./remote-status.js";
