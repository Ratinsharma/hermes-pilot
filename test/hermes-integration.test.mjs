import test from 'node:test';
import assert from 'node:assert/strict';
import {LocalBridge} from '../src/bridge.mjs';
const op='a'.repeat(48),agent='b'.repeat(48);
async function boot(hermes){
 const app=new LocalBridge({operatorToken:op,agentToken:agent,hermes});const port=await app.listen(0);
 const request=async(role,path,body)=>{
  const r=await fetch(`http://127.0.0.1:${port}/v1${path}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${role==='operator'?op:agent}`,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  return {status:r.status,data:await r.json()};
 };
 return {app,request,close:()=>app.close()};
}
const snap={url:'https://example.com/form',title:'Form',text:'Ready',controls:[{selector:'#email',label:'Draft',kind:'textarea'}]};
test('Live Hermes planning adapter queues, requires human approval and receives result',async t=>{
 const {request,close}=await boot({health:async()=>({ok:true}),plan:async()=>({kind:'click',selector:'#email',message:'Review target before action'})});t.after(close);
 await request('operator','/enable',{tabId:6,url:snap.url});
 const step=await request('operator','/hermes/step',{tabId:6,task:'Focus the draft',snapshot:snap});
 assert.equal(step.status,200);assert.equal(step.data.action.approvalRequired,true);
 const id=step.data.action.id;
 assert.equal((await request('agent','/hermes/step',{tabId:6,task:'wrong role',snapshot:snap})).status,404);
 assert.equal((await request('operator','/claim',{id})).status,409);
 await request('operator','/approve',{id});await request('operator','/claim',{id});
 await request('operator','/result',{id,outcome:'uncertain',observation:'Click dispatched; no backend proof'});
 await new Promise(r=>setImmediate(r));
 assert.equal((await request('operator','/status')).data.last.outcome,'uncertain');
});
test('Stopping during slow Hermes planning discards stale plan and queue',async t=>{
 let proceed;
 const {request,close}=await boot({health:async()=>({ok:true}),plan:async()=>new Promise(resolve=>{proceed=resolve;})});t.after(close);
 await request('operator','/enable',{tabId:5,url:snap.url});
 const pending=request('operator','/hermes/step',{tabId:5,task:'Draft',snapshot:snap});
 while(!proceed)await new Promise(r=>setTimeout(r,1));
 await request('operator','/stop',{reason:'human-input'});
 proceed({kind:'type',selector:'#email',text:'Stale'});
 assert.equal((await pending).status,409);
 assert.equal((await request('operator','/status')).data.pending,0);
});
test('Planner cannot queue action based on a changed origin',async t=>{
 const {request,close}=await boot({health:async()=>({ok:true}),plan:async()=>({kind:'done'})});t.after(close);
 await request('operator','/enable',{tabId:5,url:snap.url});
 const res=await request('operator','/hermes/step',{tabId:5,task:'Draft',snapshot:{...snap,url:'https://other.example/'}});
 assert.equal(res.status,409);
});
