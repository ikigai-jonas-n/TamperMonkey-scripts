# Self-verification: IKG Attendance

The goal is independent, repeatable, failure-detecting verification. A test or environment blocker is a result, not a reason to substitute a weaker check silently.

## Run the checks

Use Node 20+ from a checkout. The userscript needs no build or dependencies; the optional development browser driver is not bundled into the script.

```sh
node verify.mjs --doctor   # actually launches Chromium, tests a real document
node verify.mjs           # required full offline gate: syntax, all tests, actual-browser fixtures
node verify.mjs --unit    # explicit partial gate when investigating the Node layer
```

The full runner prints the source SHA-256, checks syntax, runs all root test files, rejects empty/skipped/todo/cancelled/failing tests, and runs the isolated browser fixture. Child processes have deadlines. Any failed or blocked required check returns nonzero. An offline pass is not the same as live HR provider verification. The unit-only mode explicitly states that it is partial.

### Browser provision and recovery

Use a free already-installed Playwright/Chromium first. The browser driver needs Playwright with `page.clock.setFixedTime` support (1.45+); version 1.62.1 is present in the development environment used for the initial runner. Keep dev tooling outside the Gist payload.

On a normal network-enabled development machine, one reproducible setup is:

```sh
# In a separate temporary tooling directory (not the repository)
npm install --no-save --package-lock=false playwright@1.62.1
npx playwright install chromium
# If needed on a supported Linux host: npx playwright install --with-deps chromium
# Then, back in the project directory:
PLAYWRIGHT_MODULE=/absolute/path/to/tooling/node_modules/playwright node verify.mjs --doctor
PLAYWRIGHT_MODULE=/absolute/path/to/tooling/node_modules/playwright node verify.mjs
```

With Playwright already available through Node's module resolution, omit `PLAYWRIGHT_MODULE`. If a compatible native browser is already installed, specify the actual executable with `CHROMIUM_EXECUTABLE=/absolute/path/to/chromium`. Verify an actual launch; the existence of a launcher, symlink or driver package does not establish browser availability. Use a fresh browser context, never a regular signed-in profile or shared personal storage.

When doctor fails, read the specific error, check the chosen path and driver, provision the missing executable/dependencies using available approved tooling, and retry doctor. If the environment cannot download or launch it, retain the failure and move the same test to a browser-capable environment; do not skip it or claim DOM-only tests cover layout. Do not add an install directory, private fixture, or lockfile to the Gist.

## Behavior / proof map

| Surface | Primary automated proof | Additional proof when changed |
|---|---|---|
| Work hours, shifts, meal, PTO credit, punctuality, totals, alarms, historical windows | `IKG-attendance.work-rules.test.mjs` and `IKG-attendance.ui-rules.test.mjs` | Fixed-time boundary cases; calendar/analytics/ledger agreement, real alarm behavior in isolated context |
| AWS/GAS source merge, corrections, missing punches, retry and WFH selection | `IKG-attendance.gas-punches.test.mjs` | Synthetic source responses, duplicate/reordered/missing callbacks, legacy cache and live read-only contract when endpoint changes |
| PTO rules, balances, request list and focus | `IKG-attendance.pto.test.mjs` | Real UI for empty/synced/pending, stale and request focus; provider schema if changed |
| Overtime and events/holidays | `IKG-attendance.overtime.test.mjs`, `IKG-attendance.special-days.test.mjs` | Fixtures from versioned schema, forward/backward compatibility; real display |
| Login/session guards | `IKG-attendance.login-guard.test.mjs` | Multiple tabs, expired tokens, callback/cooldown, user-disabled switches; authorized manual read-only sign-in when required |
| Quick applications | `IKG-attendance.application-links.test.mjs`, `verify-browser.mjs` | Calendar/card, warning, day detail, both PTO states; 1440/390/320px, keyboard, actual new tab to intercepted exact URL; verify actual portal menu separately |

The browser harness executes the complete installed-script source (not a rewritten demo), with fake Tampermonkey boundary functions, fixed date/timezone, deliberately synthetic local storage, browser network interception and autopilot disabled. It verifies navigation destinations against an explicit allowlist; all network requests are fulfilled locally and never forwarded. This proves offline UI behavior, not actual Tampermonkey extension installation or provider login. Add real workflow scenarios when touching other features; a passing quick-applications browser scenario does not prove unrelated integrations.

## Checklist per change

1. Identify target repository/branch and current script version; inspect actual code/contract and underlying business rules. Read the corresponding test titles. Preserve existing behavior and release constraints. Record baseline test count and errors.
2. For defects/new behavior, create a precise red test against the original source; confirm intended failure. Fix the owning layer and rerun focused check. Include boundary and negative cases. Verify status/totals/DOM output rather than only source strings. For verification tooling itself, check failure propagation by a missing browser or deliberate failing test.
3. Run the full offline gate. Inspect changed UI in a real browser at desktop and narrow sizes with normal/long labels, empty, synced, stale and pending data as relevant; check keyboard navigation, focus rings, touch area, no clipping/overlap, zoom, theme and existing adjacent controls. Add automated assertions for recurring defects. Screenshots are optional evidence, not substitutes for interactive tests.
4. Where an external contract changes, use a normal authorized session read-only; inspect the actual destination/page/response, never submit an application, trigger a punch, change employee data or copy raw personal records. Never bypass auth or request credentials just to test. If login or network prevents the read, record exactly what is not verified and retain the last verified route. An authenticated integration requirement remains outstanding until confirmed.
5. Review the exact diff and check no unrelated features, real records, credentials, private context or release/version changes appear. Verify no runtime dependency or new grant sneaked in. Record source SHA, commands, observed results, failures, unchecked contracts and the next reproducible step. Preserve current branch and user-owned release.

## Quick applications: expected user journey

- Open Dashboard → Calendar → Quick Applications. Three clear actions: missed clock-in/out, shift change, Deel leave. On narrow screens the links are easy to reach above the summary; the calendar remains scrollable.
- Follow a missing-punch warning or day detail to the missed-punch request; a no-punches day offers correction or leave, a departure shortfall suggests partial leave only if appropriate. Pending and unsynced days do not suggest duplicate submissions.
- PTO shows Apply for leave on Deel in both empty and synced states. Every link opens a separate tab, leaves the current dashboard intact, does not submit or auto-fill anything, and has no opener access.
- HR Portal (Google Apps Script) landing menu has separate “Missed Clock In / Out Request” and “Shift Change Request” entries. Shift change starts on the first of the next month; use the menu instead of guessing deep links. On Deel use Time Off. Visit the live pages with an authorized account when verifying these destinations, without submitting anything.

## Reporting

Use PASS for observed success, FAIL for an assertion/behavior failure, BLOCKED for missing runtime/auth/permissions, and NOT RUN for unchecked scope. Never collapse these into one checkmark. The initial Node run for Quick Applications was 358/358; the HR Portal naming regression failed before the rename and the updated Node suite passes 359/359; two render tests independently reproduced the absent links on the old source. Initial Chromium doctor failed because the browser executable was unavailable; local browser and authenticated form paths were not yet proven at that point. Hosted browser proof is recorded below. No release is implied.

## PR review artifact

Every PR must contain the self-contained walkthrough specified in [PR-REVIEW.md](PR-REVIEW.md). Run `node verify-review.mjs PR-review-<topic>.html` and inspect the real artifact page layout, interaction states and source traceability. Static artifact validation and artifact-browser proof are separate from the actual application browser and authenticated service checks; report each tier honestly. Link the artifact in the PR description.

## Automatic release verification

The owner-approved main-only release workflow is documented in [RELEASE-USERSCRIPTS.md](RELEASE-USERSCRIPTS.md). The separate read-only PR workflow provisions real Chromium, requires `node verify.mjs`, and validates a changed HTML review artifact. The publishing job verifies prepared metadata and README hashes, the full offline gate, a fast-forward metadata commit, exact Gist file destinations and a byte-for-byte Gist read-back. No Gist credential is available to PR validation.

18 new synthetic release tests cover version/name parity, URL/owner checks, unchanged scripts, duplicate release/retries, stale remote, scoped Gist patch, multi-file batches, verification of all prepared hashes, README template formatting and local mirror compatibility. Total observed Node tests: 377/377. Hosted PR verification run 52262913487 (job 161620928903) passed all 377 tests, actually launched Chromium 151.0.7922.34 and passed 1440px PTO empty/synced, 390px PTO synced, and 320px PTO empty. Static review validation passed. Separately, the exact release metadata commit/push step was exercised in an isolated bare Git repository: normal fast-forward succeeded and a racing main update rejected the stale push. Real Gist publication and hosted main-write credentials still require owner setup and a real release; authenticated HR destinations remain unverified.
