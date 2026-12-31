import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {timingSafeEqual} from "node:crypto";
import {readFileSync} from "node:fs";
import worker,{sync} from "./personal-worker.mjs";
crypto.subtle.timingSafeEqual ??= timingSafeEqual;
const origin="https://example.invalid", date="2026-09-04";
const now=Date.parse(date+"T15:59:59Z");
function setup(t){
  const db=new DatabaseSync(":memory:");
  db.exec(readFileSync("personal-schema.sql","utf8"));
  t.after(()=>db.close());
  const env={ACCESS_KEY:"a".repeat(50),OWNER:"owner",OFFICE_AUTH:"office-only",OFFICE_ORIGIN:origin,DB:{
    prepare(sql){
      const stmt=db.prepare(sql);
      return {all:()=>({results:stmt.all()}),bind:(...args)=>({run:()=>({meta:stmt.run(...args)})})};
    }
  }};
  const api=(path="load",key=env.ACCESS_KEY,from=origin)=>worker.fetch(new Request(origin+"/api/"+path,
    {method:"POST",headers:{Origin:from,Authorization:"Bearer "+key}}),env);
  const row={PK:date,SK:env.OWNER,startTime:now-3600000,endTime:now,ignored:"private"};
  const calls=[];
  let response={records:[row]};
  t.mock.method(globalThis,"fetch",async(url,opts)=>{
    assert.equal(opts.redirect,"manual");
    assert.equal(opts.headers.authorization,env.OFFICE_AUTH);
    const p=new URL(url).searchParams;
    calls.push([p.get("from"),p.get("to")]);
    return Response.json(p.get("from")<=date && p.get("to")>date ? response : {records:[]});
  });
  return {env,api,row,calls,set:data=>response=data};
}
test("scheduled handler requires no device and uses Taipei midnight and seven bounded ranges",async t=>{
  const {env,api,calls}=setup(t);
  t.mock.method(Date,"now",()=>now);
  await worker.scheduled({},env);
  assert.equal(calls.length,7);
  assert.deepEqual(calls[0],["2026-08-22","2026-09-05"]);
  assert.equal(calls.at(-1)[0],"2026-06-06");
  const res=await api();
  assert.match(res.headers.get("cache-control"),/no-store/);
  const data=await res.json();
  assert.equal(data.records.length,1);
  assert.doesNotMatch(JSON.stringify(data),/owner|private|office-only/);
  await sync(env,undefined,now+1000);
  assert.equal(calls[7][1],"2026-09-06");
});
test("unauthorized, foreign origin, unconfigured and alternate owner fail closed",async t=>{
  const {api,env,calls}=setup(t);
  assert.equal((await api("sync","bad")).status,401);
  assert.equal((await api("sync",env.ACCESS_KEY,"https://foreign.invalid")).status,403);
  assert.equal((await api("day/2025-02-31")).status,400);
  assert.equal(calls.length,0);
  await sync(env,undefined,now);
  env.OWNER="new";
  assert.equal((await api()).status,503);
  delete env.OWNER;
  assert.equal((await api()).status,503);
});
test("partial, missing, malformed and cross-owner reads preserve the last good snapshot",async t=>{
  const {api,env,row,set}=setup(t);
  await sync(env,undefined,now);
  const prior=await (await api()).text();
  for(const data of [{records:[]},{records:[row,row]},{records:[{...row,SK:"other"}]},
    {records:[{...row,endTime:null}]},{records:[row],hasMore:true},{error:true},{records:[{...row,startTime:-1}]}]){
    set(data);
    await assert.rejects(sync(env,undefined,now+1));
    assert.equal(await (await api()).text(),prior);
  }
});
test("targeted refresh writes a single day, rejects stale writers and preserves history time",async t=>{
  const {env,api,calls,row}=setup(t);
  await sync(env,undefined,now);
  row.endTime++;
  await sync(env,date,now+10);
  assert.deepEqual(calls.at(-1),[date,"2026-09-05"]);
  await assert.rejects(sync(env,date,now+2));
  const data=await (await api()).json();
  assert.equal(data.updated,now);
  assert.equal(data.records[0].endTime,now+1);
});
test("supplement owner and completeness checked independently of Office",async t=>{
  const {env,api}=setup(t);
  env.EXPORT_URL="https://feed.invalid/";
  env.EXPORT_AUTH="export-only";
  const extra={owner:"owner",asOf:now,complete:true,hr:[],details:[],leave:[],overtime:[],entitlements:[]};
  const fixture=fetch;
  t.mock.method(globalThis,"fetch",async (u,o)=>new URL(u).hostname==="feed.invalid"?Response.json(extra):fixture(u,o));
  await sync(env,undefined,now);
  extra.owner="other";
  await assert.rejects(sync(env,undefined,now+1));
  const result=await (await api()).json();
  assert.equal(result.extra.asOf,now);
  assert.equal(result.updated,now+1);
});
