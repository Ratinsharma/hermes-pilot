/** Informational checks. Does not access user documents or change the desktop. */
import {DesktopAdapter} from '../src/desktop-adapter.mjs';
import {HermesClient} from '../src/hermes-client.mjs';
const desktop=new DesktopAdapter({allowedApps:(process.env.DESKTOP_ALLOWED_APPS||'').split(',').filter(Boolean)});
const checks={node:process.version,platform:process.platform,arch:process.arch,
  allowedDesktopApps:desktop.allowedApps(),hermesKeyConfigured:!!process.env.HERMES_API_TOKEN,
  desktopInstalled:false,desktopPermissionsReady:false,hermesPlannerRestricted:false};
try{const s=await desktop.status();checks.desktopInstalled=!!s.ok;checks.desktopPermissionsReady=s.ok&&s.data?.permissions?.accessibility?.state==='granted';}
catch(e){checks.desktopMessage=String(e.code||e.message||e).slice(0,130);}
if(checks.hermesKeyConfigured){
  try{const c=new HermesClient({baseURL:process.env.HERMES_API_URL||'http://127.0.0.1:8642',token:process.env.HERMES_API_TOKEN});const h=await c.health();checks.hermesPlannerRestricted=h.ok&&h.plannerToolsDisabled;}
  catch(e){checks.hermesMessage=String(e.message||e).slice(0,130);}
}
console.log(JSON.stringify(checks,null,2));
console.log('This check does not demonstrate browser E2E, global desktop interruption or production safety.');
