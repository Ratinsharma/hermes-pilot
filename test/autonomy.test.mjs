import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalBridge } from '../src/bridge.mjs';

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

test('no endpoint hands out the operator token without authentication', async t => {
  const { request, close } = await boot();
  t.after(close);
  for (const origin of [undefined, 'chrome-extension://kgoodlfnaiemagnlpdkkoaaelemjkecg']) {
    for (const body of [undefined, {}]) {
      const res = await request(null, '/pair', body, origin);
      assert.equal(res.status, 401);
      assert.equal(res.data.operatorToken, undefined);
    }
  }
});

test('default and unrecognised policies require approval for every click', async t => {
  const previous = process.env.HERMES_AUTONOMY_MODE;
  delete process.env.HERMES_AUTONOMY_MODE;
  const { request, close } = await boot();
  if (previous !== undefined) process.env.HERMES_AUTONOMY_MODE = previous;
  t.after(close);
  await request('operator', '/enable', { tabId: 10, url: 'https://example.com' });
  const click = await request('agent', '/queue', { tabId: 10, kind: 'click', selector: '#nav-tab' });
  assert.equal(click.data.action.approvalRequired, true);
  const bad = await request('operator', '/autonomy', { mode: 'nonsense' });
  assert.equal(bad.data.mode, 'supervised');
});

test('autonomous mode allows benign clicks and typing without manual approval; gates #send', async t => {
  const { request, close } = await boot({ autonomyMode: 'autonomous' });
  t.after(close);

  await request('operator', '/enable', { tabId: 10, url: 'https://example.com' });

  // Benign link/tab click is autonomous
  const benign = await request('agent', '/queue', { tabId: 10, kind: 'click', selector: '#nav-tab' });
  assert.equal(benign.status, 200);
  assert.equal(benign.data.action.status, 'queued');
  assert.equal(benign.data.action.approvalRequired, false);

  // #send or #submit is gated
  const send = await request('agent', '/queue', { tabId: 10, kind: 'click', selector: '#send' });
  assert.equal(send.status, 200);
  assert.equal(send.data.action.status, 'approval_required');
  assert.equal(send.data.action.approvalRequired, true);

  // Autonomy mode toggle via API
  const modeRes = await request('operator', '/autonomy', { mode: 'supervised' });
  assert.equal(modeRes.status, 200);
  assert.equal(modeRes.data.mode, 'supervised');

  // In supervised mode, even benign clicks require approval
  const benignSupervised = await request('agent', '/queue', { tabId: 10, kind: 'click', selector: '#nav-tab' });
  assert.equal(benignSupervised.data.action.approvalRequired, true);
});

test('batch planning queues multiple actions in sequence for rapid execution', async t => {
  const mockHermes = {
    health: async () => ({ ok: true }),
    plan: async () => ({
      kind: 'batch',
      actions: [
        { kind: 'highlight', selector: '#search' },
        { kind: 'type', selector: '#search', text: 'Hermes' }
      ],
      message: 'Fill search'
    })
  };
  const { request, close } = await boot({ hermes: mockHermes, autonomyMode: 'autonomous' });
  t.after(close);

  const snap = {
    url: 'https://example.com',
    title: 'Example',
    text: 'Body',
    controls: [{ selector: '#search', label: 'Search', kind: 'input' }]
  };

  await request('operator', '/enable', { tabId: 20, url: snap.url });
  const step = await request('operator', '/hermes/step', { tabId: 20, task: 'Search for Hermes', snapshot: snap, useFastIntent: false });
  assert.equal(step.status, 200);
  assert.equal(step.data.batch, true);
  assert.equal(step.data.actions.length, 2);
  assert.equal(step.data.actions[0].payload.selector, '#search');
  assert.equal(step.data.actions[1].payload.text, 'Hermes');
});
