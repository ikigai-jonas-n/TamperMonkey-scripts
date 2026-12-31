// Local workerd + real D1 binding. Fixed outbound responses, no provider access.
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
const {Miniflare}=createRequire(import.meta.url)(process.env.MINIFLARE_MODULE || "miniflare");
const origin="https://fixture.invalid", key="x".repeat(48);
let calls=0;
const runtime=new Miniflare({
  modules:true,scriptPath:"personal-worker.mjs",compatibilityDate:"2026-01-01",
  d1Databases:["DB"],bindings:{ACCESS_KEY:key,OWNER:"fixture",OFFICE_AUTH:"example",OFFICE_ORIGIN:origin},
  outboundService:async req=>{
    const url=new URL(req.url);
    assert.equal(url.origin,origin);
    assert.equal(req.headers.get("authorization"),"example");
    calls++;
    const PK=url.searchParams.get("from");
    return Response.json({records:[{PK,SK:"fixture",startTime:Date.parse(PK)}]});
  }
});
try {
  const db=await runtime.getD1Database("DB");
  await db.prepare(readFileSync("personal-schema.sql","utf8")).run();
  const service=await runtime.getWorker();
  const scheduled=await service.scheduled({cron:"17 * * * *",scheduledTime:new Date()});
  console.log("scheduled",scheduled.outcome,calls);
  await scheduled.waitUntil;
  const post=secret=>runtime.dispatchFetch(origin+"/api/load",{method:"POST",headers:{Origin:origin,Authorization:"Bearer "+secret}});
  assert.equal((await post("wrong")).status,401);
  const response=await post(key); console.log("result",calls,await response.clone().text());
  assert.equal(response.status,200);
  assert.equal((await response.json()).records.length,7);
  assert.equal(calls,7);
  console.log("PASS workerd scheduled event, D1, denied and authorized reads");
}finally{await runtime.dispose();}
