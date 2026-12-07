/**
 * Strict adapter around Vercel Labs agent-desktop's documented CLI.
 * Experimental ONLY. CLI is invoked with a fixed executable, fixed command set,
 * sanitized refs, no shell, and input text on stdin (not in process arguments).
 * A trusted operator must explicitly choose supported apps via DESKTOP_ALLOWED_APPS.
 */
import {spawn} from 'node:child_process';
const SAFE_REF=/^@[A-Za-z0-9_-]{3,80}:[A-Za-z][0-9]{1,8}$/;
const SAFE_WINDOW=/^w-[A-Za-z0-9_-]{1,50}$/;
const APP=/^[\p{L}\p{N} ._+()-]{1,80}$/u;
const COMMANDS=new Set(['click','set-value','focus-window','launch']);
const MAX_STDOUT=160_000;
function trim(s,n){return typeof s==='string'?s.slice(0,n):'';}
export function validateDesktopRequest(action,allowlist){
  if(!action || typeof action!=='object'||!COMMANDS.has(action.kind))throw Error('DESKTOP_ACTION_DENIED');
  if(!APP.test(action.app||'')||!allowlist.has(action.app))throw Error('DESKTOP_APP_NOT_ALLOWLISTED');
  if(['click','set-value'].includes(action.kind) && !SAFE_REF.test(action.ref||''))throw Error('DESKTOP_REF_INVALID');
  if(action.kind==='set-value'&&(typeof action.text!=='string'||action.text.length>4000||action.text.includes('\0')))throw Error('DESKTOP_TEXT_INVALID');
  if(action.kind==='focus-window' && !SAFE_WINDOW.test(action.windowId||''))throw Error('DESKTOP_WINDOW_INVALID');
  return {kind:action.kind,app:action.app,ref:action.ref,windowId:action.windowId,text:action.text};
}
function realRunner(binary,args,{timeoutMs=12_000,stdin=null,signal}={}){
  return new Promise((resolve,reject)=>{
    const child=spawn(binary,args,{shell:false,windowsHide:true,stdio:['pipe','pipe','pipe'],signal});
    let stdout='',stderr='',settled=false;
    const end=(err,value)=>{if(settled)return;settled=true;clearTimeout(timer);err?reject(err):resolve(value);};
    const timer=setTimeout(()=>{child.kill();end(Error('DESKTOP_CLI_TIMEOUT'));},timeoutMs);
    child.on('error',e=>end(e));
    child.stdout.on('data',v=>{stdout+=v.toString('utf8');if(stdout.length>MAX_STDOUT){child.kill();end(Error('DESKTOP_OUTPUT_TOO_LARGE'));}});
    child.stderr.on('data',v=>{stderr+=v.toString('utf8');if(stderr.length>10_000)stderr=stderr.slice(-10_000);});
    child.on('close',code=>{
      let data;try{data=JSON.parse(stdout);}catch{return end(Error('DESKTOP_NON_JSON_RESPONSE'));}
      // Native CLI returns informative error envelopes even for nonzero exit codes.
      end(null,{...data,exitCode:code});
    });
    if(stdin!==null)child.stdin.end(stdin);else child.stdin.end();
  });
}
export class DesktopAdapter {
  constructor({allowedApps=[],runner=realRunner,binary='agent-desktop'}={}){
    this.allowlist=new Set(allowedApps.map(s=>String(s).trim()).filter(s=>APP.test(s)));
    this.runner=runner;this.binary=binary;
  }
  allowedApps(){return [...this.allowlist];}
  async call(args,options={}){
    const envelope=await this.runner(this.binary,args,options);
    if(!envelope || typeof envelope!=='object')throw Error('DESKTOP_BAD_ENVELOPE');
    return envelope;
  }
  status(signal){return this.call(['status'],{signal,timeoutMs:8000});}
  async snapshot(app,signal){
    if(!this.allowlist.has(app))throw Error('DESKTOP_APP_NOT_ALLOWLISTED');
    const out=await this.call(['snapshot','--app',app,'-i'],{signal,timeoutMs:12_000});
    if(!out.ok)throw Error('DESKTOP_SNAPSHOT_FAILED');
    // Return limited JSON data; do not log full snapshot.
    return {app,data:out.data};
  }
  async execute(action,{signal}={}){
    const a=validateDesktopRequest(action,this.allowlist);
    let args,stdin=null;
    switch(a.kind){
      case 'launch':args=['launch',a.app,'--activate'];break;
      case 'focus-window':args=['focus-window','--window-id',a.windowId];break;
      case 'click':args=['--headed','click',a.ref];break;
      case 'set-value':args=['--headed','set-value',a.ref,'--stdin'];stdin=a.text;break;
    }
    try{
      const out=await this.call(args,{signal,stdin,timeoutMs:20_000});
      // Agent-desktop can report successful delivery without verified side effect.
      if(!out.ok)return {outcome:'failed',observation:trim(out.error?.code||out.error?.message||'Native CLI rejected action',120)};
      if(a.kind==='set-value'){
        // Independent read-back. Never expose typed text in receipts or logs.
        try{
          const read=await this.call(['get',a.ref,'--property','value'],{signal,timeoutMs:7000});
          if(read.ok && read.data?.value===a.text)return {outcome:'succeeded',observation:'Desktop value read-back matched (contents redacted)'};
        }catch{/* a delivered write remains uncertain */}
      }
      const delivery=out.data?.disposition?.delivery;
      if(delivery==='delivered_verified')return {outcome:'succeeded',observation:'Native driver verified local UI postcondition; remote application commit not verified'};
      // Do not put native UI text, window titles or post_state values into receipts.
      const verification=`Native ${a.kind}: ${delivery||'unknown delivery'} (content redacted; application commit not proved)`;
      const verified=(a.kind==='focus-window' || a.kind==='launch') &&
        (a.kind==='focus-window'?out.data?.is_focused===true:out.data?.window?.visible===true);
      // Never claim click / set-value was externally committed solely from CLI exit 0.
      return {outcome:verified?'succeeded':'uncertain',observation:verification};
    }catch(e){return {outcome:'uncertain',observation:trim(String(e?.message||e),160)};}
  }
}
