# PR review artifact contract

Every pull request must include one self-contained review HTML at the repository root, named `PR-review-<short-topic>.html`. The PR description must link to it. Deliver the same artifact to the requester in a directly viewable/downloadable form, not only as source code. No code-reading or manual opening of the live services should be necessary to understand the changes.

Keep the artifact as a readable, mobile-friendly deck or interactive walkthrough with a table of contents, previous/next navigation, and an all-pages view. A plain explanatory report is acceptable when the change has no visual or interactive surface. Each review must stand alone and identify the exact implementation commit or source blob under review.

## Required sections

Use a `data-review-section` marker on each section. Multiple sections may share a marker. Include all the following:

- `summary`: user goal, current behavior, changed behavior, scope, and explicitly unchanged functionality.
- `backend`: actual technologies, data model/state ownership, APIs/contracts, boundaries, request paths, concurrency/error behavior, and what changed. An entirely frontend change still explains the existing backend relationship and says no backend code changed. Clearly distinguish observed code from external internals that were not available.
- `frontend-flow`: end-to-end sequence from user input through real state, domain logic, rendering and visible outcome; include decision branches and failure/empty/pending/stale conditions that the change affects.
- `visual`: **every UI/UX improvement** has before/after or equivalent visual evidence, plus actual user flows. Prefer browser captures and actual rendered components with synthetic inputs. Include desktop and narrow viewport behavior when applicable. For a non-UI change, show a data/sequence diagram and explicitly state why the interface is unchanged.
- `verification`: exact commands, observed pass/fail counts, red-before/green-after evidence, screenshot/runtime proof, and blocked checks. Distinguish actual app browser proof, artifact browser proof, and live provider proof. Never credit a mock as a live result.
- `risks`: reasons for the design, rejected alternatives, safety, compatibility and possible failure modes.
- `rollout`: release gates, remaining blockers, rollback and migration when applicable.

Use exact source identifiers for traceability without copying sensitive endpoint values or private context. Fill diagrams directly from production renderer outputs or use a clearly labeled illustrative shell. Never show personal attendance/leave records, credentials, account identities, private project names or unreleased private identifiers. Do not embed active service routes, external network dependencies, or credentials into the review artifact. Intercept demo actions and show a simulated destination with synthetic data. The artifact itself must never create records or submit requests.

## Review workflow

1. Inspect the actual old/new implementation and rerun relevant tests. Capture real browser before/after visuals when the runtime is available. If capture is blocked, still produce safe source-rendered previews and clearly label the gap. A draft may be delivered for review, but missing required verification remains a release blocker.
2. Generate the review HTML. Include `<meta name="review-source-commit" content="<40-hex commit>">` or `review-source-blob`, `review-data` (use `synthetic` or `none`), and `review-browser-proof` (use `passed`, `blocked`, or `not-applicable` with explanation). Use an offline CSP disabling network requests and form submission. All content must remain readable without script execution.
3. Run `node verify-review.mjs PR-review-<short-topic>.html` for static structure/syntax/privacy-boundary checks. Independently render the HTML, inspect every page and exercise navigation and all distinct interactions at desktop and narrow widths. Test the actual userscript separately with `node verify.mjs`; artifact validation is never a substitute.
4. Review the exact diff, check every changed UI state against its exhibit, check no private information is exposed, and update the artifact when the implementation changes. If screenshot, browser, or authenticated verification cannot run, document the blocker and the proof still needed.
5. Add the finished HTML to the PR and link it prominently in the PR description. Keep review files root-level and leave the owner in control of merging. Agents must never publish or merge; the separate main-only release workflow handles approved merges.

Example: `PR-review-attendance-quick-applications.html` is the quick applications review (actual source-derived components, synthetic scenario explorer and honest app/browser verification boundaries).
