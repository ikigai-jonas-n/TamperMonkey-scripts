"use strict";
const select = id=>document.getElementById(id);
async function request(key,path) {
  const res=await fetch("/api/"+path,{method:"POST",cache:"no-store",credentials:"omit",
    headers:{Authorization:"Bearer "+key},redirect:"error",signal:AbortSignal.timeout(85000)});
  if (!res.ok) throw Error("Access or configuration failed");
  return res.json();
}
select("key").onkeydown=e=>{if(e.key==="Enter") select("unlock").click();};
select("unlock").onclick=async function(){
  this.disabled=true;
  const key=select("key").value;
  let snapshot;
  try { snapshot=await request(key,"load"); }
  catch {
    document.querySelector("main p[role]").textContent="Unable to unlock. Check your key, connection and Worker setup.";
    this.disabled=false;
    return;
  }
  document.querySelector("main").remove();
  select("lock").hidden=select("personal").hidden=false;
  select("lock").onclick=()=>location.reload();
  start(key,snapshot);
};
function start(key,initial) {
  // Provider records are memory-only on the phone. Preferences and manual edits stay local.
  const memory=new Map();
  const transient=k=>/^IKG_(ATTENDANCE_CACHE|DAY_NOTES|AGGREGATE_CACHE|DEEL_|OFFICE_CHECKS)/.test(k);
  const localStorage={
    getItem:k=>transient(k)?memory.get(k)??null:window.localStorage.getItem(k),
    setItem:(k,v)=>transient(k)?memory.set(k,String(v)):window.localStorage.setItem(k,v),
    removeItem:k=>transient(k)?memory.delete(k):window.localStorage.removeItem(k)
  };
  const IkgLog={debug(){},info(){},warn(){},error(){}};
  const GM_info={script:{version:"Web"}}, authToken=true;
  const GM_addStyle=css=>{const style=document.createElement("style");style.textContent=css;document.head.append(style);};
  const triggerConfetti=()=>{};
  const gmRequest=async(type,label,opt)=>{
    if(type==="asset") return;
    try {
      const res=await fetch(opt.url,{credentials:"omit",referrerPolicy:"no-referrer",signal:AbortSignal.timeout(10000)});
      opt.onload({status:res.status,responseText:await res.text()});
    } catch { opt.onerror?.(); }
  };
  /* SHARED UI */
    const btn=select("ikg-btn-fetch"), refresh=select("dm-refresh");
    let busy=false, last=initial;
    function showOfficeStatus(date){
      const limit=date>officeDate(Date.now()) || date<officeDate(Date.now(),-90);
      refresh.disabled=busy || limit;
      select("dm-office-status").textContent=limit?"Outside office window":busy?"Checking…":"Office · personal Worker";
    }
    function apply(data) {
      const store=(k,v)=>localStorage.setItem(k,JSON.stringify(v));
      const cache={};
      for(const row of data.records) fillCacheGaps(row.PK,row.PK,[row],cache);
      const extra=data.extra;
      if(extra) {
        for(const {date,records,requests} of extra.hr) {
          const {punches}=IkgWorkRules.classifyGasPunches(records,requests,date);
          cache[date]=withResolvedPunches(date,{...cache[date],gasPunches:punches,gasSynced:true,gasSchemaVer:GAS_SCHEMA_VER,gasCheckedAt:extra.asOf});
        }
        const list=toDeelPtoList(extra.leave,Object.fromEntries(extra.details.map(d=>[d.id,d])));
        store(DAY_NOTES_KEY,buildDeelDayNotes(list));
        store(DEEL_PTO_LIST_KEY,{requests:list,syncedAt:extra.asOf});
        store(DEEL_OVERTIME_LIST_KEY,{requests:extra.overtime,syncedAt:extra.asOf});
        store(DEEL_BALANCES_KEY,{entitlements:extra.entitlements,syncedAt:extra.asOf});
      } else for(const k of [DAY_NOTES_KEY,DEEL_PTO_LIST_KEY,DEEL_OVERTIME_LIST_KEY,DEEL_BALANCES_KEY]) localStorage.removeItem(k);
      store(CACHE_KEY,cache);
      window.ikgUpdatedDates?.clear();
      const age=t=>t?(Date.now()-t>7200000?"Stale · ":"")+new Date(t).toLocaleString():"Pending";
      select("personal").textContent="Office history · "+age(data.updated)+" · "+(extra?"HR + Deel · "+age(extra.asOf):"HR + Deel disconnected · totals partial");
      renderCalendar();
      if(activeTab==="stats") renderAnalytics(cache);
      if(activeTab==="audit") renderAudit(cache);
      if(activeTab==="pto") renderPtoTab();
      if(activeTab==="overtime") renderOvertimeTab();
      if(activeModalDate && dmModal.classList.contains("open")) renderDayModalContent(activeModalDate);
      last=data;
    }
    async function reload(path){
      if(busy) return;
      busy=btn.disabled=refresh.disabled=true;
      btn.textContent="Checking…";
      let ok=false;
      try {
        const result=await request(key,path);
        apply(result);
        ok=!result.failed;
      } catch { /* preserve current view */ }
      finally {
        busy=btn.disabled=false;
        btn.textContent="Manual Sync Data";
        if(activeModalDate) {
          showOfficeStatus(activeModalDate);
          if(path==="day/"+activeModalDate) select("dm-office-status").textContent=ok?"Office checked":"Refresh failed · saved punches kept";
        }
        updateHeaderStatus(ok?"Worker connected":"Sync incomplete · retry",ok?"var(--success)":"var(--warn)");
        if(!ok) select("personal").textContent="Sync incomplete · last available data shown";
      }
    }
    btn.disabled=false;
    btn.onclick=()=>reload("sync");
    refresh.onclick=()=>reload("day/"+activeModalDate);
    apply(initial);
    if(!last.updated || Date.now()-last.updated>7200000) reload("sync");
    document.addEventListener("visibilitychange",()=>{if(!document.hidden) reload("load");});
    window.addEventListener("online",()=>reload("load"));
    setInterval(()=>{if(!document.hidden)reload("load");},300000);
  }
  buildUI();
}
