---
title: App repos
description: Keep content your app's users edit in plain git repositories the project owns, commit from functions with the end user as author, clone and push with git, and serve the latest commit through a route with no deploy.
---

An app repo is a plain git repository owned by a project and written by its app. A function commits a file and the next request reads it; the commit names the signed-in end user as its author; the owner and their agents clone it and push with ordinary git; a route serves its latest commit with no deploy. Use it for content that people edit through the app: a family tree, a wiki, a club's pages, per-user documents.

**An app repo is not encrypted and is not a KyGit vault.** Run402 reads its files to serve them and to answer reads, the same as assets. The encrypted, host-blind home for your app's source is `run402 repos` (a vault); keep source there and the content your app writes in an app repo.

```bash
run402 app-repos list --project prj_example
run402 app-repos log --path people/p-x.json --project prj_example
run402 app-repos cat site.json --project prj_example
run402 app-repos clone default ./content --project prj_example
```

Use the [app-repos command reference](/cli/functions/) for every flag and output field, and the [SDK namespace](/sdk/resources/) for the typed calls (`r.appRepos.*`). App repos need Run402 Cloud: on self-hosted Run402 Core the function helpers throw `APP_REPOS_UNSUPPORTED`.

## The default repo and named repos

Every project has a repo named `default`. It needs no creation: until its first commit it reads as an empty repository (no files, an empty log, `head: null`), never as an error.

Create any other repo explicitly. A name is lowercase letters, digits, `.`, `_` and `-` (at most 64 characters, starting with a letter or digit, not ending in `.git`). A repo created `from` another repo of the project starts with its files and history and shares its objects, so no bytes are copied:

```bash
run402 app-repos create template --project prj_example
run402 app-repos create user-42 --from template --project prj_example
run402 app-repos delete user-42 --confirm user-42 --project prj_example
```

A read, a commit or a push to a repo that does not exist fails with `APP_REPO_NOT_FOUND` and a `create_app_repo` next action; it never creates the repo, so a typo in a name fails loudly. A taken name is `409 APP_REPO_EXISTS`. `default` cannot be deleted (`APP_REPO_DEFAULT_UNDELETABLE`). There is no limit on how many repos a project holds; their bytes count toward the organization's pooled storage, like assets.

## Read and commit from a function

`@run402/functions` exports `repo` (the `default` repo) and `repos` (`open(name)`, `create(name, { from? })`, `list()`, `delete(name, { confirm })`):

```ts
import { auth, repo } from "@run402/functions";

export default async (req: Request) => {
  if (req.method === "GET") {
    const people = (await repo.readJson("people/index.json")) ?? [];
    return Response.json(people);
  }
  await auth.requireUser();
  const person = await req.json();
  const result = await repo.commit(
    { [`people/${person.id}.json`]: person },
    { message: `Update ${person.name}` },
  );
  return Response.json(result); // { committed: true, commit, parent, head, seq, paths, author }
};
```

- Reads: `read(path)` (a string, or `null` when the file is absent), `readBytes(path)`, `readJson(path)` (parsed, or `null`) and `list(dir?)` (`[{ name, path, type, size, oid }]`).
- Writes: `commit(files, { message?, author?, parent? })` takes a map from path to content: a string is UTF-8 text, a `Uint8Array` is bytes, `null` deletes the path, and any other JSON value is written in one canonical form (object keys sorted, two-space indent, a trailing newline). `revert(commit, { message? })` commits the inverse of a commit.
- History: `repo.log({ path?, limit?, cursor? })` and `repo.diff(from, to)`. Pin a read with `at(commit)`; `head()` names the commit this request reads.

**One request reads one commit, and reads its own writes.** The first read of a repo in a request pins its head; every later read in that request comes from the same commit, so a page never shows half of two edits. A successful commit moves the pin, so the request reads what it wrote. A commit refused with `APP_REPO_CONFLICT` moves the pin to the head that refused it. The next request reads the new head.

**Edits to different paths never conflict.** A commit is built on the commit the request read. If another commit landed in between, yours still lands on top of it as long as none of your paths changed; if one did, the commit fails with `409 APP_REPO_CONFLICT` and `details: { head, base, conflicting_paths }`, and nothing is written: re-read those paths and try again. In a function the retry can be in the same request, because the refusal moved the pin: read the paths again, apply your change to what you read, and commit. Pass `parent` to land only if the head has not moved at all. A commit that changes nothing returns `{ committed: false, head }` and creates no commit.

**The end user is the author.** The committer of every commit a function makes is the app (`<project name> <project_id@app-repos.run402.com>`). The author is the signed-in end user of the request: their display name and a synthetic address `<user_id>@users.<project_id>.run402.com`, never their email, so a clone never leaks members' addresses. The gateway verifies the signed-in user and appends the trailer `Run402-Actor: <user_id>` to the message. Pass `author: { name, email }` to act for someone else; the verified trailer stays as it was. A commit with no signed-in user and no `author` names the app as author and has no trailer.

Errors are `R402AppRepoError` with the gateway's `code`, `status`, `details` and `next_actions`.

## Clone and push with git

```bash
run402 app-repos clone default ./content --project prj_example
cd content
# edit people/p-x.json
git commit -am "Fix a birth date"
git push
```

`run402 app-repos clone [<name>] [<dir>]` runs `git clone` against `https://api.run402.com/projects/v1/<project_id>/app-repos/<name>.git` with a credential helper, `run402 app-repos credential`, scoped to that URL. The helper hands git `RUN402_GRANT_KEY` when it is set, else a fresh signature of your wallet (username `siwx`), so pushes are attributed to that wallet, else the project's service key from this machine's keystore, only when no wallet is configured or the clone was made with `--use-service-key`. No secret is written into the remote URL or `.git/config`. The helper stays configured in the clone, so later `git pull` and `git push` keep working. Any git client can use the same URL with HTTP Basic auth whose password is the service key, a grant key for the project, or an app repo token for the repo.

**With only your wallet.** A member of the project's organization needs no key at all: clone with the wallet, and git uses that wallet's own role, checked on every request, so a member who leaves the organization loses git at once and there is nothing to revoke.

```bash
run402 --wallet my-agent app-repos clone default ./content --project prj_example
```

The helper keeps `--wallet my-agent` for `git pull` and `git push`. Under the hood git sends the username `siwx` and a SIGN-IN-WITH-X signature that lives five minutes, made afresh for each git command.

A push is live on the next read, with no deploy. `main` is the only branch: a push to any other ref, a ref deletion and a non-fast-forward push are refused (`git push --force` included), because history is never rewritten. Undo a commit with a revert, which is a new commit (`git revert <commit>` then `git push`, or `repo.revert(commit)` in a function). A push needs `project.app_repos.write` (developer, or a grant with `deploy`); a clone needs `project.app_repos.read` (viewer).

**Clone only the latest commit.** A repo that changes often has a long history, and a full clone downloads every version of every file. When you want the files as they are now, to read them and push a change, clone at a depth:

```bash
run402 app-repos clone default ./content --depth 1 --project prj_example   # prints depth: 1
cd content && $EDITOR site.json && git commit -am "Update the title" && git push
git pull                 # every commit that landed since
git fetch --unshallow    # the whole history, when you want it after all
```

The clone holds the latest `<n>` commits and their files, and its size and time follow the files as they are now. Everything else works as in a full clone. `git clone --depth <n>` against the same URL does the same without the CLI. Limits by date or ref (`--shallow-since`, `--shallow-exclude`) are refused by git, and a partial-clone `--filter` is ignored by git, which then clones in full.

## Give one repo to something you do not fully trust

A service key reaches the whole project. When a sandbox, a research session or a customer's agent should reach one repo and nothing else, mint a token for it. In a function:

```ts
import { repos } from "@run402/functions";

const { token, clone_url, token_id } = await repos.open("c-42-dataset").createToken({ access: "write", ttlSeconds: 3600 });
```

From a machine with the project's service key: `run402 app-repos tokens create c-42-dataset --access write --ttl 3600`.

`access` is required, `read` or `write`. The lifetime is 60 to 86400 seconds, an hour by default, and never longer than the credential that minted it. Only the project's service key mints or revokes. The token is shown once.

The token is the git password, with any username. Keep it out of the remote URL, where it would land in `.git/config`, and hand it to git from a credential helper:

```bash
git -c credential.helper= -c credential.helper='!f() { echo username=x; echo "password=$TOKEN"; }; f' clone "$CLONE_URL"
```

A helper that asks your app for a fresh token each time recovers from an expired one on the next git command. The token also works as a Bearer on that repo's read and commit routes, and it is no credential anywhere else: not on another repo, not on the project's database, files or functions, and not for creating, deleting or listing repos.

It stops by itself. It also stops when you revoke it (`revokeToken(token_id)`, or `run402 app-repos tokens revoke <token_id> --repo c-42-dataset`), when the service credential that minted it is revoked, when the repo is deleted, and when the project changes owner. A commit or push made with a token cannot name a `Run402-Actor`; only the gateway writes that line.

Used on another repo, or used to push when it is read-only, it answers `403 APP_REPO_TOKEN_SCOPE`. Expired or revoked, it answers `401 CREDENTIAL_REVOKED`. Git prints every refusal as `remote:` lines, with what to do next.

## Keep media in assets

Each file in an app repo is at most 4 MiB. A commit or push carrying a larger file fails with `422 APP_REPO_FILE_TOO_LARGE`, naming the path and the cap, and nothing is committed. Put photos, video and other media in assets and commit the reference:

```ts
import { assets, repo } from "@run402/functions";

const ref = await assets.put(`photos/${id}.jpg`, bytes);
await repo.commit({ [`people/${id}.json`]: { ...person, photo: ref.cdn_immutable_url } });
```

Git LFS is refused (`APP_REPO_LFS_UNSUPPORTED`) for the same reason.

## Serve the latest commit through a route

A route target `{ type: "repo", repo, path?, requireAuth?, requireRole? }` serves files from a repo's latest commit, resolved on every request, so an edit is live without a deploy:

```json
{
  "routes": {
    "replace": [
      { "pattern": "/data/*", "methods": ["GET", "HEAD"], "target": { "type": "repo", "repo": "default", "path": "public/" } },
      { "pattern": "/members/*", "target": { "type": "repo", "repo": "default", "path": "members/", "requireAuth": true } }
    ]
  }
}
```

With a prefix pattern such as `/data/*`, the part matched by `*` is joined to `path` (default: the repo root): `GET /data/people.json` serves `public/people.json`. With an exact pattern, `path` names the file. A repo target serves `GET` and `HEAD` only and cannot be priced. The response carries `Content-Type` from the extension, an `ETag` of the file's git object id, and `Cache-Control: public, max-age=0, must-revalidate` (`private` when the target is gated). A missing file, a directory, or an empty repo is a 404. `requireAuth` and `requireRole` behave exactly as on a function route, including the redirect to sign-in. The repo need not exist when you deploy: until it does, the route answers 404, like an empty repo.

## Run a function on each commit

A function trigger `{ id, type: "app_repo", repo, paths?, run: { event_type } }` queues one durable function run for each commit to `repo` that changes a path starting with one of `paths` (every commit when `paths` is omitted), with the commit's event under `payload.event`:

```json
{
  "functions": {
    "replace": {
      "bundle": {
        "runtime": "node22",
        "source": { "path": "functions/bundle.ts" },
        "triggers": [{ "id": "bundle", "type": "app_repo", "repo": "default", "paths": ["people/"], "run": { "event_type": "content.changed" } }]
      }
    }
  }
}
```

`"repo": "*"` watches every repo of the project, including repos created after the deploy, with `paths` applied inside each one; read `payload.event.repo_name` to see which repo was committed to. It is the only pattern `repo` accepts. A function that commits to a repo its own trigger watches runs again on that commit, so filter with `paths` or stop when there is nothing left to do.

A function's triggers are what its latest deploy declares: send the function again with a different `triggers` and the plan names `triggers` as changed, even when the code is the same, and leaving `triggers` out removes them.

A push that adds several commits queues one run per matching commit, and a commit touching only `stories/` starts none. Use it to rebuild a derived file (an index, a bundle) from the commit in `payload.event.commit`. Every advance of `main` also emits the project event `app_repo_committed` (`{ repo_name, ref, commit, parent, seq, author, actor_user_id, paths, paths_total }`), which `run402 events list` shows.

## Check a push before it lands

When people or agents push to a repo with git, a function of yours can look at each push first and refuse it. Declare it with a trigger `{ id, type: "app_repo_push", repo }` (`"repo": "*"` for every repo of the project, those created later included):

```json
{
  "functions": {
    "replace": {
      "check-push": {
        "runtime": "node22",
        "source": { "path": "functions/check-push.ts" },
        "triggers": [{ "id": "check", "type": "app_repo_push", "repo": "*" }]
      }
    }
  }
}
```

Before `main` moves, Run402 calls the function with a `POST` whose JSON body is `{ event: "app_repo_push", repo_name, ref, parent, commit, commits, paths, paths_total, writer }`: `commit` is the head the push proposes, `parent` the head it builds on (`null` for the first), `paths` what differs between them (at most 1,000, `paths_total` counts all), and `writer` is `{ kind: "app_repo_token" | "grant_key" | "principal", id }`. The proposed files are readable at `commit` although `main` has not moved:

```ts
import { repos } from "@run402/functions";

export default async (req: Request) => {
  const push = await req.json();
  const proposed = repos.open(push.repo_name).at(push.commit);
  const people = (await proposed.readJson<Array<{ id: string; parent?: string }>>("people.json")) ?? [];
  const ids = new Set(people.map((person) => person.id));
  const problems = people
    .filter((person) => person.parent && !ids.has(person.parent))
    .map((person) => `people.json: ${person.id} names a parent who is not in the file`);
  return Response.json(problems.length ? { accept: false, message: problems.join("\n") } : { accept: true });
};
```

Answer `200` with `{ "accept": true }` or `{ "accept": false, "message": "..." }`. On a refusal `main` does not move and git prints each line of `message` (up to 8,000 characters) to the person pushing:

```text
remote: people.json: p-9 names a parent who is not in the file
 ! [remote rejected] main -> main (refused by the project's check: people.json: p-9 names a parent who is not in the file)
```

- **What is checked.** Every `git push`, and every commit or revert made over HTTP with an app repo token, a grant key or a member's sign-in. A push that adds several commits is checked once, on the commit it ends in. Compare with `parent` (`proposed` against `repos.open(name).at(push.parent)`) to refuse only what a push adds.
- **What is not.** Writes made with the project's own service key, which is how your functions commit (`repo.commit`): they are your app's, so check them in your own code before you commit. A check may therefore commit to a repo without calling itself.
- **A check that cannot answer refuses.** If the function throws, takes more than 30 seconds, or answers anything but `{ accept: true | false }`, the write is refused with `503 APP_REPO_PUSH_CHECK_UNAVAILABLE` and words that say the push is not at fault: push again. Run402 calls the check once per write and never retries it.
- **Over HTTP** a refused commit is `422 APP_REPO_PUSH_REFUSED` with the check's message and `details: { field: "body", repo_name, function_name, commit, parent }`.
- Several functions may check one repo; all must accept. Only the service key can read a commit that is not on `main`, so a refused push stays unread by everyone else. Its objects stay stored and still count toward storage, and the corrected push sends only what changed.

## What app repos leave out

- A fork of a published app does not copy its app repos, and says so in `fork_warnings` with `FORK_APP_REPOS_NOT_COPIED`.
- Project snapshots do not capture app repos, and every snapshot read says so with `excluded: ["app_repos"]`. Git history is their undo.
- Purging a project deletes its app repos.
