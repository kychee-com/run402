---
title: "Rehearsals, snapshots, and branches"
description: "Native SDK reference — lifecycle."
order: 50
---

## Rehearsals, snapshots, and branches

Rehearsal is automatic inside `apply()` and `r.up()`: when the plan's `rehearsal.available` is true (migrations, and the project has a live release), the plan is rehearsed on a contained branch and committed only on a passing report, bound to the report's `required_plan`. The result carries `rehearsal: { status: "passed", report, operation_id, branch_project_id }`, or `{ status: "skipped", reason: "no_live_release" | "no_migrations" | "migrations_unchanged" | "ci_session_unsupported" | "disabled" | "reviewed_plan" | "unsupported" }` (`migrations_unchanged`: every migration is already applied with an identical checksum — `plan.migrations.new` is empty — so nothing is rehearsed and a page-only redeploy ships in seconds; `ci_session_unsupported`: the plan was made by a CI session, which the gateway does not rehearse, so it commits directly). A failed rehearsal throws `Run402DeployError` with `code: "REHEARSAL_FAILED"` (the report is in `body.rehearsal`, its next actions in `body.next_actions`); nothing is committed. When the rehearsal failed on an error of its own (`body.rehearsal.error`, the envelope a commit of the same plan would answer), `body.cause_code` is that error's code and `err.details` its details, so typed findings such as a manifest's refused access rules read at `err.details.errors` as they do on a refused commit; `r.up()` carries them as `details.errors` and `details.cause_code`. A project whose table data is over the 128 MiB capture size limit cannot be rehearsed: the report's `error.code` is `CAPTURE_SIZE_LIMIT_EXCEEDED`, no branch is made, and the next actions are `commit_plan` (commit the plan without a rehearsal, by passing its `required_plan`; the commit takes no restore point either) and `shrink_database`. A project whose rehearsal capture would push its organization past its storage limit cannot be rehearsed either: the report's `error.code` is `QUOTA_EXCEEDED` (`details.project_id`), no branch is made, and the next actions are `commit_plan` (its `body` carries `required_plan` and `snapshot: "skip"`: commit with `{ requiredPlan, noSnapshot: true }`, because the commit's own pre-migration snapshot meets the same limit; the migrations run with no restore point), `delete_snapshot` and `renew_tier`. Pass `{ noRehearse: true }` to skip the rehearsal. Pass `{ noSnapshot: true }` to commit without the automatic pre-migration snapshot (the commit body's `snapshot: "skip"`; the result carries `snapshot_skipped_reason: "explicit_skip_requested"`); a rehearsal, when one runs, still captures the project. The rehearsal runs on the gateway as an operation, not inside one request: the SDK starts it with `Prefer: respond-async` and polls the operation until its report is there, so a slow snapshot never holds a request open; a rehearsal whose gateway task stopped before it finished throws `OPERATION_INTERRUPTED` (retryable, `operationId` set, the branch it left in `body.details.branch_project_id`). `onEvent` sees `rehearsal.started`, the recorded `rehearsal.phase` events, `rehearsal.finished`, and `rehearsal.skipped`.

The primitive is still there for experts: `r.project(id).apply.rehearse(planId, { teardown })` rehearses an already-persisted plan without committing and polls its operation for the report (a project with no live release rehearses on an EMPTY branch — never a refusal).

Manual restore points are exposed as `r.snapshots` and the scoped `r.project(id).snapshots`. `restorePlan()` is the no-mutation loss-statement step; `restore()` requires the confirm token from the plan and performs the atomic offline-materialize-then-flip restore. Auth users/passkeys are restored only with `{ includeAuth: true }`; sessions and tokens are never restored. Give a restore point a name with `create(projectId, { label: "before engine upgrade", metadata })`; labels live outside the project's database, so they survive restores. `{ release: "snapshot" }` on both `restorePlan` and `restore` also puts back the release that was live at capture (and re-deploys every function that differs to its capture-time code). The reads (`list`, `get`, `getRestore`) send your principal when the credential provider has one, else the locally cached service key. A deployed function can do all of this for its own project with the `@run402/functions` `snapshots` namespace and its service key.

Contained branch projects are exposed as `r.branches` and `r.project(id).branches`. Branch creation can capture a fresh snapshot or start from an existing snapshot, saves returned branch keys to the Node credential cache when available, defaults email to sandboxed, keeps cron off unless requested, and expires by TTL.

## Portable project archives

Portable archives are the SDK path for proving Cloud is the easiest place to start, not the only place the supported application can run. They are a vendor-lock-in trust artifact and are separate from allowance/spend-cap financial-risk controls. Archive v1 exports the supported Run402 Core runtime slice of a Cloud project, not an entire Cloud project.

Node happy path:

```ts
import { writeFile } from "node:fs/promises";
import {
  importArchiveToCore,
  inspectArchive,
  run402,
  verifyArchive,
} from "@run402/sdk/node";

const r = run402({ surface: "cli" });

const exported = await r.archives.export("prj_...", {
  scope: "portable-runtime-v1",
  auth: "stubs",
  consistency: "pause-writes",
  onProgress: (event) => console.log(JSON.stringify(event)),
});

await writeFile("./project.r402ar", exported.bytes);

const inspected = await inspectArchive("./project.r402ar");
const verified = await verifyArchive("./project.r402ar");

if (!verified.ok) {
  console.error(JSON.stringify(verified.diagnostics));
}

const imported = await importArchiveToCore({
  archivePath: "./project.r402ar",
  name: "imported-project",
  envFile: "./required.env",
  requireRunnable: true,
});

console.log({ inspected, imported });
```

The isomorphic SDK exposes `r.archives.create(projectId, opts)`, `get(projectId, archiveId)`, `wait(projectId, archiveId, opts)`, `download(projectId, archiveId)`, and `export(projectId, opts)`. The Node entry upgrades `r.archives` to add local `inspect(archivePath)`, `verify(archivePath)`, and `importToCore(opts)`, and also exports standalone `inspectArchive`, `verifyArchive`, `importArchiveToCore`, and `readEnvFile`.

Archive progress events and diagnostics use stable agent fields: `event`, `stage`, `resource_type`, `resource_id`, `project_id`, `status`, `completed_units`, `total_units`, `code`, `message`, `next_action`, `retryable`, and safe `context`. `verify` is offline and checks integrity and compatibility only; archives remain untrusted input. Core import verifies before mutation, creates a new Core project only, and accepts required secret values via `envFile` or `secretValues`. Secret values, auth credentials, logs, billing/allowance state, and managed Cloud operations are never exported in v1.
