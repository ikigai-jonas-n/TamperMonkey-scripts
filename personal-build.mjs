// Compile the existing domain and UI, deliberately excluding all sign-in and token bridges.
import {readFileSync, mkdirSync, writeFileSync} from "node:fs";
import {Script} from "node:vm";
const read = name => readFileSync(new URL(name,import.meta.url),"utf8");
const source = read("IKG-attendance.user.js");
function part(start,end) {
  const a=source.indexOf(start), b=source.indexOf(end,a);
  if(a<0 || b<=a || source.lastIndexOf(start)!==a) throw Error("Review shared UI boundary "+start);
  return source.slice(a,b);
}
const core=part("const APP_VER =","const DEEL_HUNT_COOLDOWN_MS")
  .replace(/const API_BASE = .*;/,"") +
  part("const deelDailyHours =","const syncDeelBalances =")+
  part("const ensureHolidaysSecured =",'[["set-autopilot-attendance"')
    .replace(/<div class="ikg-card-title">Sign-in autopilot[\s\S]*?<\/label>\s*<label[\s\S]*?<\/label>/,
      "<strong>Personal deployment</strong>Sync runs hourly on your Worker. Alarms require an open tab. Overrides stay on this device.")+
  part('dmOverlay.addEventListener("click"', "let hasAutoSynced = false;");
const bundle=read("personal-client.js").replace("/* SHARED UI */",()=>core);
if(/IKG_Token_Found|IKG_DEEL_TOKEN|document\.cookie|GM_openInTab|unsafeWindow|execute-api/.test(bundle)) throw Error("Browser integration leaked into build");
new Script(bundle);
mkdirSync("personal-dist",{recursive:true});
writeFileSync("personal-dist/app.js",bundle);
writeFileSync("personal-dist/index.html",read("personal.html"));
writeFileSync("personal-dist/app.webmanifest",JSON.stringify({name:"Personal attendance",short_name:"Attendance",start_url:"/",display:"standalone",theme_color:"#10151e",background_color:"#10151e"}));
