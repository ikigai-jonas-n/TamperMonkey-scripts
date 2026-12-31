# Automatic release on merge to main

## Owner approval and one-time setup

PRs stay at their current Tampermonkey `@version` and display `@name` until the owner merges. A push to `main` with userscript or release-related changes (including a PR merge) runs **Release userscripts**. PR validation runs separately with read-only repository permission and no Gist credential.

1. In the account that owns the current tracking Gist, create a fine-grained personal access token with **Gists: write** user permission (or a classic token with only `gist` scope if required). Never paste it into chat, a commit, or a workflow file.
2. In this repository's Settings → Secrets and variables → Actions, create the repository secret **GIST_TOKEN**. The normal Actions repository token is scoped to repository writes, not Gist writes.
3. Ensure Actions are enabled and its repository token may push the small release metadata commit to `main`. If branch rules forbid that write, the workflow will fail before publishing; do not bypass a rule or switch to a broader token without owner approval.
4. Review the PR and its offline verification, then merge. After the workflow succeeds, confirm the Actions summary, the generated README and the Tampermonkey update headers. If setup was missing on merge, configure the secret and run **Release userscripts → Run workflow → main** or rerun the failed run.

The secret is only provided to the prepare and publish steps; no PR job receives it. No new Gist or secret is created by the workflow.

## What happens automatically

1. The job checks out the latest `main`, not the PR's source branch. A single concurrency group prevents simultaneous releases. It reads current script files from their existing Gists, verifies the token owner and matching update/download URLs, and refuses downgrades or guessed destinations.
2. A changed script at the published version increments the last dotted segment (e.g. `7.154 → 7.155`, not decimal addition). A script already bumped by `git acp` or an interrupted release retains that version. An identical script is skipped. Synchronize the leading `[version]` in `@name` and regenerate README using the existing templates.
3. Run the entire offline gate, including a real Chromium fixture, before committing or publishing. If syntax, tests, Chromium setup/launch, or the expected browser behavior fails, stop. The browser test intercepts all external requests; it never submits an HR application. Live authenticated form inspection is a different, read-only verification.
4. Commit only changed userscript headers and README with the repository token, with a normal fast-forward push. Reject a stale main or an unexpected tracked edit. GitHub's repository token does not trigger a new push-triggered workflow for this bot commit.
5. Re-read the Gist and compare hashes. Patch only the prepared files, grouped per Gist. Re-read every changed file and compare its full SHA-256 against the committed source. A Gist API error, mismatch or changed upstream files fails the job. Gists retain unchanged files, install URLs and other assets.

## Recovery and concurrency

- A failed preparation changes nothing remotely. A failed verification prevents the version commit or Gist write.
- If the version commit succeeds but the Gist patch fails, rerun. The existing, higher version is published unchanged; no extra increment. If a patch actually succeeded before a timeout, the rerun observes identical bytes and skips it. A Gist ahead of main is a manual reconciliation condition, never a forced downgrade.
- Rapid merges can coalesce into one release covering the latest merged code (one version increment per changed script per published release). A canceled pending job does not lose code: the next job reconciles latest main against the actual Gist. If a new merge races the version commit, the push fails safely; rerun or let the queued job recover.
- The workflow is the sole writer of the registered userscript Gist files. Avoid direct manual edits to those files while a release is in progress. Gist API reads and patches are not a cross-service atomic transaction; if someone edits the Gist concurrently outside this workflow, stop and reconcile. Different Gists may publish at different times if a later patch fails; the retry only republishes remaining files.
- If an installed version needs rollback, revert the feature on main and release it at a **higher** version, rather than restoring a lower version.

## Local workflow compatibility

`git acp` / `acp.sh` still runs the existing local deploy command and prepares versions/README, but pushes only to the ordinary GitHub repository. The workflow recognizes a local pre-bump and publishes the registered userscripts without a second increment. It runs only on main; use a normal branch commit and PR for review changes. Reinstall the updated pre-commit hook if you previously installed a copy; on branches it no longer invokes deployment.

Do **not** keep using bare `git push` with the old multiple-push-URL mirror. GitHub workflow directories cannot be pushed as a Gist repository. Inspect `git remote get-url --push --all origin` and remove only obsolete Gist push URLs from your local remote config if present. Keep the ordinary repository push URL. The updated `acp.sh` selects the repository URL explicitly and never changes your local configuration. Both scripts currently use the same tracking Gist; scripted publishing preserves other files there. README is updated in the repository, not mirrored wholesale to Gist. The existing local deploy command still handles its separately configured private special-days publication; do not automate or expose that input. New scripts without an existing configured tracking Gist need the existing local setup before CI can release them.

## Verification commands and current limitations

- `node --test release-on-main.test.mjs`: synthetic Gist adapter, exact versions/headers, single/batched updates, retry/no-op, wrong owner/credentials, stale local/remote, API payload and raw URL, byte verification, and README parity.
- `node verify.mjs`: entire offline gate with real browser and Node. PR verification runs this without Gist credential.
- Hosted PR check 52262913487 passed all 377 Node tests, real Chromium 151 and the review artifact check. The exact Git metadata push step also succeeded in an isolated bare repo and rejected a stale push. The main-only release workflow has not performed a real release in this draft: the remaining proofs are main-write permissions, the actual Gist token and publication, and authenticated HR destinations.
