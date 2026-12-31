import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('IKG-attendance.user.js', import.meta.url),'utf8');
const slice = (a,b) => src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)+1));
const rules = new Function(slice('// @@work-rules:start','// @@work-rules:end')+'; return IkgWorkRules')();
const window = {};
const sync = new Function('window','IkgWorkRules',[
  src.match(/const toYMD = .*;/)[0], src.match(/const safeFloat = .*;/)[0],
  src.match(/const ATTENDANCE_API_WINDOW_DAYS = .*;/)[0],
  slice('const GAS_SCHEMA_VER =','const TONE_COLORS ='),
  'return { officePlan, officeMerge, officeDate, readOfficeRange };'
].join('\n'))(window,rules);
const now = new Date(2026,7,17,10).getTime(), date = sync.officeDate(now,-13);
const start = new Date(date+'T08:44:00').getTime(), end = start + 9*3600000;
const stale = {officeIn:start,officeOut:start+6000,startTime:start,endTime:start+6000,gasSynced:true,gasSchemaVer:2,gasCheckedAt:now,gasPunches:[]};
const row = {PK:date,startTime:start,endTime:end,workHours:9};
const target = [date];
const all = Array.from({length:91},(_,i)=>sync.officeDate(now,-i));
const fresh = Object.fromEntries(all.map(d=>[d,now]));
const cache = Object.fromEntries(all.map(d=>[d,null]));
const planned = (checks, records=cache, days=0) => sync.officePlan(now,checks,records,days).flat();
test('first run or long absence covers all retrievable dates with bounded batches',()=>{
  const plans=sync.officePlan(now,{},{},7);
  assert.deepEqual(plans.flat().sort(),all.slice().sort());
  assert.ok(plans.every(p=>p.length<=14));
  assert.deepEqual(planned(Object.fromEntries(all.map(d=>[d,now-120*86400000]))).sort(),all.slice().sort());
});
test('fresh caches skip background work, visible today expires in five minutes, opening respects working-day preference',()=>{
  assert.deepEqual(planned(fresh),[]);
  assert.deepEqual(planned({...fresh,[all[0]]:now-300000}),[all[0]]);
  assert.ok(planned(fresh,cache,14).includes(date));
  assert.ok(!planned(fresh,cache,7).includes(date));
});
test('resume only unchecked dates, prioritize a short historical pair, preserve outside-window history',()=>{
  const records={...cache,[date]:stale,[all[60]]:stale};
  const dates=planned({...fresh,[date]:0,[all[60]]:0,[all[75]]:0},records);
  assert.deepEqual(dates.sort(),[date,all[60],all[75]].sort());
  const checks={...fresh,[all[60]]:now-86400000,[all[75]]:now-86400000};
  assert.deepEqual(planned(checks,records),[all[60]]);
});
test('six-second cached pair heals from office authority without a WFH write',()=>{
  const {cache:next,checks}=sync.officeMerge({[date]:stale,archive:{note:'keep'}},{},target,[row],now);
  assert.equal(next[date].endTime,end);
  assert.equal(next[date].workHours,9);
  assert.equal(next[date].gasCheckedAt,now);
  assert.equal(next.archive.note,'keep');
  assert.equal(checks[date],now);
  assert.equal(stale.endTime,start+6000);
});
test('missing rows or partial loss retain prior office punches and remain due',()=>{
  for (const rows of [[],[{...row,endTime:null}]]) {
    const r=sync.officeMerge({[date]:stale},{},target,rows,now);
    assert.deepEqual(r.cache[date],stale);
    assert.ok(!r.checks[date]);
    assert.deepEqual(r.missing,[date]);
  }
});
test('office responses reject HTTP, malformed, paged, and aborted requests without accepting an empty success', async()=>{
  for (const body of [{}, {records:null}, {records:[],hasMore:true}, {records:[],nextToken:'later'}, {records:[],error:'offline'}]) {
    await assert.rejects(sync.readOfficeRange(async()=>Response.json(body),'fixture','fake'));
  }
  for(const status of [401,403,500]) await assert.rejects(sync.readOfficeRange(async()=>new Response('{}',{status}),'fixture','fake'),/HTTP/);
  await assert.rejects(sync.readOfficeRange(async()=>new Response('x'),'fixture','fake'));
  await assert.rejects(sync.readOfficeRange((url,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')))),'fixture','fake',10),/aborted/);
  assert.deepEqual(await sync.readOfficeRange(async()=>Response.json({records:[row]}),'fixture','fake'),[row]);
});
test('late responses, malformed punches and duplicate rows cannot replace good data',()=>{
  for(const rows of [[row,row],[{...row,endTime:'bad'}],[{...row,endTime:start-1}]]) assert.throws(()=>sync.officeMerge({}, {},target,rows,now));
  assert.equal(sync.officeMerge({[date]:stale},{[date]:now+1},target,[row],now).cache[date],stale);
});
test('office refresh preserves HR punches and resolves their later checkout',()=>{
  const prior={...stale,gasPunches:[{kind:'out',time:'19:15:00',source:'wfh'}]};
  const result=sync.officeMerge({[date]:prior},{},target,[{...row,gasPunches:[]}],now).cache[date];
  assert.equal(result.officeOut,end);
  assert.equal(result.endTime,new Date(date+'T19:15:00').getTime());
  assert.equal(result.punchSources.out.source,'wfh');
  assert.deepEqual(result.gasPunches,prior.gasPunches);
});
test('yesterday gets checked again after midnight and seven-day expiry includes oldest retrievable day',()=>{
  const checks={...fresh,[all[1]]:new Date(all[1]+'T23:50').getTime(),[all[90]]:now-7*86400000};
  assert.deepEqual(planned(checks),[all[1],all[90]]);
});
