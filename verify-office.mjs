// Run with Playwright available. No live requests, credentials or attendance writes.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const source=readFileSync(new URL("IKG-attendance.user.js",import.meta.url),"utf8");
const version=source.match(/@version\s+(\S+)/)[1], schema=source.match(/const APP_VER = "([^"]+)"/)[1];
const cacheKey="IKG_ATTENDANCE_CACHE_"+schema, checksKey="IKG_OFFICE_CHECKS_"+schema;
const day="2026-08-04", start=Date.parse(day+"T08:44:00+08:00"), end=start+9*3600000;
const root="https://office-fixture.invalid/";
const browser=await chromium.launch({headless:true});
try {
  for (const width of [1440,390,320]) {
    const ctx=await browser.newContext({timezoneId:"Asia/Taipei",viewport:{width,height:844},serviceWorkers:"block"});
    const page=await ctx.newPage(), errors=[], requests=[];
    page.on("pageerror",e=>{ errors.push(e.message); console.error(e.message); });
    page.setDefaultTimeout(12000);
    let mode="auto";
    await ctx.route("**/*",async route=>{
      const u=new URL(route.request().url());
      if(u.href===root)return route.fulfill({contentType:"text/html",body:"<!doctype html><html><head></head><body></body></html>"});
      if(u.pathname==="/attendance/range"){
        assert.equal(route.request().method(),"GET");
        const from=u.searchParams.get("from"), to=u.searchParams.get("to");
        requests.push([from,to]);
        if(mode==="error")return route.fulfill({status:503,json:{records:[]}});
        const records=from<=day && day<to && mode!=="omitted" ? [{PK:day,startTime:start,endTime:mode==="manual"?end+60000:end,workHours:9}] : [];
        return route.fulfill({json:{records}});
      }
      await route.fulfill({status:503,body:"fixture"});
    });
    await page.clock.install({time:new Date("2026-08-17T10:00:00+08:00")});
    await page.goto(root);
    await page.evaluate(({schema,version,day,start,cacheKey})=>{
      const set=(key,val)=>localStorage.setItem(key,JSON.stringify(val));
      set(cacheKey,{[day]:{officeIn:start,officeOut:start+6000,startTime:start,endTime:start+6000,gasSchemaVer:2,gasSynced:true,gasPunches:[],workHours:.001667},"2025-01-01":{workHours:7}});
      set("IKG_HOLIDAYS_2026",{"2026-01-01":"fixture"});
      set("IKG_APP_SETTINGS_"+schema,{autoSetAlarm:false,soundType:"classic",syncDays:7});
      set("IKG_ALARM_SOUND_MIGRATION",{version:1,previous:"classic",decided:true});
      set("IKG_LAST_UNIVERSAL_SYNC_TIME_"+schema,Date.now());
      const data=new Map([["IKG_AUTOPILOT",{attendance:false,deel:false}]]);
      window.GM_getValue=(key,fallback)=>data.get(key)??fallback;
      window.GM_setValue=(key,val)=>data.set(key,val);
      window.GM_info={script:{version}};
      window.GM_addStyle=css=>{const style=document.createElement("style");style.textContent=css;document.head.append(style);};
      window.GM_xmlhttpRequest=opts=>{queueMicrotask(()=>opts.onload?.({status:503,responseText:"",responseHeaders:""}));return {abort(){}};};
      window.GM_addValueChangeListener=()=>1;
      window.GM_removeValueChangeListener=()=>{};
      window.GM_openInTab=()=>{throw Error("Unexpected external tab");};
      window.unsafeWindow=window;
    },{schema,version,day,start,cacheKey});
    await page.addScriptTag({content:source});
    const cell=page.locator('.ikg-day[data-date="'+day+'"]');
    await cell.waitFor({state:"visible"});
    await cell.click();
    const btn=page.locator("#dm-refresh"), status=page.locator("#dm-office-status");
    await btn.waitFor({state:"visible"});
    assert.match(await status.innerText(),/Under 1 min/);
    if(width===1440)await page.clock.fastForward(23000);
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent("IKG_Token_Found",{detail:"offline-fixture"})));
    await page.clock.fastForward(5500);
    await page.waitForFunction(({checksKey})=>Object.keys(JSON.parse(localStorage.getItem(checksKey)||"{}")).length===91,{checksKey});
    const value=()=>page.evaluate(({cacheKey,day})=>JSON.parse(localStorage.getItem(cacheKey))[day].endTime,{cacheKey,day});
    assert.equal(await value(),end);
    assert.equal(requests.length,7);
    assert.match(await page.locator("#dm-day-overview").innerText(),/17:44:00/);
    await page.waitForTimeout(350);
    const box=await btn.boundingBox();
    assert.ok(box.height>=44 && box.x>=0 && box.x+box.width<=width+1,JSON.stringify(box));
    const click=async()=>{await btn.focus();await btn.press("Enter");await page.waitForFunction(()=>!document.querySelector("#dm-refresh").disabled);};
    mode="error";await click();
    assert.match(await status.innerText(),/failed/i);
    assert.equal(await value(),end);
    mode="omitted";await click();
    assert.match(await status.innerText(),/Incomplete/);
    assert.equal(await value(),end);
    mode="manual";await click();
    assert.deepEqual(requests.at(-1),[day,"2026-08-05"]);
    assert.equal(await value(),end+60000);
    assert.match(await page.locator("#dm-day-overview").innerText(),/17:45:00/);
    assert.equal(await page.evaluate(k=>JSON.parse(localStorage.getItem(k))["2025-01-01"].workHours,cacheKey),7);
    // Force a failed refresh, then let the retry scheduler recover without
    // another button click. The original record must survive while offline.
    mode="error";await click();
    assert.equal(await value(),end+60000);
    mode="auto";
    await page.clock.fastForward(305000);
    await page.waitForFunction(({cacheKey,day,end})=>JSON.parse(localStorage.getItem(cacheKey))[day].endTime===end,{cacheKey,day,end});
    assert.match(await status.innerText(),/Office checked/);
    assert.deepEqual(errors,[]);
    console.log("PASS",width,"automatic recovery, preserved archive, HTTP and omission, keyboard, targeted refresh and modal repaint");
    await ctx.close();
  }
} finally { await browser.close(); }
