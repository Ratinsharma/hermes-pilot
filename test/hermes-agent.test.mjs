import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalBridge } from '../src/bridge.mjs';
import { AGENT_TOOLS, HermesAgent, agentBaseUrl, buildSnapshot, planCommand } from '../src/hermes-agent.mjs';

const ORIGIN = 'https://shop.example';
const PAGE = {
  url: `${ORIGIN}/?utm=1`, title: 'Teapot Shop', text: 'Card 4111 1111 1111 1111 on file',
  controls: [
    { selector: '#q', tag: 'input', kind: 'search', label: 'Search products' },
    { selector: '#go', tag: 'button', kind: '', label: 'Search' },
    { selector: '#acct', tag: 'a', kind: '', label: 'Account', href: `${ORIGIN}/account?session=abc` },
    { selector: '#buy', tag: 'button', kind: '', label: 'Buy now' }
  ]
};

test('snapshot gives refs and hides card numbers', () => {
  const { text, refs } = buildSnapshot(PAGE);
  assert.match(text, /textbox "Search products" \[ref=e1\]/);
  assert.doesNotMatch(text, /4111/);
  assert.equal(refs.get('e2').selector, '#go');
});

test('commands are limited to the enabled site and every change needs approval', () => {
  const { refs } = buildSnapshot(PAGE);
  const ctx = { origin: ORIGIN, refs, lastRef: null };
  assert.equal(planCommand('browser_snapshot', {}, ctx).approval, false);
  assert.equal(planCommand('browser_scroll', { direction: 'down' }, ctx).approval, false);
  for (const [action, args] of [['browser_click', { ref: 'e2' }], ['browser_type', { ref: '@e1', text: 'teapot' }], ['browser_back', {}], ['browser_navigate', { url: `${ORIGIN}/a` }]]) {
    assert.equal(planCommand(action, args, ctx).approval, true, action);
  }
  for (const url of ['http://127.0.0.1:8787/v1/status', 'https://evil.example/', 'file:///etc/passwd', 'javascript:alert(1)', `https://user:pw@shop.example/`, `${ORIGIN}/x?access_token=abc`, `${ORIGIN}/x#access_token=abc`]) {
    assert.ok(planCommand('browser_navigate', { url }, ctx).error, url);
  }
  assert.equal(planCommand('browser_click', { ref: 'e3' }, ctx).review.href, `${ORIGIN}/account`);
  assert.match(planCommand('browser_click', { ref: 'e4' }, ctx).error, /PAYMENT_BLOCKED/);
  assert.match(planCommand('browser_click', { ref: 'e99' }, ctx).error, /UNKNOWN_REF/);
  assert.match(planCommand('browser_press', { key: 'Enter' }, ctx).error, /NO_TARGET/);
  assert.equal(planCommand('browser_press', { key: 'enter' }, { ...ctx, lastRef: 'e1' }).payload.selector, '#q');
  assert.match(planCommand('browser_type', { ref: 'e1', text: '4111111111111111' }, ctx).error, /SECRET_FIELD_BLOCKED/);
  assert.ok(planCommand('browser_cdp', {}, ctx).error);
});

test('agent address must be a named profile on this computer', () => {
  assert.equal(agentBaseUrl('http://127.0.0.1:8642/p/pilot/'), 'http://127.0.0.1:8642/p/pilot');
  for (const bad of ['http://127.0.0.1:8642', 'https://hermes.example/p/pilot', 'http://10.0.0.2:8642/p/pilot']) assert.throws(() => agentBaseUrl(bad), bad);
});

async function harness({ deadline = 25_000, autonomy = 'full-auto' } = {}) {
  let hooks;
  let finish;
  const agent = { configured: true, run: input => { hooks = input; return new Promise(resolve => { finish = resolve; }); } };
  const app = new LocalBridge({ agent, agentDeadlineMs: deadline });
  const port = await app.listen(0);
  const call = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1${path}`, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${app.operatorToken}` }, body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  };
  await call('/enable', { tabId: 7, url: `${ORIGIN}/`, autonomy });
  assert.deepEqual(await call('/agent/start', { tabId: 7, task: 'find a teapot' }), { ok: true });
  let n = 0;
  const command = (action, args = {}) => hooks.onCommand({ command_id: `c${++n}`, action, arguments: args });
  const perform = async (extra = {}) => {
    const { action } = await call('/poll');
    await call('/claim', { id: action.id });
    await call('/result', { id: action.id, outcome: 'succeeded', observation: 'ok', ...extra });
    return action;
  };
  const look = async () => {
    const reply = command('browser_snapshot');
    await perform({ page: PAGE });
    return reply;
  };
  return { app, call, command, perform, look, hooks: () => hooks, finish: v => finish(v) };
}

test('a read runs at once, a click waits for the person even in full-auto', async () => {
  const h = await harness();
  const seen = await h.look();
  assert.equal(seen.ok, true);
  assert.equal(seen.result.url, `${ORIGIN}/`);
  assert.equal(seen.result.element_count, 4);
  const reply = h.command('browser_click', { ref: 'e2' });
  const { action } = await h.call('/poll');
  assert.equal(action.status, 'approval_required');
  assert.equal(action.review.targetLabel, 'Search');
  assert.equal((await h.call('/claim', { id: action.id })).error, 'CLAIM_DENIED');
  assert.equal(action.payload.frameOrigin, ORIGIN);
  await h.call('/approve', { id: action.id });
  await h.perform();
  assert.deepEqual(await reply, { ok: true, result: { success: true, clicked: 'e2' } });
  h.finish({ message: 'done' });
  await new Promise(r => setTimeout(r, 10));
  assert.equal((await h.call('/agent')).message, 'done');
  await h.app.close();
});

test('reject tells Hermes to stop', async () => {
  const h = await harness();
  await h.look();
  const reply = h.command('browser_type', { ref: 'e1', text: 'teapot' });
  const { action } = await h.call('/poll');
  await h.call('/reject', { id: action.id });
  assert.match((await reply).error, /USER_REJECTED/);
  await h.app.close();
});

test('an unanswered step is revoked, so a late approval does nothing', async () => {
  const h = await harness({ deadline: 120 });
  await h.look();
  const reply = h.command('browser_click', { ref: 'e2' });
  const { action } = await h.call('/poll');
  assert.match((await reply).error, /APPROVAL_TIMEOUT/);
  assert.equal((await h.call('/approve', { id: action.id })).error, 'NOT_AWAITING_APPROVAL');
  assert.equal((await h.call('/claim', { id: action.id })).error, 'CLAIM_DENIED');
  await h.app.close();
});

test('cancel from Hermes and Stop from the person both revoke the step', async () => {
  const h = await harness();
  await h.look();
  const cancelled = h.command('browser_click', { ref: 'e2' });
  h.hooks().onCancel('c2');
  assert.match((await cancelled).error, /CANCELLED/);
  assert.equal((await h.call('/poll')).action, null);
  const stopped = h.command('browser_click', { ref: 'e2' });
  await h.call('/stop', { reason: 'test' });
  assert.match((await stopped).error, /STOPPED/);
  assert.equal(h.hooks().signal.aborted, true);
  assert.match((await h.command('browser_snapshot')).error, /STOPPED/);
  await h.app.close();
});

test('changing tab ends the run and other queues are closed while it runs', async () => {
  const h = await harness();
  assert.equal((await h.call('/queue', { kind: 'click', selector: '#go' })).error, 'AGENT_IN_PROGRESS');
  await h.call('/heartbeat', { tabId: 8, url: `${ORIGIN}/`, follow: true });
  assert.equal(h.hooks().signal.aborted, true);
  await h.app.close();
});

test('a step that Hermes cancels while it runs is marked so the worker stops', async () => {
  const h = await harness();
  await h.look();
  const reply = h.command('browser_click', { ref: 'e2' });
  const { action } = await h.call('/poll');
  await h.call('/approve', { id: action.id });
  await h.call('/claim', { id: action.id });
  h.hooks().onCancel('c2');
  assert.match((await reply).error, /OUTCOME_UNKNOWN/);
  assert.equal((await h.call('/status')).current.cancelled, true);
  await h.app.close();
});

function fakeHermes({ toolsets = [{ name: 'browser', enabled: true }], events = [] } = {}) {
  const calls = [];
  const sent = [];
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async url => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith('/v1/toolsets')) return reply({ data: toolsets });
    if (path.endsWith('/api/sessions')) return reply({ session: { id: 's1' } }, 201);
    if (path.endsWith('/register')) return reply({ ticket: 't' }, 201);
    if (path.endsWith('/chat/stream')) return new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''));
    return reply({});
  };
  class Socket {
    constructor(url, protocols) { calls.push(`ws ${protocols[1]}`); setTimeout(() => this.onopen(), 0); }
    send(data) { sent.push(JSON.parse(data)); }
    close() {}
  }
  return { agent: new HermesAgent({ url: 'http://127.0.0.1:8642/p/pilot', token: 'k', fetchImpl, WebSocketImpl: Socket }), calls, sent };
}

test('the controller attaches before the chat, and the answer comes back', async () => {
  const f = fakeHermes({ events: [['tool.progress', { run_id: 'r1', tool_name: '_thinking' }], ['tool.started', { run_id: 'r1', tool_name: AGENT_TOOLS[0] }], ['assistant.completed', { content: 'Found it' }], ['run.completed', {}]] });
  assert.deepEqual(await f.agent.run({ task: 'x', onCommand: async () => ({}), onCancel() {} }), { message: 'Found it' });
  assert.ok(f.calls.indexOf('ws hermes-browser-control-ticket.t') < f.calls.findIndex(c => c.endsWith('/chat/stream')));
  assert.equal(f.sent.at(-1).method, 'browser.controller.detach');
});

test('any tool outside the seven aborts the run and stops it in Hermes', async () => {
  const f = fakeHermes({ events: [['tool.started', { run_id: 'r9', tool_name: 'browser_vault_fill' }]] });
  await assert.rejects(f.agent.run({ task: 'x', onCommand: async () => ({}), onCancel() {} }), /AGENT_UNEXPECTED_TOOL/);
  await new Promise(r => setTimeout(r, 5));
  assert.ok(f.calls.some(c => c.endsWith('/v1/runs/r9/stop')));
});

test('a profile with other toolsets is refused', async () => {
  const f = fakeHermes({ toolsets: [{ name: 'browser', enabled: true }, { name: 'terminal', enabled: true }] });
  await assert.rejects(f.agent.run({ task: 'x', onCommand: async () => ({}), onCancel() {} }), /AGENT_PROFILE_HAS_OTHER_TOOLS/);
});
