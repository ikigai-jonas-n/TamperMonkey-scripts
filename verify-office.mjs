// Run with Playwright available. No live requests, credentials or attendance writes.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const {chromium,firefox}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const source=readFileSync(new URL("IKG-attendance.user.js",import.meta.url),"utf8");
const version=source.match(/@version\s+(\S+)/)[1], schema=source.match(/const APP_VER = "([^"]+)"/)[1];
const cacheKey="IKG_ATTENDANCE_CACHE_"+schema, checksKey="IKG_OFFICE_CHECKS_"+schema;
const day="2026-08-04", start=Date.parse(day+"T08:44:00+08:00"), end=start+9*3600000;
const root="https://office-fixture.invalid/";
const browser=await (process.env.BROWSER==="firefox"?firefox:chromium).launch({headless:true});
try {
  for (const width of [1440,390,320]) {
    const ctx=await browser.newContext({hasTouch:width<700,...(process.env.BROWSER==="firefox"?{}:{isMobile:width<700}),timezoneId:"Asia/Taipei",viewport:{width,height:844},serviceWorkers:"block"});
    const page=await ctx.newPage(), errors=[], requests=[];
    page.on("pageerror",e=>{ errors.push(e.message); console.error(e.message); });
    page.setDefaultTimeout(12000);
    let mode="auto";
    await ctx.route("**/*",async route=>{
      const u=new URL(route.request().url());
      if(u.href===root)return route.fulfill({contentType:"text/html",body:"<!doctype html><html><head><meta name=viewport content=width=device-width></head><body></body></html>"});
      if(u.pathname==="/attendance/range"){
        assert.equal(route.request().method(),"GET");
        const from=u.searchParams.get("from"), to=u.searchParams.get("to");
        requests.push([from,to]);
        if(mode==="interrupt" && requests.length===3)return route.abort();
        if(mode==="error")return route.fulfill({status:503,json:{records:[]}});
        const records=from<=day && day<to && mode!=="omitted" ? [{PK:day,startTime:start,endTime:mode==="manual"?end+60000:end,workHours:9}] : [];
        return route.fulfill({json:{records}});
      }
      await route.fulfill({status:503,body:"fixture"});
    });
    await page.clock.install({time:new Date("2026-08-17T10:00:00+08:00")});
    await page.goto(root);
    const installBoundary=({schema,version,day,start,cacheKey,seed})=>{
      const set=(key,val)=>localStorage.setItem(key,JSON.stringify(val));
      if(seed)set(cacheKey,{[day]:{officeIn:start,officeOut:start+6000,startTime:start,endTime:start+6000,gasSchemaVer:2,gasSynced:true,gasPunches:[],workHours:.001667},"2025-01-01":{workHours:7}});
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
    };
    await page.evaluate(installBoundary,{schema,version,day,start,cacheKey,seed:true});
    await page.addScriptTag({content:source});
    const cell=page.locator('.ikg-day[data-date="'+day+'"]');
    await cell.waitFor({state:"visible"});
    if(width<700)await cell.tap();else await cell.click();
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
    const click=async()=>{if(width<700)await btn.tap();else {await btn.focus();await btn.press("Enter");}await page.waitForFunction(()=>!document.querySelector("#dm-refresh").disabled);};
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
    if(width===1440){
      // Simulate an installation with old checks after a four-month absence.
      // Interrupt request three, close the page and reuse only persistent storage.
      const openAgain=async(time)=>{
        const tab=await ctx.newPage();
        tab.on("pageerror",e=>errors.push(e.message));
        tab.setDefaultTimeout(12000);
        await tab.clock.install({time:new Date(time)});
        await tab.goto(root);
        await tab.evaluate(installBoundary,{schema,version,day,start,cacheKey,seed:false});
        await tab.addScriptTag({content:source});
        await tab.evaluate(()=>window.dispatchEvent(new CustomEvent("IKG_Token_Found",{detail:"offline-fixture"})));
        return tab;
      };
      await page.evaluate(key=>{
        const checks=JSON.parse(localStorage.getItem(key));
        for(const date of Object.keys(checks))checks[date]-=120*86400000;
        localStorage.setItem(key,JSON.stringify(checks));
      },checksKey);
      await page.close();
      requests.length=0;mode="interrupt";
      const interrupted=await openAgain("2026-08-17T12:00:00+08:00");
      await interrupted.waitForFunction(()=>document.querySelector("#ikg-header-status").innerText.includes("Office incomplete"));
      assert.equal(requests.length,3);
      assert.equal(await interrupted.evaluate(k=>Object.keys(JSON.parse(localStorage.getItem(k))).length,checksKey),28);
      await interrupted.close();
      requests.length=0;mode="auto";
      const reopened=await openAgain("2026-08-17T13:00:00+08:00");
      await reopened.waitForFunction(k=>Object.keys(JSON.parse(localStorage.getItem(k)||"{}")).length===91,checksKey);
      console.log("Reopened request ranges",JSON.stringify(requests));
      assert.ok(requests.every(([from,to])=>!(from<="2026-07-28" && "2026-07-28"<to)),"Previously saved historical batch was unnecessarily repeated");
      assert.equal(await reopened.evaluate(k=>JSON.parse(localStorage.getItem(k))["2025-01-01"].workHours,cacheKey),7);
      console.log("PASS closed page after two batches and resumed from disk on reopening");
    }
    assert.deepEqual(errors,[]);
    console.log("PASS",width,"automatic recovery, preserved archive, HTTP and omission, keyboard or touch, targeted refresh and modal repaint");
    await ctx.close();
  }
} finally { await browser.close(); }
