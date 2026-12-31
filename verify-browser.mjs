/**
 * Real browser, real userscript, isolated synthetic account and fake network.
 * No installed extension, real credentials, external requests or HR writes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const driver = process.env.PLAYWRIGHT_MODULE || "playwright";
const source = readFileSync(new URL("IKG-attendance.user.js", import.meta.url), "utf8");
const version = source.match(/^\s*\/\/\s*@version\s+(\S+)/m)?.[1];
const schema = source.match(/const APP_VER = "([^"]+)";/)?.[1];
assert.ok(version && schema, "Cannot determine script and storage versions");

// A deliberately non-resolvable test origin, not a real company site.
const origin = "https://attendance-verification.invalid/";
// The Node regression tests independently pin the approved production destinations.
// Here use the public script's registry only to verify browser navigation, without
// duplicating organization-specific URLs in test infrastructure.
function registryUrl(identifier) {
  const value = source.match(new RegExp(`const ${identifier} = "([^"]+)";`))?.[1];
  assert.ok(value, `Missing URL constant: ${identifier}`);
  assert.equal(new URL(value).protocol, "https:");
  return value;
}
const portal = registryUrl("HR_PORTAL_URL");
const deel = registryUrl("DEEL_PORTAL_URL");
const frozenTime = "2026-12-28T08:00:00Z";
const missingDate = "2026-12-22";

let browser;
try {
  const { chromium } = require(driver);
  browser = await chromium.launch({
    headless: true,
    timeout: 30_000,
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
  });
  console.log(`Browser actually launched: Chromium ${browser.version()}`);
  if (process.argv.includes("--doctor")) {
    const page = await browser.newPage();
    await page.setContent("<button>Browser ready</button>");
    assert.equal(await page.getByRole("button", { name: "Browser ready" }).count(), 1);
    await page.close();
  } else {
    for (const [width, synced] of [[1440, false], [1440, true], [390, true], [320, false]]) {
      await exercise(width, synced);
    }
  }
} catch (error) {
  console.error(error);
  console.error("Browser gate did not pass. See VERIFY-ATTENDANCE.md to provision or select a real Chromium. Never substitute a DOM mock for this gate.");
  process.exitCode = 1;
} finally {
  await browser?.close();
}

async function exercise(width, synced) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    timezoneId: "Asia/Taipei",
    serviceWorkers: "block",
    reducedMotion: "reduce",
    acceptDownloads: false,
  });
  const captured = [];
  const errors = [];
  try {
    // Every HTTP request is intercepted before navigation. No route is continued.
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = request.url();
      if (request.isNavigationRequest() && [origin, portal, deel].includes(url) && request.method() === "GET") {
        captured.push(url);
        return route.fulfill({ contentType: "text/html", body: "<!doctype html><html><head><title>Isolated fixture</title></head><body>Offline fixture only</body></html>" });
      }
      return route.fulfill({ status: 503, body: "Offline fixture: network deliberately unavailable" });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.clock.setFixedTime(new Date(frozenTime));
    await page.goto(origin);
    await page.evaluate(({ schema, version, synced, frozenTime, missingDate }) => {
      const values = new Map([["IKG_AUTOPILOT", { attendance: false, deel: false }]]);
      const set = (key, value) => localStorage.setItem(key, JSON.stringify(value));
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_addStyle = (css) => {
        const style = document.createElement("style");
        style.textContent = css;
        document.head.append(style);
      };
      window.GM_xmlhttpRequest = (opts) => {
        queueMicrotask(() => opts.onload?.({ status: 503, responseText: "", responseHeaders: "" }));
        return { abort() {} };
      };
      window.GM_addValueChangeListener = () => 1;
      window.GM_removeValueChangeListener = () => {};
      window.GM_openInTab = () => { throw new Error("Unexpected autopilot tab in the offline fixture"); };
      window.GM_info = { script: { version } };
      window.unsafeWindow = window;
      set(`IKG_APP_SETTINGS_${schema}`, { autoSetAlarm: false, soundType: "classic" });
      set("IKG_ALARM_SOUND_MIGRATION", { version: 1, previous: "classic", decided: true });
      set("IKG_HOLIDAYS_2026", { "2026-12-25": "Fixture holiday" });
      set(`IKG_ATTENDANCE_CACHE_${schema}`, {
        "2026-12-21": { startTime: Date.parse("2026-12-21T09:00:00+08:00"), endTime: Date.parse("2026-12-21T18:00:00+08:00"), workHours: 9 },
        [missingDate]: { startTime: Date.parse(missingDate + "T09:00:00+08:00"), endTime: null, workHours: 0 },
        "2026-12-23": null,
      });
      if (synced) set(`IKG_DEEL_PTO_LIST_${schema}`, { syncedAt: Date.parse(frozenTime), requests: [] });
    }, { schema, version, synced, frozenTime, missingDate });
    await page.addScriptTag({ content: source });
    const card = page.getByRole("navigation", { name: "Quick Applications" });
    await card.waitFor({ state: "visible" });
    const anchors = card.getByRole("link");
    assert.equal(await anchors.count(), 3);
    const expectations = [
      ["Missed Clock In / Out Request", portal],
      ["Shift Change Request", portal],
      ["Apply for leave on Deel", deel],
    ];
    for (const [label, url] of expectations) {
      const anchor = card.getByRole("link", { name: new RegExp(label) });
      assert.equal(await anchor.getAttribute("href"), url);
      if (url === portal) assert.match(await anchor.innerText(), /HR Portal/);
      assert.equal(await anchor.getAttribute("target"), "_blank");
      assert.deepEqual((await anchor.getAttribute("rel")).split(/\s+/).sort(), ["noopener", "noreferrer"]);
      await anchor.scrollIntoViewIfNeeded();
      const geometry = await anchor.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const card = el.closest("nav").getBoundingClientRect();
        return { x: rect.left, right: rect.right, height: rect.height, cardLeft: card.left, cardRight: card.right, viewport: innerWidth, scroll: el.scrollWidth, client: el.clientWidth };
      });
      assert.ok(geometry.height >= 44 && geometry.x >= 0 && geometry.right <= geometry.viewport + 1 &&
        geometry.x >= geometry.cardLeft && geometry.right <= geometry.cardRight + 1 && geometry.scroll <= geometry.client + 1,
      `Link clipped or too small at ${width}px: ${JSON.stringify(geometry)}`);
      await anchor.focus();
      assert.ok(await anchor.evaluate((el) => document.activeElement === el && getComputedStyle(el).outlineStyle !== "none"),
        "Keyboard focus is not visibly indicated");
      const popupPromise = page.waitForEvent("popup");
      await anchor.press("Enter");
      const popup = await popupPromise;
      await popup.waitForURL(url);
      assert.equal(await popup.evaluate(() => window.opener), null);
      assert.ok(captured.includes(url), "The intercepted navigation must match the expected endpoint");
      await popup.close();
    }
    if (width === 1440) {
      const cell = page.locator(`.ikg-day[data-date="${missingDate}"]`);
      await cell.waitFor({ state: "visible" });
      await cell.click();
      const modal = page.locator("#ikg-day-modal.open");
      const action = modal.getByRole("link", { name: /Missed Clock In \/ Out Request/ });
      await action.waitFor({ state: "visible" });
      assert.equal(await action.getAttribute("href"), portal);
      await page.locator("#dm-close-btn").click();
      const warning = page.locator("#ikg-missing-days-card .ikg-miss-group").filter({ hasText: missingDate });
      await warning.getByRole("link", { name: /Missed Clock In \/ Out Request/ }).waitFor({ state: "visible" });
      assert.equal(await warning.getByRole("link").count(), 1);
    }
    await page.locator("#tab-pto").click();
    const leave = page.locator("#ikg-pto-pane").getByRole("link", { name: /Apply for leave on Deel/ });
    await leave.waitFor({ state: "visible" });
    await leave.scrollIntoViewIfNeeded();
    assert.equal(await leave.getAttribute("href"), deel);
    const box = await leave.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1, "PTO link outside the viewport");
    await page.locator("#tab-cal").click();
    await card.waitFor({ state: "visible" });
    assert.deepEqual(errors, [], "Uncaught browser errors");
    console.log(`PASS ${width}px / PTO ${synced ? "synced" : "empty"}: user navigation, anchor safety, keyboard focus, PTO and calendar`);
  } finally {
    await context.close();
  }
}
