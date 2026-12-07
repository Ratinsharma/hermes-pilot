import test from 'node:test';
import assert from 'node:assert/strict';
import {HermesClient} from '../src/hermes-client.mjs';
const ref='@s8f3k2p9:e5',app='Notes';
const snapshot={app,data:{tree:[{ref,role:'textbox',name:'Draft',value:''}]}};
const clientFor=action=>new HermesClient({token:'local-test-only',fetchImpl:async url=>({ok:true,json:async()=>{
 if(url.endsWith('/v1/toolsets'))return {data:[]};
 if(url.endsWith('/v1/models'))return {data:[{id:'hermes-agent'}]};
 return {choices:[{message:{content:JSON.stringify(action)}}]};
}})});
test('desktop planner accepts only observed current-app accessibility references',async()=>{
 const client=clientFor({kind:'set-value',app,ref,text:'Follow-up draft'});
 const step=await client.planDesktop({task:'Draft message',snapshot,allowedApps:['Notes']});
 assert.deepEqual({kind:step.kind,app:step.app,ref:step.ref,text:step.text},{kind:'set-value',app,ref,text:'Follow-up draft'});
});
test('desktop planner blocks hallucinated refs and arbitrary apps',async()=>{
 const forged=clientFor({kind:'click',app,ref:'@forged:e99'});
 await assert.rejects(forged.planDesktop({task:'Click',snapshot,allowedApps:['Notes']}),/REF_NOT_IN_CURRENT_SNAPSHOT/);
 const appSwap=clientFor({kind:'click',app:'Terminal',ref});
 await assert.rejects(appSwap.planDesktop({task:'Click',snapshot,allowedApps:['Notes']}),/DESKTOP_APP_NOT_ALLOWLISTED/);
});
