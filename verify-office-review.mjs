import {createRequire} from "node:module";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const file=new URL("PR-review-office-recovery.html",import.meta.url);
const source=readFileSync(new URL("IKG-attendance.user.js",import.meta.url));
const blob=createHash("sha1").update("blob "+source.length+"\0").update(source).digest("hex");
assert.ok(readFileSync(file,"utf8").includes('name="review-source-blob" content="'+blob+'"'));
const browser=await chromium.launch();
try {
 for(const width of [1440,390,320]){
  const page=await browser.newPage({viewport:{width,height:840}});
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route(/^https?:/,route=>{errors.push("external request");return route.abort()});
  await page.goto(file.href);
  const check=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await check();
  for(const mode of ["success","missing","offline","auth","old"]){
   await page.selectOption("#scenario",mode);
   if(mode==="old")assert.ok(await page.isDisabled("#dm-refresh"));
   else {
     await page.click("#dm-refresh");
     await page.waitForFunction(()=>!document.querySelector("#dm-refresh").disabled);
     assert.equal(await page.innerText("#out"),mode==="success"?"17:44:00":"08:44:06");
   }
   await check();
  }
  await page.click("#batch");assert.match(await page.innerText("#count"),/^14 /);
  await page.click("#resume");assert.match(await page.innerText("#count"),/^91 /);
  await page.click("#restart");assert.match(await page.innerText("#count"),/^0 /);
  await page.selectOption("#scenario","success");await page.click("#run");
  await page.waitForFunction(()=>document.querySelector("#out").textContent==="17:44:00");
  await page.click("#reset");assert.equal(await page.innerText("#out"),"08:44:06");
  await check();assert.deepEqual(errors,[]);
  console.log("PASS review",width,"all refresh states, interruption, reset, no horizontal overflow");
  await page.close();
 }
}finally{await browser.close()}
