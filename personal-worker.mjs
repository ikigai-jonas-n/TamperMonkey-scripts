// One D1 database per owner. No request can supply a provider, subject or record.
const day = (ms, offset = 0) => new Date(ms + 28800000 + offset * 86400000).toISOString().slice(0,10);
function requireValid(ok) {
  if (!ok) throw Error("Invalid or incomplete provider response");
}
function config(env) {
  requireValid(env.DB && env.OWNER?.trim() && env.ACCESS_KEY?.length >= 43 && env.OFFICE_AUTH);
}
async function read(url, headers) {
  const u = new URL(url);
  requireValid(u.protocol === "https:" && !u.username && !u.password);
  const res = await fetch(u, {headers, redirect:"error", signal:AbortSignal.timeout(8000)});
  requireValid(res.ok);
  const data = await res.json();
  requireValid(data && !data.error && !data.hasMore && !data.nextToken && !data.LastEvaluatedKey);
  return data;
}
async function saved(env) {
  const {results} = await env.DB.prepare("SELECT * FROM snapshots").all();
  requireValid(results.every(r => r.owner === env.OWNER));
  return Object.fromEntries(results.map(r => [r.source,{updated:r.updated,data:JSON.parse(r.payload)}]));
}
async function save(env, key, time, data, prior) {
  const result = await env.DB.prepare(`INSERT INTO snapshots VALUES(?,?,?,?)
    ON CONFLICT(source) DO UPDATE SET updated=excluded.updated,payload=excluded.payload
    WHERE snapshots.owner=excluded.owner AND snapshots.updated=? AND snapshots.updated<excluded.updated`)
    .bind(key,env.OWNER,time,JSON.stringify(data),prior?.updated ?? -1).run();
  requireValid(result.meta.changes === 1);
}
async function office(env, now, prior, target) {
  const next = {...prior?.data};
  for (const d of Object.keys(next)) if (d < day(now,-90)) delete next[d];
  for (let i=0; i<(target ? 1 : 91); i+=14) {
    const from = target || day(now,-Math.min(i+13,90));
    const to = target ? day(Date.parse(target),1) : day(now,1-i);
    const url = new URL("/attendance/range",env.OFFICE_ORIGIN);
    url.search = new URLSearchParams({from,to});
    const {records} = await read(url,{authorization:env.OFFICE_AUTH,accept:"application/json"});
    requireValid(Array.isArray(records));
    const seen = new Set();
    for (const {PK,SK,startTime,endTime} of records) {
      requireValid(SK === env.OWNER && typeof PK==="string" && day(Date.parse(PK))===PK && PK>=from && PK<=to);
      if (PK===to) continue;
      const valid = v => v == null || (Number.isSafeInteger(v) && v>0 && Number.isFinite(new Date(v).getTime()));
      requireValid(!seen.has(PK) && valid(startTime) && valid(endTime) && (startTime || endTime) &&
        (!startTime || !endTime || endTime>=startTime) &&
        (!next[PK]?.startTime || startTime) && (!next[PK]?.endTime || endTime));
      seen.add(PK);
      next[PK]={PK,startTime,endTime};
    }
    for (const d of Object.keys(next)) requireValid(d<from || d>=to || seen.has(d));
  }
  return next;
}

// A company-approved, owner-scoped JSON export. Never replay browser cookies.
async function supplement(env, now) {
  const data = await read(env.EXPORT_URL,{authorization:env.EXPORT_AUTH});
  requireValid(data.owner===env.OWNER && data.complete===true &&
    Number.isSafeInteger(data.asOf) && data.asOf<=now && now-data.asOf<86400000);
  const {hr,leave,details,entitlements,overtime} = data;
  requireValid([hr,leave,details,entitlements,overtime].every(Array.isArray));
  const dates = new Set();
  for (const row of hr) {
    requireValid(day(Date.parse(row.date))===row.date && row.date>=day(now,-90) && row.date<=day(now) &&
      !dates.has(row.date) && Array.isArray(row.records) && Array.isArray(row.requests));
    dates.add(row.date);
  }
  return {asOf:data.asOf,hr,leave,details,entitlements,overtime};
}
export async function sync(env, target, time=Date.now()) {
  config(env);
  const state = await saved(env);
  const tasks = [async () => {
    const rows = await office(env,time,state.office,target);
    // A targeted read must not advance the full-history watermark.
    await save(env,"office",time,{...rows},state.office);
  }];
  if (!target && env.EXPORT_URL && env.EXPORT_AUTH) tasks.push(async () => {
    const data = await supplement(env,time);
    requireValid(data.asOf >= (state.extra?.data.asOf || 0));
    await save(env,"extra",time,data,state.extra);
  });
  const results = await Promise.allSettled(tasks.map(run=>run()));
  for(const r of results)if(r.status==="rejected")console.warn("Fixture failure",r.reason?.message);
  if (!target && results[0].status==="fulfilled") await save(env,"full",time,true,state.full);
  requireValid(results.every(r=>r.status==="fulfilled"));
}
const headers = {"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer",
  "X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://cdn.jsdelivr.net https://gist.githubusercontent.com; media-src data: blob:; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"};
const reply=(obj,status=200)=>Response.json(obj,{status,headers});
export default {
  async scheduled(event,env) {
    try { await sync(env); } catch { throw Error("Personal sync incomplete. Check provider access and storage."); }
  },
  async fetch(req,env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) {
      const asset=await env.ASSETS.fetch(req);
      const response=new Response(asset.body,asset);
      for(const [key,value] of Object.entries(headers)) response.headers.set(key,value);
      return response;
    }
    try {
      config(env);
      const auth=req.headers.get("Authorization") || "";
      const digest=s=>crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));
      const [a,b]=await Promise.all([digest(auth),digest("Bearer "+env.ACCESS_KEY)]);
      if (!crypto.subtle.timingSafeEqual(a,b)) return reply({error:"Locked"},401);
      if (req.method!=="POST" || req.headers.get("Origin")!==url.origin || url.search) return reply({},403);
      const path=url.pathname;
      const date=path.match(/^\/api\/day\/(\d{4}-\d\d-\d\d)$/)?.[1];
      const now=Date.now();
      if(date) {
        if(!Number.isFinite(Date.parse(date)) || day(Date.parse(date))!==date || date<day(now,-90) || date>day(now)) return reply({},400);
      } else if(!["/api/load","/api/sync"].includes(path)) return reply({},404);
      let failed=false;
      if(path!=="/api/load") {
        try { await sync(env,date); } catch { failed=true; }
      }
      const {office,full,extra}=await saved(env);
      return reply({records:Object.values(office?.data || {}),updated:full?.updated || null,
        extra:env.EXPORT_URL && env.EXPORT_AUTH ? extra?.data : null,failed});
    } catch { return reply({error:"Check deployment configuration"},503); }
  }
};
