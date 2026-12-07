import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalBridge } from '../src/bridge.mjs';

function step(extra) {
  return {
    op: 'observe',
    origin: 'https://example.com',
    assertion: { type: 'origin', origin: 'https://example.com' },
    frame: [],
    shadow: [],
    retry: { max: 0, settle_ms: 0 },
    see: 'dom',
    captcha: false,
    ...extra
  };
}

async function boot(plans) {
  const hermes = {
    health: async () => ({ ok: true }),
    plan: async () => { plans.count += 1; return { kind: 'done', message: 'model' }; },
    planDesktop: async () => { plans.count += 1; return { kind: 'done', message: 'model' }; }
  };
  const app = new LocalBridge({
    operatorToken: 'a'.repeat(48),
    agentToken: 'b'.repeat(48),
    allowAgentQueue: true,
    autonomyMode: 'full-auto',
    hermes
  });
  const port = await app.listen(0);
  const request = async (role, path, body) => {
    const headers = { 'Content-Type': 'application/json' };
    if (role === 'operator') headers.Authorization = `Bearer ${'a'.repeat(48)}`;
    else if (role === 'agent') headers.Authorization = `Bearer ${'b'.repeat(48)}`;
    const response = await fetch(`http://127.0.0.1:${port}/v1${path}`, {
      method: body == null ? 'GET' : 'POST',
      headers,
      body: body == null ? undefined : JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  return { app, request, close: () => app.close() };
}

async function waitDone(request) {
  for (let i = 0; i < 30; i++) {
    const state = await request('operator', '/skill/replay');
    if (state.data?.running === false && (state.data.ok === true || state.data.ok === false)) return state;
    await new Promise(resolve => setImmediate(resolve));
  }
  return request('operator', '/skill/replay');
}

const evidence = {
  url: 'https://example.com/ready',
  title: 'Example',
  text: 'Nope',
  selectorFound: false
};

test('skill routes do not hand out a token without authentication', async (t) => {
  const plans = { count: 0 };
  const { request, close } = await boot(plans);
  t.after(close);
  for (const path of ['/skill/load', '/skill/replay', '/skill/plan', '/skill/record', '/skill/sample', '/pair', '/token']) {
    const res = await request(null, path, {});
    assert.equal(res.status, 401);
    assert.equal(res.data.operatorToken, undefined);
    assert.equal(res.data.agentToken, undefined);
  }
  assert.equal((await request('agent', '/skill/replay', { name: 'x' })).status, 404);
});

test('full-auto replay still requires approval for a sensitive step and calls no model', async (t) => {
  const plans = { count: 0 };
  const { request, close } = await boot(plans);
  t.after(close);
  await request('operator', '/enable', { tabId: 4, url: 'https://example.com/', autonomy: 'full-auto' });
  const ordinary = await request('agent', '/queue', { tabId: 4, kind: 'click', selector: '#send' });
  assert.equal(ordinary.data.action.approvalRequired, false);
  await request('operator', '/reject', { id: ordinary.data.action.id });

  const started = await request('operator', '/skill/replay', {
    name: 'send-step',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    operatorToken: 'TOKVALUE99',
    steps: [step({ op: 'click', selector: '#send', sensitive: false })]
  });
  assert.equal(started.status, 200);
  assert.equal(started.data.plan.steps[0].sensitive, true);
  assert.equal(JSON.stringify(started.data).includes('TOKVALUE99'), false);

  const polled = await request('operator', '/poll');
  assert.equal(polled.data.action.status, 'approval_required');
  assert.equal(polled.data.action.approvalRequired, true);
  assert.equal(polled.data.action.review.verb, 'send');
  assert.equal(polled.data.action.review.origin, 'https://example.com');
  assert.equal((await request('operator', '/claim', { id: polled.data.action.id })).status, 409);

  assert.equal((await request('operator', '/approve', { id: polled.data.action.id })).status, 200);
  assert.equal((await request('operator', '/claim', { id: polled.data.action.id })).status, 200);
  assert.equal((await request('operator', '/result', {
    id: polled.data.action.id,
    outcome: 'succeeded',
    evidence: { ...evidence, text: 'sent' }
  })).status, 200);

  const done = await waitDone(request);
  assert.equal(done.data.ok, true);
  assert.equal(done.data.modelCalls, 0);
  assert.equal(done.data.healed, false);
  assert.equal(plans.count, 0);
});

test('a failed assertion stops the replay with zero model calls and no heal', async (t) => {
  const plans = { count: 0 };
  const { request, close } = await boot(plans);
  t.after(close);
  await request('operator', '/enable', { tabId: 5, url: 'https://example.com/', autonomy: 'full-auto' });
  const ir = {
    name: 'assert-fail',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    steps: [
      step({
        assertion: { type: 'text-includes', text: 'Ready' },
        sensitive: true
      }),
      step()
    ]
  };
  assert.equal((await request('operator', '/skill/replay', ir)).status, 200);
  const polled = await request('operator', '/poll');
  assert.equal(polled.data.action.approvalRequired, false);
  assert.equal(polled.data.action.status, 'queued');
  assert.equal((await request('operator', '/claim', { id: polled.data.action.id })).status, 200);
  await request('operator', '/result', {
    id: polled.data.action.id,
    outcome: 'succeeded',
    evidence
  });
  const done = await waitDone(request);
  assert.equal(done.data.ok, false);
  assert.equal(done.data.reason, 'ASSERTION_FAILED');
  assert.equal(done.data.index, 0);
  assert.equal(done.data.modelCalls, 0);
  assert.equal(done.data.healed, false);
  assert.equal(plans.count, 0);
  const next = await request('operator', '/poll');
  assert.equal(next.data.action, null);
});

test('pay, captcha, and vision replay steps fail closed without a model call', async (t) => {
  const plans = { count: 0 };
  const { request, close } = await boot(plans);
  t.after(close);
  await request('operator', '/enable', { tabId: 6, url: 'https://example.com/', autonomy: 'full-auto' });
  const pay = await request('operator', '/skill/replay', {
    name: 'pay',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    steps: [step({ op: 'click', selector: '#checkout', label: 'Pay now' })]
  });
  assert.equal(pay.status, 200);
  let done = await waitDone(request);
  assert.equal(done.data.reason, 'PAY_BLOCKED');
  assert.equal((await request('operator', '/poll')).data.action, null);

  const captcha = await request('operator', '/skill/replay', {
    name: 'captcha',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    steps: [step({ captcha: true })]
  });
  assert.equal(captcha.status, 200);
  done = await waitDone(request);
  assert.equal(done.data.reason, 'CAPTCHA_PAUSE');

  await request('operator', '/skill/replay', {
    name: 'vision',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    steps: [step({ see: 'vision' })]
  });
  done = await waitDone(request);
  assert.equal(done.data.reason, 'SEE_VISION_UNSUPPORTED');
  assert.equal(plans.count, 0);
});

test('recording a password does not echo the value', async (t) => {
  const plans = { count: 0 };
  const { request, close } = await boot(plans);
  t.after(close);
  await request('operator', '/enable', { tabId: 7, url: 'https://example.com/form', autonomy: 'supervised' });
  assert.equal((await request('operator', '/skill/record', { active: true })).status, 200);
  const typed = await request('operator', '/skill/record/event', {
    op: 'type', origin: 'https://example.com', selector: '#pw', inputType: 'password', text: 'hunter2'
  });
  assert.equal(typed.data.redacted, true);
  assert.equal(JSON.stringify(typed.data).includes('hunter2'), false);
  await request('operator', '/skill/record/event', {
    op: 'click', origin: 'https://example.com', selector: '#draft', label: 'Draft'
  });
  const stopped = await request('operator', '/skill/record', { active: false });
  assert.equal(stopped.status, 200);
  assert.equal(JSON.stringify(stopped.data).includes('hunter2'), false);
  assert.equal(stopped.data.plan.steps.length, 1);
});
