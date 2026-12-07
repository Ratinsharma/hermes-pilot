import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalBridge } from '../src/bridge.mjs';
import { clickDisposition } from '../extension/act-gate.js';
import { detectCaptcha, focusDecision, normalizeScan, parsePageHtml, scanPage } from '../extension/page-scan.js';

function read(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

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

function skill(name, steps, origins = ['https://example.com']) {
  return { name, version: 1, origins, bindings: {}, steps };
}

async function boot(mode = 'full-auto') {
  const plans = { count: 0 };
  const app = new LocalBridge({
    operatorToken: 'a'.repeat(48),
    agentToken: 'b'.repeat(48),
    allowAgentQueue: true,
    autonomyMode: mode,
    hermes: {
      health: async () => ({ ok: true }),
      plan: async () => { plans.count += 1; return { kind: 'done', message: 'model' }; },
      planDesktop: async () => { plans.count += 1; return { kind: 'done', message: 'model' }; }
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
  return { app, plans, request, close: () => app.close() };
}

function evidence(url, extra = {}) {
  return { url, title: 'Fixture', text: 'Ready', selectorFound: false, ...extra };
}

async function settle(request, evidenceFor) {
  const seen = [];
  for (let guard = 0; guard < 10; guard += 1) {
    const state = await request('operator', '/skill/replay');
    if (state.data?.running === false) return { state, seen };
    const polled = await request('operator', '/poll');
    const action = polled.data?.action;
    if (!action) {
      await new Promise(resolve => setImmediate(resolve));
      continue;
    }
    seen.push(action);
    if (action.status === 'approval_required') return { state, seen, held: action };
    const claimed = await request('operator', '/claim', { id: action.id });
    if (claimed.status !== 200) return { state, seen, held: claimed };
    await request('operator', '/result', {
      id: action.id,
      outcome: 'succeeded',
      evidence: evidenceFor(action)
    });
  }
  return { state: await request('operator', '/skill/replay'), seen };
}

test('new phase routes reject anonymous callers and the agent token', async (t) => {
  const { request, close } = await boot();
  t.after(close);
  for (const path of ['/skill/replay/continue', '/skill/page', '/skill/unattended', '/skill/pay/confirm']) {
    const anon = await request(null, path, {});
    assert.equal(anon.status, 401);
    assert.equal(anon.data.operatorToken, undefined);
    assert.equal((await request('agent', path, {})).status, 404);
  }
});

test('fixture widget pauses with no tool, then a cleared page passes the next assertion', async (t) => {
  const widget = read('./fixtures/captcha/widget.html');
  const cleared = read('./fixtures/captcha/cleared.html');
  const keyword = read('./fixtures/captcha/keyword.html');
  assert.equal(detectCaptcha(parsePageHtml(widget)), true);
  assert.equal(detectCaptcha(parsePageHtml(cleared)), false);
  assert.equal(detectCaptcha(parsePageHtml(keyword)), false);
  assert.equal(focusDecision({ focusTab: true, reason: 'CAPTCHA_PAUSE', tabId: 4 }).focus, true);
  assert.equal(focusDecision({ focusTab: true, reason: 'STOPPED' }).focus, false);

  const widgetDoc = {
    querySelectorAll(sel) {
      if (sel === 'iframe,frame') {
        return [{ getAttribute: () => 'https://www.recaptcha.net/recaptcha/api2/anchor', src: 'https://www.recaptcha.net/recaptcha/api2/anchor' }];
      }
      return [];
    },
    querySelector(sel) {
      if (sel === '.g-recaptcha') return { id: '', className: 'g-recaptcha', tagName: 'DIV', textContent: '' };
      return null;
    }
  };
  assert.equal(detectCaptcha(normalizeScan(scanPage(widgetDoc))), true);
  const secretInput = {
    querySelectorAll() { return []; },
    querySelector(sel) {
      if (sel === '[data-amount]') return { tagName: 'INPUT', textContent: '4242424242424242', value: '4242424242424242' };
      return null;
    }
  };
  assert.equal(JSON.stringify(scanPage(secretInput)).includes('4242'), false);

  const { plans, request, close } = await boot();
  t.after(close);
  await request('operator', '/enable', { tabId: 4, url: 'https://example.com/', autonomy: 'full-auto' });
  const posted = await request('operator', '/skill/page', { html: widget });
  assert.equal(posted.data.captcha, true);
  assert.equal(posted.data.solver, undefined);
  assert.equal(posted.data.screenshot, undefined);

  const ir = skill('widget-pause', [
    step(),
    step({ selector: '#ready', assertion: { type: 'text-includes', text: 'Ready' } })
  ]);
  assert.equal((await request('operator', '/skill/replay', ir)).status, 200);
  let paused = await request('operator', '/skill/replay');
  assert.equal(paused.data.reason, 'CAPTCHA_PAUSE');
  assert.equal(paused.data.timeline, 'Solve the check, then continue.');
  assert.equal(paused.data.focusTab, true);
  assert.equal(paused.data.dispatch, false);
  assert.equal(paused.data.solver, false);
  assert.equal(paused.data.screenshot, null);
  assert.equal(paused.data.modelCalls, 0);
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal(plans.count, 0);

  const still = await request('operator', '/skill/replay/continue', {
    html: widget,
    evidence: evidence('https://example.com/ready')
  });
  assert.equal(still.data.resumed, false);
  assert.equal(still.data.reason, 'CAPTCHA_PAUSE');
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal(plans.count, 0);

  const resumed = await request('operator', '/skill/replay/continue', {
    html: cleared,
    evidence: evidence('https://example.com/ready')
  });
  assert.equal(resumed.data.resumed, true);
  assert.equal(resumed.data.modelCalls, 0);
  const next = await request('operator', '/poll');
  assert.equal(next.data.action.payload.selector, '#ready');
  assert.equal(next.data.action.kind, 'observe');
  await request('operator', '/claim', { id: next.data.action.id });
  await request('operator', '/result', {
    id: next.data.action.id,
    outcome: 'succeeded',
    evidence: evidence('https://example.com/ready', { text: 'Ready' })
  });
  const done = await request('operator', '/skill/replay');
  assert.equal(done.data.ok, true);
  assert.equal(done.data.modelCalls, 0);
  assert.equal(done.data.healed, false);
  assert.equal(plans.count, 0);
});

test('resume re-reads a failed assertion and does not run the next step', async (t) => {
  const { plans, request, close } = await boot();
  t.after(close);
  await request('operator', '/enable', { tabId: 4, url: 'https://example.com/' });
  await request('operator', '/skill/page', { html: read('./fixtures/captcha/widget.html') });
  await request('operator', '/skill/replay', skill('reread', [
    step({ assertion: { type: 'text-includes', text: 'Ready' } }),
    step({ selector: '#next' })
  ]));
  const paused = await request('operator', '/skill/replay');
  assert.equal(paused.data.reason, 'CAPTCHA_PAUSE');
  const failed = await request('operator', '/skill/replay/continue', {
    html: read('./fixtures/captcha/cleared.html'),
    evidence: evidence('https://example.com/ready', { text: 'Still closed' })
  });
  assert.equal(failed.data.reason, 'ASSERTION_FAILED');
  assert.equal(failed.data.modelCalls, 0);
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal(plans.count, 0);
});

test('page text that only says captcha does not pause and calls no solver', async (t) => {
  const { plans, request, close } = await boot();
  t.after(close);
  await request('operator', '/enable', { tabId: 4, url: 'https://example.com/' });
  const posted = await request('operator', '/skill/page', { html: read('./fixtures/captcha/keyword.html') });
  assert.equal(posted.data.captcha, false);
  await request('operator', '/skill/replay', skill('keyword', [step({ selector: '#go' })]));
  const polled = await request('operator', '/poll');
  assert.equal(polled.data.action.payload.selector, '#go');
  assert.equal(polled.data.action.status, 'queued');
  const state = await request('operator', '/skill/replay');
  assert.notEqual(state.data.reason, 'CAPTCHA_PAUSE');
  assert.equal(state.data.solver, false);
  assert.equal(plans.count, 0);
});

test('shop fixture pay sheet uses the DOM amount and never clicks pay', async (t) => {
  const html = read('./fixtures/shop/pay.html');
  const scan = parsePageHtml(html);
  assert.equal(scan.pay.merchant, 'Northwind Goods');
  assert.equal(scan.pay.amount, '19.00');
  assert.equal(scan.pay.currency, 'EUR');
  assert.equal(JSON.stringify(scan).includes('s3cret-pass'), false);
  assert.equal(JSON.stringify(scan).includes('4242'), false);
  assert.equal(clickDisposition({
    label: 'Pay now', selector: '#pay', autonomyMode: 'full-auto', approved: true, replay: true
  }).allow, false);

  const { plans, request, close } = await boot();
  t.after(close);
  await request('operator', '/enable', { tabId: 9, url: 'https://shop.example/', autonomy: 'full-auto' });
  const posted = await request('operator', '/skill/page', { html });
  assert.equal(JSON.stringify(posted.data).includes('4242'), false);
  assert.equal(JSON.stringify(posted.data).includes('s3cret-pass'), false);

  const ir = skill('fixture-shop', [
    step({ origin: 'https://shop.example', assertion: { type: 'origin', origin: 'https://shop.example' } }),
    step({
      op: 'click',
      selector: '#pay',
      label: 'Pay now',
      merchant: 'Spoof Mart',
      origin: 'https://shop.example',
      expect: { amount: '19.00', currency: 'EUR' },
      assertion: { type: 'origin', origin: 'https://shop.example' }
    }),
    step({
      selector: '#after-pay',
      origin: 'https://shop.example',
      assertion: { type: 'text-includes', text: 'done' }
    })
  ], ['https://shop.example']);
  assert.equal((await request('operator', '/skill/replay', ir)).status, 200);
  const { state, seen } = await settle(request, () => evidence('https://shop.example/cart'));
  assert.equal(seen.some(action => action.payload?.selector === '#pay'), false);
  assert.equal(seen.some(action => action.payload?.selector === '#after-pay'), false);
  assert.equal(state.data.reason, 'PAY_BLOCKED');
  assert.equal(state.data.paySheet.merchant, 'Northwind Goods');
  assert.equal(state.data.paySheet.amount, '19.00');
  assert.equal(state.data.paySheet.currency, 'EUR');
  assert.equal(state.data.paySheet.confirmEnabled, true);
  assert.equal(state.data.paySheet.clicked, false);
  assert.equal(state.data.modelCalls, 0);
  assert.equal(plans.count, 0);
  assert.equal(JSON.stringify(state.data).includes('Spoof Mart'), false);
  assert.equal(JSON.stringify(state.data).includes('4242'), false);

  const focused = await request('operator', '/skill/pay/confirm', {});
  assert.equal(focused.status, 200);
  assert.equal(focused.data.focused, true);
  assert.equal(focused.data.clicked, false);
  assert.equal(focusDecision(focused.data).focus, false);
  const after = await request('operator', '/skill/replay');
  assert.equal(after.data.reason, 'PAY_BLOCKED');
  assert.equal(after.data.focusTab, true);
  assert.equal(after.data.paySheet.clicked, false);
  assert.equal(focusDecision(after.data).focus, true);
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal(plans.count, 0);
});

test('amount mismatch disables pay confirm and an IR step cannot pass the sheet', async (t) => {
  const { plans, request, close } = await boot();
  t.after(close);
  await request('operator', '/enable', { tabId: 9, url: 'https://shop.example/', autonomy: 'full-auto' });
  await request('operator', '/skill/page', { html: read('./fixtures/shop/pay.html') });
  const ir = skill('mismatch', [
    step({
      op: 'click',
      selector: '#pay',
      label: 'Pay now',
      origin: 'https://shop.example',
      expect: { amount: '20.00', currency: 'EUR' },
      assertion: { type: 'origin', origin: 'https://shop.example' }
    })
  ], ['https://shop.example']);
  await request('operator', '/skill/replay', ir);
  const state = await request('operator', '/skill/replay');
  assert.equal(state.data.reason, 'PAY_BLOCKED');
  assert.equal(state.data.paySheet.amount, '19.00');
  assert.equal(state.data.paySheet.confirmEnabled, false);
  assert.equal(state.data.paySheet.clicked, false);
  const denied = await request('operator', '/skill/pay/confirm', {});
  assert.equal(denied.status, 409);
  assert.equal(denied.data.error, 'CONFIRM_DISABLED');
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal(plans.count, 0);

  const secret = await request('operator', '/skill/replay', skill('card', [
    step({
      op: 'type',
      selector: '#cc',
      origin: 'https://shop.example',
      autocomplete: 'cc-number',
      text: '4242424242424242',
      assertion: { type: 'origin', origin: 'https://shop.example' }
    })
  ], ['https://shop.example']));
  assert.equal(secret.status, 422);
  assert.equal(JSON.stringify(secret.data).includes('4242'), false);
});

test('unattended is off by default and a compiled skill can finish with the panel closed', async (t) => {
  const { plans, request, close } = await boot();
  t.after(close);
  await request('operator', '/enable', { tabId: 3, url: 'https://www.wikipedia.org/', autonomy: 'full-auto' });
  const sample = await request('operator', '/skill/sample');
  assert.equal(sample.status, 200);
  await request('operator', '/skill/load', sample.data.skill);
  const tooSoon = await request('operator', '/skill/unattended', { on: true });
  assert.equal(tooSoon.status, 409);
  assert.equal(tooSoon.data.error, 'SUITE_A_REQUIRED');
  assert.equal((await request('operator', '/skill/unattended')).data.on, false);

  const fileFlag = {
    ...sample.data.skill,
    unattended: true,
    confirms: ['stale-confirm'],
    heal: false
  };
  const attended = await request('operator', '/skill/replay', fileFlag);
  assert.equal(attended.data.panelRequired, true);
  const first = await settle(request, action => evidence('https://www.wikipedia.org/ready', {
    selectorFound: action.kind === 'type'
  }));
  assert.equal(first.state.data.ok, true);
  assert.equal(first.state.data.modelCalls, 0);
  assert.equal(first.state.data.healed, false);
  assert.equal(plans.count, 0);

  const armed = await request('operator', '/skill/unattended', { on: true });
  assert.equal(armed.status, 200);
  assert.equal(armed.data.on, true);
  const second = await request('operator', '/skill/replay', sample.data.skill);
  assert.equal(second.status, 200);
  assert.equal(second.data.panelRequired, false);
  const walked = await settle(request, action => evidence('https://www.wikipedia.org/ready', {
    selectorFound: action.kind === 'type'
  }));
  assert.equal(walked.state.data.ok, true);
  assert.equal(walked.state.data.panelRequired, false);
  assert.equal(walked.state.data.modelCalls, 0);
  assert.equal(walked.state.data.healed, false);
  assert.equal(plans.count, 0);

  const dirtySkill = {
    ...sample.data.skill,
    steps: sample.data.skill.steps.map((entry, index) => index === 0
      ? { ...entry, assertion: { type: 'text-includes', text: 'changed' } }
      : entry)
  };
  const dirty = await request('operator', '/skill/replay', dirtySkill);
  assert.equal(dirty.status, 409);
  assert.equal(dirty.data.failures.includes('DIRTY_SKILL'), true);
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal(plans.count, 0);

  const again = await request('operator', '/skill/replay', sample.data.skill);
  assert.equal(again.status, 200);
  const stray = await request('operator', '/heartbeat', { tabId: 3, url: 'https://evil.example/', follow: true });
  assert.equal(stray.status, 409);
  assert.equal(stray.data.error, 'ORIGIN_NOT_ALLOWLISTED');
  const stopped = await request('operator', '/skill/replay');
  assert.equal(stopped.data.running, false);
  assert.equal(stopped.data.notification.reason, 'ORIGIN_NOT_ALLOWLISTED');
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal(plans.count, 0);

  await request('operator', '/enable', { tabId: 3, url: 'https://www.wikipedia.org/', autonomy: 'full-auto' });
  const healed = await request('operator', '/skill/replay', { ...sample.data.skill, heal: true });
  assert.equal(healed.status, 409);
  assert.equal(healed.data.error, 'HEAL_FORBIDDEN');
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal(plans.count, 0);
});

test('unattended sensitive steps still need a confirm for this payload in this run', async (t) => {
  for (const mode of ['full-auto', 'smart-gate', 'supervised']) {
    const { plans, request, close } = await boot(mode);
    t.after(close);
    await request('operator', '/enable', { tabId: 5, url: 'https://example.com/', autonomy: mode });
    const ir = skill('send-gate', [step({ op: 'click', selector: '#send', label: 'Send' })]);
    assert.equal((await request('operator', '/skill/replay', { ...ir, unattended: true, confirms: ['last-week'] })).status, 200);
    let polled = await request('operator', '/poll');
    assert.equal(polled.data.action.status, 'approval_required');
    assert.equal(polled.data.action.approvalRequired, true);
    assert.equal((await request('operator', '/claim', { id: polled.data.action.id })).status, 409);
    assert.equal((await request('operator', '/approve', { id: polled.data.action.id })).status, 200);
    assert.equal((await request('operator', '/claim', { id: polled.data.action.id })).status, 200);
    await request('operator', '/result', {
      id: polled.data.action.id,
      outcome: 'succeeded',
      evidence: evidence('https://example.com/ready', { text: 'sent' })
    });
    const passed = await request('operator', '/skill/replay');
    assert.equal(passed.data.ok, true);
    assert.equal(passed.data.modelCalls, 0);
    assert.equal((await request('operator', '/skill/unattended', { on: true })).status, 200);

    assert.equal((await request('operator', '/skill/replay', ir)).status, 200);
    polled = await request('operator', '/poll');
    assert.equal(polled.data.action.status, 'approval_required');
    const blocked = await request('operator', '/claim', { id: polled.data.action.id });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.error, 'SENSITIVE_UNCONFIRMED');
    const noted = await request('operator', '/skill/replay');
    assert.equal(noted.data.notification.reason, 'SENSITIVE_UNCONFIRMED');
    assert.equal(plans.count, 0);

    if (mode === 'full-auto') {
      assert.equal((await request('operator', '/approve', { id: polled.data.action.id })).status, 200);
      assert.equal((await request('operator', '/claim', { id: polled.data.action.id })).status, 200);
      await request('operator', '/result', {
        id: polled.data.action.id,
        outcome: 'succeeded',
        evidence: evidence('https://example.com/ready', { text: 'sent' })
      });
      assert.equal((await request('operator', '/skill/replay', ir)).status, 200);
      const later = await request('operator', '/poll');
      assert.equal(later.data.action.status, 'approval_required');
      assert.equal((await request('operator', '/claim', { id: later.data.action.id })).data.error, 'SENSITIVE_UNCONFIRMED');
    }
  }
});

test('a failed unattended assertion stops, notifies, and does not call a model', async (t) => {
  const { plans, request, close } = await boot();
  t.after(close);
  await request('operator', '/enable', { tabId: 6, url: 'https://example.com/', autonomy: 'full-auto' });
  const ir = skill('assert-walk', [step({ assertion: { type: 'text-includes', text: 'Ready' } })]);
  await request('operator', '/skill/replay', ir);
  const { state } = await settle(request, () => evidence('https://example.com/ready', { text: 'Ready' }));
  assert.equal(state.data.ok, true);
  assert.equal((await request('operator', '/skill/unattended', { on: true })).status, 200);
  await request('operator', '/skill/replay', ir);
  const failed = await settle(request, () => evidence('https://example.com/ready', { text: 'Nope' }));
  assert.equal(failed.state.data.ok, false);
  assert.equal(failed.state.data.reason, 'ASSERTION_FAILED');
  assert.equal(failed.state.data.notification.reason, 'ASSERTION_FAILED');
  assert.equal(failed.state.data.modelCalls, 0);
  assert.equal(failed.state.data.healed, false);
  assert.equal(failed.state.data.panelRequired, false);
  assert.equal((await request('operator', '/poll')).data.action, null);
  assert.equal(plans.count, 0);
});
