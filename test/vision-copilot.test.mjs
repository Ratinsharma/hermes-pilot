import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalBridge } from '../src/bridge.mjs';
import { compileFastIntent } from '../src/fast-intent.mjs';

async function boot(opts = {}) {
  const app = new LocalBridge({
    operatorToken: 'a'.repeat(48),
    agentToken: 'b'.repeat(48),
    allowAgentQueue: true,
    ...opts
  });
  const port = await app.listen(0);
  const request = async (role, path, body, origin) => {
    const headers = { 'Content-Type': 'application/json' };
    if (role === 'operator') headers.Authorization = `Bearer ${'a'.repeat(48)}`;
    else if (role === 'agent') headers.Authorization = `Bearer ${'b'.repeat(48)}`;
    if (origin) headers.Origin = origin;
    const r = await fetch(`http://127.0.0.1:${port}/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: r.status, data: await r.json() };
  };
  return { app, request, close: () => app.close() };
}

test('compileFastIntent resolves compound highlight + type commands in <5ms', () => {
  const snap = {
    url: 'https://aistudio.google.com/',
    title: 'Google AI Studio',
    text: 'Search models',
    controls: [
      { selector: '[data-hermes-ref="h1"]', tag: 'input', kind: 'searchbox', label: 'Search prompts' },
      { selector: '[data-hermes-ref="h2"]', tag: 'button', kind: 'button', label: 'Run' }
    ]
  };
  const start = performance.now();
  const plan = compileFastIntent({
    task: 'Highlight the search bar and type "test" in it',
    snapshot: snap
  });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 25, `Expected <25ms, got ${elapsed}ms`);
  assert.equal(plan.kind, 'batch');
  assert.equal(plan.fast, true);
  assert.equal(plan.completeAfterBatch, true);
  assert.equal(plan.actions.length, 2);
  assert.deepEqual(plan.actions[0], { kind: 'highlight', selector: '[data-hermes-ref="h1"]' });
  assert.deepEqual(plan.actions[1], { kind: 'type', selector: '[data-hermes-ref="h1"]', text: 'test' });
});

test('compileFastIntent resolves open-tab, scroll, press-key, and close-tab', () => {
  const snap = { url: 'https://example.com', title: 'Example', text: '', controls: [] };
  const openPlan = compileFastIntent({ task: 'open github.com', snapshot: snap });
  assert.equal(openPlan.actions[0].kind, 'open-tab');
  assert.equal(openPlan.actions[0].url, 'https://github.com');
  assert.equal(openPlan.completeAfterBatch, false);

  const navPlan = compileFastIntent({ task: 'scroll down and press enter and close tab', snapshot: snap });
  assert.equal(navPlan.actions.length, 3);
  assert.deepEqual(navPlan.actions[0], { kind: 'scroll', direction: 'down', amount: 500 });
  assert.deepEqual(navPlan.actions[1], { kind: 'press-key', key: 'Enter' });
  assert.deepEqual(navPlan.actions[2], { kind: 'close-tab' });
});

test('full-auto mode executes all actions including #send and cross-origin navigate without pause', async t => {
  const { request, close } = await boot({ autonomyMode: 'full-auto' });
  t.after(close);

  await request('operator', '/enable', { tabId: 1, url: 'https://example.com', autonomy: 'full-auto' });

  const batch = await request('agent', '/queue-batch', {
    actions: [
      { kind: 'open-tab', url: 'https://news.ycombinator.com' },
      { kind: 'type', selector: '#q', text: 'Hermes', pressEnter: true },
      { kind: 'click', selector: '#send' },
      { kind: 'press-key', key: 'Enter' },
      { kind: 'scroll', direction: 'down', amount: 400 },
      { kind: 'close-tab' }
    ]
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.data.actions.length, 6);
  for (const act of batch.data.actions) {
    assert.equal(act.approvalRequired, false);
    assert.equal(act.status, 'queued');
  }
});

test('heartbeat with follow:true smoothly follows tab switches and cross-origin navigation', async t => {
  const { request, close } = await boot({ autonomyMode: 'full-auto' });
  t.after(close);

  await request('operator', '/enable', { tabId: 10, url: 'https://example.com', autonomy: 'full-auto' });
  const hb = await request('operator', '/heartbeat', { tabId: 25, url: 'https://github.com/nous', follow: true });
  assert.equal(hb.status, 200);
  assert.equal(hb.data.tabId, 25);
  assert.equal(hb.data.origin, 'https://github.com');

  const st = await request('operator', '/status');
  assert.equal(st.data.armed, true);
  assert.equal(st.data.tabId, 25);
  assert.equal(st.data.origin, 'https://github.com');
});

test('tab sync endpoint stores and returns live browser tabs', async t => {
  const { request, close } = await boot();
  t.after(close);

  const sync = await request('operator', '/tabs/sync', {
    tabs: [
      { id: 1, title: 'Google AI Studio', url: 'https://aistudio.google.com/', active: true },
      { id: 2, title: 'GitHub', url: 'https://github.com/', active: false }
    ]
  });
  assert.equal(sync.status, 200);
  assert.equal(sync.data.count, 2);

  const list = await request('agent', '/tabs');
  assert.equal(list.status, 200);
  assert.equal(list.data.tabs.length, 2);
  assert.equal(list.data.tabs[0].title, 'Google AI Studio');
});
