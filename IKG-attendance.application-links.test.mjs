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
  test("both attendance requests open the known HR Portal, and leave opens Deel", () => {
    const hrPortal = "https://script.google.com/a/macros/ikigai.team/s/AKfycbyFf90WKuTH_HuePNWHWx6mji5vsgOCR4-g2u8b1n9P7HBedub9YgjzzPY-cBJd9Kax/exec";
    assert.equal(links.missed.url, hrPortal);
    assert.equal(links.shift.url, hrPortal);
    assert.equal(links.leave.url, "https://ikg.deel.team/");
    assert.match(links.shift.detail, /1st of next month/);
    assert.match(links.missed.detail, /proof/);
  });
  test("HR Portal is the destination name in shortcuts and attendance advice", () => {
    assert.equal(links.missed.detail, "HR Portal · submit the time with proof");
    assert.equal(links.shift.detail, "HR Portal · from the 1st of next month");
    const html = applicationCardHtml();
    assert.equal((html.match(/HR Portal/g) || []).length, 2);
    const rules = new Function(source.slice(source.indexOf("// @@work-rules:start"), source.indexOf("// @@work-rules:end")) + "\nreturn IkgWorkRules;")();
    const shift = rules.shiftFromLabel("09:00 ~ 18:00");
    const schedule = rules.computeDaySchedule({ shift, ptoWindows: [], ptoHrs: 0, isFullPTO: false, eventWindows: [] });
    const input = { isSynced: true, inHour: 9, outHour: null, schedule, shift };
    const cases = [
      ["missing-out", {}],
      ["missing-in", { inHour: null, outHour: 18 }],
      ["no-punches", { inHour: null, outHour: null }],
      ["fix-rejected", { corrections: [{ kind: "out", status: "rejected" }] }],
    ];
    for (const [code, patch] of cases) {
      const reason = rules.explainShortfall({ ...input, ...patch });
      assert.equal(reason.code, code);
      assert.match(reason.action, /HR Portal/);
    }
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
  const html = renderWarnings([date], { [date]: { code: "missing-out", badge: "OUT?", action: "Submit a forgot-punch request on the HR Portal" } });
  assert.match(html, /2026-12-22/);
  assert.match(html, /Missed Clock In \/ Out Request/);
  assert.match(html, /href="https:\/\/script\.google\.com\//);
  assert.doesNotMatch(html, /ikg\.deel\.team|Shift Change Request/);
  const unsynced = renderWarnings([date], { [date]: { code: "not-synced", badge: "SYNC?", action: "Press Sync" } });
  assert.match(unsynced, /Press Sync/);
  assert.doesNotMatch(unsynced, /<a /);
});

const fakeStore = (items = {}) => ({
  getItem: (key) => items[key] ?? null, setItem: (key, value) => { items[key] = value; }, removeItem: (key) => { delete items[key]; },
  key: (i) => Object.keys(items)[i], get length() { return Object.keys(items).length; },
});
const runWith = (code, fakes) => new Function(...Object.keys(fakes), code)(...Object.values(fakes));

test("a Deel tab the user opened stays open after the script reads its token", () => {
  const gm = {};
  const timers = [];
  let closes = 0;
  runWith(source, {
    location: { hostname: "ikg.deel.team", href: "https://ikg.deel.team/", pathname: "/" },
    GM_getValue: (key, fallback) => gm[key] ?? fallback, GM_setValue: (key, value) => { gm[key] = value; },
    unsafeWindow: { XMLHttpRequest: function () {}, fetch() {} },
    window: { close: () => closes++, addEventListener() {} },
    document: { body: {}, cookie: "", querySelectorAll: () => [], addEventListener() {} },
    localStorage: fakeStore({ token: "synthetic-token" }), sessionStorage: fakeStore(),
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: (fn) => timers.push(fn), console: { log() {} },
  });
  timers.forEach((fn) => fn());
  assert.equal(gm.IKG_DEEL_TOKEN, "synthetic-token");
  assert.equal(closes, 0);
});

test("the dashboard closes the background Deel tab it opened once the token arrives", async () => {
  let onToken;
  let closed = false;
  const { ensureDeelToken } = runWith(
    `${source.slice(source.indexOf("const DEEL_HUNT_COOLDOWN_MS"), source.indexOf("const DEEL_APPROVAL_CACHE_KEY"))}\nreturn { ensureDeelToken };`,
    {
      GM_getValue: (key, fallback) => fallback, GM_setValue() {},
      GM_openInTab: () => ({ close: () => { closed = true; } }),
      GM_addValueChangeListener: (key, listener) => { onToken = listener; return 1; }, GM_removeValueChangeListener() {},
      autopilotPrefs: () => ({ deel: true }), updateHeaderStatus() {}, IkgLog: { info() {}, warn() {}, error() {} },
      setTimeout() {}, alert() {},
    },
  );
  const token = ensureDeelToken();
  onToken("IKG_DEEL_TOKEN", null, "synthetic-token");
  assert.equal(await token, "synthetic-token");
  assert.equal(closed, true);
});
