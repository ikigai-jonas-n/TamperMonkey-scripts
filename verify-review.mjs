/** Static validation of a PR review artifact. This is not browser or product proof. */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { Script } from "node:vm";
import assert from "node:assert/strict";

const file = process.argv[2];
try {
  assert.equal(process.argv.length, 3, "Usage: node verify-review.mjs PR-review-<topic>.html");
  assert.match(basename(file), /^PR-review-[a-z0-9-]+\.html$/i);
  const html = readFileSync(file, "utf8");
  assert.match(html, /^\s*<!doctype html>/i);
  assert.match(html, /<title>[^<]+<\/title>/i);
  const meta = (name) => html.match(new RegExp(`<meta\\s+name=["']${name}["']\\s+content=["']([^"']+)["']`, "i"))?.[1] ?? "";
  assert.match(meta("review-source-commit") || meta("review-source-blob"), /^[a-f0-9]{40}$/i, "Missing implementation identity");
  assert.match(meta("review-data"), /^(synthetic|none)$/);
  assert.match(meta("review-browser-proof"), /^(passed|blocked|not-applicable)$/);
  const sections = new Set([...html.matchAll(/data-review-section=["']([a-z-]+)["']/g)].map((m) => m[1]));
  for (const name of ["summary", "backend", "frontend-flow", "visual", "verification", "risks", "rollout"]) {
    assert(sections.has(name), `Missing review section: ${name}`);
  }
  const csp = html.match(/<meta\s+http-equiv=["']Content-Security-Policy["']\s+content="([^"]+)"/i)?.[1] || "";
  for (const directive of ["default-src 'none'", "connect-src 'none'", "form-action 'none'"]) assert(csp.includes(directive), `Missing CSP rule: ${directive}`);
  assert(!/<(?:script|link)\b[^>]*(?:src|href)\s*=/i.test(html), "External script/style resources are not allowed");
  assert(!/<(?:iframe|form|object|embed)\b/i.test(html), "Live embeds or forms are not allowed");
  assert(!/<a\b[^>]*href\s*=\s*["'](?!#)[^"']+/i.test(html), "Demo anchors must stay within the artifact");
  for (const block of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) new Script(block[1], { filename: file });
  console.log(`STATIC PASS: ${file}; required sections, offline restrictions, inline script syntax. Browser proof: ${meta("review-browser-proof")}. Inspect actual layout and interactions separately.`);
} catch (error) {
  console.error("REVIEW ARTIFACT FAILED:", error.message);
  process.exitCode = 1;
}
