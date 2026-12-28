// No secrets, Gist writes or version changes occur on import.
// CI uses prepare -> offline verification -> fast-forward commit -> publish.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const digest = text => createHash("sha256").update(text, "utf8").digest("hex");
const invariant = (ok, message) => { if (!ok) throw new Error(message); };
const versionPattern = /^\d+(?:\.\d+)+$/;
export function compareVersion(a, b) {
  invariant(versionPattern.test(a) && versionPattern.test(b), "Expected dotted numeric versions");
  const x = a.split(".").map(BigInt), y = b.split(".").map(BigInt);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const ax = x[i] ?? 0n, by = y[i] ?? 0n;
    if (ax !== by) return ax > by ? 1 : -1;
  }
  return 0;
}
export function nextVersion(version) {
  invariant(versionPattern.test(version), "Expected dotted numeric version");
  const parts = version.split(".");
  parts[parts.length - 1] = String(BigInt(parts.at(-1)) + 1n);
  return parts.join(".");
}

export function metadata(source, filename) {
  invariant(typeof source === "string", `${filename}: missing text`);
  invariant(/^[A-Za-z0-9_.-]+\.user\.js$/.test(filename) && basename(filename) === filename, "Expected a root-level userscript filename");
  const header = source.match(/^(?:\uFEFF)?\/\/ ==UserScript==\r?\n[\s\S]*?^[ \t]*\/\/ ==\/UserScript==[ \t]*(?=\r?$)/m);
  invariant(header?.index === 0, `${filename}: missing userscript header`);
  const get = key => {
    const matches = [...header[0].matchAll(new RegExp(`^[ \\t]*// @${key}[ \\t]+([^\\r\\n]+)`, "gm"))];
    invariant(matches.length === 1, `${filename}: expected exactly one @${key}`);
    return matches[0][1].trim();
  };
  const version = get("version"), name = get("name"), update = get("updateURL"), download = get("downloadURL");
  invariant(versionPattern.test(version), `${filename}: invalid @version`);
  invariant(name.length > 0, `${filename}: empty @name`);
  invariant(update === download, `${filename}: update and download URLs must match; configure the tracking Gist locally`);
  const target = update.match(/^https:\/\/gist\.githubusercontent\.com\/([A-Za-z0-9-]+)\/([a-f0-9]{20,64})\/raw\/([A-Za-z0-9_.-]+\.user\.js)$/);
  invariant(target && target[3] === filename, `${filename}: existing revisionless Gist URL required; configure locally (no new Gist is created in CI)`);
  return { version, name, update, owner: target[1], gist: target[2], header: header[0] };
}

export function withVersion(source, filename, version) {
  const info = metadata(source, filename);
  invariant(versionPattern.test(version), "Invalid release version");
  const cleanName = info.name.replace(/^\[[^\]]*\][ \t]*/, "");
  invariant(cleanName, `${filename}: empty script name`);
  const header = info.header
    .replace(/^([ \t]*\/\/ @version[ \t]+)[^\r\n]+/m, (_, prefix) => prefix + version)
    .replace(/^([ \t]*\/\/ @name[ \t]+)[^\r\n]+/m, (_, prefix) => prefix + `[${version}] ${cleanName}`);
  return header + source.slice(info.header.length);
}

export function planFile(filename, local, remote) {
  const current = metadata(local, filename), deployed = metadata(remote, filename);
  invariant(current.update === deployed.update, `${filename}: remote update channel differs; refusing to migrate automatically`);
  if (local === remote && current.name.startsWith(`[${current.version}] `)) return null;
  const order = compareVersion(current.version, deployed.version);
  invariant(order >= 0, `${filename}: Gist version ${deployed.version} is ahead of main (${current.version}); reconcile manually, never downgrade`);
  const version = order === 0 ? nextVersion(current.version) : current.version;
  const source = withVersion(local, filename, version);
  return { filename, owner: current.owner, gist: current.gist, from: deployed.version, version,
    beforeHash: digest(remote), targetHash: digest(source), source };
}

function groups(entries) {
  const result = new Map();
  for (const entry of entries) {
    if (!result.has(entry.gist)) result.set(entry.gist, []);
    result.get(entry.gist).push(entry);
  }
  return result.values();
}

// Every remote is read and checked before the caller mutates any repo files.
export async function prepareFiles(files, client) {
  const inputs = [...files].map(([filename, source]) => ({ filename, source, ...metadata(source, filename) }));
  invariant(inputs.length, "No tracked userscripts");
  const plans = [];
  for (const group of groups(inputs)) {
    const remote = await client.read(group[0].gist, group.map(x => x.filename), group[0].owner);
    for (const entry of group) {
      invariant(entry.owner.toLowerCase() === group[0].owner.toLowerCase(), "Conflicting Gist owners");
      const plan = planFile(entry.filename, entry.source, remote.get(entry.filename));
      if (plan) plans.push(plan);
    }
  }
  return plans;
}

// A failed or interrupted run can be retried without a second bump. Only the
// prepared bytes from the committed checkout may be uploaded. Compare each Gist
// just before writing; never blindly retry a PATCH after an ambiguous failure.
export async function publishFiles(plans, files, client) {
  const checked = plans.map(plan => {
    const source = files.get(plan.filename), info = metadata(source, plan.filename);
    invariant(digest(source) === plan.targetHash && info.version === plan.version
      && info.gist === plan.gist && info.owner === plan.owner, `${plan.filename}: prepared source changed`);
    return { ...plan, source };
  });
  const pending = [];
  for (const group of groups(checked)) {
    const remote = await client.read(group[0].gist, group.map(x => x.filename), group[0].owner);
    const changed = group.filter(entry => {
      const hash = digest(remote.get(entry.filename));
      if (hash === entry.targetHash) return false; // previous attempt already published
      invariant(hash === entry.beforeHash, `${entry.filename}: Gist changed during release; re-run from latest main`);
      return true;
    });
    if (changed.length) pending.push(changed);
  }
  for (const group of pending) {
    await client.patch(group[0].gist, new Map(group.map(x => [x.filename, x.source])), group[0].owner);
    const remote = await client.read(group[0].gist, group.map(x => x.filename), group[0].owner);
    for (const entry of group) invariant(digest(remote.get(entry.filename)) === entry.targetHash,
      `${entry.filename}: publication could not be verified byte-for-byte; investigate and retry`);
  }
  return pending.flat().map(e => e.filename);
}

// Use the original deploy.sh template and formatting convention; no extra npm dependency.
export function generateReadme(files, read) {
  let body = "", i = 0;
  for (const [filename, source] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const info = metadata(source, filename);
    const detail = read(filename.replace(/\.user\.js$/, "-README.md")) ??
      read(filename.replace(/\.js$/, "-README.md")) ??
      (info.header.match(/^[ \t]*\/\/ @description[ \t]+([^\r\n]+)/m)?.[1].trim() ?? "") + "\n";
    body += `### ${++i}. ${info.name}\n\n${detail}\n\n👉 **[Install ${info.name}](${info.update})**\n\n---\n\n`;
  }
  const head = read("README-header.md"), foot = read("README-footer.md");
  invariant(typeof head === "string" && typeof foot === "string", "README templates missing");
  return head + body + foot + "\n";
}

export function validatePrepared(manifest, files, readme) {
  invariant(manifest && Array.isArray(manifest.entries) && manifest.files
    && Object.keys(manifest.files).length === files.size, "Invalid release manifest or changed script set");
  for (const [filename, source] of files) {
    invariant(manifest.files[filename] === digest(source), `${filename}: changed after release preparation`);
  }
  invariant(manifest.readmeHash === digest(readme), "README changed after release preparation");
}

export function createGistClient(token, request = fetch) {
  invariant(token?.trim(), "GIST_TOKEN is missing. Configure a GitHub Actions secret with Gists: write; no release attempted.");
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  async function api(path, method = "GET", body) {
    const response = await request("https://api.github.com" + path, {
      method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000), redirect: "error",
    });
    invariant(response.ok, `GitHub Gist API ${method} failed: HTTP ${response.status}`);
    return method === "PATCH" ? undefined : response.json();
  }
  let login;
  async function requireOwner(owner) {
    login ??= (await api("/user")).login;
    invariant(typeof login === "string" && login.toLowerCase() === owner.toLowerCase(),
      "GIST_TOKEN must belong to the existing Gist owner");
  }
  async function read(gist, names, owner) {
    await requireOwner(owner);
    const info = await api(`/gists/${gist}`);
    invariant(info.owner?.login?.toLowerCase() === owner.toLowerCase(), "Gist owner differs from userscript metadata");
    const result = new Map();
    for (const filename of names) {
      const file = info.files?.[filename];
      invariant(file && file.filename === filename, `${filename}: existing file missing from registered Gist`);
      let source = file.content;
      if (file.truncated || typeof source !== "string") {
        const raw = new URL(file.raw_url);
        invariant(raw.protocol === "https:" && raw.hostname === "gist.githubusercontent.com"
          && raw.pathname.split("/")[2] === gist && raw.pathname.endsWith("/" + filename),
          `${filename}: unexpected Gist raw file URL`);
        const response = await request(raw.href, { signal: AbortSignal.timeout(60_000), redirect: "error" });
        invariant(response.ok, `${filename}: raw Gist read failed HTTP ${response.status}`);
        source = await response.text();
      }
      result.set(filename, source);
    }
    return result;
  }
  return { read, async patch(gist, files, owner) {
    await requireOwner(owner);
    await api(`/gists/${gist}`, "PATCH", { files: Object.fromEntries([...files].map(([filename, content]) => [filename, { content }])) });
  }};
}

function loadFiles(root) {
  const names = execFileSync("git", ["ls-files", "-z", "--", "*.user.js"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  return new Map(names.map(filename => {
    invariant(basename(filename) === filename && lstatSync(join(root, filename)).isFile(), `${filename}: expected tracked root file`);
    return [filename, readFileSync(join(root, filename), "utf8")];
  }));
}

async function main() {
  const [command, planPath, ...extra] = process.argv.slice(2);
  invariant(["prepare", "validate", "publish"].includes(command) && planPath && !extra.length, "Usage: node release-on-main.mjs prepare|validate|publish <plan.json>");
  const root = fileURLToPath(new URL(".", import.meta.url));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const files = loadFiles(root);
  invariant(git("branch", "--show-current") === "main", "Release must run from main");
  if (command !== "validate") invariant(!git("status", "--porcelain", "--untracked-files=no"), "Release requires a clean tracked checkout");
  if (command === "prepare") {
    const plans = await prepareFiles(files, createGistClient(process.env.GIST_TOKEN));
    for (const plan of plans) files.set(plan.filename, plan.source);
    const read = name => existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : undefined;
    const readme = generateReadme(files, read);
    for (const plan of plans) {
      writeFileSync(join(root, plan.filename), plan.source);
      console.log(`${plan.filename}: Gist ${plan.from} → ${plan.version}`);
    }
    writeFileSync(join(root, "README.md"), readme);
    writeFileSync(resolve(planPath), JSON.stringify({
      entries: plans.map(({ source, ...plan }) => plan),
      files: Object.fromEntries([...files].map(([name, source]) => [name, digest(source)])),
      readmeHash: digest(readme)
    }, null, 2));
    console.log(`Prepared ${plans.length} script(s); no Gist writes performed.`);
  } else {
    const manifest = JSON.parse(readFileSync(resolve(planPath), "utf8"));
    validatePrepared(manifest, files, readFileSync(join(root, "README.md"), "utf8"));
    if (command === "validate") {
      console.log("Prepared script and README hashes verified.");
      return;
    }
    const published = await publishFiles(manifest.entries, files, createGistClient(process.env.GIST_TOKEN));
    console.log(`Verified Gist publishing: ${published.length} script(s) uploaded, ${manifest.entries.length - published.length} already published.`);
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`RELEASE BLOCKED: ${error.message}`); process.exitCode = 1; });
}
