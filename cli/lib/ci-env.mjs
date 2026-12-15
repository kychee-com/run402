/**
 * GitHub Actions OIDC, as the CLI sees it. A job with `permissions: id-token: write` carries the request URL and
 * token; `run402 deploy` trades the OIDC token for a short-lived run402 CI session, and `run402 errors` reads with
 * one when the job holds no other credential.
 */
export function hasGithubActionsOidcEnv(env = process.env) {
  return env.GITHUB_ACTIONS === "true" &&
    Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL) &&
    Boolean(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
}
