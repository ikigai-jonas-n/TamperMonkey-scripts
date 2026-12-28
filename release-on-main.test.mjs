import test from "node:test";
import assert from "node:assert/strict";

import { nextVersion, compareVersion, metadata, withVersion, planFile, prepareFiles, publishFiles, generateReadme, createGistClient, digest, validatePrepared } from "./release-on-main.mjs";

const A = "alpha.user.js", B = "beta.user.js", G = "a".repeat(32), OWNER = "fixture-owner";
function script(filename = A, v = "7.154", content = "console.log('old');", gist = G) {
  return `// ==UserScript==\n    // @name         [${v}] Demo ${filename}\n    // @version      ${v}\n    // @description  Demo\n    // @updateURL    https://gist.githubusercontent.com/${OWNER}/${gist}/raw/${filename}\n    // @downloadURL  https://gist.githubusercontent.com/${OWNER}/${gist}/raw/${filename}\n    // ==/UserScript==\n\n${content}\n`;
}
const remoteA = script(), remoteB = script(B, "19.23");
const updatedA = remoteA.replace("'old'", "'new'");
function fake(entries = [[A, remoteA], [B, remoteB]]) {
  const files = new Map(entries), calls = [];
  return { files, calls,
    async read(gist, names, owner) {
      calls.push(["GET", gist, names]);
      assert.equal(owner, OWNER);
      return new Map(names.map(name => [name, files.get(name)]));
    },
    async patch(gist, writes, owner) {
      calls.push(["PATCH", gist, [...writes.keys()]]);
      assert.equal(owner, OWNER);
      for (const [name, source] of writes) files.set(name, source);
    },
  };
}
function committed(plans, base) {
  return new Map([...base, ...plans.map(p => [p.filename, p.source])]);
}
test("increment final dotted segment like deploy.sh, with no decimal rollover", () => {
  assert.equal(nextVersion("7.154"), "7.155");
  assert.equal(nextVersion("19.99"), "19.100");
  assert.equal(nextVersion("2.3.9"), "2.3.10");
  assert.equal(compareVersion("7.10", "7.9"), 1);
  assert.equal(compareVersion("1.0.0", "1.0"), 0);
  assert.throws(() => nextVersion("abc"));
});
test("name and version changed within header only; indentation, body, URL untouched", () => {
  const body = "// @version 7.154\n// @name [7.154] Not metadata";
  const old = script(A, "7.154", body);
  const result = withVersion(old, A, "7.155");
  assert.equal(result, script(A, "7.155", body));
  const info = metadata(result, A);
  assert.equal(info.version, "7.155");
  assert.equal(info.name, "[7.155] Demo alpha.user.js");
});
test("metadata accepts both existing header indentation styles and CRLF", () => {
  for (const s of [remoteA, remoteA.replaceAll("    //", "//"), remoteA.replaceAll("\n", "\r\n")]) {
    assert.equal(metadata(s, A).version, "7.154");
    assert.equal(metadata(withVersion(s, A, "7.155"), A).version, "7.155");
  }
});
test("an identical script is not bumped; a changed script is bumped exactly once", () => {
  assert.equal(planFile(A, remoteA, remoteA), null);
  const plan = planFile(A, updatedA, remoteA);
  assert.equal(plan.version, "7.155");
  assert.equal(plan.beforeHash, digest(remoteA));
  assert.equal(plan.targetHash, digest(plan.source));
});
test("pre-bumped local git acp version or interrupted publication is reused", () => {
  const prepared = withVersion(updatedA, A, "7.155");
  const plan = planFile(A, prepared, remoteA);
  assert.equal(plan.version, "7.155");
  assert.equal(plan.source, prepared);
  assert.equal(planFile(A, prepared, prepared), null);
});
test("reject a stale main, missing remote, changed update URL, duplicate version and non-Gist destination", () => {
  assert.throws(() => planFile(A, remoteA, withVersion(remoteA, A, "7.155")), /ahead of main/);
  assert.throws(() => planFile(A, remoteA, undefined), /missing text/);
  assert.throws(() => planFile(A, script(A, "7.154", "new", "b".repeat(32)), remoteA), /channel differs/);
  assert.throws(() => metadata(remoteA.replace("// @version", "// @version 1.0\n    // @version"), A), /exactly one/);
  assert.throws(() => metadata(remoteA.replaceAll("gist.githubusercontent.com", "example.invalid"), A), /Gist URL/);
  assert.throws(() => metadata(remoteA.replace("@downloadURL", "@missing"), A), /downloadURL/);
});
test("missing credentials fail before I/O; wrong account is blocked", async () => {
  let calls = 0;
  assert.throws(() => createGistClient("", () => { calls++; }), /missing/);
  assert.equal(calls, 0);
  const client = createGistClient("synthetic-token", async () => new Response(JSON.stringify({ login: "other" })));
  await assert.rejects(client.read(G, [A], OWNER), /Gist owner/);
});
test("prepare only changed files and publish exactly those bytes; untouched sibling stays unchanged", async () => {
  const local = new Map([[A, updatedA], [B, remoteB]]), client = fake();
  const plans = await prepareFiles(local, client);
  assert.deepEqual(plans.map(p => p.filename), [A]);
  assert.equal(client.files.get(A), remoteA);
  assert.equal(client.calls.filter(c => c[0] === "PATCH").length, 0);
  assert.deepEqual(await publishFiles(plans, committed(plans, local), client), [A]);
  assert.equal(client.files.get(A), plans[0].source);
  assert.equal(client.files.get(B), remoteB);
  assert.deepEqual(await prepareFiles(committed(plans, local), client), []);
});
test("multiple changed scripts in the same Gist are patched together", async () => {
  const local = new Map([[A, updatedA], [B, remoteB.replace("'old'", "'new'")]]);
  const client = fake(), plans = await prepareFiles(local, client);
  assert.deepEqual(plans.map(p => p.version), ["7.155", "19.24"]);
  await publishFiles(plans, committed(plans, local), client);
  assert.deepEqual(client.calls.filter(c => c[0] === "PATCH"), [["PATCH", G, [A, B]]]);
});
test("retry after commit and before patch does not add another version", async () => {
  const local = new Map([[A, updatedA], [B, remoteB]]), client = fake();
  const original = await prepareFiles(local, client), versioned = committed(original, local);
  const retry = await prepareFiles(versioned, client);
  assert.equal(retry[0].version, original[0].version);
  assert.equal(retry[0].targetHash, original[0].targetHash);
  await publishFiles(retry, versioned, client);
  assert.deepEqual(await publishFiles(retry, versioned, client), []);
});
test("refuses to publish changed local bytes or an independently edited remote", async () => {
  const client = fake(), local = new Map([[A, updatedA]]);
  const plans = await prepareFiles(local, client);
  await assert.rejects(publishFiles(plans, local, client), /prepared source changed/);
  client.files.set(A, remoteA.replace("'old'", "'unrelated'"));
  await assert.rejects(publishFiles(plans, committed(plans, local), client), /changed during release/);
  assert.equal(client.calls.filter(c => c[0] === "PATCH").length, 0);
});
test("remote byte verification detects unsuccessful upload and rerun recovers", async () => {
  const client = fake(), local = new Map([[A, updatedA]]);
  const plans = await prepareFiles(local, client), versioned = committed(plans, local), patch = client.patch;
  client.patch = async () => {};
  await assert.rejects(publishFiles(plans, versioned, client), /publication could not be verified/);
  client.patch = patch;
  const retry = await prepareFiles(versioned, client);
  assert.equal(retry[0].version, "7.155");
  await publishFiles(retry, versioned, client);
});
test("failure on a later Gist does not cause another bump for the earlier published Gist", async () => {
  const other = "b".repeat(32), previousB = script(B, "19.23", "old", other);
  const client = fake([[A, remoteA], [B, previousB]]);
  const local = new Map([[A, updatedA], [B, previousB.replace(/old\n$/, "new\n")]]);
  const plans = await prepareFiles(local, client), versioned = committed(plans, local), patch = client.patch;
  client.patch = async (gist, ...args) => { if (gist === other) throw Error("synthetic failure"); return patch(gist, ...args); };
  await assert.rejects(publishFiles(plans, versioned, client), /synthetic failure/);
  const retry = await prepareFiles(versioned, client);
  assert.deepEqual(retry.map(p => [p.filename, p.version]), [[B, "19.24"]]);
});
test("Gist API client scopes PATCH to requested script(s) and checks owner and remote filenames", async () => {
  const seen = [];
  const client = createGistClient("synthetic-token", async (url, options) => {
    seen.push([url, options.method, options.body]);
    if (url.endsWith("/user")) return Response.json({ login: OWNER });
    if (options.method === "PATCH") return Response.json({});
    return Response.json({ owner: {login: OWNER}, files: { [A]: {filename: A, content: remoteA}, "untouched.txt": { filename:"untouched.txt", content:"other" } } });
  });
  assert.equal((await client.read(G, [A], OWNER)).get(A), remoteA);
  await client.patch(G, new Map([[A, updatedA]]), OWNER);
  const patch = seen.find(x => x[1] === "PATCH");
  assert.deepEqual(JSON.parse(patch[2]), { files: { [A]: { content: updatedA } } });
  await assert.rejects(client.read(G, [B], OWNER), /missing/);
});
test("truncated Gist metadata requests only the checked raw file without forwarding Gist token", async () => {
  const raw = `https://gist.githubusercontent.com/${OWNER}/${G}/raw/abc/${A}`;
  const client = createGistClient("synthetic-token", async (url, options) => {
    if (url.endsWith("/user")) return Response.json({login: OWNER});
    if (url === raw) { assert.equal(options.headers, undefined); return new Response(remoteA); }
    return Response.json({ owner: {login: OWNER}, files: { [A]: {filename:A, truncated:true, raw_url:raw} } });
  });
  assert.equal((await client.read(G, [A], OWNER)).get(A), remoteA);
});
test("README generator reproduces template and display-name/URL format", () => {
  const info = metadata(remoteA, A);
  const fixture = new Map([["README-header.md", "Header\n"], ["README-footer.md", "Footer"], ["alpha-README.md", "Description"]]);
  const files = new Map([[A, remoteA]]);
  assert.equal(generateReadme(files, n => fixture.get(n)), `Header\n### 1. ${info.name}\n\nDescription\n\n👉 **[Install ${info.name}](${info.update})**\n\n---\n\nFooter\n`);
  const changed = new Map([[A, withVersion(remoteA, A, "7.155")]]);
  assert.equal(generateReadme(changed, n => fixture.get(n)), generateReadme(files, n => fixture.get(n)).replaceAll("[7.154]", "[7.155]"));
});
test("prepared manifest protects all tracked userscripts and README before the metadata commit", () => {
  const files = new Map([[A, remoteA], [B, remoteB]]);
  const manifest = { entries: [], files: { [A]: digest(remoteA), [B]: digest(remoteB) }, readmeHash: digest("README") };
  assert.doesNotThrow(() => validatePrepared(manifest, files, "README"));
  assert.throws(() => validatePrepared(manifest, files, "changed"), /README changed/);
  assert.throws(() => validatePrepared(manifest, new Map([[A, updatedA], [B, remoteB]]), "README"), /changed after release preparation/);
  assert.throws(() => validatePrepared(manifest, new Map([[A, remoteA]]), "README"), /changed script set/);
});

test("local acp never pushes to the historic Gist mirror or releases from a topic branch", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, copyFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const temp = mkdtempSync(join(tmpdir(), "acp-fixture-"));
  try {
    const log = join(temp, "calls"), git = join(temp, "git"), deploy = join(temp, "deploy.sh");
    copyFileSync(new URL("acp.sh", import.meta.url), join(temp, "acp.sh"));
    writeFileSync(git, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "$CALLS"\ncase "$1" in\n symbolic-ref) echo "$BRANCH";;\n remote) printf '%s\\n' "$REMOTES";;\nesac\n`);
    writeFileSync(deploy, '#!/usr/bin/env bash\necho deploy >> "$CALLS"\n');
    chmodSync(git, 0o755); chmodSync(deploy, 0o755);
    const repo = "git@github.com:fixture-owner/repo.git", gist = "https://gist.github.com/fixture.git";
    const run = (branch, remotes) => {
      writeFileSync(log, "");
      const result = spawnSync("bash", ["acp.sh", "fixture message"], {cwd:temp, encoding:"utf8", env:{...process.env, PATH: temp + ":" + process.env.PATH, CALLS:log, BRANCH:branch, REMOTES:remotes}});
      return {status:result.status, calls:readFileSync(log,"utf8")};
    };
    const ok = run("main", repo + "\n" + gist);
    assert.equal(ok.status, 0);
    assert.match(ok.calls, /deploy\nadd \.\ncommit --no-verify -m fixture message\npush git@github\.com:fixture-owner\/repo\.git HEAD:refs\/heads\/main/);
    assert.doesNotMatch(ok.calls, /push .*gist\.github/);
    const topic = run("feature", repo + "\n" + gist);
    assert.notEqual(topic.status,0); assert.doesNotMatch(topic.calls,/deploy|commit|push /);
    const ambiguous = run("main", repo + "\nhttps://github.com/fixture-owner/other.git");
    assert.notEqual(ambiguous.status,0); assert.doesNotMatch(ambiguous.calls,/deploy|commit|^push /m);
  } finally { rmSync(temp,{recursive:true,force:true}); }
});
