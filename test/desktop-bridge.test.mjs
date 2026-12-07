import test from 'node:test';
import assert from 'node:assert/strict';
import {LocalBridge} from '../src/bridge.mjs';
const op='c'.repeat(48),agent='d'.repeat(48);
async function boot(desktop,hermes={health:async()=>({ok:true}),planDesktop:async()=>({kind:'done'})}){
 const app=new LocalBridge({operatorToken:op,agentToken:agent,desktop,hermes});const port=await app.listen(0);
 const request=async(role,path,body)=>{
  const r=await fetch(`http://127.0.0.1:${port}/v1${path}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${role==='operator'?op:agent}`,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  return {status:r.status,data:await r.json()};
 };
 return {app,request,close:()=>app.close()};
}
const ref='@s8f3k2p9:e5';
const sampleDesktop={
 allowlist:new Set(['Notes','Calculator']),allowedApps(){return [...this.allowlist]},
 status:async()=>({ok:true}),snapshot:async(app)=>({app,data:{text:`Draft textarea ${ref}`}}),
 execute:async()=>({outcome:'succeeded',observation:'Value verified'})
};
test('desktop control is off by default without explicit app allowlist',async t=>{
 const {request,close}=await boot({allowlist:new Set(),allowedApps:()=>[],status:async()=>({ok:false})});t.after(close);
 assert.equal((await request('operator','/desktop/enable',{app:'Notes'})).status,403);
 assert.equal((await request('operator','/desktop/status')).data.allowedApps.length,0);
});
test('desktop Hermes planning requires exact one-use approval; actor cannot forge result',async t=>{
 const hermes={planDesktop:async()=>({kind:'set-value',app:'Notes',ref,text:'Hello'}),health:async()=>({ok:true})};
 const {request,close}=await boot(sampleDesktop,hermes);t.after(close);
 assert.equal((await request('operator','/desktop/enable',{app:'Notes'})).status,200);
 const step=await request('operator','/hermes/desktop-step',{task:'Draft notes'});
 assert.equal(step.status,200);assert.equal(step.data.action.approvalRequired,true);
 const id=step.data.action.id;
 assert.equal((await request('agent','/desktop/execute',{id})).status,404);
 assert.equal((await request('operator','/desktop/execute',{id})).status,409);
 assert.equal((await request('operator','/approve',{id})).status,200);
 assert.equal((await request('operator','/desktop/execute',{id})).data.outcome,'succeeded');
 await new Promise(r=>setImmediate(r));
 assert.equal((await request('operator','/status')).data.last.outcome,'succeeded');
 assert.equal((await request('operator','/desktop/execute',{id})).status,409);
 assert.equal((await request('operator','/result',{id,outcome:'succeeded'})).status,409);
});
test('human stop revokes an in-flight desktop action without declaring success',async t=>{
 let release;
 const desktop={...sampleDesktop,execute:async()=>new Promise(resolve=>{release=resolve;})};
 const hermes={...{health:async()=>({ok:true})},planDesktop:async()=>({kind:'click',app:'Notes',ref})};
 const {request,close}=await boot(desktop,hermes);t.after(close);
 await request('operator','/desktop/enable',{app:'Notes'});
 const step=await request('operator','/hermes/desktop-step',{task:'Click example'}),id=step.data.action.id;
 await request('operator','/approve',{id});
 const inFlight=request('operator','/desktop/execute',{id});
 while(!release)await new Promise(r=>setTimeout(r,2));
 assert.equal((await request('operator','/stop',{reason:'human-input'})).status,200);
 release({outcome:'succeeded',observation:'Clicked before stop'});
 assert.equal((await inFlight).data.outcome,'uncertain');
 await new Promise(r=>setImmediate(r));
 assert.equal((await request('operator','/status')).data.last.interrupted,true);
});
