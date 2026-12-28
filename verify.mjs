/**
 * Run from any working directory with Node 20+.
 * Default is the full offline gate. Never silently downgrade it to unit tests.
 * See VERIFY-ATTENDANCE.md for browser setup and authenticated-service checks.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const root = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const modes = ["--unit", "--doctor"];
if (args.length > 1 || args.some((arg) => !modes.includes(arg))) {
  console.error("Usage: node verify.mjs [--unit | --doctor]");
  process.exit(2);
}
const source = readFileSync(new URL("IKG-attendance.user.js", import.meta.url));
const sha = createHash("sha256").update(source).digest("hex");
console.log(`Node ${process.version} | source SHA-256 ${sha}`);
if (Number(process.versions.node.split(".")[0]) < 20) {
  console.error("BLOCKED: use Node 20 or newer.");
  process.exit(2);
}

function run(label, argv, { capture = false, timeout = 180_000 } = {}) {
  console.log(`\n=== ${label} ===`);
  const result = spawnSync(process.execPath, argv, {
    cwd: root,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (capture) {
    process.stdout.write(result.stdout || "");
    process.stderr.write(result.stderr || "");
  }
  if (result.error || result.status !== 0) {
    console.error(`FAILED/BLOCKED: ${label} (${result.error?.message || result.signal || result.status})`);
    return null;
  }
  return result;
}

if (args[0] === "--doctor") {
  process.exit(run("Launch real browser", ["verify-browser.mjs", "--doctor"]) ? 0 : 1);
}

const files = readdirSync(root).filter((name) => /\.(?:mjs|user\.js)$/.test(name)).sort();
const tests = files.filter((name) => name.endsWith(".test.mjs"));
let passed = files.length > 0 && tests.length > 0;
for (const file of files) {
  if (!run(`Syntax: ${file}`, ["--check", file])) passed = false;
}
const suite = run("All root test files", ["--test", "--test-reporter=tap", ...tests], { capture: true });
const tap = suite?.stdout || "";
const count = (name) => Number(tap.match(new RegExp(`^# ${name} (\\d+)\\s*$`, "m"))?.[1] ?? NaN);
if (!(count("tests") > 0 && count("pass") === count("tests") && count("fail") === 0 &&
  count("cancelled") === 0 && count("skipped") === 0 && count("todo") === 0)) {
  passed = false;
  console.error("FAILED: suite must report a nonempty, completely passing test set with no skips or todos.");
}

if (args[0] !== "--unit") {
  if (!run("Real browser: isolated userscript", ["verify-browser.mjs"])) passed = false;
}
if (!passed) {
  console.error("\nVERIFICATION FAILED OR BLOCKED. Do not report this change as fully verified.");
  process.exit(1);
}
console.log(args[0] === "--unit"
  ? "\nPARTIAL PASS: syntax and Node tests only. Browser and authenticated services NOT verified."
  : "\nOFFLINE PASS: syntax, Node tests and real browser fixtures. Authenticated services NOT verified by this gate.");
