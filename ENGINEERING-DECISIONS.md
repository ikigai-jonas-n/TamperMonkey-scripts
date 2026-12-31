# Engineering decisions and regression lessons

This is a compact, public-safe decision log. Existing observed attendance-specific incidents and implementation constraints live in [CLAUDE.md](CLAUDE.md). General lessons below are regression classes to guard against, not claims that each has happened in this repository. Keep personal data, unreleased third-party context, credentials, internal names and unrelated URLs out of this record.

## Current decisions

| Decision | Why / rejected approach | Revisit when |
|---|---|---|
| Flat root-level playbooks plus AGENTS.md router | Userscript installation expects root files; GitHub-only CI files are isolated in .github/workflows. Agent guidance must be discoverable without requiring a plugin or a second directory tree. | The user changes Gist compatibility or the agent runtime gains a compatible discovery mechanism. |
| Separate Node proof, actual-browser proof, and authenticated service proof | Regex/source checks or mock DOM alone miss layout, focus, navigation and integration. Fixture browser cannot prove a live service contract. A missing runtime must fail the requested gate. | A new checked surface or reliable authenticated fixture requires another proof tier. |
| One UI link registry, no new attendance calculation | The existing DTO owns shortfall meaning. Direct links to the official portals solve the navigation problem without a new HR workflow or duplicate business rules. | An official form-specific URL is verified and stable; add a tested destination without changing domain logic. |
| Both attendance requests use the HR Portal landing menu (Google Apps Script) | The missed-punch and shift entries are visible in the user-provided menu; unverified deep links are worse than one real extra click. Shift changes are prospective, and leave goes to Deel Time Off. | Read-only authenticated visit verifies a durable per-form URL or the provider changes the menu. |
| Review branches keep version and name unchanged | The owner’s merge to main is the release authorization. Automated release tests first, bumps only changed registered userscripts, then publishes exact verified bytes. | A release gate fails or the owner changes the release policy. |
| Use targeted Gist publication, not a whole-repository push mirror | GitHub Actions requires directories, Gists do not support them. Keep existing update URLs and update only changed userscript files; no automatic new Gist, media, or special-days publication. | New Gist destinations need explicit local configuration; unrelated assets continue through their existing separate publishing paths. |
| Reconcile against the currently published version before changing metadata | A failed or interrupted release must not increment twice; a stale main must not downgrade a live script. Multiple merges pending together may be released as one version. | Need strict per-PR accounting rather than coalesced releases. |
| Narrow viewport stacks summary/card and PTO rather than removing features | Keep the application actions easy to reach and the existing seven-column calendar horizontally scrollable. Header/tabs remain available. | Real browser/mobile proof exposes clipping, focus, layout or scrolling regressions. |

## General lessons to encode as tests or checks

| Failure class | Prevention / evidence |
|---|---|
| Beautiful mock does not match actual app; fake business numbers mistaken for live results | Render actual source with clearly synthetic fixtures, use real service evidence read-only for contract checks. Never fabricate output or mix demo data with production cache. |
| Unclear form, too many questions, or extra action after clicking | Use direct official navigation, one familiar action label, clear pending/error feedback. Test success, empty and failure states; do not hide existing controls. |
| A whole stored snapshot overwrites unrelated/concurrent edits | Give each source its own fields, merge/recompute derived state, test two independent completions in both orders, including reload and stale callback. |
| Retry loses edits, duplicates effects, or reports old state after a new update | Use stable identities, idempotency, latest-intent guards, bounded retries and reconciliation. Assert final stored state, not only callbacks. |
| A cancelled or interrupted request counted as failure or success | Model outcome/status explicitly; test abort, duplicate callback, timeout, refusal, partial and actual error. |
| Missing configuration silently disables protected behavior | Validate configuration before action, fail closed for authorization, surface unsupported/missing capabilities. Verify negative paths without secrets or live writes. |
| Authentication loops or abuse blocks legitimate use | Scope breakers and cooldowns, cap retries, isolate user intent from background actions, require observed login state; test callback and multiple-tab paths. |
| Cost/latency scales with history, tabs, redundant polling, refusal or read-all loops | Measure actual request count and duration; cache stable results, fetch changed windows, cap and deduplicate. Benchmark true output-equivalent path. |
| Desktop/test environment hides actual device/browser compatibility | Check actual browser runtime and narrow view, preserve storage compatibility and handle missing feature APIs. A fake DOM cannot prove keyboard, layout, or native navigation. |
| Mocks drift from backend shape; failure incorrectly gives zero/empty results | Validate at adapter boundary using sanitized representative response shapes; retain last good snapshot explicitly marked stale; confirm live read-only contract when necessary. |
| Repeating patches never challenges the mistaken premise | Reproduce one failing behavior, trace root cause, review all callers, then fix the owner. Regression must fail pre-fix for the intended reason. |
| Logs/fixtures/docs accidentally expose sensitive material | Use synthetic fixtures, least privilege, exact account and branch checks, and public-diff review before publishing. |
| Verification tool quietly skips unavailable prerequisites | Launch a real browser in doctor, nonzero exit on missing tool or any skipped/failed test, report scope and blocked checks separately. Never use a weaker proxy to claim full proof. |

## Append meaningful history

For each new decision or actual incident, use: **Date / issue / evidence / choice / rejected approach and why / verification (commands + observed results) / remaining gap / revisit condition**. Prefer a test or tool enforcing the invariant; link the relevant test name. Keep prior findings visible and explicitly correct them if disproven. Avoid verbose logs, unrelated history or private data.

### 2026-12-28: quick-application navigation and verification gate

- Added links where users need them: Calendar, missing-attendance warnings, the day detail, and PTO before/after sync. Pending or unsynced days do not advertise duplicate applications. No automatic submission, extra access grants, storage changes, or attendance-rule changes.
- Established baseline of 351 tests. Two new user-visible render assertions were run against the unchanged userscript and failed for the missing actions; the initial new suite reported 358 passing with zero skipped or todo tests. A subsequent naming regression reproduced the old WFH portal label and passed after the HR Portal rename; 359 tests now pass.
- The executable doctor correctly identifies that the current workspace lacks a launchable Chromium. Browser scenarios are included, but have not yet completed in a real browser. The full offline gate must stay blocked until they pass. An authenticated Google sign-in is also necessary to verify form-specific routes; do not claim live service verification or invent them.

### Hosted browser gate and release recovery

- Local Chromium provisioning was blocked; the same real-browser tests were moved to a separate read-only Actions job instead of substituting a DOM mock. Run 52262913487 executed 377/377 Node tests and real Chromium 151 at all four desktop/mobile and PTO scenarios. The review artifact static check passed.
- Release tests cover retry without a second increment, stale Gist rejection, targeted batch publication, prepared source hashes, wrong credentials and README checks. The exact workflow Git commit step passed against an isolated bare Git remote; a racing main write rejected the stale push. The Gist API and main-write permissions await a user-approved real release.

### 2026-12-31: closed Deel tabs and a red full leave day

- Issue: any Deel tab opened from a link closed itself once the script read a token; a morning-leave day that met its window was red with "Short by 0m".
- Choice: the Deel page never calls `window.close()`; only the dashboard closes the tab it opened, through its `GM_openInTab` handle. Credit is clamped to Deel hours only on a window/hours mismatch. Rejected: the unconditional clamp, which broke the 9h grade scale whenever the meal break touched the leave.
- Evidence: tests "a Deel tab the user opened stays open…" and "morning leave followed by lunch is a full day…" failed before the change and pass after.
- Gap: real Tampermonkey tab handling is not covered. A background login tab now stays open if the dashboard reloads mid-login or the login finishes after the 60s timeout.
