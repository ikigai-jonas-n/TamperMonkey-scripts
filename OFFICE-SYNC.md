# Office attendance recovery

Open the calendar while signed in. The dashboard shows the saved view immediately and reads office punches in the background. Reopen a date and choose **Refresh this day** for a fresh office read. The time beside the button refers to the office request. HR Portal and leave have their own sources. Exclusions, overrides, separate HR punches and approved corrections continue to participate in the existing day calculation.

## What used to go wrong

An early pair seconds apart could stay cached after a later checkout. A failed office request was swallowed, and a common timestamp advanced even when sign-in was unavailable. A later routine sync could skip that older date. A recent HR Portal check says nothing about the age of the office record.

## Recovery rules

- The dashboard must be open to run. On return, missing office checks are due throughout the existing lookback (today through 90 days ago). Earlier cached dates are preserved. Dates the provider no longer returns cannot be reconstructed.
- Each opening and manual full sync includes the selected working-day history. Due history is added even outside that preference. Today is due after five minutes while visible. Yesterday is due again after midnight. Previous 30 days, sub-minute pairs and unmatched punches are due after a day. Other older dates are due after a week.
- The current batch goes first, then batches containing suspicious pairs. Each range covers up to 14 dates. A one-day read uses the existing next-day upper bound and filters adjacent rows. No speculative writes or HR requests are made.
- A captured token can arrive after the initial wait. A visible, online tab checks for it every five seconds. Failed reads are retried after 30 seconds with exponential backoff capped at five minutes. An online or visibility event can resume due work. Range requests have a 7.5-second abort timer. A catch-up pass pauses between batches after 27 seconds and schedules another pass.
- Successful batches update the normal cache first, then a bounded, separate office check map. A failed or interrupted pass keeps uncompleted work due. Old universal attempt timestamps are ignored. A missing previously known punch, malformed payload, HTTP failure or timeout cannot turn that punch into a verified absence. A legitimate short interval is retained until the source supplies different times.
- A response with no matching office row and no prior office punch represents an empty office date. If the provider deliberately removes a known checkout, the conservative merge keeps the earlier record pending. Compare the provider's daily report if disagreement persists. The script does not guess the missing time.
- The single-tab queue serializes office reads and each merge uses current storage after the asynchronous wait. Multiple tabs are not a distributed transaction. Close older script tabs during upgrades.

## Verification

Run `node --test`, then `node verify-office.mjs` and `node verify-office-review.mjs` with Playwright and Chromium installed (or specify PLAYWRIGHT_MODULE). The browser tests intercept requests, use synthetic records and do not touch real accounts. The standalone HTML embeds the office planner, merge logic and refresh control inside an illustrative card. It exercises examples offline.

No script metadata, Gist URL, remote backend or cache schema migration is required for review. Reverting the userscript leaves the extra office check map unused.
