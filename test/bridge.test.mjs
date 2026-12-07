import test from 'node:test';
import assert from 'node:assert/strict';
import {LocalBridge} from '../src/bridge.mjs';

async function boot(){
 const app=new LocalBridge({operatorToken:'a'.repeat(48),agentToken:'b'.repeat(48),allowAgentQueue:true});const port=await app.listen(0);
 const request=async(role,path,body,origin)=>{
  const r=await fetch(`http://127.0.0.1:${port}/v1${path}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${role==='operator'?'a'.repeat(48):'b'.repeat(48)}`,'Content-Type':'application/json',...(origin?{Origin:origin}:{})},body:body?JSON.stringify(body):undefined});
  return {status:r.status,data:await r.json()};
 };
 return {app, request,close:()=>app.close()};
}

test('operator arms tab, local agent queues action, operator reports an outcome',async t=>{
 const {request,close}=await boot();t.after(close);
 assert.equal((await request('operator','/enable',{tabId:8,url:'https://example.com/'})).status,200);
 const queued=await request('agent','/queue',{tabId:8,kind:'observe'});
 assert.equal(queued.status,200);
 const id=queued.data.action.id;
 assert.equal((await request('operator','/poll')).data.action.id,id);
 assert.equal((await request('operator','/claim',{id})).status,200);
 assert.equal((await request('operator','/result',{id,outcome:'succeeded',observation:'example page'})).status,200);
 await new Promise(r=>setImmediate(r));
 const status=(await request('agent','/status')).data;
 assert.equal(status.last.outcome,'succeeded');assert.equal(status.last.observation,'example page');
});

test('agent cannot approve clicks, cannot stop user session, and approval is one-use',async t=>{
 const {request,close}=await boot();t.after(close);
 await request('operator','/enable',{tabId:13,url:'https://example.org'});
 const item=(await request('agent','/queue',{tabId:13,kind:'click',selector:'#send'})).data.action;
 assert.equal(item.status,'approval_required');
 assert.equal((await request('agent','/approve',{id:item.id})).status,404);
 assert.equal((await request('agent','/stop',{reason:'hijack'})).status,404);
 assert.equal((await request('operator','/claim',{id:item.id})).status,409);
 assert.equal((await request('operator','/approve',{id:item.id})).status,200);
 assert.equal((await request('operator','/claim',{id:item.id})).status,200);
 assert.equal((await request('operator','/result',{id:item.id,outcome:'uncertain'})).status,200);
 await new Promise(r=>setImmediate(r));
 assert.equal((await request('operator','/approve',{id:item.id})).status,409);
});

test('stop cancels pending tasks; wrong tabs, forbidden origin and unsupported commands denied',async t=>{
 const {request,close}=await boot();t.after(close);
 await request('operator','/enable',{tabId:5,url:'https://example.com'});
 assert.equal((await request('agent','/queue',{tabId:6,kind:'observe'})).status,409);
 assert.equal((await request('agent','/queue',{tabId:5,kind:'execute-command',cmd:'whoami'})).status,409);
 assert.equal((await request('agent','/status',null,'https://malicious.example')).status,403);
 assert.equal((await request('operator','/stop',{reason:'human-input'})).status,200);
 assert.equal((await request('agent','/queue',{tabId:5,kind:'observe'})).status,409);
});

test('heartbeat requires pinned tab and origin',async t=>{
 const {request,close}=await boot();t.after(close);
 await request('operator','/enable',{tabId:2,url:'https://example.com/home'});
 assert.equal((await request('operator','/heartbeat',{tabId:2,url:'https://example.com/new'})).status,200);
 assert.equal((await request('operator','/heartbeat',{tabId:2,url:'https://other.example/'})).status,409);
 assert.equal((await request('operator','/status')).data.armed,false);
});
