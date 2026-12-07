import test from 'node:test';
import assert from 'node:assert/strict';
import {HermesClient,parseHermesStep,normalizeSnapshot} from '../src/hermes-client.mjs';
const snapshot={url:'https://example.com/form',title:'Form',text:'A label',controls:[{selector:'#draft',tag:'textarea',label:'Draft'}]};
const fake=({tools=[],message='{"kind":"type","selector":"#draft","text":"Hello"}' }={}) => async (url,opts) => {
  if(url.endsWith('/v1/models'))return {ok:true,json:async()=>({data:[{id:'hermes-agent'}]})};
  if(url.endsWith('/v1/toolsets'))return {ok:true,json:async()=>({data:tools})};
  if(url.endsWith('/v1/chat/completions'))return {ok:true,json:async()=>({choices:[{message:{content:message}}]})};
  throw Error(`unexpected ${url}`);
};
test('Hermes adapter parses one observed selector and contacts documented endpoints',async()=>{
  const api=new HermesClient({token:'local-test-token',fetchImpl:fake()});
  assert.equal((await api.health()).plannerToolsDisabled,true);
  assert.deepEqual(await api.plan({task:'Draft a note',snapshot}),{kind:'type',selector:'#draft',url:undefined,text:'Hello',message:''});
});
test('Hermes adapter denies enabled tools and no-model-action fallback',async()=>{
  const api=new HermesClient({token:'secret',fetchImpl:fake({tools:[{name:'terminal',enabled:true}]})});
  await assert.rejects(api.health(),/PLANNER_PROFILE_HAS_ACTIVE_TOOLS/);
  await assert.rejects(api.plan({task:'Write a draft',snapshot}),/PLANNER_PROFILE_HAS_ACTIVE_TOOLS/);
});
test('Invented selectors never reach the browser queue',async()=>{
  const api=new HermesClient({token:'secret',fetchImpl:fake({message:'{"kind":"click","selector":"#send"}'})});
  await assert.rejects(api.plan({task:'Draft',snapshot}),/SELECTOR_NOT_IN_OBSERVED_PAGE/);
});
test('Malformed outputs, non-web URLs and non-local gateways refused',async()=>{
  assert.throws(()=>new HermesClient({baseURL:'https://example.com',token:'x'}),/LOOPBACK/);
  assert.throws(()=>new HermesClient({baseURL:'http://127.0.0.1:8642/evil',token:'x'}),/LOOPBACK/);
  const profiled=new HermesClient({baseURL:'http://127.0.0.1:8642/p/hermes-together',token:'x',fetchImpl:fake()});
  assert.equal(profiled.baseURL,'http://127.0.0.1:8642/p/hermes-together');
  assert.throws(()=>parseHermesStep('not json'),/MODEL_DID_NOT_RETURN_JSON/);
  assert.throws(()=>parseHermesStep('{"kind":"execute-command"}'),/MODEL_ACTION_NOT_ALLOWED/);
  assert.throws(()=>parseHermesStep('{"kind":"navigate","url":"file:///etc/passwd"}'),/MODEL_URL_INVALID/);
  assert.throws(()=>normalizeSnapshot({url:'file:///tmp/foo'}),/INVALID_SNAPSHOT_URL/);
});
