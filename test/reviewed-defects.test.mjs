import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyField, clickDisposition, controlSurfaceBlob } from '../extension/act-gate.js';
import { LocalBridge } from '../src/bridge.mjs';
import { cleanSelector, SkillRecorder } from '../src/recorder.mjs';
import { replayRetryDecision } from '../src/replay.mjs';
import { isCredentialStep, isPayStep, isSensitiveStep, validateSkillIR } from '../src/skill-ir.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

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

function skill(name, steps) {
  return { name, version: 1, origins: ['https://example.com'], bindings: {}, steps };
}

async function boot() {
  const app = new LocalBridge({
    operatorToken: 'a'.repeat(48),
    agentToken: 'b'.repeat(48),
    allowAgentQueue: true,
    autonomyMode: 'full-auto',
    hermes: { health: async () => ({ ok: true }), plan: async () => ({ kind: 'done' }), planDesktop: async () => ({ kind: 'done' }) }
  });
  const port = await app.listen(0);
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1${path}`, {
      method: body == null ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${'a'.repeat(48)}` },
      body: body == null ? undefined : JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  return { request, close: () => app.close() };
}

async function waitDone(request) {
  for (let i = 0; i < 40; i++) {
    const state = await request('/skill/replay');
    if (state.data?.running === false) return state;
    await new Promise(resolve => setImmediate(resolve));
  }
  return request('/skill/replay');
}

function pageAction() {
  const worker = read('../extension/worker.js');
  const start = worker.indexOf('function runDOMAction');
  const end = worker.indexOf('async function executeAction');
  return new Function(`${worker.slice(start, end)}; return runDOMAction;`)();
}

test('replay requires approval for submit send post delete form submit and enter in every mode', async (t) => {
  for (const autonomyMode of ['full-auto', 'smart-gate', 'supervised', 'autonomous']) {
    for (const label of ['Send', 'Post', 'Delete']) {
      assert.equal(clickDisposition({ label, selector: '#go', autonomyMode, approved: false, replay: true }).allow, false);
      assert.equal(clickDisposition({ label, selector: '#go', autonomyMode, approved: true, replay: true }).allow, true);
    }
    assert.equal(clickDisposition({
      label: 'Continue', selector: '#go', inputType: 'submit', inFormSubmit: true, autonomyMode, approved: false, replay: true
    }).allow, false);
    assert.equal(clickDisposition({
      pressEnter: true, selector: '#q', label: 'Search', autonomyMode, approved: false, replay: true
    }).allow, false);
    assert.equal(clickDisposition({ key: 'Enter', autonomyMode, approved: false, replay: true }).allow, false);
    assert.equal(clickDisposition({ key: 'Space', autonomyMode, approved: false, replay: true }).allow, false);
  }
  assert.equal(clickDisposition({ pressEnter: true, autonomyMode: 'supervised', approved: false, selector: '#q' }).allow, false);
  assert.equal(clickDisposition({ pressEnter: true, autonomyMode: 'smart-gate', approved: false, selector: '#q' }).allow, false);
  assert.equal(clickDisposition({ key: 'Enter', autonomyMode: 'supervised', approved: false, selector: '#q' }).allow, false);
  assert.equal(clickDisposition({ pressEnter: true, autonomyMode: 'full-auto', approved: false, selector: '#q' }).allow, true);
  assert.equal(clickDisposition({ label: 'Send', selector: '#send', autonomyMode: 'full-auto', approved: false }).allow, true);

  const worker = read('../extension/worker.js');
  assert.match(worker, /post/);
  assert.doesNotMatch(worker, /autonomyMode !== 'full-auto'/);
  assert.match(worker, /args: \[action\.kind, p, autonomy, approved, replayOn\]/);
  const run = pageAction();
  let clicked = false;
  const button = {
    nodeType: 1, tagName: 'BUTTON', type: 'submit', id: 'go', innerText: 'Continue',
    getAttribute: (name) => (name === 'type' ? 'submit' : null),
    closest: (sel) => (String(sel).includes('form') ? { nodeType: 1, tagName: 'FORM', id: 'edit', getAttribute: () => null, querySelectorAll: () => [] } : null),
    click: () => { clicked = true; },
    focus() {}
  };
  globalThis.document = { querySelector: () => button, activeElement: button, body: button };
  const blocked = run('click', { selector: '#go', replay: true }, 'full-auto', false, true);
  assert.equal(blocked.outcome, 'failed');
  assert.equal(clicked, false);
  const allowed = run('click', { selector: '#go' }, 'full-auto', false, false);
  assert.equal(allowed.outcome, 'succeeded');
  assert.equal(clicked, true);

  const { request, close } = await boot();
  t.after(close);
  await request('/enable', { tabId: 4, url: 'https://example.com/', autonomy: 'full-auto' });
  const cases = [
    step({ op: 'submit', selector: '#go', label: 'Continue' }),
    step({ op: 'click', selector: '#go', label: 'Continue', inputType: 'submit' }),
    step({ op: 'click', selector: '#go', label: 'Post' }),
    step({ op: 'type', selector: '#q', text: 'hi', pressEnter: true }),
    step({ op: 'press-key', key: 'Enter' }),
    step({ op: 'press-key', key: 'Space' })
  ];
  for (const one of cases) {
    assert.equal(isSensitiveStep(one.op === 'type' || one.op === 'press-key' || one.inputType === 'submit' || one.op === 'submit' || one.label === 'Post' ? one : one), true);
    const started = await request('/skill/replay', skill(one.op, [one]));
    assert.equal(started.status, 200, JSON.stringify(started.data));
    const polled = await request('/poll');
    assert.equal(polled.data.action?.status, 'approval_required', JSON.stringify(one));
    await request('/reject', { id: polled.data.action.id });
    const done = await waitDone(request);
    assert.equal(done.data.reason, 'APPROVAL_DENIED');
    assert.equal((await request('/poll')).data.action, null);
  }
});

test('pay matches the control and its closest button or form and never runs', () => {
  const button = {
    nodeType: 1, tagName: 'BUTTON', id: 'pay_now', innerText: 'Continue',
    getAttribute: () => null, closest: () => null
  };
  const span = {
    nodeType: 1, tagName: 'SPAN', id: '', getAttribute: () => null,
    closest: (sel) => (String(sel).includes('button') ? button : null)
  };
  const context = controlSurfaceBlob(span);
  assert.match(context, /pay_now/);
  for (const sample of [
    { label: 'Continue', selector: '#go', context },
    { label: 'Continue', selector: 'button.checkout_btn' },
    { label: 'Payment', selector: '#go' },
    { label: 'Place order', selector: '#go' }
  ]) {
    assert.equal(clickDisposition({ ...sample, autonomyMode: 'full-auto', approved: true, replay: true }).observation, 'Pay click blocked');
    assert.equal(isPayStep(sample), true);
  }
  assert.equal(clickDisposition({
    pressEnter: true, selector: '#email', context: 'pay_now', autonomyMode: 'full-auto', approved: true
  }).allow, false);

  let submitted = false;
  const form = {
    nodeType: 1, tagName: 'FORM', id: 'pay_now',
    getAttribute: (name) => (name === 'id' ? 'pay_now' : null),
    querySelectorAll: () => [{ innerText: 'Place order', id: '', getAttribute: () => null }],
    requestSubmit: () => { submitted = true; },
    submit: () => { submitted = true; },
    closest: () => null
  };
  const input = {
    nodeType: 1, tagName: 'INPUT', type: 'email', id: 'email', form,
    getAttribute: () => null,
    closest: (sel) => (String(sel).includes('form') ? form : null),
    dispatchEvent() {},
    focus() {}
  };
  globalThis.document = { querySelector: () => null, activeElement: input, body: input };
  const run = pageAction();
  const result = run('press-key', { key: 'Enter', replay: true }, 'full-auto', true, true);
  assert.equal(result.observation, 'Pay click blocked');
  assert.equal(submitted, false);
});

test('one secret matcher covers password and payment aliases labels and bindings', () => {
  assert.equal(classifyField({ name: 'user_password' }), 'password');
  assert.equal(classifyField({ name: 'passwd' }), 'password');
  assert.equal(classifyField({ id: 'pwd' }), 'password');
  assert.equal(classifyField({ ariaLabel: 'Password' }), 'password');
  assert.equal(classifyField({ name: 'card_number' }), 'payment');
  assert.equal(classifyField({ autocomplete: 'cc-num' }), 'payment');
  assert.equal(classifyField({ label: 'Card number' }), 'payment');
  assert.equal(classifyField({ ariaLabel: 'CVV' }), 'payment');
  assert.equal(classifyField({ name: 'cvc' }), 'payment');
  assert.equal(classifyField({ id: 'iban' }), 'payment');
  assert.equal(classifyField({ autocomplete: 'username' }), 'plain');

  const ir = read('../src/skill-ir.mjs');
  const worker = read('../extension/worker.js');
  assert.match(ir, /from '\.\.\/extension\/act-gate\.js'/);
  assert.match(worker, /classifyField\(/);
  assert.equal(isCredentialStep({ name: 'user_password' }), true);
  assert.equal(isCredentialStep({ ariaLabel: 'IBAN' }), true);

  for (const field of [
    { name: 'user_password' }, { name: 'passwd' }, { id: 'pwd' }, { ariaLabel: 'Password' },
    { name: 'card_number' }, { autocomplete: 'cc-num' }, { label: 'Card number' },
    { ariaLabel: 'CVV' }, { name: 'cvc' }, { id: 'iban' }
  ]) {
    const rec = new SkillRecorder();
    assert.equal(rec.start('https://example.com').ok, true);
    const saved = rec.observe({ op: 'type', origin: 'https://example.com', selector: '#f', text: 'SECRET-VALUE', ...field });
    assert.equal(saved.redacted, true);
    assert.equal(JSON.stringify({ notes: rec.notes, steps: rec.steps, bindings: rec.bindings }).includes('SECRET-VALUE'), false);
  }

  const named = validateSkillIR(skill('secret-name', [step({ op: 'observe' })]));
  named.ok = named.ok;
  const rejected = validateSkillIR({
    name: 'secret-binding',
    version: 1,
    origins: ['https://example.com'],
    bindings: { user_password: { origin: 'https://example.com', value: 'SECRET-VALUE' } },
    steps: [step()]
  });
  assert.equal(rejected.ok, false);
  assert.ok(rejected.errors.includes('SECRET_BINDING'));
  assert.equal(JSON.stringify(rejected).includes('SECRET-VALUE'), false);

  const bound = validateSkillIR({
    name: 'secret-binding',
    version: 1,
    origins: ['https://example.com'],
    bindings: { code: { origin: 'https://example.com', value: 'SECRET-VALUE' } },
    steps: [step({ op: 'type', selector: '#n', binding: 'code', autocomplete: 'cc-num' })]
  });
  assert.equal(bound.ok, false);
  assert.ok(bound.errors.includes('SECRET_BINDING'));
  assert.equal(JSON.stringify(bound).includes('SECRET-VALUE'), false);
});

test('recording does not pause on the operator and enable plus replay resume', () => {
  const monitor = read('../extension/monitor.js');
  const panel = read('../extension/panel.js');
  const worker = read('../extension/worker.js');
  assert.match(monitor, /__hermesRecording/);
  assert.match(worker, /recordingActive && message\.source !== 'hud-pause'/);
  const enable = panel.slice(panel.indexOf('async function enableTab'), panel.indexOf('async function enable('));
  const replay = panel.slice(panel.indexOf('async function replaySkill'), panel.indexOf('async function heartbeat'));
  assert.match(enable, /hermes-resume/);
  assert.match(replay, /hermes-resume/);
  const listener = panel.slice(panel.indexOf('chrome.runtime.onMessage.addListener'));
  assert.match(listener, /recordingOn && m\.source !== 'hud-pause'/);
});

test('recorder keeps stable selectors, reinjects after navigation, and stores submit', () => {
  const recorder = read('../extension/recorder.js');
  const panel = read('../extension/panel.js');
  const worker = read('../extension/worker.js');
  assert.match(recorder, /nth-of-type/);
  assert.doesNotMatch(recorder, /setAttribute\('data-hermes-ref'/);
  assert.match(recorder, /op: submit \? 'submit'/);
  assert.equal(cleanSelector('[data-hermes-ref="abc"]'), '');
  const heartbeat = panel.slice(panel.indexOf('async function heartbeat'), panel.indexOf('async function tick'));
  assert.match(heartbeat, /files: \['recorder\.js'\]/);
  assert.match(worker, /files: \['recorder\.js'\]/);
  assert.match(worker, /onUpdated/);

  const rec = new SkillRecorder();
  assert.equal(rec.start('https://example.com').ok, true);
  assert.equal(rec.observe({
    op: 'click', origin: 'https://example.com', selector: '[data-hermes-ref="r1"]', label: 'Go'
  }).error, 'BAD_SELECTOR');
  assert.equal(rec.observe({
    op: 'submit', origin: 'https://example.com', selector: '#go', label: 'Continue'
  }).stored, true);
  const stopped = rec.stop();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.skill.steps[0].op, 'submit');
  assert.equal(stopped.skill.steps[0].inputType, 'submit');
  assert.equal(JSON.stringify(stopped.skill).includes('data-hermes-ref'), false);
  const rejected = validateSkillIR(skill('ref', [step({ op: 'click', selector: '[data-hermes-ref="h1"]' })]));
  assert.equal(rejected.ok, false);
  assert.ok(rejected.errors.includes('BAD_SELECTOR'));
});

test('replay evidence retries only failed assertions and defaults retry to zero', async (t) => {
  const raw = validateSkillIR({
    name: 'retry',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    steps: [{ op: 'observe', origin: 'https://example.com', assertion: { type: 'origin', origin: 'https://example.com' } }]
  });
  assert.equal(raw.ok, true);
  assert.equal(raw.skill.steps[0].retry.max, 0);

  const plain = { op: 'observe', origin: 'https://example.com', retry: { max: 2, settle_ms: 0 } };
  assert.equal(replayRetryDecision('ASSERTION_FAILED', plain, 0), true);
  assert.equal(replayRetryDecision('ASSERTION_FAILED', plain, 2), false);
  assert.equal(replayRetryDecision('STOPPED', plain, 0), false);
  assert.equal(replayRetryDecision('APPROVAL_DENIED', plain, 0), false);
  assert.equal(replayRetryDecision('STEP_FAILED', plain, 0), false);
  assert.equal(replayRetryDecision('ASSERTION_FAILED', { ...plain, op: 'submit', selector: '#go' }, 0), false);

  const worker = read('../extension/worker.js');
  for (const kind of ['wait', 'open-tab', 'activate-tab', 'close-tab', 'navigate']) {
    assert.match(worker, new RegExp(`kind === '${kind}'[\\s\\S]{0,1600}evidence`));
  }

  const { request, close } = await boot();
  t.after(close);
  await request('/enable', { tabId: 8, url: 'https://example.com/', autonomy: 'full-auto' });
  const failing = {
    name: 'retry-run',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    steps: [step({
      assertion: { type: 'text-includes', text: 'Ready' },
      retry: { max: 2, settle_ms: 0 }
    })]
  };
  assert.equal((await request('/skill/replay', failing)).status, 200);
  let seen = 0;
  for (let i = 0; i < 5; i++) {
    let polled = null;
    for (let n = 0; n < 20; n++) {
      polled = await request('/poll');
      if (polled.data.action) break;
      await new Promise(resolve => setImmediate(resolve));
    }
    if (!polled?.data?.action) break;
    seen += 1;
    assert.equal((await request('/claim', { id: polled.data.action.id })).status, 200);
    await request('/result', {
      id: polled.data.action.id,
      outcome: 'succeeded',
      evidence: { url: 'https://example.com/ready', title: 'Example', text: 'Nope', selectorFound: false }
    });
  }
  const done = await waitDone(request);
  assert.equal(seen, 3);
  assert.equal(done.data.reason, 'ASSERTION_FAILED');

  const denied = await request('/skill/replay', skill('deny', [step({
    op: 'click', selector: '#send', retry: { max: 2, settle_ms: 0 }
  })]));
  assert.equal(denied.status, 200);
  const waiting = await request('/poll');
  await request('/reject', { id: waiting.data.action.id });
  const stopped = await waitDone(request);
  assert.equal(stopped.data.reason, 'APPROVAL_DENIED');
  assert.equal((await request('/poll')).data.action, null);
});
