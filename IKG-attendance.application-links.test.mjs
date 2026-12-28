import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./IKG-attendance.user.js", import.meta.url), "utf8");
const hasApplicationLinks = source.includes("// @@application-links:start");
const escape = source.slice(source.indexOf("const escapeAttr ="), source.indexOf(hasApplicationLinks ? "// @@application-links:start" : "const ptoTooltip ="));
const block = hasApplicationLinks ? source.slice(source.indexOf("// @@application-links:start"), source.indexOf("// @@application-links:end")) : "";
const { applicationLinkHtml, applicationLinksForReason, shortfallActionHtml, applicationCardHtml, links } =
  hasApplicationLinks ? new Function(`${escape}\n${block}\nreturn { applicationLinkHtml, applicationLinksForReason, shortfallActionHtml, applicationCardHtml, links: APPLICATION_LINKS };`)() : {};

describe("Quick applications (navigation only)", () => {
  test("both attendance requests open the known WFH portal, and leave opens Deel", () => {
    const wfh = "https://script.google.com/a/macros/ikigai.team/s/AKfycbyFf90WKuTH_HuePNWHWx6mji5vsgOCR4-g2u8b1n9P7HBedub9YgjzzPY-cBJd9Kax/exec";
    assert.equal(links.missed.url, wfh);
    assert.equal(links.shift.url, wfh);
    assert.equal(links.leave.url, "https://ikg.deel.team/");
    assert.match(links.shift.detail, /1st of next month/);
    assert.match(links.missed.detail, /proof/);
  });
  test("uses accessible, safe new-tab anchors instead of submitting a request", () => {
    const html = applicationCardHtml();
    assert.equal((html.match(/<a /g) || []).length, 3);
    assert.equal((html.match(/target="_blank" rel="noopener noreferrer"/g) || []).length, 3);
    assert.match(html, /aria-label="Quick Applications"/);
    assert.doesNotMatch(html, /<form|<button|onclick|javascript:/i);
    assert.equal(applicationLinkHtml("not-a-link"), "");
    assert.equal(applicationLinkHtml("constructor"), "");
    assert.match(applicationLinkHtml("missed", { label: '<img src="x">' }), /&lt;img src=&quot;x&quot;&gt;/);
  });
  test("missing punches and rejected corrections direct the user to the request portal", () => {
    for (const code of ["missing-in", "missing-out", "fix-rejected"]) {
      assert.deepEqual(applicationLinksForReason(code), ["missed"]);
      assert.match(shortfallActionHtml({ code }), /Missed Clock In \/ Out Request/);
    }
  });
  test("a day without punches gives both options; early departure suggests partial leave only if needed", () => {
    assert.deepEqual(applicationLinksForReason("no-punches"), ["missed", "leave"]);
    assert.match(shortfallActionHtml({ code: "no-punches" }), /Apply for leave on Deel/);
    assert.match(shortfallActionHtml({ code: "left-early" }), /Apply for partial leave \(if needed\)/);
  });
  test("pending, unrelated and unsynced days do not encourage a new request", () => {
    for (const code of ["fix-pending", "leave-pending", "not-synced", "late-in", "short", undefined]) {
      assert.deepEqual(applicationLinksForReason(code), []);
      assert.doesNotMatch(shortfallActionHtml({ code }), /<a /);
    }
    assert.match(shortfallActionHtml({ code: "not-synced", action: "Press Sync" }), /Press Sync/);
    assert.match(shortfallActionHtml({ code: "not-synced", action: "<unsafe>" }), /&lt;unsafe&gt;/);
    assert.equal(shortfallActionHtml(null), "");
  });
});

// Exercise the real UI functions with a minimal external storage/DOM boundary.
// The same observable assertions also run against the old userscript.
const shared = `${escape}\n${block}`;
const ptoRenderer = source.slice(source.indexOf("function renderPtoTab()"), source.indexOf("const bindPtoPaneEvents"));
const warningsRenderer = source.slice(source.indexOf("const missingGroupsHtml ="), source.indexOf("const renderMissingDaysWarning ="));

const renderPto = (hasData) => {
  const pane = { innerHTML: "" };
  const document = { getElementById: () => pane };
  const readDeelStore = () => hasData ? { syncedAt: 0, requests: [] } : null;
  const groups = { ongoing: [], upcoming: [], pending: [], taken: [] };
  new Function("document", "readDeelStore", "groups", `
    ${shared}
    const toYMD = () => "2026-12-28";
    const DEEL_BALANCES_KEY = "balances", DEEL_PTO_LIST_KEY = "requests", STALE_SYNC_MS = 60000;
    const IkgWorkRules = { summarizeEntitlements: () => [], groupPtoRequests: () => groups };
    const ptoItemsById = new Map();
    const formatSyncedAgo = () => "Earlier";
    const balancesHtml = () => "Balance";
    const ptoListHtml = () => "Requests";
    ${ptoRenderer}
    renderPtoTab();
  `)(document, readDeelStore, groups);
  return pane.innerHTML;
};

const renderWarnings = (dates, reasons) =>
  new Function("dates", "reasons", `${shared}\n${warningsRenderer}\nreturn missingGroupsHtml(dates, reasons);`)(dates, reasons);

test("PTO offers the leave portal before and after sync", () => {
  for (const hasData of [false, true]) {
    const html = renderPto(hasData);
    assert.match(html, /href="https:\/\/ikg\.deel\.team\/" target="_blank"/);
    assert.match(html, /Apply for leave on Deel/);
  }
});

test("missing-attendance warnings retain the date and provide only relevant application destinations", () => {
  const date = "2026-12-22";
  const html = renderWarnings([date], { [date]: { code: "missing-out", badge: "OUT?", action: "Submit a forgot-punch request on the WFH site" } });
  assert.match(html, /2026-12-22/);
  assert.match(html, /Missed Clock In \/ Out Request/);
  assert.match(html, /href="https:\/\/script\.google\.com\//);
  assert.doesNotMatch(html, /ikg\.deel\.team|Shift Change Request/);
  const unsynced = renderWarnings([date], { [date]: { code: "not-synced", badge: "SYNC?", action: "Press Sync" } });
  assert.match(unsynced, /Press Sync/);
  assert.doesNotMatch(unsynced, /<a /);
});
