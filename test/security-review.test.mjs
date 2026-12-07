import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyField, clickDisposition, controlSurfaceBlob, isLuhnCardNumber, isPayText } from '../extension/act-gate.js';
import { readTargetMeta } from '../extension/frame-target.js';
import { blocksOnCheckout, captchaFrame, detectCaptcha, scanPage } from '../extension/page-scan.js';
import { LocalBridge } from '../src/bridge.mjs';
import { ControlArbiter } from '../src/control.mjs';
import { addSkill, listSkills, loadSkill, recordRun } from '../src/skill-library.mjs';
import { validateSkillIR } from '../src/skill-ir.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const OP = 'a'.repeat(48);
const AG = 'b'.repeat(48);

function step(extra = {}) {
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

function skill(name, steps, bindings = {}) {
  return { name, version: 1, origins: ['https://example.com'], bindings, steps };
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'hermes-review-'));
}

function pageAction() {
  const worker = read('../extension/worker.js');
  const start = worker.indexOf('function runDOMAction');
  const end = worker.indexOf('async function executeAction');
  return new Function(`${worker.slice(start, end)}; return runDOMAction;`)();
}

async function boot(now = () => Date.now(), autonomyMode = 'full-auto') {
  let plans = 0;
  const app = new LocalBridge({
    operatorToken: OP,
    agentToken: AG,
    allowAgentQueue: true,
    autonomyMode,
    now,
    hermes: {
      health: async () => ({ ok: true }),
      plan: async () => { plans += 1; return { kind: 'done' }; },
      planDesktop: async () => { plans += 1; return { kind: 'done' }; }
    }
  });
  const port = await app.listen(0);
  const request = async (role, path, body) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${role === 'operator' ? OP : AG}` };
    const response = await fetch(`http://127.0.0.1:${port}/v1${path}`, {
      method: body == null ? 'GET' : 'POST',
      headers,
      body: body == null ? undefined : JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  return { app, request, close: () => app.close(), plans: () => plans };
}

test('precheck blocks expired approval and stale lease without consuming the token or leaving a claim executing', async () => {
  let time = 10;
  const arbiter = new ControlArbiter({ now: () => time, maxLeaseMs: 90_000 });
  arbiter.grant('browser:tab-1', 90_000);
  const act = { id: 'a1', target: 'browser:tab-1', kind: 'send' };
  const { token } = arbiter.approve(act);
  assert.equal(arbiter.precheck(act, token).ok, true);
  assert.equal(arbiter.precheck(act, token).ok, true);
  assert.equal(arbiter.approvals.has(token), true);
  time = 31_000;
  assert.equal(arbiter.precheck(act, token).reason, 'EXACT_APPROVAL_REQUIRED');
  assert.equal(arbiter.approvals.has(token), true);
  const failed = await arbiter.execute(act, { perform: async () => {}, verify: async () => 'succeeded' }, token);
  assert.equal(failed.reason, 'EXACT_APPROVAL_REQUIRED');
  assert.equal(failed.receipt, undefined);
  assert.equal(arbiter.approvals.has(token), true);
  time = 100_000;
  assert.equal(arbiter.precheck(act, token).reason, 'STALE_OR_EXPIRED_LEASE');

  time = 1_000_000;
  const { app, request, close } = await boot(() => time, 'supervised');
  try {
    assert.equal((await request('operator', '/enable', { tabId: 4, url: 'https://example.com/', autonomy: 'supervised' })).status, 200);
    const queued = await request('agent', '/queue', { tabId: 4, kind: 'click', selector: '#go' });
    assert.equal(queued.data.action.status, 'approval_required');
    const id = queued.data.action.id;
    assert.equal((await request('operator', '/approve', { id })).status, 200);
    for (let i = 0; i < 8; i += 1) {
      time += 4000;
      assert.equal((await request('operator', '/heartbeat', { tabId: 4, url: 'https://example.com/' })).status, 200);
    }
    const claim = await request('operator', '/claim', { id });
    assert.equal(claim.status, 409);
    assert.equal(claim.data.error, 'EXACT_APPROVAL_REQUIRED');
    assert.equal((await request('operator', '/status')).data.current, null);
    const polled = await request('operator', '/poll');
    assert.equal(polled.data.action.status, 'approved');
    const item = app.queue.find(entry => entry.action.id === id);
    const again = await app.dispatch(item);
    assert.equal(again.error, 'EXACT_APPROVAL_REQUIRED');
    assert.equal(app.current, null);
    assert.equal(item.status, 'approved');
  } finally {
    await close();
  }
});

test('queue and queue-batch reject while replay or planArmed is active', async () => {
  const { app, request, close, plans } = await boot();
  try {
    await request('operator', '/enable', { tabId: 4, url: 'https://example.com/', autonomy: 'full-auto' });
    app.planArmed = true;
    const held = await request('agent', '/queue', { tabId: 4, kind: 'observe' });
    assert.equal(held.status, 409);
    assert.equal(held.data.error, 'REPLAY_IN_PROGRESS');
    const heldBatch = await request('agent', '/queue-batch', { actions: [{ tabId: 4, kind: 'observe' }] });
    assert.equal(heldBatch.status, 409);
    assert.equal(heldBatch.data.error, 'REPLAY_IN_PROGRESS');
    app.planArmed = false;
    const open = await request('agent', '/queue', { tabId: 4, kind: 'observe' });
    assert.equal(open.status, 200);
    await request('operator', '/reject', { id: open.data.action.id });

    const started = await request('operator', '/skill/replay', skill('send-step', [step({ op: 'click', selector: '#send' })]));
    assert.equal(started.status, 200);
    let polled = null;
    for (let i = 0; i < 20; i += 1) {
      polled = await request('operator', '/poll');
      if (polled.data.action?.status === 'approval_required') break;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(polled.data.action.status, 'approval_required');
    const during = await request('agent', '/queue', { tabId: 4, kind: 'click', selector: '#go' });
    assert.equal(during.status, 409);
    assert.equal(during.data.error, 'REPLAY_IN_PROGRESS');
    assert.equal(during.data.action, undefined);
    const duringBatch = await request('agent', '/queue-batch', { actions: [{ tabId: 4, kind: 'observe' }] });
    assert.equal(duringBatch.status, 409);
    assert.equal(duringBatch.data.error, 'REPLAY_IN_PROGRESS');
    await request('operator', '/reject', { id: polled.data.action.id });
    for (let i = 0; i < 30; i += 1) {
      const state = await request('operator', '/skill/replay');
      if (state.data?.running === false) break;
      await new Promise(resolve => setImmediate(resolve));
    }
    const after = await request('agent', '/queue', { tabId: 4, kind: 'observe' });
    assert.equal(after.status, 200);
    await request('operator', '/reject', { id: after.data.action.id });
    assert.equal(plans(), 0);
  } finally {
    await close();
  }
});

test('each click attempt rechecks frame, captcha, and checkout, and runDOMAction fails closed on origin mismatch', () => {
  const src = read('../extension/worker.js');
  const body = src.slice(src.indexOf('async function executeAction'), src.indexOf('async function watchGates'));
  const loop = body.slice(body.indexOf('while (true)'));
  const marks = [
    'resolveFrameId(',
    'frameOriginOk(p.frameOrigin, liveOrigin, topOrigin, resolved.frameId, p.frameAllowlist)',
    'readArmedScan(',
    'detectCaptcha(',
    'blocksOnCheckout(',
    'executeScript('
  ];
  let cursor = -1;
  for (const mark of marks) {
    const at = loop.indexOf(mark);
    assert.ok(at > cursor, mark);
    cursor = at;
  }
  assert.match(body, /writesDom = action\.kind === 'click' \|\| action\.kind === 'type' \|\| action\.kind === 'press-key'/);
  assert.ok(body.indexOf('claimAfterLiveScan') < body.indexOf('executeScript'));
  assert.match(src, /args: \[action\.kind, p, autonomy, approved, replayOn\]/);
  assert.equal(src.includes('liveOrigin !== p.frameOrigin'), false);
  const scanFn = src.slice(src.indexOf('async function readArmedScan'), src.indexOf('async function prepareReplay'));
  assert.match(scanFn, /captchaIds\.concat\(restIds\.slice\(0, 8\)\)/);
  assert.ok(scanFn.indexOf('captchaFrame(frame.url)') < scanFn.indexOf('.slice(0, 8)'));

  const run = pageAction();
  const prevDoc = globalThis.document;
  const hadLocation = Object.prototype.hasOwnProperty.call(globalThis, 'location');
  const prevLocation = globalThis.location;
  let clicked = false;
  const button = {
    nodeType: 1, tagName: 'BUTTON', id: 'go', innerText: 'Go',
    getAttribute: () => null, closest: () => null, focus() {},
    click() { clicked = true; }
  };
  try {
    let queried = false;
    globalThis.location = { origin: 'https://evil.example' };
    globalThis.document = {
      querySelector() { queried = true; return button; },
      activeElement: button,
      body: button
    };
    const refused = run('click', { selector: '#go' }, 'full-auto', true, false, 'https://example.com');
    assert.equal(refused.outcome, 'failed');
    assert.equal(refused.observation, 'Frame unreachable');
    assert.equal(queried, false);
    assert.equal(clicked, false);

    globalThis.location = { origin: 'https://example.com' };
    const allowed = run('click', { selector: '#go' }, 'full-auto', true, false, 'https://example.com');
    assert.equal(allowed.outcome, 'succeeded');
    assert.equal(clicked, true);

    clicked = false;
    const bare = run('click', { selector: '#go' }, 'full-auto', true, false);
    assert.equal(bare.outcome, 'succeeded');
    assert.equal(clicked, true);

    Object.defineProperty(globalThis, 'location', { configurable: true, get() { throw new Error('hidden'); } });
    clicked = false;
    const closed = run('click', { selector: '#go' }, 'full-auto', true, false, 'https://example.com');
    assert.equal(closed.observation, 'Frame unreachable');
    assert.equal(clicked, false);
  } finally {
    globalThis.document = prevDoc;
    try {
      if (hadLocation) globalThis.location = prevLocation;
      else delete globalThis.location;
    } catch { /* location may be a non-configurable host object */ }
  }
});

test('skill IR bindings never throw, and library caps IR size and run log', () => {
  const bad = validateSkillIR(skill('bad-bind', [step()], { query: null }));
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.includes('BAD_BINDING'));
  const throwing = skill('boom', [step()], {});
  throwing.bindings.query = {};
  Object.defineProperty(throwing.bindings.query, 'value', { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => validateSkillIR(throwing));
  const caught = validateSkillIR(throwing);
  assert.equal(caught.ok, false);
  assert.ok(caught.errors.includes('BAD_BINDING'));

  const dir = tempRoot();
  try {
    const name = 'huge-skill';
    mkdirSync(join(dir, name, 'scripts'), { recursive: true });
    writeFileSync(join(dir, name, 'scripts', 'skill.ir.json'), 'x'.repeat((512 * 1024) + 1));
    writeFileSync(join(dir, name, 'SKILL.md'), '# huge\n');
    assert.equal(loadSkill(dir, name).error, 'SKILL_TOO_LARGE');

    const broken = 'broken-skill';
    mkdirSync(join(dir, broken, 'scripts'), { recursive: true });
    writeFileSync(join(dir, broken, 'scripts', 'skill.ir.json'), JSON.stringify(skill(broken, [step()], { query: null })));
    writeFileSync(join(dir, broken, 'SKILL.md'), '# broken\n');
    assert.doesNotThrow(() => listSkills(dir));
    assert.equal(listSkills(dir).skills.some(row => row.name === broken), false);
    assert.equal(loadSkill(dir, broken).ok, false);

    for (let i = 0; i < 510; i += 1) {
      assert.equal(recordRun(dir, { name: 'huge-skill', at: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`, modelCalls: 0 }).ok, true);
    }
    const runs = JSON.parse(readFileSync(join(dir, 'runs.json'), 'utf8')).runs;
    assert.equal(runs.length, 500);
    const lib = read('../src/skill-library.mjs');
    assert.match(lib, /try \{ validated = validateSkillIR/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recorder ignores events unless recording, and the worker records only the armed tab then clears every frame', () => {
  const recorder = read('../extension/recorder.js');
  for (const kind of ["addEventListener('click'", "addEventListener('change'"]) {
    const at = recorder.indexOf(kind);
    assert.ok(at > 0);
    assert.match(recorder.slice(at, at + 280), /__hermesRecording !== true/);
  }
  const worker = read('../extension/worker.js');
  const recordAt = worker.indexOf("message?.type === 'hermes-record'");
  const recordBlock = worker.slice(recordAt, recordAt + 500);
  assert.match(recordBlock, /recordingActive !== true/);
  assert.match(recordBlock, /armedTabId/);
  const stopAt = worker.indexOf('__hermesRecording = false');
  assert.ok(stopAt > 0);
  assert.match(worker.slice(stopAt - 180, stopAt), /allFrames:\s*true/);
  const panel = read('../extension/panel.js');
  const panelStop = panel.indexOf('__hermesRecording = false');
  assert.match(panel.slice(panelStop - 180, panelStop), /allFrames:\s*true/);
});

test('secret tokens, pay button ids, and embedded luhn numbers are classified without plain-word false positives', () => {
  for (const field of [
    { name: 'otp' },
    { autocomplete: 'one-time-code' },
    { name: 'passcode' },
    { name: 'pin' },
    { name: 'securityCode' },
    { id: 'otpCode' },
    { name: 'cvv' },
    { autocomplete: 'cvc' }
  ]) {
    assert.notEqual(classifyField(field), 'plain', JSON.stringify(field));
  }
  for (const name of ['compass', 'span', 'success', 'accept', 'account', 'spinning']) {
    assert.equal(classifyField({ name }), 'plain', name);
  }
  assert.equal(isPayText('payNow'), true);
  assert.equal(isPayText('btn_pay'), true);
  assert.equal(clickDisposition({ selector: '#payNow', autonomyMode: 'full-auto', approved: true }).allow, false);
  assert.equal(clickDisposition({ selector: '.btn_pay', autonomyMode: 'full-auto', approved: true }).allow, false);
  assert.equal(isLuhnCardNumber('card 4242424242424242 thanks'), true);
  assert.equal(isLuhnCardNumber('4242.4242.4242.4242'), true);
  assert.equal(isLuhnCardNumber('4242 4242 4242 4242'), true);
  assert.equal(isLuhnCardNumber('19.00'), false);
  assert.equal(isLuhnCardNumber('42424242424242424242'), false);
  const recorder = read('../extension/recorder.js');
  for (const token of ['otp', 'passcode', 'pin', 'cvv', 'cvc', 'securitycode', 'one']) {
    assert.ok(recorder.includes(token));
  }
});

test('captcha scan keeps captcha frames, walks open shadow roots, and knows the extra hosts', () => {
  for (const src of [
    'https://client-api.arkoselabs.com/',
    'https://google.com/recaptcha/api2/anchor',
    'https://hcaptcha.com/',
    'https://challenges.cloudflare.com/',
    'https://api.geetest.com/'
  ]) {
    assert.equal(captchaFrame(src), true, src);
  }
  assert.equal(captchaFrame('https://google.com/search'), false);
  const frame = (src) => ({ src, getAttribute: (name) => (name === 'src' ? src : null) });
  const frames = [];
  for (let i = 0; i < 30; i += 1) frames.push(frame(`https://cdn.example/${i}`));
  frames.push(frame('https://client-api.arkoselabs.com/fc/api/'));
  const crowded = {
    querySelectorAll(sel) { return sel === 'iframe,frame' ? frames : []; },
    querySelector() { return null; }
  };
  assert.equal(detectCaptcha(scanPage(crowded)), true);

  const widget = frame('https://client-api.arkoselabs.com/fc/api/');
  const shadow = {
    querySelectorAll(sel) { return sel === 'iframe,frame' ? [widget] : []; },
    children: []
  };
  const host = { shadowRoot: shadow };
  const doc = {
    querySelectorAll(sel) {
      if (sel === 'iframe,frame') return [];
      if (sel === '*') return [host];
      return [];
    },
    querySelector() { return null; },
    children: [host]
  };
  assert.equal(detectCaptcha(scanPage(doc)), true);
});

test('wait milliseconds clamp to 0..10000 and the extension wait loop aborts on stop', () => {
  const high = validateSkillIR(skill('wait-high', [step({ op: 'wait', ms: 50000 })]));
  assert.equal(high.ok, true);
  assert.equal(high.skill.steps[0].ms, 10000);
  const low = validateSkillIR(skill('wait-low', [step({ op: 'wait', ms: -5 })]));
  assert.equal(low.ok, true);
  assert.equal(low.skill.steps[0].ms, 0);
  const worker = read('../extension/worker.js');
  const body = worker.slice(worker.indexOf('async function executeAction'), worker.indexOf('async function watchGates'));
  const waitBody = body.slice(body.indexOf("action.kind === 'wait'"), body.indexOf("action.kind === 'open-tab'"));
  assert.equal(waitBody.includes('p.ms || 500'), false);
  assert.match(waitBody, /abortEpoch/);
  assert.match(waitBody, /backgroundHold/);
  assert.match(waitBody, /Math\.min\(50/);
  assert.match(waitBody, /observation: 'aborted'/);
});

test('skill add and load reject symlink or junction paths before writing outside the root', () => {
  const dir = tempRoot();
  const outside = tempRoot();
  try {
    symlinkSync(outside, join(dir, 'evil-skill'), 'junction');
    const added = addSkill(dir, skill('evil-skill', [step()]));
    assert.equal(added.ok, false);
    assert.ok(added.error === 'SYMLINK' || added.error === 'BAD_NAME');
    assert.equal(existsSync(join(outside, 'SKILL.md')), false);
    assert.equal(existsSync(join(outside, 'scripts', 'skill.ir.json')), false);
    assert.equal(loadSkill(dir, 'evil-skill').ok, false);

    mkdirSync(join(dir, 'partial'), { recursive: true });
    symlinkSync(outside, join(dir, 'partial', 'scripts'), 'junction');
    const nested = addSkill(dir, skill('partial', [step()]));
    assert.equal(nested.ok, false);
    assert.ok(nested.error === 'SYMLINK' || nested.error === 'BAD_NAME');
    assert.equal(readdirSync(outside).length, 0);
    assert.equal(lstatSync(join(dir, 'partial', 'scripts')).isSymbolicLink(), true);

    const real = addSkill(dir, skill('safe-skill', [step()]));
    assert.equal(real.ok, true);
    assert.equal(loadSkill(dir, 'safe-skill').ok, true);
    assert.equal(existsSync(join(outside, 'SKILL.md')), false);
  } finally {
    for (const link of [join(dir, 'evil-skill'), join(dir, 'partial', 'scripts')]) {
      try { unlinkSync(link); } catch { /* link may already be gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('clicked div text and labelled-by count, and checkout uses the selector id plus scan.target', () => {
  const div = {
    nodeType: 1,
    tagName: 'DIV',
    id: 'go',
    innerText: 'Pay now',
    textContent: 'Pay now',
    getAttribute(name) { return name === 'aria-labelledby' ? 'lbl' : null; },
    ownerDocument: { getElementById(id) { return id === 'lbl' ? { innerText: 'Confirm order', textContent: 'Confirm order' } : null; } },
    closest() { return null; }
  };
  const blob = controlSurfaceBlob(div);
  assert.match(blob, /Pay now/);
  assert.match(blob, /Confirm order/);
  const meta = readTargetMeta([], '#go', 'click', { querySelector: () => div });
  assert.match(meta.label, /Pay now/);
  assert.match(meta.label, /Confirm order/);

  const beside = {
    controls: [
      { id: 'pay', tag: 'button', text: 'Pay now' },
      { id: 'go', tag: 'button', text: 'Save draft' }
    ],
    target: { id: 'go', tag: 'button', text: 'Save draft' },
    pay: {}
  };
  assert.equal(blocksOnCheckout(beside, '#go'), false);
  assert.equal(blocksOnCheckout(beside, '#go Save #pay'), true);
  assert.equal(blocksOnCheckout({ ...beside, target: { id: 'pay', tag: 'button', text: 'Pay now' } }, '#go'), true);

  const bridge = read('../src/bridge.mjs');
  assert.match(bridge, /blocksOnCheckout\(this\.pageScan, selector\)/);
  assert.match(bridge, /blocksOnCheckout\(this\.pageScan, step\.selector \|\| ''\)/);
  assert.equal(/blocksOnCheckout\([^)\n]*\.label/.test(bridge), false);
  assert.equal(/blocksOnCheckout\([^)\n]*targetLabel/.test(bridge), false);
});
