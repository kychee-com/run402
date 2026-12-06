/**
 * `subdomains` namespace — `*.run402.com` subdomain claims pointing at
 * deployments or releases (defaulting to the project's live release).
 * `add` and `delete` accept an optional `projectId` for ownership
 * tracking; `list` requires one.
 */

import type { Client } from "../kernel.js";
import { LocalError } from "../errors.js";
import { requireProjectCredentials } from "../project-credentials.js";

export interface SubdomainClaimOptions {
  /** Optional project ID. If omitted, falls back to the active project (set with `r.projects.use(id)`). The SDK sends the project's service key as bearer auth. */
  projectId?: string;
}

export interface SubdomainAddInput extends SubdomainClaimOptions {
  name: string;
  /**
   * Target to bind: a legacy `dpl_…` deployment id, or a `rel_…` / `op_…`
   * id (the gateway resolves either). Omit both this and `releaseId` to
   * bind the project's live release.
   */
  deploymentId?: string;
  /** A `rel_…` release id to bind. Omit both this and `deploymentId` to bind the project's live release. */
  releaseId?: string;
}

export interface SubdomainAddResult {
  name: string;
  deployment_id: string;
  url: string;
  deployment_url: string;
  project_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SubdomainSummary {
  name: string;
  url: string;
  deployment_id: string;
  deployment_url: string;
  project_id: string;
  created_at: string;
  updated_at: string;
}

export interface SubdomainDeleteResult {
  name: string;
  deployment_id: string;
  project_id: string;
  deleted_at: string;
}

export class Subdomains {
  constructor(private readonly client: Client) {}

  async #resolveProjectId(
    opts: SubdomainClaimOptions,
    context: string,
  ): Promise<string> {
    if (opts.projectId) return opts.projectId;
    const getActive = this.client.credentials.getActiveProject;
    if (typeof getActive === "function") {
      const active = await getActive.call(this.client.credentials);
      if (active) return active;
    }
    // local-check: local_state — no projectId and no active project
    throw new LocalError(
      "Subdomains operation requires opts.projectId or an active project (set with `r.projects.use(id)` or pass it explicitly).",
      context,
    );
  }

  /**
   * Claim a subdomain and point it at a deployment or release. Omit both
   * `deploymentId` and `releaseId` to bind the project's live release —
   * the gateway resolves it, and answers 404 only when the project has no
   * live release with a site.
   */
  async add(input: SubdomainAddInput): Promise<SubdomainAddResult> {
    const name = input.name;
    const options: SubdomainClaimOptions = { projectId: input.projectId };

    const projectId = await this.#resolveProjectId(options, "adding subdomain");
    const project = await requireProjectCredentials(this.client, projectId, "adding subdomain");

    return this.client.request<SubdomainAddResult>("/subdomains/v1", {
      method: "POST",
      headers: { Authorization: `Bearer ${project.service_key}` },
      body: {
        name,
        ...(input.deploymentId ? { deployment_id: input.deploymentId } : {}),
        ...(input.releaseId ? { release_id: input.releaseId } : {}),
      },
      context: "adding subdomain",
    });
  }

  /** Release a subdomain. */
  async delete(
    name: string,
    opts: SubdomainClaimOptions = {},
  ): Promise<SubdomainDeleteResult> {
    const projectId = await this.#resolveProjectId(opts, "deleting subdomain");
    const project = await requireProjectCredentials(this.client, projectId, "deleting subdomain");

    return this.client.request<SubdomainDeleteResult>(
      `/subdomains/v1/${encodeURIComponent(name)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${project.service_key}` },
        context: "deleting subdomain",
      },
    );
  }

  /** List a project's subdomains. */
  async list(projectId: string): Promise<SubdomainSummary[]> {
    const project = await requireProjectCredentials(this.client, projectId, "listing subdomains");

    // Gateway responds `{ subdomains: [...] }`; unwrap so callers get the
    // array shape the type promises.
    const body = await this.client.request<{ subdomains: SubdomainSummary[] }>(
      "/subdomains/v1",
      {
        headers: { Authorization: `Bearer ${project.service_key}` },
        context: "listing subdomains",
      },
    );
    return body.subdomains ?? [];
  }
}
