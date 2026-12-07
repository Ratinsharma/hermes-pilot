import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalBridge } from '../src/bridge.mjs';
import { classifyField, isLuhnCardNumber } from '../extension/act-gate.js';
import { frameOriginOk as chromeFrameOriginOk } from '../extension/frame-target.js';
import { frameOriginOk as firefoxFrameOriginOk } from '../extension-firefox/frame-target.js';
import { describeTarget, detectCaptcha, scanPage, scanShowsCheckout } from '../extension/page-scan.js';
import {
  abortBeforeAttempt, applyPanelClose, claimAfterLiveScan, panelCloseDecision,
  publishLiveScan, replayAfterLiveScan, resumeAllowed, unattendedView
} from '../extension/live-scan.js';
import { SkillRecorder } from '../src/recorder.mjs';
import { replayRetryDecision } from '../src/replay.mjs';
import { validateSkillIR } from '../src/skill-ir.mjs';

const TOP = 'https://example.com';
const OTHER = 'https://other.example';
const CHILD = 'https://child.example';
const EVIL = 'https://evil.example';
const CARD = '4242424242424242';
const NOT_CARD = '4242424242424241';

function read(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

function step(extra) {
  return {
    op: 'observe',
    origin: TOP,
    assertion: { type: 'origin', origin: TOP },
    frame: [],
    shadow: [],
    retry: { max: 0, settle_ms: 0 },
    see: 'dom',
    captcha: false,
    ...extra
  };
}

function skill(name, steps, origins = [TOP], bindings = {}) {
  return { name, version: 1, origins, bindings, steps };
}

function clickSkill(name, extra = {}, origins = [TOP]) {
  return skill(name, [step({ op: 'click', selector: '#go', ...extra })], origins);
}

async function boot() {
  const app = new LocalBridge({
    operatorToken: 'a'.repeat(48),
    agentToken: 'b'.repeat(48),
    allowAgentQueue: true,
    autonomyMode: 'full-auto',
    hermes: {
      health: async () => ({ ok: true }),
      plan: async () => ({ kind: 'done', message: 'model' }),
      planDesktop: async () => ({ kind: 'done', message: 'model' })
    }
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
  return { request, close: () => app.close() };
}

function extensionApi(request) {
  return async (path, body) => {
    const response = await request('operator', path, body);
    if (response.status >= 400) {
      throw Object.assign(new Error(response.data?.error || String(response.status)), { data: response.data });
    }
    return response.data;
  };
}

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

async function settled(request, pred) {
  let last;
  for (let i = 0; i < 20; i += 1) {
    last = await request('operator', '/skill/replay');
    if (pred(last)) return last;
    await tick();
  }
  return last;
}

async function untilQueued(request) {
  let state;
  let polled;
  for (let i = 0; i < 20; i += 1) {
    state = await request('operator', '/skill/replay');
    polled = await request('operator', '/poll');
    if (state.data?.running === false || polled.data?.action) return { state, polled };
    await tick();
  }
  return { state, polled };
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr', 'iframe', 'frame']);

function decode(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseAttrs(raw) {
  const attrs = {};
  const re = /([:@\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(String(raw || '')))) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function matches(node, sel) {
  if (!node?.tag) return false;
  const part = sel.trim();
  if (part.startsWith('#')) return node.id === part.slice(1);
  if (part.startsWith('.')) return node.className.split(/\s+/).filter(Boolean).includes(part.slice(1));
  const boxed = part.match(/^([a-zA-Z][\w:-]*)?\[([^\]]+)\]$/);
  if (boxed) {
    if (boxed[1] && node.tag !== boxed[1].toLowerCase()) return false;
    const body = boxed[2].trim();
    const eq = body.match(/^([:@\w-]+)\s*=\s*"([^"]*)"$/) || body.match(/^([:@\w-]+)\s*=\s*'([^']*)'$/);
    if (eq) return node.getAttribute(eq[1]) === eq[2];
    return node.getAttribute(body) != null;
  }
  return node.tag === part.toLowerCase();
}

function query(node, selector, first) {
  const parts = String(selector || '').split(',').map(entry => entry.trim()).filter(Boolean);
  const found = [];
  const walk = (el) => {
    for (const child of el.children || []) {
      if (child.text != null) continue;
      if (parts.some(part => matches(child, part))) found.push(child);
      walk(child);
    }
  };
  walk(node);
  return first ? (found[0] || null) : found;
}

function make(tag, attrs) {
  const node = {
    tag,
    tagName: tag.toUpperCase(),
    id: attrs.id || '',
    className: attrs.class || '',
    attrs,
    children: [],
    getAttribute(name) {
      const key = String(name || '').toLowerCase();
      return Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null;
    }
  };
  Object.defineProperty(node, 'textContent', {
    get() {
      return node.children.map(child => (child.text != null ? child.text : child.textContent || '')).join('');
    }
  });
  node.querySelector = (sel) => query(node, sel, true);
  node.querySelectorAll = (sel) => query(node, sel, false);
  return node;
}

function documentFromHtml(html) {
  const root = make('document', {});
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)\b([^>]*?)(\/?)>|([^<]+)/g;
  let match;
  while ((match = re.exec(String(html || '')))) {
    if (match[0].startsWith('<!--')) continue;
    if (match[1]) {
      const tag = match[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (match[2]) {
      const tag = match[2].toLowerCase();
      const node = make(tag, parseAttrs(match[3] || ''));
      stack[stack.length - 1].children.push(node);
      if (!match[4] && !VOID.has(tag)) stack.push(node);
      continue;
    }
    if (match[5]) {
      const text = decode(match[5]);
      if (text) stack[stack.length - 1].children.push({ text });
    }
  }
  return root;
}

function readScan(html) {
  return () => {
    const doc = documentFromHtml(html);
    const scan = scanPage(doc);
    const facts = describeTarget([], '#go', doc);
    if (facts?.ok) scan.target = facts;
    return scan;
  };
}

async function arm(request, url = `${TOP}/`) {
  const armed = await request('operator', '/enable', { tabId: 7, url, autonomy: 'full-auto' });
  assert.equal(armed.status, 200);
}

test('live scan is fresh before enqueue and claim, then cleared', async (t) => {
  const widgetHtml = read('./fixtures/captcha/widget.html');
  const keywordHtml = read('./fixtures/captcha/keyword.html');
  const payHtml = read('./fixtures/shop/pay.html');
  const plainHtml = '<button id="go" type="button">Go</button>';
  const confirmHtml = '<button id="go" type="button">Confirm</button>';
  const confirmImgHtml = '<button id="go" type="button"><img alt="Confirm"></button>';
  const buyImgHtml = '<button id="go" type="button"><img alt="Buy now"></button>';
  const besideHtml = '<button type="button">Pay</button><button id="go" type="button">Save draft</button>';
  const widgetDoc = documentFromHtml(widgetHtml);
  const payDoc = documentFromHtml(payHtml);
  assert.equal(detectCaptcha(scanPage(widgetDoc)), true);
  assert.equal(detectCaptcha(scanPage(documentFromHtml(keywordHtml))), false);
  assert.equal(scanShowsCheckout(scanPage(payDoc)), true);
  assert.equal(JSON.stringify(scanPage(payDoc)).includes('4242'), false);
  assert.equal(JSON.stringify(scanPage(payDoc)).includes('s3cret'), false);

  const { request, close } = await boot();
  t.after(close);
  const api = extensionApi(request);
  await arm(request);
  const top = async () => TOP;

  await replayAfterLiveScan(api, readScan(widgetHtml), clickSkill('widget-click'));
  const paused = await settled(request, (res) => res.data?.running === false);
  assert.equal(paused.data.reason, 'CAPTCHA_PAUSE');
  assert.notEqual(paused.data.reason, 'STEP_FAILED');
  assert.equal(paused.data.dispatch, false);
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal((await request('operator', '/status')).data.current, null);

  await replayAfterLiveScan(api, readScan(keywordHtml), clickSkill('keyword-click'));
  const keyword = await untilQueued(request);
  assert.notEqual(keyword.state.data.reason, 'CAPTCHA_PAUSE');
  assert.equal(keyword.polled.data.action.kind, 'click');
  const keywordId = keyword.polled.data.action.id;
  await assert.rejects(
    () => claimAfterLiveScan(api, () => scanPage(widgetDoc), keywordId, top),
    (err) => err.message === 'CAPTCHA_PAUSE' && err.data?.dispatch === false
  );
  const stuck = await settled(request, (res) => res.data?.reason === 'CAPTCHA_PAUSE');
  assert.equal(stuck.data.dispatch, false);
  assert.equal((await request('operator', '/poll')).data.action, null);

  const expect = { amount: '19.00', currency: 'EUR' };
  await replayAfterLiveScan(api, readScan(payHtml), clickSkill('pay-click', { expect }));
  const pay = await settled(request, (res) => res.data?.running === false);
  assert.equal(pay.data.reason, 'PAY_BLOCKED');
  assert.equal(pay.data.paySheet.merchant, 'Northwind Goods');
  assert.equal(pay.data.paySheet.amount, '19.00');
  assert.equal(pay.data.paySheet.currency, 'EUR');
  assert.equal(pay.data.paySheet.confirmEnabled, true);
  assert.equal(pay.data.paySheet.clicked, false);
  assert.equal(pay.data.dispatch, false);
  const payJson = JSON.stringify(pay.data);
  assert.equal(payJson.includes('Spoof Mart'), false);
  assert.equal(payJson.includes('4242'), false);
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal((await request('operator', '/status')).data.current, null);

  await replayAfterLiveScan(api, readScan(plainHtml), clickSkill('plain-click'));
  const plain = await untilQueued(request);
  assert.notEqual(plain.state.data.reason, 'CAPTCHA_PAUSE');
  assert.equal(plain.polled.data.action.kind, 'click');
  await assert.rejects(
    () => claimAfterLiveScan(api, () => scanPage(payDoc), plain.polled.data.action.id, top),
    (err) => err.message === 'PAY_BLOCKED' && err.data?.clicked === false && err.data?.paySheet?.merchant === 'Northwind Goods'
  );
  const payClaim = await settled(request, (res) => res.data?.reason === 'PAY_BLOCKED');
  assert.equal(payClaim.data.paySheet.clicked, false);
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal((await request('operator', '/status')).data.current, null);

  for (const html of [confirmHtml, confirmImgHtml, buyImgHtml]) {
    await replayAfterLiveScan(api, readScan(html), clickSkill(`checkout-${html.length}`));
    const blocked = await settled(request, (res) => res.data?.running === false);
    assert.equal(blocked.data.reason, 'PAY_BLOCKED');
    assert.equal(blocked.data.paySheet.clicked, false);
    assert.equal((await request('operator', '/poll')).data.action, null);
    assert.equal((await request('operator', '/status')).data.current, null);
  }

  await replayAfterLiveScan(api, readScan(besideHtml), clickSkill('beside-pay'));
  const beside = await untilQueued(request);
  assert.equal(beside.polled.data.action.kind, 'click');
  assert.notEqual(beside.state.data.reason, 'PAY_BLOCKED');
  await request('operator', '/stop', { reason: 'operator' });
  assert.equal((await request('operator', '/poll')).data.action, null);

  await arm(request);
  await replayAfterLiveScan(api, readScan(plainHtml), clickSkill('go-queues'));
  const go = await untilQueued(request);
  assert.equal(go.polled.data.action.kind, 'click');
  assert.notEqual(go.state.data.reason, 'CAPTCHA_PAUSE');
  await request('operator', '/stop', { reason: 'operator' });
  assert.equal((await request('operator', '/poll')).data.action, null);

  await arm(request);
  await replayAfterLiveScan(api, readScan(payHtml), clickSkill('go-on-pay', { expect }));
  const goPay = await settled(request, (res) => res.data?.running === false);
  assert.equal(goPay.data.reason, 'PAY_BLOCKED');
  assert.equal(goPay.data.paySheet.clicked, false);
  assert.equal((await request('operator', '/status')).data.current, null);

  await publishLiveScan(api, readScan(widgetHtml));
  await request('operator', '/stop', { reason: 'operator' });
  await arm(request);
  await api('/skill/replay', clickSkill('cleared-click'));
  const cleared = await untilQueued(request);
  assert.notEqual(cleared.state.data.reason, 'CAPTCHA_PAUSE');
  assert.equal(cleared.polled.data.action.kind, 'click');
  await request('operator', '/stop', { reason: 'operator' });

  await arm(request);
  const moved = clickSkill('origin-move', {}, [TOP, OTHER]);
  await replayAfterLiveScan(api, readScan(plainHtml), moved);
  const moving = await untilQueued(request);
  assert.equal(moving.polled.data.action.kind, 'click');
  const followed = await request('operator', '/heartbeat', { tabId: 7, url: `${OTHER}/cart`, follow: true });
  assert.equal(followed.status, 200);
  assert.equal((await request('operator', '/poll')).data.action, null);
  const away = await request('operator', '/status');
  assert.equal(away.data.armed, true);
  assert.equal(away.data.origin, OTHER);
  await settled(request, (res) => res.data?.running === false);
  await publishLiveScan(api, readScan(widgetHtml));
  const back = await request('operator', '/heartbeat', { tabId: 7, url: `${TOP}/back`, follow: true });
  assert.equal(back.status, 200);
  assert.equal((await request('operator', '/status')).data.origin, TOP);
  await api('/skill/replay', moved);
  const fresh = await untilQueued(request);
  assert.notEqual(fresh.state.data.reason, 'CAPTCHA_PAUSE');
  assert.equal(fresh.polled.data.action.kind, 'click');

  for (const file of ['../extension/panel.js', '../extension-firefox/panel.js']) {
    const panel = read(file);
    assert.match(panel, /replay\?\.paySheet/);
    assert.match(panel, /\$\('pay-sheet'\)\.hidden = !pay/);
    const replayFn = panel.slice(panel.indexOf('async function replaySkill'), panel.indexOf('async function heartbeat'));
    assert.ok(replayFn.indexOf('hermes-prepare-replay') < replayFn.indexOf("'/skill/replay'"));
  }
});

test('secret names and card-shaped values are rejected', async () => {
  assert.equal(classifyField({ name: 'pan' }), 'payment');
  assert.equal(classifyField({ id: 'cvv2' }), 'payment');
  assert.equal(classifyField({ selector: '#cc' }), 'payment');
  assert.equal(classifyField({ name: 'pass' }), 'password');
  assert.equal(classifyField({ name: 'passwd' }), 'password');
  assert.equal(classifyField({ name: 'password' }), 'password');
  for (const name of ['compass', 'span', 'success', 'accept', 'account']) {
    assert.equal(classifyField({ name, id: name, selector: `#${name}` }), 'plain');
  }
  assert.equal(isLuhnCardNumber(CARD), true);
  assert.equal(isLuhnCardNumber('4242 4242 4242 4242'), true);
  assert.equal(isLuhnCardNumber(NOT_CARD), false);
  assert.equal(isLuhnCardNumber('19.00'), false);

  for (const name of ['pan', 'cvv2', 'cc', 'pass']) {
    const named = validateSkillIR(skill('secret-name', [
      step({ op: 'type', selector: '#q', binding: name })
    ], [TOP], { [name]: { origin: TOP, value: 'hello' } }));
    assert.equal(named.ok, false);
    assert.equal(named.errors.includes('SECRET_BINDING'), true);
    const clicked = validateSkillIR(skill('secret-click', [step({ op: 'click', selector: `#${name}` })]));
    assert.equal(clicked.ok, false);
    assert.equal(clicked.errors.includes('SECRET_FIELD_BLOCKED'), true);
  }
  const account = validateSkillIR(skill('account', [step({ op: 'click', selector: '#account' })]));
  assert.equal(account.ok, true);
  const shaped = validateSkillIR(skill('shaped', [step({ op: 'type', selector: '#q', text: CARD })]));
  assert.equal(shaped.ok, false);
  assert.equal(shaped.errors.includes('SECRET_VALUE_FORBIDDEN'), true);
  assert.equal(JSON.stringify(shaped).includes('4242'), false);
  const spaced = validateSkillIR(skill('spaced', [
    step({ op: 'type', selector: '#q', binding: 'query' })
  ], [TOP], { query: { origin: TOP, value: '4242 4242 4242 4242' } }));
  assert.equal(spaced.ok, false);
  assert.equal(spaced.errors.includes('SECRET_VALUE_FORBIDDEN'), true);
  assert.equal(JSON.stringify(spaced).includes('4242'), false);
  const fine = validateSkillIR(skill('fine', [step({ op: 'type', selector: '#q', text: '19.00' })]));
  assert.equal(fine.ok, true);
  const near = validateSkillIR(skill('near', [step({ op: 'type', selector: '#q', text: NOT_CARD })]));
  assert.equal(near.ok, true);

  const recorder = new SkillRecorder();
  assert.equal(recorder.start(TOP).ok, true);
  const redacted = recorder.observe({
    op: 'type', origin: TOP, selector: '#pan', name: 'pan', text: CARD
  });
  assert.equal(redacted.redacted, true);
  assert.equal(redacted.stored, false);
  assert.equal(JSON.stringify(recorder.notes).includes('4242'), false);
  assert.equal(JSON.stringify(recorder.steps).includes('4242'), false);
  const kept = recorder.observe({ op: 'type', origin: TOP, selector: '#q', text: '19.00' });
  assert.equal(kept.stored, true);

  for (const file of ['../extension/worker.js', '../extension-firefox/worker.js']) {
    const src = read(file);
    assert.match(src, /cvv2/);
    assert.match(src, /isLuhnCardNumber/);
    assert.match(src, /Refused password or payment field/);
  }
  for (const file of ['../extension/recorder.js', '../extension-firefox/recorder.js']) {
    const src = read(file);
    assert.match(src, /cvv2/);
    assert.match(src, /sum % 10 === 0/);
  }
});

test('top origin is allowlisted at replay start and claim', async (t) => {
  for (const frameOriginOk of [chromeFrameOriginOk, firefoxFrameOriginOk]) {
    assert.equal(frameOriginOk(CHILD, CHILD, TOP, 4, [TOP, CHILD]), true);
    assert.equal(frameOriginOk(CHILD, CHILD, TOP, 4, [TOP]), false);
    assert.equal(frameOriginOk(TOP, TOP, TOP, 0, [TOP]), true);
    assert.equal(frameOriginOk(CHILD, CHILD, TOP, 4), true);
    assert.equal(frameOriginOk(TOP, CHILD, EVIL, 4), false);
    assert.equal(frameOriginOk(CHILD, CHILD, EVIL, 4, [CHILD]), false);
  }

  const { request, close } = await boot();
  t.after(close);
  const api = extensionApi(request);
  await arm(request);
  const plain = '<button id="go" type="button">Go</button>';
  const framed = step({
    op: 'click',
    selector: '#go',
    origin: CHILD,
    frame: ['iframe.child'],
    assertion: { type: 'origin', origin: CHILD }
  });
  await assert.rejects(
    () => replayAfterLiveScan(api, readScan(plain), skill('child-only', [framed], [CHILD])),
    (err) => err.message === 'ORIGIN_NOT_ALLOWLISTED'
  );
  assert.equal((await request('operator', '/poll')).data.action, null);

  await replayAfterLiveScan(api, readScan(plain), skill('framed-ok', [framed], [TOP, CHILD]));
  const queued = await untilQueued(request);
  assert.equal(queued.polled.data.action.kind, 'click');
  await assert.rejects(
    () => claimAfterLiveScan(api, readScan(plain), queued.polled.data.action.id, async () => EVIL),
    (err) => err.message === 'ORIGIN_NOT_ALLOWLISTED' && err.data?.dispatch === false
  );
  assert.equal((await request('operator', '/poll')).data.action, null);
  await settled(request, (res) => res.data?.running === false);
});

test('unattended refresh holds only while preconditions hold', async (t) => {
  assert.equal(panelCloseDecision({ replayRunning: false, panelRequired: true, preconditionsOk: true }), 'leave');
  assert.equal(panelCloseDecision({ replayRunning: true, panelRequired: true, preconditionsOk: true }), 'stop');
  assert.equal(panelCloseDecision({ replayRunning: true, panelRequired: false, preconditionsOk: true }), 'refresh');
  assert.equal(panelCloseDecision({ replayRunning: true, panelRequired: false, preconditionsOk: false }), 'stop');
  let calls = 0;
  const leaveApi = async () => { calls += 1; };
  assert.equal(await applyPanelClose(leaveApi, async () => null, { replayRunning: false }), 'leave');
  assert.equal(calls, 0);

  const { request, close } = await boot();
  t.after(close);
  const api = extensionApi(request);
  await arm(request);
  const plain = '<button id="go" type="button">Go</button>';
  const ir = skill('look', [step()]);
  await replayAfterLiveScan(api, readScan(plain), ir);
  const first = await untilQueued(request);
  const observed = await claimAfterLiveScan(api, readScan(plain), first.polled.data.action.id, async () => TOP);
  assert.equal(observed.action.kind, 'observe');
  await request('operator', '/result', {
    id: first.polled.data.action.id,
    outcome: 'succeeded',
    evidence: { url: `${TOP}/ready`, title: 'Fixture', text: 'Ready', selectorFound: false }
  });
  const passed = await settled(request, (res) => res.data?.running === false);
  assert.equal(passed.data.ok, true);
  assert.equal((await request('operator', '/skill/unattended', { on: true })).status, 200);

  await replayAfterLiveScan(api, readScan(plain), ir);
  const second = await untilQueued(request);
  assert.equal(second.polled.data.action.kind, 'observe');
  const replay = await request('operator', '/skill/replay');
  const status = await request('operator', '/status');
  const view = unattendedView(replay.data, status.data);
  assert.equal(view.panelRequired, false);
  assert.equal(view.preconditionsOk, true);
  assert.equal(replay.data.panelRequired, false);
  const refreshed = await applyPanelClose(api, async () => ({ id: 7, url: `${TOP}/` }), view);
  assert.equal(refreshed, 'refresh');
  const held = await request('operator', '/status');
  assert.equal(held.data.armed, true);
  assert.equal((await request('operator', '/poll')).data.action.id, second.polled.data.action.id);

  await assert.rejects(
    () => claimAfterLiveScan(api, readScan(plain), second.polled.data.action.id, async () => EVIL),
    (err) => err.message === 'ORIGIN_NOT_ALLOWLISTED'
  );
  assert.equal((await request('operator', '/poll')).data.action, null);
  await settled(request, (res) => res.data?.running === false);
  assert.equal((await request('operator', '/status')).data.armed, false);

  await arm(request);
  await replayAfterLiveScan(api, readScan(plain), ir);
  const third = await untilQueued(request);
  assert.ok(third.polled.data.action);
  const again = unattendedView((await request('operator', '/skill/replay')).data, (await request('operator', '/status')).data);
  assert.equal(again.panelRequired, false);
  const stopped = await applyPanelClose(api, async () => ({ id: 7, url: `${TOP}/` }), { ...again, panelRequired: true });
  assert.equal(stopped, 'stop');
  assert.equal((await request('operator', '/status')).data.armed, false);
  assert.equal((await request('operator', '/poll')).data.action, null);
});

test('stop gates press-key, abort, and resume re-arm', async (t) => {
  assert.equal(replayRetryDecision('STOPPED', step({ op: 'click', selector: '#go' }), 0), false);
  assert.equal(resumeAllowed({ armed: true, mode: 'browser', held: false, rearmed: false }), true);
  assert.equal(resumeAllowed({ armed: true, mode: 'browser', held: true, rearmed: false }), false);
  assert.equal(resumeAllowed({ armed: true, mode: 'browser', held: true, rearmed: true }), true);
  assert.equal(resumeAllowed({ armed: false, mode: 'browser', held: false, rearmed: true }), false);
  assert.equal(abortBeforeAttempt({ epoch: 1, abortEpoch: 1, backgroundHold: false, armed: true }), false);
  assert.equal(abortBeforeAttempt({ epoch: 1, abortEpoch: 2, backgroundHold: false, armed: true }), true);
  assert.equal(abortBeforeAttempt({ epoch: 1, abortEpoch: 1, backgroundHold: true, armed: true }), true);
  assert.equal(abortBeforeAttempt({ epoch: 1, abortEpoch: 1, backgroundHold: false, armed: false }), true);

  for (const file of ['../extension/worker.js', '../extension-firefox/worker.js']) {
    const src = read(file);
    const body = src.slice(src.indexOf('async function executeAction'), src.indexOf('async function watchGates'));
    assert.match(body, /writesDom = action\.kind === 'click' \|\| action\.kind === 'type' \|\| action\.kind === 'press-key'/);
    assert.ok(body.indexOf('claimAfterLiveScan') < body.indexOf('executeScript'));
    assert.match(body, /abortBeforeAttempt\(/);
    assert.match(src, /frameOriginOk\(p\.frameOrigin, liveOrigin, topOrigin, resolved\.frameId, p\.frameAllowlist\)/);
    assert.equal(src.includes('liveOrigin !== p.frameOrigin'), false);
    assert.equal(src.includes("autonomyMode !== 'full-auto'"), false);
    assert.match(src, /stop\('abort'\)/);
    assert.match(src, /hermes-prepare-replay/);
    assert.match(src, /return true/);
    assert.match(src, /resumeAllowed\(/);
    assert.match(src, /applyPanelClose\(/);
    assert.match(src, /unattendedView\(/);
  }

  const { request, close } = await boot();
  t.after(close);
  const api = extensionApi(request);
  await arm(request);
  await replayAfterLiveScan(api, readScan('<button id="go" type="button">Go</button>'), clickSkill('stop-click'));
  const queued = await untilQueued(request);
  assert.equal(queued.polled.data.action.kind, 'click');
  await request('operator', '/stop', { reason: 'operator' });
  assert.equal((await request('operator', '/poll')).data.action, null);
  const stopped = await settled(request, (res) => res.data?.running === false);
  assert.equal(stopped.data.reason, 'STOPPED');
});

test('full-auto live queue still runs a non-pay click without approval', async (t) => {
  const { request, close } = await boot();
  t.after(close);
  await arm(request);
  const queued = await request('operator', '/queue', { kind: 'click', selector: '#send' });
  assert.equal(queued.status, 200);
  assert.equal(queued.data.action.status, 'queued');
  assert.equal(queued.data.action.approvalRequired, false);
  assert.equal((await request('operator', '/poll')).data.action.approvalRequired, false);
});
