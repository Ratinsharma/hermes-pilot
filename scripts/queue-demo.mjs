/** Intentional demo agent simulator; does NOT connect to a Hermes agent. */
const token=process.env.HERMES_AGENT_TOKEN;
if(!token){console.error('Set HERMES_AGENT_TOKEN to the agent token shown by npm run bridge');process.exit(1);}
const api=async(path,body)=>{const r=await fetch(`http://127.0.0.1:8787/v1${path}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});const o=await r.json();if(!r.ok)throw Error(JSON.stringify(o));return o;};
const state=await api('/status');
if(!state.armed){console.error('Enable a browser tab in the extension first.');process.exit(1);}
const actions=[{kind:'observe',tabId:state.tabId},{kind:'highlight',tabId:state.tabId,selector:'body'}];
for(const item of actions){console.log('Queued',await api('/queue',item));}
console.log('Agent simulator submitted safe actions. Watch selected tab.');
