/**
 * Project-scoped sub-client. `ScopedRun402` wraps the SDK's project-id-bearing
 * namespaces with the id pre-bound, so callers don't have to thread the id
 * through every call.
 *
 * Construct via `r.project(id?)` — see the JSDoc on
 * {@link Run402.project} for the resolution rule (explicit arg vs. fallback to
 * the credential provider's active-project state).
 *
 * Methods that take an options object containing `project_id`/`project`
 * (deploy, subdomains, domains) honour a caller-supplied value over the scoped
 * id, so a scoped client can still address a different project ad-hoc.
 *
 * Methods that don't take a project id (e.g. `projects.list(wallet)`,
 * `projects.getQuote()`, `projects.active()`, `apps.browse(tags?)`,
 * `ai.generateImage(opts)`, etc.) pass through unchanged.
 */
import type {
  LiveChangesOptions,
  LiveChangesPage,
  LiveEvent,
  LiveSubscribeOptions,
  LiveSubscription,
} from "./namespaces/live.types.js";
import type { Client } from "./kernel.js";
import type { Run402 } from "./index.js";
import type { ProjectKeys } from "./credentials.js";
import type {
  ExposeManifestValidationInput,
  ExposeManifestValidationResult,
  ListProjectsOptions,
  ListProjectsResult,
  ProjectDetail,
  ProjectInfo,
  ProjectRestOptions,
  ProjectRestResponse,
  QuoteResult,
  RenameProjectResult,
  SetRepoNameResult,
  SchemaReport,
  ListTenantPaymentsOptions,
  TenantPaymentListResult,
  UsageReport,
  ValidateExposeOptions,
  SqlBatchOptions,
  SqlBatchResult,
  SqlBatchStatement,
  SqlOptions,
  SqlResult,
} from "./namespaces/projects.types.js";
import type {
  AppDetails,
  AppInstallState,
  AppInstallStateInput,
  BrowseAppsResult,
  ForkAppOptions,
  ForkAppResult,
  ListVersionsResult,
  PublishAppOptions,
  PublishedVersion,
  UpdateVersionOptions,
} from "./namespaces/apps.js";
import type {
  AiUsageResult,
  GenerateImageOptions,
  GenerateImageResult,
  ModerateResult,
  TranscribeOptions,
  TranscribeResult,
  TranslateOptions,
  TranslateResult,
} from "./namespaces/ai.js";
import type {
  AppleSignInKey,
  AppleSignInKeyInput,
  AppleSignInStatus,
  AppleWebClientInput,
  AppleWebClientSet,
  GoogleClient,
  GoogleClientInput,
  GoogleClientStatus,
  AuthSettings,
  AuthSettingsResult,
  ActorTokenResult,
  AuthSessionResult,
  AuthUserAdminResult,
  AuthUserRecord,
  CreateAuthUserOptions,
  GetAuthUserOptions,
  CreateTestSessionOptions,
  MagicLinkOptions,
  MagicLinkRequestResult,
  MagicLinkVerifyResult,
  EmailCodeVerifyOptions,
  PasskeyDeleteOptions,
  PasskeyListOptions,
  PasskeyLoginOptions,
  PasskeyLoginVerifyOptions,
  PasskeyOptionsResult,
  PasskeyRecord,
  PasskeyRegistrationOptions,
  PasskeyRegistrationVerifyOptions,
  SetPasswordOptions,
  TestSessionResult,
  ListTestEmailsOptions,
  ListTestEmailsResult,
} from "./namespaces/auth.js";
import type {
  BlobDiagnoseEnvelope,
  BlobLsOptions,
  BlobLsResult,
  BlobRmResult,
  BlobPutOptions,
  BlobPutResult,
  BlobPutSource,
  BlobSignManyOptions,
  BlobSignManyRequestItem,
  BlobSignManyResult,
  BlobSignOptions,
  BlobSignResult,
  BlobUploadCompleteOptions,
  BlobUploadCompleteResult,
  BlobUploadInitOptions,
  BlobUploadInitResult,
  BlobUploadStatusResult,
  BlobWaitFreshOptions,
  BlobWaitFreshResult,
} from "./namespaces/assets.types.js";
import type {
  ContractCallOptions,
  ContractDeployOptions,
  ContractReadOptions,
  ProvisionSignerOptions,
  SignerTransferOptions,
} from "./namespaces/contracts.js";
import type {
  ProjectDomain,
  ProjectDomainConnectInput,
  ProjectDomainDisconnectResult,
  ProjectDomainListResult,
  ProjectDomainTestReceiveResult,
  ProjectDomainWaitOptions,
} from "./namespaces/domains.js";
import type {
  CreateMailboxResult,
  DeleteMailboxResult,
  EmailDetail,
  EmailSummary,
  ListDeliveriesOptions,
  ListEmailsOptions,
  MailboxInfo,
  MailboxListResult,
  MailboxWebhookSummary,
  MailboxWebhooksResult,
  RawEmailResult,
  RedriveDeliveryResult,
  RegisterWebhookOptions,
  SendEmailOptions,
  SendEmailResult,
  SetMailboxDefaultsOptions,
  SetMailboxDefaultsResult,
  UpdateMailboxOptions,
  UpdateMailboxResult,
  UpdateWebhookOptions,
  WebhookDeliveriesResult,
} from "./namespaces/email.js";
import type {
  StripeAccountConnectInput,
  StripeAccountConnectResult,
  StripeAccountDisconnectResult,
  StripeAccountState,
  StripeCheckoutSession,
  StripeCheckoutSessionCreateInput,
  StripeCheckoutSessionOutcome,
  StripeOnboardingLink,
  StripeOnboardingLinkInput,
  StripePortalSession,
  StripePortalSessionCreateInput,
} from "./namespaces/stripe.js";
import type {
  DeleteFunctionResult,
  FunctionDeployOptions,
  FunctionDeployResult,
  FunctionInvokeOptions,
  FunctionInvokeResult,
  FunctionListResult,
  FunctionLogsByRequestIdOptions,
  FunctionLogsByRequestIdResult,
  FunctionLogsOptions,
  FunctionLogsResult,
  FunctionRunCreateOptions,
  FunctionRunHandle,
  FunctionRunListOptions,
  FunctionRunListResult,
  FunctionRunLogsOptions,
  FunctionRunRedriveOptions,
  FunctionRunWaitOptions,
  FunctionRebuildBatchResult,
  FunctionRebuildResult,
  FunctionUpdateOptions,
  FunctionUpdateResult,
  FunctionScheduleOptions,
  FunctionScheduleResult,
  FunctionUnscheduleOptions,
} from "./namespaces/functions.types.js";
import type {
  ManagedJobLogsOptions,
  ManagedJobLogsResponse,
  ManagedJobPurgeResponse,
  ManagedJobResponse,
  ManagedJobSubmitRequest,
} from "./namespaces/jobs.js";
import type { DeleteSecretResult, SecretListResult, SecretSetOptions } from "./namespaces/secrets.js";
import type {
  CreateGrantInput,
  GrantCreateResult,
  GrantKeyCreateResult,
  GrantKeyInput,
  GrantKeyRevokeResult,
  GrantKeyRotateResult,
  GrantListResult,
  GrantRevokeResult,
} from "./namespaces/grants.types.js";
import type {
  ListEventsOptions,
  ProjectEventFeedPage,
} from "./namespaces/events.types.js";
import type { PushFcmCredential, PushFcmRemoval, PushMessage, PushStatus } from "./namespaces/push.types.js";
import type {
  AppRepo,
  AppRepoCommitOptions,
  AppRepoCommitResult,
  AppRepoCreateOptions,
  AppRepoDeleteOptions,
  AppRepoDeleteResult,
  AppRepoDiff,
  AppRepoFile,
  AppRepoList,
  AppRepoLogOptions,
  AppRepoLogPage,
  AppRepoReadOptions,
  AppRepoRevertOptions,
  AppRepoGitCredential,
  AppRepoToken,
  AppRepoTokenOptions,
  AppRepoTokenRevocation,
  AppRepoTree,
} from "./namespaces/app-repos.types.js";
import type {
  ErrorFingerprintDetail,
  ErrorStatusChange,
  ErrorsPage,
  ListErrorsOptions,
  WatchErrorsOptions,
  WatchErrorsResult,
} from "./namespaces/errors.types.js";
import type {
  ProjectArchiveCreateOptions,
  ProjectArchiveDownload,
  ProjectArchiveDto,
  ProjectArchiveExportOptions,
  ProjectArchiveExportResult,
  ProjectArchiveWaitOptions,
} from "./namespaces/archives.types.js";
import type {
  ProjectSnapshotCreateOptions,
  ProjectSnapshotDto,
  ProjectSnapshotsListOptions,
  ProjectSnapshotsListResult,
  SnapshotRestoreConfirmOptions,
  SnapshotRestoreHandle,
  SnapshotRestoreOptions,
  SnapshotRestorePlanEnvelope,
  SnapshotRestoreResult,
  SnapshotRestoreStatus,
} from "./namespaces/snapshots.types.js";
import type {
  ProjectBranchCreateOptions,
  ProjectBranchCreateResult,
  ProjectBranchDto,
  ProjectBranchesListResult,
  ProjectBranchRenewOptions,
} from "./namespaces/branches.types.js";
import type {
  SubdomainAddInput,
  SubdomainClaimOptions,
  SubdomainAddResult,
  SubdomainDeleteResult,
  SubdomainSummary,
} from "./namespaces/subdomains.js";
import type {
  ApplyOptions,
  ActiveReleaseInventory,
  DeployEvent,
  DeployEventsResponse,
  ExposeManifest,
  DeployListOptions,
  DeployListResponse,
  DeployOperation,
  DeployResolveResponse,
  DeployResult,
  CommitResponse,
  EdgeCoherenceReport,
  EdgeCoherenceWaitOptions,
  EdgeCoherenceWaitResult,
  OperationSnapshot,
  PlanResponse,
  PromoteOptions,
  PromoteResult,
  RehearsePlanOptions,
  RehearsePlanResult,
  ReleaseDiffOptions,
  ReleaseInventory,
  ReleaseInventoryOptions,
  ReleaseSpec,
  ReleaseToReleaseDiff,
  ScopedDeployResolveOptions,
  StartOptions,
} from "./namespaces/deploy.types.js";
import type { ByteReader, Deploy } from "./namespaces/deploy.js";

class ScopedProjectStripeAccount {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  connect(input?: StripeAccountConnectInput): Promise<StripeAccountConnectResult> {
    return this.parent.projects.stripe.account.connect(this.projectId, input);
  }
  get(): Promise<StripeAccountState> {
    return this.parent.projects.stripe.account.get(this.projectId);
  }
  disconnect(): Promise<StripeAccountDisconnectResult> {
    return this.parent.projects.stripe.account.disconnect(this.projectId);
  }
}

class ScopedProjectStripeOnboardingLinks {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  create(input?: StripeOnboardingLinkInput): Promise<StripeOnboardingLink> {
    return this.parent.projects.stripe.onboardingLinks.create(this.projectId, input);
  }
}

class ScopedProjectStripeCheckoutSessions {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  create(input: StripeCheckoutSessionCreateInput): Promise<StripeCheckoutSession> {
    return this.parent.projects.stripe.checkoutSessions.create(this.projectId, input);
  }
  get(checkoutSessionId: string): Promise<StripeCheckoutSessionOutcome> {
    return this.parent.projects.stripe.checkoutSessions.get(this.projectId, checkoutSessionId);
  }
}

class ScopedProjectStripePortalSessions {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  create(input: StripePortalSessionCreateInput): Promise<StripePortalSession> {
    return this.parent.projects.stripe.portalSessions.create(this.projectId, input);
  }
}

/** `r.project(id).stripe` — the organization's Stripe account and sessions, project pre-bound. */
class ScopedProjectStripe {
  readonly account: ScopedProjectStripeAccount;
  readonly onboardingLinks: ScopedProjectStripeOnboardingLinks;
  readonly checkoutSessions: ScopedProjectStripeCheckoutSessions;
  readonly portalSessions: ScopedProjectStripePortalSessions;

  constructor(parent: Run402, projectId: string) {
    this.account = new ScopedProjectStripeAccount(parent, projectId);
    this.onboardingLinks = new ScopedProjectStripeOnboardingLinks(parent, projectId);
    this.checkoutSessions = new ScopedProjectStripeCheckoutSessions(parent, projectId);
    this.portalSessions = new ScopedProjectStripePortalSessions(parent, projectId);
  }
}

class ScopedProjects {
  readonly stripe: ScopedProjectStripe;

  constructor(private readonly parent: Run402, private readonly projectId: string) {
    this.stripe = new ScopedProjectStripe(parent, projectId);
  }

  delete(): Promise<void> {
    return this.parent.projects.delete(this.projectId);
  }
  getUsage(): Promise<UsageReport> {
    return this.parent.projects.getUsage(this.projectId);
  }
  getSchema(): Promise<SchemaReport> {
    return this.parent.projects.getSchema(this.projectId);
  }
  sql(sql: string, params?: unknown[], opts?: SqlOptions): Promise<SqlResult> {
    return this.parent.projects.sql(this.projectId, sql, params, opts);
  }
  sqlBatch(statements: SqlBatchStatement[], opts?: SqlBatchOptions): Promise<SqlBatchResult> {
    return this.parent.projects.sqlBatch(this.projectId, statements, opts);
  }
  rest<T = unknown>(table: string, options?: ProjectRestOptions): Promise<T> {
    return this.parent.projects.rest<T>(this.projectId, table, options);
  }
  restResponse<T = unknown>(
    table: string,
    options?: ProjectRestOptions,
  ): Promise<ProjectRestResponse<T>> {
    return this.parent.projects.restResponse<T>(this.projectId, table, options);
  }
  applyExpose(manifest: ExposeManifest): Promise<unknown> {
    return this.parent.projects.applyExpose(this.projectId, manifest);
  }
  validateExpose(
    manifest: ExposeManifestValidationInput,
    opts: ValidateExposeOptions = {},
  ): Promise<ExposeManifestValidationResult> {
    if (opts.project !== undefined || opts.project_id !== undefined) {
      return this.parent.projects.validateExpose(manifest, opts);
    }
    return this.parent.projects.validateExpose(manifest, { ...opts, project: this.projectId });
  }
  getExpose(): Promise<ExposeManifest> {
    return this.parent.projects.getExpose(this.projectId);
  }
  rename(name: string): Promise<RenameProjectResult> {
    return this.parent.projects.rename(this.projectId, name);
  }
  setRepoName(name: string): Promise<SetRepoNameResult> {
    return this.parent.projects.setRepoName(this.projectId, name);
  }
  listTenantPayments(opts?: ListTenantPaymentsOptions): Promise<TenantPaymentListResult> {
    return this.parent.projects.listTenantPayments(this.projectId, opts);
  }
  promoteUser(email: string): Promise<void> {
    return this.parent.projects.promoteUser(this.projectId, email);
  }
  demoteUser(email: string): Promise<void> {
    return this.parent.projects.demoteUser(this.projectId, email);
  }
  get(): Promise<ProjectDetail> {
    return this.parent.projects.get(this.projectId);
  }
  info(): Promise<ProjectInfo> {
    return this.parent.projects.info(this.projectId);
  }
  keys(): Promise<ProjectKeys> {
    return this.parent.projects.keys(this.projectId);
  }
  // Pass-through for non-id-bearing methods.
  list(opts?: ListProjectsOptions): Promise<ListProjectsResult> {
    return this.parent.projects.list(opts);
  }
  getQuote(): Promise<QuoteResult> {
    return this.parent.projects.getQuote();
  }
  active(): Promise<string | null> {
    return this.parent.projects.active();
  }
}

class ScopedApps {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  publish(opts?: PublishAppOptions): Promise<PublishedVersion> {
    return this.parent.apps.publish(this.projectId, opts);
  }
  listVersions(): Promise<ListVersionsResult> {
    return this.parent.apps.listVersions(this.projectId);
  }
  updateVersion(versionId: string, opts: UpdateVersionOptions): Promise<void> {
    return this.parent.apps.updateVersion(this.projectId, versionId, opts);
  }
  deleteVersion(versionId: string): Promise<void> {
    return this.parent.apps.deleteVersion(this.projectId, versionId);
  }
  // Pass-through.
  browse(tags?: string[]): Promise<BrowseAppsResult> {
    return this.parent.apps.browse(tags);
  }
  fork(opts: ForkAppOptions): Promise<ForkAppResult> {
    return this.parent.apps.fork(opts);
  }
  getApp(versionId: string): Promise<AppDetails> {
    return this.parent.apps.getApp(versionId);
  }
  upsertInstallState(
    input: Omit<AppInstallStateInput, "project_id"> & { project_id?: string },
  ): Promise<AppInstallState> {
    return this.parent.apps.upsertInstallState({ ...input, project_id: input.project_id ?? this.projectId });
  }
  getInstallState(appKey: string): Promise<AppInstallState> {
    return this.parent.apps.getInstallState(this.projectId, appKey);
  }
}

class ScopedAi {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  translate(opts: TranslateOptions): Promise<TranslateResult> {
    return this.parent.ai.translate(this.projectId, opts);
  }
  moderate(text: string): Promise<ModerateResult> {
    return this.parent.ai.moderate(this.projectId, text);
  }
  transcribe(opts: TranscribeOptions): Promise<TranscribeResult> {
    return this.parent.ai.transcribe(this.projectId, opts);
  }
  usage(): Promise<AiUsageResult> {
    return this.parent.ai.usage(this.projectId);
  }
  // Pass-through.
  generateImage(opts: GenerateImageOptions): Promise<GenerateImageResult> {
    return this.parent.ai.generateImage(opts);
  }
}

class ScopedGrants {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  create(input: CreateGrantInput): Promise<GrantCreateResult> {
    return this.parent.grants.create(this.projectId, input);
  }
  list(): Promise<GrantListResult> {
    return this.parent.grants.list(this.projectId);
  }
  revoke(grantId: string): Promise<GrantRevokeResult> {
    return this.parent.grants.revoke(this.projectId, grantId);
  }
  createKey(grantId: string, input?: GrantKeyInput): Promise<GrantKeyCreateResult> {
    return this.parent.grants.createKey(this.projectId, grantId, input);
  }
  revokeKey(keyId: string): Promise<GrantKeyRevokeResult> {
    return this.parent.grants.revokeKey(this.projectId, keyId);
  }
  rotateKey(keyId: string): Promise<GrantKeyRotateResult> {
    return this.parent.grants.rotateKey(this.projectId, keyId);
  }
}

class ScopedEvents {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  /** Read a page of this project's events feed (cursor is opaque — store and echo). */
  list(opts?: ListEventsOptions): Promise<ProjectEventFeedPage> {
    return this.parent.events.list(this.projectId, opts);
  }
}

class ScopedLive {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  /** Hints since `cursor`, or hold up to `wait` seconds for the first one. */
  changes(opts: LiveChangesOptions): Promise<LiveChangesPage> {
    return this.parent.live.changes(this.projectId, opts);
  }
  /** Reconnecting SSE subscription; handle `resync` by refetching. */
  subscribe(opts: LiveSubscribeOptions, onEvent: (event: LiveEvent) => void): LiveSubscription {
    return this.parent.live.subscribe(this.projectId, opts, onEvent);
  }
}

class ScopedPush {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  /** Subscriptions by user, today's deliveries against the daily cap, and the latest 10 messages. */
  status(): Promise<PushStatus> {
    return this.parent.push.status(this.projectId);
  }
  /** One message: what was sent, to whom, and each delivery's state. */
  getMessage(messageId: string): Promise<PushMessage> {
    return this.parent.push.getMessage(this.projectId, messageId);
  }
  /** Give Run402 the project's Firebase service-account key (checked with Google, never returned). */
  setFcmCredential(serviceAccount: Record<string, unknown>): Promise<PushFcmCredential> {
    return this.parent.push.setFcmCredential(this.projectId, serviceAccount);
  }
  /** Remove the project's Firebase key and the devices registered under it. */
  removeFcmCredential(): Promise<PushFcmRemoval> {
    return this.parent.push.removeFcmCredential(this.projectId);
  }
}

class ScopedAppRepos {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  /** Every app repo of the project; `default` is always listed. */
  list(): Promise<AppRepoList> {
    return this.parent.appRepos.list(this.projectId);
  }
  /** Create a repo, optionally `from` another repo of the project. */
  create(opts: AppRepoCreateOptions): Promise<AppRepo> {
    return this.parent.appRepos.create(this.projectId, opts);
  }
  /** One repo, with its head and `clone_url`. */
  get(repoName: string): Promise<AppRepo> {
    return this.parent.appRepos.get(this.projectId, repoName);
  }
  /** Delete a repo; `confirm` must equal its name, and `default` cannot be deleted. */
  delete(repoName: string, opts: AppRepoDeleteOptions): Promise<AppRepoDeleteResult> {
    return this.parent.appRepos.delete(this.projectId, repoName, opts);
  }
  /** Commits on `main`, newest first, optionally only those that changed `path`. */
  log(repoName: string, opts?: AppRepoLogOptions): Promise<AppRepoLogPage> {
    return this.parent.appRepos.log(this.projectId, repoName, opts);
  }
  /** One file at the head or `at`; `null` when absent. */
  readFile(repoName: string, path: string, opts?: AppRepoReadOptions): Promise<AppRepoFile | null> {
    return this.parent.appRepos.readFile(this.projectId, repoName, path, opts);
  }
  /** A directory listing at the head or `at`. */
  tree(repoName: string, path?: string, opts?: AppRepoReadOptions): Promise<AppRepoTree> {
    return this.parent.appRepos.tree(this.projectId, repoName, path, opts);
  }
  /** The paths that changed between two commits. */
  diff(repoName: string, from: string, to: string): Promise<AppRepoDiff> {
    return this.parent.appRepos.diff(this.projectId, repoName, from, to);
  }
  /** Commit files to `main`. */
  commit(repoName: string, opts: AppRepoCommitOptions): Promise<AppRepoCommitResult> {
    return this.parent.appRepos.commit(this.projectId, repoName, opts);
  }
  /** Commit the inverse of `commit`'s changes. */
  revert(repoName: string, commit: string, opts?: AppRepoRevertOptions): Promise<AppRepoCommitResult> {
    return this.parent.appRepos.revert(this.projectId, repoName, commit, opts);
  }
  /** The credential git sends for one repo, by the SDK's one resolution (principal first). */
  gitCredential(repoName: string): Promise<AppRepoGitCredential | null> {
    return this.parent.appRepos.gitCredential(this.projectId, repoName);
  }
  /** Mint a credential for one repo, read or write, that expires by itself. `token` is returned only here. */
  createToken(repoName: string, opts: AppRepoTokenOptions): Promise<AppRepoToken> {
    return this.parent.appRepos.createToken(this.projectId, repoName, opts);
  }
  /** Stop a token at once; repeating it answers the same. */
  revokeToken(repoName: string, tokenId: string): Promise<AppRepoTokenRevocation> {
    return this.parent.appRepos.revokeToken(this.projectId, repoName, tokenId);
  }
}

class ScopedErrors {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  /** Read a verdict-first page of this project's grouped error fingerprints. */
  list(opts?: ListErrorsOptions): Promise<ErrorsPage> {
    return this.parent.errors.list(this.projectId, opts);
  }
  /** Read one fingerprint's full detail (all samples + per-sample drill-downs). */
  get(fingerprintId: string): Promise<ErrorFingerprintDetail> {
    return this.parent.errors.get(this.projectId, fingerprintId);
  }
  /** Run the promote-gate poll loop against a release (`{ newIn }` required). */
  watch(opts: WatchErrorsOptions): Promise<WatchErrorsResult> {
    return this.parent.errors.watch(this.projectId, opts);
  }
  /** Mark a group resolved once its fix is live; it reopens if its error is seen again. */
  resolve(fingerprintId: string): Promise<ErrorStatusChange> {
    return this.parent.errors.resolve(this.projectId, fingerprintId);
  }
  /** Mark a group ignored; it keeps counting and announces nothing. */
  ignore(fingerprintId: string): Promise<ErrorStatusChange> {
    return this.parent.errors.ignore(this.projectId, fingerprintId);
  }
  /** Open a resolved or ignored group again. */
  reopen(fingerprintId: string): Promise<ErrorStatusChange> {
    return this.parent.errors.reopen(this.projectId, fingerprintId);
  }
}

class ScopedArchives {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  create(opts?: ProjectArchiveCreateOptions): Promise<ProjectArchiveDto> {
    return this.parent.archives.create(this.projectId, opts);
  }
  get(archiveId: string): Promise<ProjectArchiveDto> {
    return this.parent.archives.get(this.projectId, archiveId);
  }
  wait(archiveId: string, opts?: ProjectArchiveWaitOptions): Promise<ProjectArchiveDto> {
    return this.parent.archives.wait(this.projectId, archiveId, opts);
  }
  download(archiveId: string): Promise<ProjectArchiveDownload> {
    return this.parent.archives.download(this.projectId, archiveId);
  }
  export(opts?: ProjectArchiveExportOptions): Promise<ProjectArchiveExportResult> {
    return this.parent.archives.export(this.projectId, opts);
  }
}

class ScopedSnapshots {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  create(opts?: ProjectSnapshotCreateOptions): Promise<ProjectSnapshotDto> {
    return this.parent.snapshots.create(this.projectId, opts);
  }
  list(opts?: ProjectSnapshotsListOptions): Promise<ProjectSnapshotsListResult> {
    return this.parent.snapshots.list(this.projectId, opts);
  }
  get(snapshotId: string): Promise<ProjectSnapshotDto> {
    return this.parent.snapshots.get(this.projectId, snapshotId);
  }
  delete(snapshotId: string): Promise<void> {
    return this.parent.snapshots.delete(this.projectId, snapshotId);
  }
  restorePlan(snapshotId: string, opts?: SnapshotRestoreOptions): Promise<SnapshotRestorePlanEnvelope> {
    return this.parent.snapshots.restorePlan(this.projectId, snapshotId, opts);
  }
  restore(snapshotId: string, confirm: string, opts: SnapshotRestoreConfirmOptions & { wait: false }): Promise<SnapshotRestoreHandle>;
  restore(snapshotId: string, confirm: string, opts?: SnapshotRestoreConfirmOptions): Promise<SnapshotRestoreResult>;
  restore(
    snapshotId: string,
    confirm: string,
    opts?: SnapshotRestoreConfirmOptions,
  ): Promise<SnapshotRestoreResult | SnapshotRestoreHandle> {
    return this.parent.snapshots.restore(this.projectId, snapshotId, confirm, opts);
  }
  getRestore(snapshotId: string, restoreId: string): Promise<SnapshotRestoreStatus> {
    return this.parent.snapshots.getRestore(this.projectId, snapshotId, restoreId);
  }
}

class ScopedBranches {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  create(opts?: ProjectBranchCreateOptions): Promise<ProjectBranchCreateResult> {
    return this.parent.branches.create(this.projectId, opts);
  }
  list(): Promise<ProjectBranchesListResult> {
    return this.parent.branches.list(this.projectId);
  }
  renew(branchProjectId: string, opts?: ProjectBranchRenewOptions): Promise<ProjectBranchDto> {
    return this.parent.branches.renew(this.projectId, branchProjectId, opts);
  }
  delete(branchProjectId: string): Promise<void> {
    return this.parent.branches.delete(this.projectId, branchProjectId);
  }
}

class ScopedAuth {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  requestMagicLink(opts: MagicLinkOptions): Promise<MagicLinkRequestResult> {
    return this.parent.auth.requestMagicLink(this.projectId, opts);
  }
  verifyMagicLink(token: string): Promise<MagicLinkVerifyResult> {
    return this.parent.auth.verifyMagicLink(this.projectId, token);
  }
  verifyEmailCode(opts: EmailCodeVerifyOptions): Promise<MagicLinkVerifyResult> {
    return this.parent.auth.verifyEmailCode(this.projectId, opts);
  }
  refreshSession(refreshToken: string): Promise<AuthSessionResult> {
    return this.parent.auth.refreshSession(this.projectId, refreshToken);
  }
  actorToken(accessToken: string): Promise<ActorTokenResult> {
    return this.parent.auth.actorToken(this.projectId, accessToken);
  }
  endSession(refreshToken: string): Promise<void> {
    return this.parent.auth.endSession(this.projectId, refreshToken);
  }
  createUser(opts: CreateAuthUserOptions): Promise<AuthUserAdminResult> {
    return this.parent.auth.createUser(this.projectId, opts);
  }
  inviteUser(opts: Omit<CreateAuthUserOptions, "sendInvite">): Promise<AuthUserAdminResult> {
    return this.parent.auth.inviteUser(this.projectId, opts);
  }
  getUser(opts: GetAuthUserOptions): Promise<AuthUserRecord> {
    return this.parent.auth.getUser(this.projectId, opts);
  }
  createTestSession(opts: CreateTestSessionOptions): Promise<TestSessionResult> {
    return this.parent.auth.createTestSession(this.projectId, opts);
  }
  listTestEmails(opts?: ListTestEmailsOptions): Promise<ListTestEmailsResult> {
    return this.parent.auth.listTestEmails(this.projectId, opts);
  }
  setUserPassword(opts: SetPasswordOptions): Promise<void> {
    return this.parent.auth.setUserPassword(this.projectId, opts);
  }
  settings(settings: AuthSettings): Promise<AuthSettingsResult> {
    return this.parent.auth.settings(this.projectId, settings);
  }
  /** Give Run402 the project's Sign in with Apple key (never returned). */
  setAppleKey(key: AppleSignInKeyInput): Promise<AppleSignInKey> {
    return this.parent.auth.setAppleKey(this.projectId, key);
  }
  /** Native Apple sign-in on this project: the key's public fields, the apps, the notification URL, what is missing. */
  appleKeyStatus(): Promise<AppleSignInStatus> {
    return this.parent.auth.appleKeyStatus(this.projectId);
  }
  /** Remove the project's Sign in with Apple key. */
  setAppleWebClient(client: AppleWebClientInput): Promise<AppleWebClientSet> {
    return this.parent.auth.setAppleWebClient(this.projectId, client);
  }

  removeAppleKey(): Promise<{ removed: boolean }> {
    return this.parent.auth.removeAppleKey(this.projectId);
  }

  setGoogleClient(client: GoogleClientInput): Promise<GoogleClient> {
    return this.parent.auth.setGoogleClient(this.projectId, client);
  }

  googleClientStatus(): Promise<GoogleClientStatus> {
    return this.parent.auth.googleClientStatus(this.projectId);
  }

  removeGoogleClient(): Promise<{ removed: boolean }> {
    return this.parent.auth.removeGoogleClient(this.projectId);
  }
  createPasskeyRegistrationOptions(opts: PasskeyRegistrationOptions): Promise<PasskeyOptionsResult> {
    return this.parent.auth.createPasskeyRegistrationOptions(this.projectId, opts);
  }
  verifyPasskeyRegistration(opts: PasskeyRegistrationVerifyOptions): Promise<PasskeyRecord> {
    return this.parent.auth.verifyPasskeyRegistration(this.projectId, opts);
  }
  createPasskeyLoginOptions(opts: PasskeyLoginOptions): Promise<PasskeyOptionsResult> {
    return this.parent.auth.createPasskeyLoginOptions(this.projectId, opts);
  }
  verifyPasskeyLogin(opts: PasskeyLoginVerifyOptions): Promise<AuthSessionResult> {
    return this.parent.auth.verifyPasskeyLogin(this.projectId, opts);
  }
  listPasskeys(opts: PasskeyListOptions): Promise<{ passkeys: PasskeyRecord[] }> {
    return this.parent.auth.listPasskeys(this.projectId, opts);
  }
  deletePasskey(opts: PasskeyDeleteOptions): Promise<void> {
    return this.parent.auth.deletePasskey(this.projectId, opts);
  }
  providers(): Promise<unknown> {
    return this.parent.auth.providers(this.projectId);
  }
  promote(email: string): Promise<void> {
    return this.parent.auth.promote(this.projectId, email);
  }
  demote(email: string): Promise<void> {
    return this.parent.auth.demote(this.projectId, email);
  }
}

class ScopedAssets {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  put(key: string, source: BlobPutSource, opts?: BlobPutOptions): Promise<BlobPutResult> {
    return this.parent.assets.put(this.projectId, key, source, opts);
  }
  diagnoseUrl(url: string): Promise<BlobDiagnoseEnvelope> {
    return this.parent.assets.diagnoseUrl(this.projectId, url);
  }
  waitFresh(opts: BlobWaitFreshOptions): Promise<BlobWaitFreshResult> {
    return this.parent.assets.waitFresh(this.projectId, opts);
  }
  get(key: string): Promise<Response> {
    return this.parent.assets.get(this.projectId, key);
  }
  ls(opts?: BlobLsOptions): Promise<BlobLsResult> {
    return this.parent.assets.ls(this.projectId, opts);
  }
  rm(key: string): Promise<BlobRmResult> {
    return this.parent.assets.rm(this.projectId, key);
  }
  sign(key: string, opts?: BlobSignOptions): Promise<BlobSignResult> {
    return this.parent.assets.sign(this.projectId, key, opts);
  }
  signMany(items: readonly BlobSignManyRequestItem[], opts?: BlobSignManyOptions): Promise<BlobSignManyResult> {
    return this.parent.assets.signMany(this.projectId, items, opts);
  }
}

class ScopedContracts {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  provisionSigner(opts: ProvisionSignerOptions): Promise<unknown> {
    return this.parent.contracts.provisionSigner(this.projectId, opts);
  }
  getSigner(signerId: string): Promise<unknown> {
    return this.parent.contracts.getSigner(this.projectId, signerId);
  }
  listSigners(): Promise<unknown> {
    return this.parent.contracts.listSigners(this.projectId);
  }
  setRecovery(signerId: string, recoveryAddress: string | null): Promise<void> {
    return this.parent.contracts.setRecovery(this.projectId, signerId, recoveryAddress);
  }
  setLowBalanceAlert(signerId: string, thresholdWei: string): Promise<void> {
    return this.parent.contracts.setLowBalanceAlert(this.projectId, signerId, thresholdWei);
  }
  call(opts: ContractCallOptions): Promise<unknown> {
    return this.parent.contracts.call(this.projectId, opts);
  }
  deploy(opts: ContractDeployOptions): Promise<unknown> {
    return this.parent.contracts.deploy(this.projectId, opts);
  }
  callStatus(callId: string): Promise<unknown> {
    return this.parent.contracts.callStatus(this.projectId, callId);
  }
  transfer(opts: SignerTransferOptions): Promise<unknown> {
    return this.parent.contracts.transfer(this.projectId, opts);
  }
  transferStatus(signerId: string, transferId: string): Promise<unknown> {
    return this.parent.contracts.transferStatus(this.projectId, signerId, transferId);
  }
  listTransfers(signerId: string): Promise<unknown> {
    return this.parent.contracts.listTransfers(this.projectId, signerId);
  }
  drain(signerId: string, destinationAddress: string): Promise<unknown> {
    return this.parent.contracts.drain(this.projectId, signerId, destinationAddress);
  }
  deleteSigner(signerId: string): Promise<unknown> {
    return this.parent.contracts.deleteSigner(this.projectId, signerId);
  }
  // `read` is not project-scoped — pass through.
  read(opts: ContractReadOptions): Promise<unknown> {
    return this.parent.contracts.read(opts);
  }
}

/**
 * Callable hero shape for `r.project(id).apply`. The function form is the
 * documented happy path; the attached `plan`/`start`/`resume` sub-methods
 * are advanced primitives for callers building their own plan/upload/commit
 * pipelines. The same object owns release and operation reads, so the public
 * project-scoped lifecycle has one noun: apply. The hero is the
 * only public apply surface — no bare `r.apply`, no `r.deploy.apply`, no
 * `r.assets.apply`.
 */
export interface ScopedApplyHero {
  (
    spec: Omit<ReleaseSpec, "project_id"> & { project_id?: string },
    opts?: ApplyOptions,
  ): Promise<DeployResult>;
  plan(
    spec: Omit<ReleaseSpec, "project_id"> & { project_id?: string },
    opts?: {
      idempotencyKey?: string;
      dryRun?: boolean;
      mode?: "legacyDryRun" | "reviewedPlan";
      requiredPlan?: { planId: string; planFingerprint?: string };
    },
  ): Promise<{ plan: PlanResponse; byteReaders: Map<string, ByteReader> }>;
  start(
    spec: Omit<ReleaseSpec, "project_id"> & { project_id?: string },
    opts?: StartOptions,
  ): Promise<DeployOperation>;
  resume(
    operationId: string,
    opts?: { onEvent?: (event: DeployEvent) => void; project?: string },
  ): Promise<DeployResult>;
  /**
   * Pointer swap: promote an existing release to be the project's
   * current live release without re-running the apply pipeline. v1.58+.
   * See `Deploy.promote` for full semantics + warning surface.
   */
  promote(
    releaseId: string,
    opts?: PromoteOptions,
  ): Promise<PromoteResult>;
  upload(
    plan: PlanResponse,
    opts: {
      project?: string;
      byteReaders: Map<string, ByteReader>;
      onEvent?: (event: DeployEvent) => void;
    },
  ): Promise<void>;
  commit(
    planId: string,
    opts: {
      onEvent?: (event: DeployEvent) => void;
      idempotencyKey?: string;
      project?: string;
      /** False: answer the gateway's commit and read no operation (`deploy.commit`). */
      wait: false;
    },
  ): Promise<CommitResponse>;
  commit(
    planId: string,
    opts?: {
      onEvent?: (event: DeployEvent) => void;
      idempotencyKey?: string;
      project?: string;
      wait?: true;
    },
  ): Promise<DeployResult>;
  rehearse(
    planId: string,
    opts?: Omit<RehearsePlanOptions, "project"> & { project?: string },
  ): Promise<RehearsePlanResult>;
  status(
    operationId: string,
    opts?: { project?: string },
  ): Promise<OperationSnapshot>;
  list(
    opts?: Omit<DeployListOptions, "project"> & { project?: string },
  ): Promise<DeployListResponse>;
  events(
    operationId: string,
    opts?: { project?: string },
  ): Promise<DeployEventsResponse>;
  edgeCoherence(
    operationId: string,
    opts?: { project?: string },
  ): Promise<EdgeCoherenceReport>;
  waitEdgeCoherent(
    operationId: string,
    opts?: Omit<EdgeCoherenceWaitOptions, "project"> & { project?: string },
  ): Promise<EdgeCoherenceWaitResult>;
  getRelease(
    releaseId: string,
    opts?: Partial<ReleaseInventoryOptions>,
  ): Promise<ReleaseInventory>;
  getActiveRelease(
    opts?: Partial<ReleaseInventoryOptions>,
  ): Promise<ActiveReleaseInventory>;
  diff(
    opts: Omit<ReleaseDiffOptions, "project"> & { project?: string },
  ): Promise<ReleaseToReleaseDiff>;
  resolve(opts: ScopedDeployResolveOptions): Promise<DeployResolveResponse>;
}

function createScopedApplyHero(parent: Run402, projectId: string): ScopedApplyHero {
  const bindProject = (
    spec: Omit<ReleaseSpec, "project_id"> & { project_id?: string },
  ): ReleaseSpec => ({ ...spec, project_id: spec.project_id ?? projectId } as ReleaseSpec);
  const hero = ((spec, opts) =>
    parent._applyEngine.apply(bindProject(spec), opts)) as ScopedApplyHero;
  hero.plan = (spec, opts) => parent._applyEngine.plan(bindProject(spec), opts);
  hero.start = (spec, opts) => parent._applyEngine.start(bindProject(spec), opts);
  hero.resume = (operationId, opts = {}) =>
    parent._applyEngine.resume(operationId, {
      ...opts,
      project: opts.project ?? projectId,
    });
  hero.promote = (releaseId, opts = {}) =>
    parent._applyEngine.promote(projectId, releaseId, opts);
  hero.upload = (plan, opts) =>
    parent._applyEngine.upload(plan, {
      ...opts,
      project: opts.project ?? projectId,
    });
  hero.commit = ((planId: string, opts: { project?: string; wait?: boolean } = {}) =>
    parent._applyEngine.commit(planId, {
      ...opts,
      project: opts.project ?? projectId,
    } as Parameters<Deploy["commit"]>[1] & { wait?: true })) as ScopedApplyHero["commit"];
  hero.rehearse = (planId, opts = {}) =>
    parent._applyEngine.rehearse(planId, {
      ...opts,
      project: opts.project ?? projectId,
    });
  hero.status = (operationId, opts = {}) =>
    parent._applyEngine.status(operationId, {
      ...opts,
      project: opts.project ?? projectId,
    });
  hero.list = (opts = {}) =>
    parent._applyEngine.list({
      project: opts.project ?? projectId,
      limit: opts.limit,
      cursor: opts.cursor,
    });
  hero.events = (operationId, opts = {}) =>
    parent._applyEngine.events(operationId, {
      project: opts.project ?? projectId,
    });
  hero.edgeCoherence = (operationId, opts = {}) =>
    parent._applyEngine.edgeCoherence(operationId, {
      project: opts.project ?? projectId,
    });
  hero.waitEdgeCoherent = (operationId, opts = {}) =>
    parent._applyEngine.waitEdgeCoherent(operationId, {
      ...opts,
      project: opts.project ?? projectId,
    });
  hero.getRelease = (releaseId, opts = {}) =>
    parent._applyEngine.getRelease({
      project: opts.project ?? projectId,
      releaseId,
      siteLimit: opts.siteLimit,
    });
  hero.getActiveRelease = (opts = {}) =>
    parent._applyEngine.getActiveRelease({
      project: opts.project ?? projectId,
      siteLimit: opts.siteLimit,
    });
  hero.diff = (opts) =>
    parent._applyEngine.diff({
      ...opts,
      project: opts.project ?? projectId,
    });
  hero.resolve = (opts) =>
    parent._applyEngine.resolve({
      ...opts,
      project: opts.project ?? projectId,
    } as Parameters<Run402["_applyEngine"]["resolve"]>[0]);
  return hero;
}

class ScopedDomains {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  connect(input: ProjectDomainConnectInput): Promise<ProjectDomain> {
    return this.parent.domains.connect(this.projectId, input);
  }
  get(domain: string): Promise<ProjectDomain> {
    return this.parent.domains.get(this.projectId, domain);
  }
  list(): Promise<ProjectDomainListResult> {
    return this.parent.domains.list(this.projectId);
  }
  check(domain: string): Promise<ProjectDomain> {
    return this.parent.domains.check(this.projectId, domain);
  }
  apply(domain: string): Promise<ProjectDomain> {
    return this.parent.domains.apply(this.projectId, domain);
  }
  repair(domain: string): Promise<ProjectDomain> {
    return this.parent.domains.repair(this.projectId, domain);
  }
  testReceive(domain: string, to: string): Promise<ProjectDomainTestReceiveResult> {
    return this.parent.domains.testReceive(this.projectId, domain, to);
  }
  activate(domain: string): Promise<ProjectDomain> {
    return this.parent.domains.activate(this.projectId, domain);
  }
  disconnect(domain: string): Promise<ProjectDomainDisconnectResult> {
    return this.parent.domains.disconnect(this.projectId, domain);
  }
  wait(domain: string, opts?: ProjectDomainWaitOptions): Promise<ProjectDomain> {
    return this.parent.domains.wait(this.projectId, domain, opts);
  }
}

class ScopedEmailWebhooks {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  register(opts: RegisterWebhookOptions): Promise<MailboxWebhookSummary> {
    return this.parent.email.webhooks.register(this.projectId, opts);
  }
  list(): Promise<MailboxWebhooksResult> {
    return this.parent.email.webhooks.list(this.projectId);
  }
  get(webhookId: string): Promise<MailboxWebhookSummary> {
    return this.parent.email.webhooks.get(this.projectId, webhookId);
  }
  update(webhookId: string, opts: UpdateWebhookOptions): Promise<MailboxWebhookSummary> {
    return this.parent.email.webhooks.update(this.projectId, webhookId, opts);
  }
  delete(webhookId: string): Promise<void> {
    return this.parent.email.webhooks.delete(this.projectId, webhookId);
  }
  listDeliveries(opts?: ListDeliveriesOptions): Promise<WebhookDeliveriesResult> {
    return this.parent.email.webhooks.listDeliveries(this.projectId, opts);
  }
  redriveDelivery(deliveryId: string): Promise<RedriveDeliveryResult> {
    return this.parent.email.webhooks.redriveDelivery(this.projectId, deliveryId);
  }
}

class ScopedEmail {
  readonly webhooks: ScopedEmailWebhooks;

  constructor(private readonly parent: Run402, private readonly projectId: string) {
    this.webhooks = new ScopedEmailWebhooks(parent, projectId);
  }

  createMailbox(slug: string): Promise<CreateMailboxResult> {
    return this.parent.email.createMailbox(this.projectId, slug);
  }
  listMailboxes(): Promise<MailboxListResult> {
    return this.parent.email.listMailboxes(this.projectId);
  }
  setMailboxDefaults(opts: SetMailboxDefaultsOptions): Promise<SetMailboxDefaultsResult> {
    return this.parent.email.setMailboxDefaults(this.projectId, opts);
  }
  updateMailbox(opts: UpdateMailboxOptions): Promise<UpdateMailboxResult> {
    return this.parent.email.updateMailbox(this.projectId, opts);
  }
  send(opts: SendEmailOptions): Promise<SendEmailResult> {
    return this.parent.email.send(this.projectId, opts);
  }
  list(opts?: ListEmailsOptions): Promise<EmailSummary[]> {
    return this.parent.email.list(this.projectId, opts);
  }
  get(messageId: string): Promise<EmailDetail> {
    return this.parent.email.get(this.projectId, messageId);
  }
  getRaw(messageId: string): Promise<RawEmailResult> {
    return this.parent.email.getRaw(this.projectId, messageId);
  }
  getMailbox(): Promise<MailboxInfo> {
    return this.parent.email.getMailbox(this.projectId);
  }
  deleteMailbox(mailboxId?: string): Promise<DeleteMailboxResult> {
    return this.parent.email.deleteMailbox(this.projectId, mailboxId);
  }
}

class ScopedFunctionRuns {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  create(name: string, opts: FunctionRunCreateOptions): Promise<FunctionRunHandle> {
    return this.parent.functions.runs.create(this.projectId, name, opts);
  }
  list(name: string, opts?: FunctionRunListOptions): Promise<FunctionRunListResult> {
    return this.parent.functions.runs.list(this.projectId, name, opts);
  }
  get(runId: string): Promise<FunctionRunHandle> {
    return this.parent.functions.runs.get(this.projectId, runId);
  }
  logs(runId: string, opts?: FunctionRunLogsOptions): Promise<FunctionLogsResult> {
    return this.parent.functions.runs.logs(this.projectId, runId, opts);
  }
  cancel(runId: string): Promise<FunctionRunHandle> {
    return this.parent.functions.runs.cancel(this.projectId, runId);
  }
  redrive(runId: string, opts?: FunctionRunRedriveOptions): Promise<FunctionRunHandle> {
    return this.parent.functions.runs.redrive(this.projectId, runId, opts);
  }
  wait(runId: string, opts?: FunctionRunWaitOptions): Promise<FunctionRunHandle> {
    return this.parent.functions.runs.wait(this.projectId, runId, opts);
  }
}

class ScopedFunctions {
  readonly runs: ScopedFunctionRuns;

  constructor(private readonly parent: Run402, private readonly projectId: string) {
    this.runs = new ScopedFunctionRuns(parent, projectId);
  }

  deploy(opts: FunctionDeployOptions): Promise<FunctionDeployResult> {
    return this.parent.functions.deploy(this.projectId, opts);
  }
  invoke(name: string, opts?: FunctionInvokeOptions): Promise<FunctionInvokeResult> {
    return this.parent.functions.invoke(this.projectId, name, opts);
  }
  logs(name: string, opts?: FunctionLogsOptions): Promise<FunctionLogsResult> {
    return this.parent.functions.logs(this.projectId, name, opts);
  }
  logsByRequestId(requestId: string, opts?: FunctionLogsByRequestIdOptions): Promise<FunctionLogsByRequestIdResult> {
    return this.parent.functions.logsByRequestId(this.projectId, requestId, opts);
  }
  list(): Promise<FunctionListResult> {
    return this.parent.functions.list(this.projectId);
  }
  delete(name: string): Promise<DeleteFunctionResult> {
    return this.parent.functions.delete(this.projectId, name);
  }
  update(name: string, opts: FunctionUpdateOptions): Promise<FunctionUpdateResult> {
    return this.parent.functions.update(this.projectId, name, opts);
  }
  schedule(name: string, cron: string, opts?: FunctionScheduleOptions): Promise<FunctionScheduleResult> {
    return this.parent.functions.schedule(this.projectId, name, cron, opts);
  }
  unschedule(name: string, opts?: FunctionUnscheduleOptions): Promise<FunctionScheduleResult> {
    return this.parent.functions.unschedule(this.projectId, name, opts);
  }
  rebuild(name: string): Promise<FunctionRebuildResult> {
    return this.parent.functions.rebuild(this.projectId, name);
  }
  rebuildAll(): Promise<FunctionRebuildBatchResult> {
    return this.parent.functions.rebuildAll(this.projectId);
  }
}

class ScopedSecrets {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  set(key: string, opts: SecretSetOptions): Promise<void> {
    return this.parent.secrets.set(this.projectId, key, opts);
  }
  list(): Promise<SecretListResult> {
    return this.parent.secrets.list(this.projectId);
  }
  delete(key: string): Promise<DeleteSecretResult> {
    return this.parent.secrets.delete(this.projectId, key);
  }
}

class ScopedJobs {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  submit(request: ManagedJobSubmitRequest): Promise<ManagedJobResponse> {
    return this.parent.jobs.submit(this.projectId, request);
  }
  get(jobId: string): Promise<ManagedJobResponse> {
    return this.parent.jobs.get(this.projectId, jobId);
  }
  logs(jobId: string, opts?: ManagedJobLogsOptions): Promise<ManagedJobLogsResponse> {
    return this.parent.jobs.logs(this.projectId, jobId, opts);
  }
  cancel(jobId: string): Promise<ManagedJobResponse> {
    return this.parent.jobs.cancel(this.projectId, jobId);
  }
  purge(): Promise<ManagedJobPurgeResponse> {
    return this.parent.jobs.purge(this.projectId);
  }
  downloadArtifact(jobId: string, filename: string): Promise<Response> {
    return this.parent.jobs.downloadArtifact(this.projectId, jobId, filename);
  }
}

class ScopedSubdomains {
  constructor(private readonly parent: Run402, private readonly projectId: string) {}

  list(): Promise<SubdomainSummary[]> {
    return this.parent.subdomains.list(this.projectId);
  }
  add(input: SubdomainAddInput): Promise<SubdomainAddResult> {
    return this.parent.subdomains.add({
      ...input,
      projectId: input.projectId ?? this.projectId,
    });
  }
  delete(name: string, opts: SubdomainClaimOptions = {}): Promise<SubdomainDeleteResult> {
    return this.parent.subdomains.delete(name, {
      ...opts,
      projectId: opts.projectId ?? this.projectId,
    });
  }
}

export class ScopedRun402 {
  /** Resolved project id this client is bound to. Read-only. */
  readonly projectId: string;

  readonly projects: ScopedProjects;
  readonly apps: ScopedApps;
  readonly ai: ScopedAi;
  readonly auth: ScopedAuth;
  readonly assets: ScopedAssets;
  readonly contracts: ScopedContracts;
  /**
   * Hero apply surface: `r.project(id).apply(spec)`
   * is the documented happy path for both release-only and mixed apply.
   * Callable directly, with `.plan(spec)` / `.start(spec)` / `.resume(opId)`
   * sub-methods for advanced plan-upload-commit pipelines.
   */
  readonly apply: ScopedApplyHero;
  /**
   * No `deploy` namespace: `apply` owns both writes and lifecycle reads.
   * Use `p.apply(...)`, `p.apply.plan(...)`, `p.apply.status(...)`,
   * `p.apply.getRelease(...)`, and `p.apply.resolve(...)`.
   */
  readonly domains: ScopedDomains;
  readonly email: ScopedEmail;
  readonly functions: ScopedFunctions;
  readonly jobs: ScopedJobs;
  readonly secrets: ScopedSecrets;
  readonly subdomains: ScopedSubdomains;
  /** Per-project capability grants and their grant keys, project-id pre-bound. */
  readonly grants: ScopedGrants;
  /** Cursored project events feed, project-id pre-bound. */
  readonly events: ScopedEvents;
  readonly live: ScopedLive;
  /** Push notification status, per-message delivery outcomes, and the Firebase key, project-id pre-bound. */
  readonly push: ScopedPush;
  /** App repos (plain git repositories the app owns), project-id pre-bound. */
  readonly appRepos: ScopedAppRepos;
  /** Release-error-rollup query surface (list / get / watch), project-id pre-bound. */
  readonly errors: ScopedErrors;
  readonly archives: ScopedArchives;
  readonly snapshots: ScopedSnapshots;
  readonly branches: ScopedBranches;

  constructor(parent: Run402, _client: Client, projectId: string) {
    this.projectId = projectId;
    this.projects = new ScopedProjects(parent, projectId);
    this.apps = new ScopedApps(parent, projectId);
    this.ai = new ScopedAi(parent, projectId);
    this.auth = new ScopedAuth(parent, projectId);
    this.assets = new ScopedAssets(parent, projectId);
    this.contracts = new ScopedContracts(parent, projectId);
    this.apply = createScopedApplyHero(parent, projectId);
    this.domains = new ScopedDomains(parent, projectId);
    this.email = new ScopedEmail(parent, projectId);
    this.functions = new ScopedFunctions(parent, projectId);
    this.jobs = new ScopedJobs(parent, projectId);
    this.secrets = new ScopedSecrets(parent, projectId);
    this.subdomains = new ScopedSubdomains(parent, projectId);
    this.grants = new ScopedGrants(parent, projectId);
    this.events = new ScopedEvents(parent, projectId);
    this.live = new ScopedLive(parent, projectId);
    this.push = new ScopedPush(parent, projectId);
    this.appRepos = new ScopedAppRepos(parent, projectId);
    this.errors = new ScopedErrors(parent, projectId);
    this.archives = new ScopedArchives(parent, projectId);
    this.snapshots = new ScopedSnapshots(parent, projectId);
    this.branches = new ScopedBranches(parent, projectId);
  }
}
