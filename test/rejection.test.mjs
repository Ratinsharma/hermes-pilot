import test from 'node:test';
import assert from 'node:assert/strict';
import {LocalBridge} from '../src/bridge.mjs';
test('rejecting a queued browser click never dispatches it, and disables later approval',async t=>{
 const app=new LocalBridge({operatorToken:'f'.repeat(48),agentToken:'e'.repeat(48),allowAgentQueue:true});
 const port=await app.listen(0);t.after(()=>app.close());
 const request=async(role,path,body)=>{
  const r=await fetch(`http://127.0.0.1:${port}/v1${path}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${role==='operator'?'f'.repeat(48):'e'.repeat(48)}`,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  return {status:r.status,data:await r.json()};
 };
 await request('operator','/enable',{tabId:9,url:'https://example.net'});
 const item=await request('agent','/queue',{kind:'click',tabId:9,selector:'#button'});
 const id=item.data.action.id;
 assert.equal((await request('operator','/reject',{id})).status,200);
 assert.equal((await request('operator','/approve',{id})).status,409);
 assert.equal((await request('operator','/claim',{id})).status,409);
 const state=(await request('operator','/status')).data;
 assert.equal(state.last.outcome,'rejected');assert.equal(state.pending,0);
});
