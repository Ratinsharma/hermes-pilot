import test from 'node:test';
import assert from 'node:assert/strict';
import {DesktopAdapter,validateDesktopRequest} from '../src/desktop-adapter.mjs';
const ref='@s8f3k2p9:e5';
test('desktop launch is app allowlisted and foreground activated',async()=>{
 let invoked=0;
 const adapter=new DesktopAdapter({allowedApps:['Calculator'],runner:async(binary,args)=>{invoked++;assert.equal(binary,'agent-desktop');assert.deepEqual(args,['launch','Calculator','--activate']);return {ok:true,data:{window:{visible:true}}};}});
 assert.throws(()=>validateDesktopRequest({kind:'launch',app:'Terminal'},adapter.allowlist),/NOT_ALLOWLISTED/);
 assert.equal(invoked,0);
 assert.equal((await adapter.execute({kind:'launch',app:'Calculator'})).outcome,'succeeded');assert.equal(invoked,1);
});
test('desktop CLI errors remain uncertain, not false success',async()=>{
 const adapter=new DesktopAdapter({allowedApps:['Calculator'],runner:async()=>{throw Object.assign(Error('missing driver'),{code:'ENOENT'});}});
 const result=await adapter.execute({kind:'launch',app:'Calculator'});
 assert.equal(result.outcome,'uncertain');
});
test('desktop refs, actions and app boundaries validated before execution',()=>{
 const allowlist=new Set(['Notes']);
 for(const bad of [
  {kind:'execute-command',app:'Notes'},
  {kind:'click',app:'Notes',ref:'; rm -rf /'},
  {kind:'click',app:'Other',ref},
  {kind:'set-value',app:'Notes',ref,text:'x\0y'}
 ])assert.throws(()=>validateDesktopRequest(bad,allowlist));
 assert.equal(validateDesktopRequest({kind:'click',app:'Notes',ref},allowlist).ref,ref);
});
test('text goes to stdin, is never embedded in process arguments and is verified',async()=>{
 const calls=[];const adapter=new DesktopAdapter({allowedApps:['Notes'],runner:async(binary,args,opts)=>{
  calls.push({args,stdin:opts.stdin});
  return args[0]==='get'?{ok:true,data:{value:'Hello customer'}}:{ok:true,data:{}};
 }});
 const result=await adapter.execute({kind:'set-value',app:'Notes',ref,text:'Hello customer'});
 assert.equal(result.outcome,'succeeded');assert.equal(calls[0].stdin,'Hello customer');
 assert.equal(calls[0].args.includes('Hello customer'),false);
 assert.equal(JSON.stringify(result).includes('Hello customer'),false);
});
test('verified native click is locally successful, but no backend commit is claimed',async()=>{
 const adapter=new DesktopAdapter({allowedApps:['Notes'],runner:async()=>({ok:true,data:{disposition:{delivery:'delivered_verified'}}})});
 const result=await adapter.execute({kind:'click',app:'Notes',ref});
 assert.equal(result.outcome,'succeeded');assert.match(result.observation,/remote application commit not verified/);
});
