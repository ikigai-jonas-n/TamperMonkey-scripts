# Agent instructions

Read this file at the start of every task. The repository is a root-level userscript project with GitHub-only CI workflows, not a generic web application.

## Load the right capability before acting

- Always read [CLAUDE.md](CLAUDE.md) for the architecture, existing rules and observed production failures. Current release policy below and RELEASE-USERSCRIPTS.md supersede the historical local-only release and flat-Gist-mirror clauses.
- Read [ENGINEERING-SKILLS.md](ENGINEERING-SKILLS.md) and execute the applicable workflows. Its capability map is the project's skill entry point for all coding agents.
- Consult [ENGINEERING-DECISIONS.md](ENGINEERING-DECISIONS.md) before reversing a design, changing storage/sync, or repeating a failed approach. Add evidence-backed lessons after meaningful work.
- Read [VERIFY-ATTENDANCE.md](VERIFY-ATTENDANCE.md) before changing code. Run `node verify.mjs --doctor` when browser proof is required; run `node verify.mjs` for the full offline gate. `--unit` is explicitly partial, not a substitute.
- Use the directly relevant test files named in the verification map. Do not load unrelated history by default; read targeted sections when a task grows.

## Non-negotiable behavior

- Work autonomously on reversible local changes; explore the actual code and relevant sites before asking. Ask only when missing authority, credentials, material product choice, irreversible action, or cost prevents safe progress.
- Preserve all existing features and settings; make common actions easier, hide uncommon controls behind one clear action, and prefer removing unnecessary complexity to adding new abstractions. Explain decisions, not obvious code.
- Model the domain first. Keep rules, authoritative state and UI distinct; use one owner for each field. Prove behavior via actual outputs, not only source checks.
- Never silently skip a required check or replace it with a weaker proxy and call it passed. Repair the verification tool where possible, otherwise report the precise blocker and proof remaining.
- Do not submit HR forms, create punches, change shifts, alter live attendance records, or use production personal records as test fixtures. Keep authenticated browsing read-only and sanitize evidence.
- Public repository: no credentials, company-private data, account identities in fixtures, real HR records, unrelated project identifiers, private URLs, or confidential context in changes or logs.
- No new paid service, dependencies in the installed userscript, or deployment without explicit approval. Keep userscripts, tests, reviews and playbooks at the root; GitHub-only workflows live under .github/workflows and are never mirrored into Gists. Agents must not bump `@version` / `@name`, invoke `deploy.sh`, merge or publish. Create an authorized review branch. The owner’s merge to main authorizes the automated, verified release governed by [RELEASE-USERSCRIPTS.md](RELEASE-USERSCRIPTS.md); no draft, branch or PR validation job has release credentials.
- Conclude with concise, plain-language outcomes, exact checks run, actual failures and unchecked cases. Do not hide uncertainty or overstate verification.

## Every pull request includes its review artifact

Follow [PR-REVIEW.md](PR-REVIEW.md) on **every PR**, not only frontend changes. Create a standalone root-level HTML walkthrough and attach/link it in the PR description. Show every UI/UX improvement individually with before/after visuals, actual frontend flow, underlying tech/data/backend boundaries, rationale, tests and unresolved gaps. Include interactive synthetic previews where useful. Validate with `node verify-review.mjs <artifact>` and actual artifact browser inspection. Never confuse the presentation's browser checks with the installed userscript's verification. Deliver this artifact to the requester with the PR.
