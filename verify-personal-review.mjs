import {createRequire} from "node:module";
import assert from "node:assert/strict";
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||"playwright");
const browser=await chromium.launch();
try {
  for(const width of [320,390,1440]){
    const p=await browser.newPage({viewport:{width,height:840},hasTouch:true});
    const errors=[];
    p.on("pageerror",e=>errors.push(e.message));
    await p.goto(new URL("PR-review-personal.html",import.meta.url).href);
    for(let i=0;i<7;i++){
      await p.locator("nav button").nth(i).tap();
      assert.equal(await p.locator("section:visible").count(),1);
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    }
    await p.tap("#next");
    await p.tap("#next");
    await p.tap("#act");
    await p.tap("#expire");
    assert.match(await p.innerText("output"),/failed/);
    await p.tap("#act");
    assert.match(await p.innerText("#time"),/17:44/);
    await p.tap("#reset");
    await p.tap("#closed");
    assert.equal(await p.innerText("#time"),"");
    await p.tap("#act");
    assert.match(await p.innerText("#time"),/17:44/);
    await p.tap("#prev");
    await p.tap("#all");
    assert.equal(await p.locator("section:visible").count(),7);
    assert.deepEqual(errors,[]);
    console.log("PASS review navigation and synthetic actions",width);
    await p.close();
  }
}finally{await browser.close();}
