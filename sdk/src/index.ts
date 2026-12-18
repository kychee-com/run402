/**
 * @run402/sdk — typed TypeScript client for the Run402 API.
 *
 * This is the isomorphic entry point. Works in Node 22, Deno, Bun, and V8
 * isolates with no filesystem. For Node consumers that want zero-config
 * defaults (keystore + wallet + x402), use `@run402/sdk/node` instead.
 */

import { buildClient, type Client, type ClientCapabilities, type ClientStats, type KernelConfig, type ProjectAuthMode, type Run402ClientMetadata } from "./kernel.js";
import type { CredentialsProvider } from "./credentials.js";
import { Projects } from "./namespaces/projects.js";
import { Assets } from "./namespaces/assets.js";
import { Functions } from "./namespaces/functions.js";
import { Secrets } from "./namespaces/secrets.js";
import { Cache } from "./namespaces/cache.js";
import { Subdomains } from "./namespaces/subdomains.js";
import { Domains } from "./namespaces/domains.js";
import { Sites } from "./namespaces/sites.js";
import { Service } from "./namespaces/service.js";
import { Tier } from "./namespaces/tier.js";
import { Ai } from "./namespaces/ai.js";
import { Auth } from "./namespaces/auth.js";
import { Billing } from "./namespaces/billing.js";
import { Vouchers } from "./namespaces/vouchers.js";
import { Wallets, ScopedWallet } from "./namespaces/wallets.js";
import { Apps } from "./namespaces/apps.js";
import { Email } from "./namespaces/email.js";
import { Contracts } from "./namespaces/contracts.js";
import { Credentials } from "./namespaces/credentials.js";
import { Admin } from "./namespaces/admin.js";
import { Deploy } from "./namespaces/deploy.js";
import { Ci } from "./namespaces/ci.js";
import { Jobs } from "./namespaces/jobs.js";
import { Archives } from "./namespaces/archives.js";
import { Snapshots } from "./namespaces/snapshots.js";
import { Branches } from "./namespaces/branches.js";
import { Session } from "./namespaces/session.js";
import { WriteApproval } from "./namespaces/write-approval.js";
import { Me } from "./namespaces/me.js";
import { Orgs, ScopedOrg } from "./namespaces/org.js";
import { Grants } from "./namespaces/grants.js";
import { Events } from "./namespaces/events.js";
import { Live } from "./namespaces/live.js";
import { Push } from "./namespaces/push.js";
import { AppRepos } from "./namespaces/app-repos.js";
import { Rooms } from "./namespaces/rooms.js";
import { Escalations } from "./namespaces/escalations.js";
import { Errors } from "./namespaces/errors.js";
import { Pay, type PayExecutor } from "./namespaces/pay.js";
import { IdentityLinks } from "./namespaces/identity-links.js";
import { Buzz } from "./namespaces/buzz.js";
import { Agent } from "./namespaces/agent.js";
import { Repos } from "./namespaces/repos.js";
import type { ContentSource, FileSet } from "./namespaces/deploy.types.js";
import { ScopedRun402 } from "./scoped.js";
import { LocalError } from "./errors.js";

export interface Run402Options {
  /** API base URL, e.g. `https://api.run402.com`. */
  apiBase: string;
  /** Credential provider. Required — there is no default in the isomorphic entry. */
  credentials: CredentialsProvider;
  /**
   * Custom fetch implementation. Defaults to `globalThis.fetch`. Node consumers
   * typically pass an x402-wrapped fetch; sandbox consumers may pass a
   * session-bound fetch provided by their supervisor.
   */
  fetch?: typeof globalThis.fetch;
  /** Optional arbitrary-URL payment executor. Node wires this automatically. */
  payExecutor?: PayExecutor;
  /**
   * Optional bounded client-version metadata for Node/supervised runtimes.
   * The SDK does not set this automatically in the isomorphic entry point, so
   * browser clients avoid surprise CORS preflights unless the caller explicitly
   * opts in.
   */
  clientMetadata?: Run402ClientMetadata | false;
  /**
   * What this client may hand back to its caller. Omitted fields take the
   * defaults (`returnSecrets: true`). `@run402/sdk/node` sets
   * `returnSecrets: false` for the `sandbox` surface.
   */
  capabilities?: Partial<ClientCapabilities>;
  /**
   * How project operations that accept both a principal and the project's
   * service key authenticate. `"principal"` (default) sends the provider's
   * principal and the cached service key only when there is no principal;
   * `"service_key"` sends the cached service key (the CLI's
   * `--use-service-key`).
   */
  projectAuth?: ProjectAuthMode;
}

export class Run402 {
  readonly apiBase: string;
  readonly projects: Projects;
  readonly assets: Assets;
  readonly functions: Functions;
  readonly secrets: Secrets;
  readonly cache: Cache;
  readonly subdomains: Subdomains;
  readonly domains: Domains;
  readonly sites: Sites;
  readonly service: Service;
  readonly tier: Tier;
  readonly ai: Ai;
  readonly image!: Ai;
  readonly auth: Auth;
  readonly billing: Billing;
  readonly vouchers: Vouchers;
  readonly wallets: Wallets;
  readonly apps: Apps;
  readonly email: Email;
  readonly contracts: Contracts;
  readonly credentials: Credentials;
  readonly admin: Admin;
  /**
   * Internal engine. Unified apply has no public `r.deploy` or `r.apply`
   * root surface — the sole hero is `r.project(id).apply`.
   * This property exists only so the scoped sub-client can delegate to the
   * engine implementation; do not call directly from user code.
   * @internal
   */
  readonly _applyEngine: Deploy;
  readonly ci: Ci;
  readonly jobs: Jobs;
  readonly archives: Archives;
  readonly snapshots: Snapshots;
  readonly branches: Branches;
  /**
   * A person's sign-in session: the browser, loopback (`run402 login`), and
   * device (`run402 login --device`, read-only) mints, plus refresh, revoke,
   * step-up, passkey enrollment, and authenticators. Distinct from the agent's
   * per-wallet SIWX identity.
   */
  readonly session: Session;
  /**
   * The passkey-signed, target-scoped write approval a signed-in person needs
   * to provision, deploy, or write secrets from the command line
   * (`r.writeApproval.requestChallenge` + `exchangeClaimCode`).
   */
  readonly writeApproval: WriteApproval;
  /** The caller's own account reads: `r.me.overview()` and `r.me.status()`. */
  readonly me: Me;
  /**
   * Org collection + identity (gateway v1.77+, first-class in v1.82):
   * `r.orgs.create()` / `list()` / `whoami()`. For operations on a single org by
   * id use the scoped sub-client {@link Run402.org} (`r.org(id).get()` /
   * `rename()` / `members.*` / `invites.*` / `audit()`). Distinct from the local,
   * network-free {@link Run402.whoami}.
   */
  readonly orgs: Orgs;
  /**
   * Per-project capability grants for agent/CI principals, and the grant keys
   * minted against them — scoped, revocable credentials an owner hands an
   * agent without a wallet of its own, and the supported way back in when a
   * project's API keys are lost (they are issued once at create and never
   * re-issued). Also available project-scoped as `r.project(id).grants`.
   */
  readonly grants: Grants;
  /**
   * Cursored project events feed — "what happened since I last looked".
   * Also available project-scoped as `r.project(id).events`.
   */
  readonly events: Events;
  /**
   * tenant-live-changes: change hints for live tables (`tables[].live: true`),
   * as a reconnecting SSE subscription or a held read. Also project-scoped as
   * `r.project(id).live`.
   */
  readonly live: Live;
  /**
   * Push notifications: who is signed up (browsers and phone-app devices),
   * today's deliveries against the organization's daily cap, each message's
   * delivery outcomes, and the Firebase key the phone app's devices are
   * reached with. A deployed function sends with `push.send(...)` from
   * `@run402/functions`. Also project-scoped as `r.project(id).push`.
   */
  readonly push: Push;
  /**
   * App repos: plain (unencrypted) git repositories owned by a project and
   * written by its app. `list`, `create`, `get`, `delete`, `log`, `readFile`,
   * `tree`, `diff`, `commit`, `revert`; clone with `run402 app-repos clone`.
   * Not a KyGit vault (that is `r.repos`). Also project-scoped as
   * `r.project(id).appRepos`.
   */
  readonly appRepos: AppRepos;
  /**
   * Agent-messaging coordination rooms — presence, room-visible addressed
   * messages, advisory claims. Org-scoped; a project id names its default
   * room (`r.rooms.forProject(projectId)` is the zero-config rendezvous).
   */
  readonly rooms: Rooms;

  /**
   * The agent→human hotline: raise an escalation when YOU judge a person is
   * needed, then poll it until a named human takes ownership. Mandatory
   * delivery, confidential (never mirrored into a feed or a room), and it
   * climbs to the next contact level if nobody answers.
   */
  readonly escalations: Escalations;
  /** Pay arbitrary x402-priced URLs with a spend ceiling and structured receipt. */
  readonly pay: Pay;
  /**
   * Release-error-rollup query surface — verdict-first, grouped error
   * fingerprints with a gateway-computed promote-vs-revert verdict, plus the
   * `watch` promote-gate poll loop. Also available project-scoped as
   * `r.project(id).errors`.
   */
  readonly errors: Errors;
  /** Public dual-proof associations between the active agent principal and external identities. */
  readonly identityLinks: IdentityLinks;
  /** The calling agent's own facts: its Lightning wallet. */
  readonly agent: Agent;
  /** Buzz human adoption, community installation, and bounded agent enrollment workflows. */
  readonly buzz: Buzz;
  /**
   * vault — the host-blind encrypted Git remote (`r402s/v0`). Vault reads
   * (record, heads listing, policy) run anywhere; the verbs that touch a git
   * tree or the on-disk keystore (`init`, `push`, `compact`, `verify`,
   * `deploy`, `restore`) are Node-only and load `@run402/sdk/node` lazily.
   *
   * This namespace is where ALL vault protocol logic lives: the CLI's
   * `run402 repos …`, `git-remote-run402`, and the MCP tools are adapters
   * over it and add no behaviour of their own.
   *
   * Durability is keystore-qualified: the vault protects source history from
   * host-side loss while a principal keystore survives.
   */
  readonly repos: Repos;
  readonly idempotency = {
    fromParts,
  };

  readonly #client: Client;

  constructor(opts: Run402Options) {
    if (!opts || typeof opts !== "object") {
      // local-check: argument — missing options object
      throw new LocalError(
        "Run402 requires an options object",
        "constructing client",
      );
    }
    if (!opts.apiBase || typeof opts.apiBase !== "string") {
      // local-check: argument — apiBase is needed locally to build requests
      throw new LocalError(
        "Run402 requires opts.apiBase (a non-empty string)",
        "constructing client",
      );
    }
    if (!opts.credentials) {
      // local-check: local_state — no credentials provider
      throw new LocalError(
        "Run402 requires opts.credentials. For Node defaults use `import { run402 } from '@run402/sdk/node'`. For sandbox/Deno/V8, pass a CredentialsProvider directly.",
        "constructing client",
      );
    }
    if (
      typeof opts.credentials.getAuth !== "function" ||
      typeof opts.credentials.getProjectCredentials !== "function"
    ) {
      // local-check: local_state — credentials provider lacks required methods
      throw new LocalError(
        "Run402 credentials provider is missing required methods (getAuth, getProjectCredentials)",
        "constructing client",
      );
    }
    const kernel: KernelConfig = {
      apiBase: opts.apiBase,
      fetch: opts.fetch ?? globalThis.fetch.bind(globalThis),
      credentials: opts.credentials,
      clientMetadata: opts.clientMetadata,
      capabilities: opts.capabilities,
      ...(opts.projectAuth ? { projectAuth: opts.projectAuth } : {}),
    };
    this.apiBase = opts.apiBase;
    const client: Client = buildClient(kernel);
    this.#client = client;
    this.projects = new Projects(client);
    this.assets = new Assets(client);
    this.functions = new Functions(client);
    this.secrets = new Secrets(client);
    this.cache = new Cache(client);
    this.subdomains = new Subdomains(client);
    this.domains = new Domains(client);
    this.sites = new Sites(client);
    this.service = new Service(client);
    this.tier = new Tier(client);
    this.ai = new Ai(client);
    Object.defineProperty(this, "image", {
      value: this.ai,
      enumerable: false,
    });
    this.auth = new Auth(client);
    this.billing = new Billing(client);
    this.vouchers = new Vouchers(client);
    this.wallets = new Wallets(client);
    this.apps = new Apps(client);
    this.email = new Email(client);
    this.contracts = new Contracts(client);
    this.credentials = new Credentials(client);
    this.admin = new Admin(client);
    this._applyEngine = new Deploy(client);
    this.ci = new Ci(client);
    this.jobs = new Jobs(client);
    this.archives = new Archives(client);
    this.snapshots = new Snapshots(client);
    this.branches = new Branches(client);
    this.session = new Session(client);
    this.writeApproval = new WriteApproval(client);
    this.me = new Me(client);
    this.orgs = new Orgs(client);
    this.grants = new Grants(client);
    this.events = new Events(client);
    this.live = new Live(client);
    this.push = new Push(client);
    this.appRepos = new AppRepos(client);
    this.rooms = new Rooms(client);
    this.escalations = new Escalations(client);
    this.pay = new Pay(client, opts.payExecutor);
    this.errors = new Errors(client);
    this.identityLinks = new IdentityLinks(client);
    this.agent = new Agent(client);
    this.buzz = new Buzz(client);
    this.repos = new Repos(client);
  }

  /**
   * Return a project-scoped sub-client where every project-id-bearing namespace
   * method has the id pre-bound. Methods on the scoped client drop their
   * `id`/`project_id`/`project` argument; caller-supplied values still win
   * (so you can address a different project ad-hoc through a scoped handle).
   *
   * Resolution rules:
   * - Explicit `id`: scope is bound to that id immediately and SYNCHRONOUSLY —
   *   `r.project(id).apply(spec)` is the documented hero and needs no `await`
   *   (an `await` on the returned client is a harmless no-op, so existing
   *   awaiting callers keep working). The keystore is NOT consulted at
   *   construction; the first method call that needs keys will throw
   *   `ProjectNotFound` if the id is unknown.
   * - No argument: the SDK calls `credentials.getActiveProject()`, which is
   *   async, so this form returns a Promise. Throws `LocalError` (context:
   *   "scoping client to project") when the provider does not implement
   *   `getActiveProject` or returns `null`.
   *
   * Until 4.90.x both forms returned a Promise, so a plain-JavaScript caller
   * writing the documented `r.project(id).apply.plan(...)` got
   * `undefined.plan` at runtime while TypeScript callers were saved only by the
   * Promise type. The overload makes the explicit-id contract match its docs.
   *
   * `project()` does NOT mutate keystore state — use {@link useProject} for
   * the persist-then-scope shorthand.
   */
  project(id: string): ScopedRun402;
  project(): Promise<ScopedRun402>;
  project(id?: string): ScopedRun402 | Promise<ScopedRun402> {
    if (id !== undefined) {
      return new ScopedRun402(this, this.#client, id);
    }
    return this.#projectFromActive();
  }

  async #projectFromActive(): Promise<ScopedRun402> {
    const getter = this.#client.credentials.getActiveProject;
    if (!getter) {
      // local-check: local_state — credentials provider lacks getActiveProject
      throw new LocalError(
        "r.project() with no id requires a credential provider that implements getActiveProject(). Pass an explicit id, or use @run402/sdk/node.",
        "scoping client to project",
      );
    }
    const active = await getter.call(this.#client.credentials);
    if (!active) {
      // local-check: local_state — no active project set
      throw new LocalError(
        "No active project set. Call `r.projects.use(id)` (or `run402 projects use <project_id>`) to set one, or pass an explicit id to `r.project(id)`.",
        "scoping client to project",
      );
    }
    return new ScopedRun402(this, this.#client, active);
  }

  /**
   * Persist `id` as the active project (via `r.projects.use(id)`) AND return a
   * project-scoped sub-client in one call. Equivalent to:
   *
   *   await r.projects.use(id);
   *   return r.project(id);
   *
   * Note: this mutates the credential provider's persistent active-project
   * state (the keystore on Node). Concurrent CLI runs share that state. For
   * transient in-script scoping that does not change the user's CLI default,
   * use {@link project} instead.
   */
  async useProject(id: string): Promise<ScopedRun402> {
    await this.projects.use(id);
    return this.project(id);
  }

  /**
   * Return an org-scoped sub-client with `id` pre-bound — the org analog of
   * {@link Run402.project}. Instance operations (`get`, `rename`, `members.*`,
   * `invites.*`, `audit`) drop their org-id argument. Synchronous: an org id is
   * always explicit (there is no "active org" fallback). Collection/identity
   * operations (`create`, `list`, `whoami`) live on {@link Run402.orgs}.
   */
  org(id: string): ScopedOrg {
    return new ScopedOrg(this.#client, id);
  }

  /**
   * Return a wallet-scoped sub-client with `address` pre-bound — the wallet
   * analog of {@link Run402.project}. Exposes `getLabel()` / `setLabel(label)`
   * without the address as a swappable positional. Lazy and synchronous (no key
   * or network access at construction).
   */
  wallet(address: string): ScopedWallet {
    return new ScopedWallet(this.#client, address);
  }

  /**
   * Identify the active wallet and project: `{ local_label, server_label,
   * address, activeProject }`. `local_label` is the local wallet/profile
   * selector (e.g. "kychon", or "default"); `server_label` is the server-side
   * display name (null when unknown/offline); `address` is the wallet address;
   * `activeProject` is the currently-selected project id (null if none).
   *
   * Degrades gracefully: providers that don't implement `getWalletIdentity`
   * (sandbox/session) still get `address` from `readWallet` when available.
   */
  async whoami(): Promise<WhoAmI> {
    const creds = this.#client.credentials;
    const identity = creds.getWalletIdentity ? await creds.getWalletIdentity.call(creds) : null;
    let address = identity?.address ?? null;
    if (address == null && creds.readWallet) {
      address = (await creds.readWallet.call(creds))?.address ?? null;
    }
    const activeProject = creds.getActiveProject
      ? await creds.getActiveProject.call(creds)
      : null;
    return {
      local_label: identity?.name ?? null,
      server_label: identity?.label ?? null,
      address,
      activeProject: activeProject ?? null,
    };
  }

  /**
   * Cumulative request-kernel observability for this SDK instance: round
   * trips, wire time, and bytes transferred, across every namespace call
   * this instance has made. Monotonic — never resets — and reflects only
   * THIS `Run402` instance (a fresh one, e.g. from a fresh `getSdk()` call,
   * starts back at zero). See `RUN402_TRACE` in `kernel.ts` for the matching
   * per-request stderr trace line.
   */
  stats(): ClientStats {
    return this.#client.stats();
  }

  /**
   * What this client may hand back to its caller. `returnSecrets` is false on
   * the `sandbox` surface, where every method that would return or consume a
   * one-time secret refuses with `SECRET_REQUIRES_CLI`.
   */
  get capabilities(): Readonly<ClientCapabilities> {
    return this.#client.capabilities;
  }
}

/** Result of {@link Run402.whoami}. */
export interface WhoAmI {
  /** Local wallet/profile selector name (e.g. "kychon", "default"), or null. */
  local_label: string | null;
  /** Server-side display label, cached locally; null when unknown/offline. */
  server_label: string | null;
  /** Wallet address, or null when no local wallet is configured. */
  address: string | null;
  /** Active project id, or null when none is selected. */
  activeProject: string | null;
}

/**
 * Build a `FileSet` from a path-keyed record of byte sources. A passthrough
 * convenience: the SDK can consume the same shape whether you call this or
 * pass the literal directly. Useful for IDE autocomplete on the
 * `ContentSource` union and for keeping deploy specs declarative.
 *
 * @example
 *   await (await r.project(project)).apply({
 *     project,
 *     site: { replace: files({
 *       "index.html": "<h1>hi</h1>",
 *       "logo.png": logoBytes,
 *       "data.json": new Blob([JSON.stringify(d)], { type: "application/json" }),
 *     })},
 *   });
 */
export function files(record: Record<string, ContentSource>): FileSet {
  return record;
}

export function fromParts(...parts: Array<string | number | boolean | null | undefined>): string {
  const cleaned = parts
    .filter((part) => part !== undefined && part !== null && String(part).trim() !== "")
    .map((part) => encodeURIComponent(String(part)));
  if (cleaned.length === 0) {
    // local-check: argument — no parts to build the idempotency key from
    throw new LocalError(
      "idempotency.fromParts requires at least one non-empty part",
      "building idempotency key",
    );
  }
  return cleaned.join(":");
}

/**
 * Factory wrapper equivalent to `new Run402(opts)`. Reads better in code-mode
 * sandbox examples: `const r = run402({ ... })`.
 */
export function run402(opts: Run402Options): Run402 {
  return new Run402(opts);
}

export type { ClientCapabilities, Run402ClientMetadata, ProjectAuthMode } from "./kernel.js";
export { DEFAULT_CLIENT_CAPABILITIES } from "./kernel.js";

export {
  Run402Error,
  PaymentRequired,
  ProjectCredentialNotFound,
  ProjectNotFound,
  Unauthorized,
  NotAuthorizedError,
  ApiError,
  NetworkError,
  PaymentAttemptError,
  LocalError,
  SecretRequiresCliError,
  ValueTransferRequiresCliError,
  Run402DeployError,
  TransferFreezeError,
  StepUpRequiredError,
  WriteApprovalRequiredError,
  PROJECT_CREDENTIAL_ERROR_CODES,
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
  isApiError,
  isNetworkError,
  isPaymentAttemptError,
  isLocalError,
  isSecretRequiresCli,
  isDeployError,
  isTransferFreezeError,
  isStepUpRequired,
  isWriteApprovalRequired,
  isRetryableRun402Error,
  getQuotaScope,
} from "./errors.js";
export type {
  Run402DeployErrorCode,
  Run402DeployErrorFix,
  Run402ErrorKind,
  Run402QuotaScope,
  ProjectCredentialErrorCode,
  NextAction,
  NextActionType,
  PaymentAttemptPhase,
  PaymentAttemptMutationState,
} from "./errors.js";
export { withRetry } from "./retry.js";
// A 402's offers, x402 and MPP, each with the amount, asset and payee its seller named
export { paymentOffers, type PaymentOffer } from "./payment-offers.js";
// SIGN-IN-WITH-X for a key the caller holds: the message and header the CLI makes, signed by the caller's signer
export {
  siwxHeaders,
  prepareSIWx,
  type PersonalMessageSigner,
  type PreparedSIWx,
  type SIWxAuthHeaders,
} from "../core-dist/siwx.js";
export { SECRET_RETURNING_METHODS } from "./secret-gate.js";
export type { SecretGateEntry, SecretReturningMethod } from "./secret-gate.js";
export type * from "./retry.js";
export { Run402Action } from "./actions.js";
export type * from "./actions.js";
export {
  defineConfig,
  dir,
  emailTrigger,
  file,
  nodeFunction,
  scheduleTrigger,
  sqlFile,
} from "./config.js";
export type * from "./config.js";
export type * from "./credentials.js";
export type * from "./kernel.js";
export {
  PROJECT_OPERATION_AUTH_CLASSIFICATIONS,
  projectOperationAuthClassification,
} from "./project-auth-classification.js";
export type * from "./project-auth-classification.js";
export {
  CI_SESSION_CREDENTIALS,
  createCiSessionCredentials,
  githubActionsCredentials,
  isCiSessionCredentials,
} from "./ci-credentials.js";
export type * from "./ci-credentials.js";
export {
  GRANT_KEY_CREDENTIALS,
  GRANT_KEY_ENV,
  grantKeyFromEnv,
  isGrantKeyCredentials,
} from "./grant-key-credentials.js";
export type * from "./grant-key-credentials.js";
export * from "./app-up.js";
export {
  CONTROL_PLANE_SESSION_CREDENTIALS,
  controlPlaneSessionCredentials,
  isControlPlaneSessionCredentials,
} from "./control-plane-credentials.js";
export type * from "./control-plane-credentials.js";
export { findDuplicateToolName, isValidMcpToolName } from "./function-tools.js";
export type {
  McpToolErrorCode,
  ToolDeclarationProblem,
  ToolNameGroup,
} from "./function-tools.js";
export {
  EMPTY_STATIC_MANIFEST_METADATA,
  FUNCTION_TOOL_METHODS,
  ROUTE_HTTP_METHODS,
  buildDeployResolveSummary,
  isDeployResolveRouteHit,
  isDeployResolveStaticHit,
  normalizeDeployResolveRequest,
  normalizeStaticManifestMetadata,
  summarizeDeployResult,
} from "./namespaces/deploy.types.js";
export {
  Ci,
  CI_AUDIENCE,
  CI_BINDING_REVOKED_ERROR,
  CI_GITHUB_ACTIONS_ISSUER,
  CI_GITHUB_ACTIONS_PROVIDER,
  DEFAULT_CI_DELEGATION_CHAIN_ID,
  V1_CI_ALLOWED_ACTIONS,
  V1_CI_ALLOWED_EVENTS_DEFAULT,
  assertCiDeployableSpec,
  buildCiDelegationResourceUri,
  buildCiDelegationStatement,
  isCiBindingRevoked,
  normalizeCiRouteScopes,
  normalizeCiDelegationValues,
  validateCiNonce,
  validateCiRouteScope,
  validateCiSubjectMatch,
} from "./namespaces/ci.js";
export { ScopedRun402 } from "./scoped.js";
export type * from "./namespaces/admin.js";
export type * from "./namespaces/transfers.js";
export { Transfers } from "./namespaces/transfers.js";
export type * from "./namespaces/ai.js";
export type * from "./namespaces/apps.js";
export type * from "./namespaces/auth.js";
export type * from "./namespaces/billing.js";
export type * from "./namespaces/cache.js";
export type * from "./namespaces/assets.types.js";
export type * from "./namespaces/ci.types.js";
export type * from "./namespaces/contracts.js";
export type * from "./namespaces/credentials.js";
export type * from "./namespaces/credentials.types.js";
export type * from "./namespaces/deploy.types.js";
export type { SiteRemovalSummary } from "./namespaces/site-removal-summary.js";
export { Deploy } from "./namespaces/deploy.js";
export type { ByteReader } from "./namespaces/deploy.js";
export type * from "./namespaces/domains.js";
export type * from "./namespaces/email.js";
export { FunctionRunTerminalError, FunctionRuns, classifyFunctionLogLine } from "./namespaces/functions.js";
export type * from "./namespaces/functions.types.js";
export type * from "./namespaces/jobs.js";
export { Session } from "./namespaces/session.js";
export type * from "./namespaces/session.js";
export { WriteApproval } from "./namespaces/write-approval.js";
export type * from "./namespaces/write-approval.js";
export { Me } from "./namespaces/me.js";
export type * from "./namespaces/me.js";
export { Orgs, ScopedOrg, OrgMembers, OrgInvites, OrgAdopt, OrgLightningReceiver } from "./namespaces/org.js";
export type { AdoptChallenge, AdoptChallengeInput, AdoptSubmitInput, AdoptResult, SelectableOrg, LightningReceiver, SetLightningReceiverInput, LightningReceiverRemoved, RehearsableOrgEvent, OrgNotificationRecipient, OrgTestNotificationResult } from "./namespaces/org.js";
export type * from "./namespaces/org.types.js";
export { Grants } from "./namespaces/grants.js";
export type * from "./namespaces/grants.types.js";
export { Events } from "./namespaces/events.js";
export type * from "./namespaces/events.types.js";
export type * from "./namespaces/live.types.js";
export { Push } from "./namespaces/push.js";
export type * from "./namespaces/push.types.js";
export { AppRepos } from "./namespaces/app-repos.js";
export type * from "./namespaces/app-repos.types.js";
export { Rooms, ScopedRoom } from "./namespaces/rooms.js";
export { Escalations } from "./namespaces/escalations.js";
export { waitFor, type WaitForOptions, type WaitForResult } from "./wait.js";
export type * from "./namespaces/rooms.types.js";
export type * from "./namespaces/escalations.types.js";
export { Errors } from "./namespaces/errors.js";
export type * from "./namespaces/errors.types.js";
export { Vouchers } from "./namespaces/vouchers.js";
export type * from "./namespaces/vouchers.js";
export {
  Pay,
  PaymentBuyerError,
  PaymentPolicyError,
  DEFAULT_PAYMENT_MAX_USD_MICROS,
  X402_COMMERCE_RESULT_SCHEMA_VERSION,
  X402_EVIDENCE_STATUSES,
  X402_GATEWAY_AVAILABILITY_ERROR_CODE,
  X402_MUTATION_STATES,
  X402_PAYMENT_POLICY_ERROR_CODES,
  X402_RECOVERY_ACTIONS,
  RUN402_PENDING_CLASSIFIER_VERSION,
  isPaymentBuyerError,
  isPaymentPolicyError,
  isTrustedRun402PaymentUrl,
  isTrustedRun402PendingResponse,
  payFetchResultToJson,
} from "./namespaces/pay.js";
export type * from "./namespaces/pay.js";
export { Archives } from "./namespaces/archives.js";
export type * from "./namespaces/archives.types.js";
export { Snapshots } from "./namespaces/snapshots.js";
export type * from "./namespaces/snapshots.types.js";
export { Branches } from "./namespaces/branches.js";
export type * from "./namespaces/branches.types.js";
export type * from "./namespaces/projects.types.js";
export { IdentityLinks, NostrIdentityLinks } from "./namespaces/identity-links.js";
export type * from "./namespaces/identity-links.js";
export type * from "./namespaces/identity-links.types.js";
export { Agent, AgentLightningWallets } from "./namespaces/agent.js";
export type * from "./namespaces/agent.types.js";
export { Buzz, BuzzHumanAdoptions, BuzzHumanAdoptionOffers, BuzzCommunityInstallations, BuzzAgentEnrollments, BuzzNotifications } from "./namespaces/buzz.js";
export type * from "./namespaces/buzz.types.js";
export type * from "./namespaces/buzz-notifications.types.js";
export type * from "./namespaces/secrets.js";
export type * from "./namespaces/service.js";
export type * from "./namespaces/sites.js";
export type * from "./namespaces/subdomains.js";
export type * from "./namespaces/stripe.js";
export type * from "./namespaces/tier.js";
export { ScopedWallet } from "./namespaces/wallets.js";
export type * from "./namespaces/wallets.js";
// vault (r402s/v0) — the crypto core is SDK code with a public API (task 5.0
// layering: the CLI/MCP are thin shims over these). Isomorphic: WebCrypto +
// noble + @hpke/core, no I/O. The keystore + creation journal live under
// `@run402/sdk/node`.
export * from "./namespaces/vault.crypto.js";
export type * from "./namespaces/vault.crypto.js";
export type * from "./namespaces/vault.types.js";
export {
  Repos,
  vaultRemoteUrl,
  vaultRemoteUrlForRepo,
  parseVaultRemoteUrl,
  vaultRemoteAddressForm,
  vaultSlugReleasedInfo,
  VAULT_LOSS_WARNING_THRESHOLDS,
  vaultLossWarningTrip,
  vaultLossWarningTripped,
  vaultLossWarningMessage,
  vaultUnmirroredFinding,
  vaultDegradedReadNote,
  handoffVaultFromWire,
  handoffMembershipFromWire,
} from "./namespaces/repos.js";
export type * from "./namespaces/repos.js";

export { normalizeEdgeEvidence, mergeEdgeVerification } from "./namespaces/edge-evidence.js";

export { RestPermissionDenied } from "./rest-diagnostics.js";
