import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import "./personal-build.mjs";
const pw=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser=await pw[process.env.BROWSER||"chromium"].launch();
try {
  for(const width of [390,320,1440]){
    const page=await browser.newPage({timezoneId:"Asia/Taipei",...(process.env.BROWSER==="firefox"?{}:{isMobile:width<700}),viewport:{width,height:844},hasTouch:true});
    const errors=[];
    page.setDefaultTimeout(8000);
    page.on("pageerror",e=>{console.error(e.message,e.stack); errors.push(e.message);});
    const origin="https://fixture.invalid";
    const date="2026-08-04", startTime=Date.parse(date+"T08:44:00+08:00");
    let calls=0;
    await page.clock.setFixedTime(new Date("2026-08-17T12:00:00+08:00"));
    await page.route("**/*",route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.pathname.startsWith("/api/")) console.log(width,u.pathname);
      if(u.origin!==origin) {
        assert.ok(!req.headers().authorization);
        if(u.hostname==="cdn.jsdelivr.net")return route.fulfill({json:[{date:"20260101",isHoliday:true}]});
        return route.fulfill({status:503,body:""});
      }
      if(u.pathname.startsWith("/api/")){
        assert.equal(req.method(),"POST");
        if(req.headers().authorization!=="Bearer demo")return route.fulfill({status:401,body:""});
        if(u.pathname==="/api/day/"+date) calls++;
        const updated=Date.parse("2026-08-17T11:44:00+08:00");
        return route.fulfill({json:{records:[{PK:date,startTime,endTime:startTime+(calls>1?9*3600000:6000)}],updated,failed:calls===1,
          extra:{asOf:updated,hr:[],leave:[],details:[],overtime:[],entitlements:[]}}});
      }
      if(u.pathname==="/" || u.pathname==="/app.js")return route.fulfill({contentType:u.pathname==="/"?"text/html":"application/javascript",body:readFileSync("personal-dist/"+(u.pathname==="/"?"index.html":"app.js"))});
      return route.abort();
    });
    await page.goto(origin);
    page.on("console",m=>{if(m.text().startsWith("INPUT"))console.log(m.text())});
    await page.evaluate(()=>{for(const type of ["click","touchend","pointerdown"])document.addEventListener(type,e=>console.log("INPUT",e.type,e.target.id,e.target.className),true);});
    await page.tap("#unlock");
    await page.waitForSelector("main [role=alert]:not(:empty)");
    await page.fill("#key","demo");
    await page.tap("#unlock");
    await page.tap('.ikg-day[data-date="'+date+'"]');
    await page.waitForTimeout(450);
    await page.tap("#dm-refresh");
    await page.waitForTimeout(350);
    console.log(await page.textContent("#dm-office-status"),calls);
    await page.waitForSelector('#dm-office-status:has-text("failed")');
    await page.tap("#dm-refresh");
    await page.waitForSelector('#dm-office-status:has-text("checked")');
    assert.equal(calls,2);
    assert.match(await page.innerText("#dm-day-overview"),/17:44/);
    await page.tap("#dm-close-btn");
    for(const tab of ["pto","overtime","stats","audit","rules","settings","cal"]) await page.tap("#tab-"+tab);
    assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/IKG_ATTENDANCE_CACHE|Bearer demo|IKG_DEEL_PTO_LIST/);
    await page.tap("#lock");
    await page.waitForSelector("#unlock");
    assert.deepEqual(errors,[]);
    console.log("PASS standalone",width,"lock, refresh, restore, tabs, phone storage");
    await page.close();
  }
}finally{await browser.close();}
