import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clickDisposition, sensitiveLinkReason } from '../extension/act-gate.js';
import { readTargetMeta } from '../extension/frame-target.js';
import { LocalBridge, stripUrlQueryAndHash } from '../src/bridge.mjs';
import { ControlArbiter, fingerprint, normalizeTargetFingerprint, targetFingerprintsMatch } from '../src/control.mjs';
import { isSensitiveStep, sensitiveVerb, validateSkillIR } from '../src/skill-ir.mjs';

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

function pageAction() {
  const worker = read('../extension/worker.js');
  const start = worker.indexOf('function runDOMAction');
  const end = worker.indexOf('async function executeAction');
  return new Function(`${worker.slice(start, end)}; return runDOMAction;`)();
}

function withDom(locationObj, el, fn) {
  const prevDoc = globalThis.document;
  const hadLocation = Object.prototype.hasOwnProperty.call(globalThis, 'location');
  const prevLocation = globalThis.location;
  try {
    globalThis.location = locationObj;
    globalThis.document = {
      location: locationObj,
      querySelector() { return el; },
      activeElement: el,
      body: el
    };
    return fn();
  } finally {
    globalThis.document = prevDoc;
    try {
      if (hadLocation) globalThis.location = prevLocation;
      else delete globalThis.location;
    } catch { /* location may be non-configurable */ }
  }
}

function mockEl({
  tag = 'BUTTON',
  id = 'go',
  text = '',
  ariaLabel = '',
  role = '',
  type = '',
  href = '',
  dataHref = '',
  formAction = '',
  inForm = false,
  parentLink = null,
  onClick = () => {}
} = {}) {
  const attrs = {};
  if (ariaLabel) attrs['aria-label'] = ariaLabel;
  if (role) attrs.role = role;
  if (type) attrs.type = type;
  if (href) attrs.href = href;
  if (dataHref) attrs['data-href'] = dataHref;
  const form = (inForm || formAction) ? {
    nodeType: 1,
    tagName: 'FORM',
    id: '',
    action: formAction,
    getAttribute(name) { return name === 'action' && formAction ? formAction : null; },
    querySelectorAll() { return []; },
    closest() { return null; }
  } : null;
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id,
    type,
    innerText: text,
    textContent: text,
    form,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
    closest(sel) {
      if (sel === 'form') return form;
      if (sel.includes('a[href]') && parentLink) return parentLink;
      if (sel.includes('button') && (tag.toUpperCase() === 'BUTTON' || tag.toUpperCase() === 'A')) return el;
      return null;
    },
    focus() {},
    click: onClick
  };
  return el;
}

async function boot(autonomyMode = 'supervised') {
  let plans = 0;
  const app = new LocalBridge({
    operatorToken: OP,
    agentToken: AG,
    allowAgentQueue: true,
    autonomyMode,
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

test('item 1: readTargetMeta captures tag, trimmed visible text or aria label, and form action / href origin', () => {
  const formBtn = mockEl({
    tag: 'button',
    id: 'send',
    text: '  Send   message  ',
    formAction: 'https://api.example.com/messages'
  });
  const doc = {
    location: { href: 'https://example.com/compose', origin: 'https://example.com' },
    querySelector: () => formBtn
  };
  const formMeta = readTargetMeta([], '#send', 'click', doc);
  assert.deepEqual(formMeta.targetFingerprint, {
    tag: 'button',
    text: 'Send message',
    actionOrigin: 'https://api.example.com'
  });

  const iconBtn = mockEl({
    tag: 'button',
    id: 'del',
    text: '',
    ariaLabel: '  Delete draft  ',
    formAction: '/drafts/remove'
  });
  const iconMeta = readTargetMeta([], '#del', 'click', { ...doc, querySelector: () => iconBtn });
  assert.deepEqual(iconMeta.targetFingerprint, {
    tag: 'button',
    text: 'Delete draft',
    actionOrigin: 'https://example.com'
  });

  const extLink = mockEl({
    tag: 'a',
    id: 'ext',
    text: 'Continue',
    href: 'https://other.example/handoff?k=1'
  });
  const linkMeta = readTargetMeta([], '#ext', 'click', { ...doc, querySelector: () => extLink });
  assert.equal(linkMeta.isLink, true);
  assert.equal(linkMeta.href, 'https://other.example/handoff?k=1');
  assert.deepEqual(linkMeta.targetFingerprint, {
    tag: 'a',
    text: 'Continue',
    actionOrigin: 'https://other.example'
  });
});

test('item 1: ControlArbiter binds approval to targetFingerprint and bridge enforces TARGET_CHANGED at claim', async (t) => {
  const arbiter = new ControlArbiter();
  arbiter.grant('browser:tab-1', 30_000);
  const fpA = { tag: 'button', text: 'Send', actionOrigin: 'https://example.com' };
  const fpB = { tag: 'button', text: 'Delete all', actionOrigin: 'https://example.com' };
  const actA = { id: 'a1', target: 'browser:tab-1', kind: 'click', sensitive: true, payload: { selector: '#go', targetFingerprint: fpA } };
  const actB = { id: 'a1', target: 'browser:tab-1', kind: 'click', sensitive: true, payload: { selector: '#go', targetFingerprint: fpB } };

  assert.notEqual(fingerprint(actA), fingerprint(actB));
  assert.equal(normalizeTargetFingerprint({ tag: '', text: 'x' }), null);
  assert.equal(targetFingerprintsMatch(fpA, fpA), true);
  assert.equal(targetFingerprintsMatch(fpA, fpB), false);

  const badApprove = arbiter.approve({ id: 'bad', target: 'browser:tab-1', kind: 'click', sensitive: true, payload: { targetFingerprint: {} } });
  assert.equal(badApprove.ok, false);
  assert.equal(badApprove.reason, 'INVALID_TARGET_FINGERPRINT');

  const approved = arbiter.approve(actA);
  assert.equal(approved.ok, true);
  assert.equal(arbiter.precheck(actB, approved.token).reason, 'EXACT_APPROVAL_REQUIRED');
  assert.equal(arbiter.precheck(actA, approved.token).ok, true);

  // First-claim binding when approved without targetFingerprint binds once and refuses later swap.
  const unbound = { id: 'a2', target: 'browser:tab-1', kind: 'click', sensitive: true, payload: { selector: '#go' } };
  const approved2 = arbiter.approve(unbound);
  assert.equal(approved2.ok, true);
  assert.equal(arbiter.bindTargetFingerprint(approved2.token, unbound, fpA).ok, true);
  assert.deepEqual(unbound.payload.targetFingerprint, fpA);
  assert.equal(arbiter.bindTargetFingerprint(approved2.token, unbound, fpB).reason, 'TARGET_CHANGED');

  const { request, close } = await boot('supervised');
  t.after(close);
  await request('operator', '/enable', { tabId: 4, url: 'https://example.com/', autonomy: 'supervised' });
  const queued = await request('agent', '/queue', { tabId: 4, kind: 'click', selector: '#send' });
  const id = queued.data.action.id;
  assert.equal((await request('operator', '/approve', { id, targetFingerprint: fpA })).status, 200);
  const badClaim = await request('operator', '/claim', { id, targetFingerprint: fpB });
  assert.equal(badClaim.status, 409);
  assert.equal(badClaim.data.error, 'TARGET_CHANGED');
  const st = await request('operator', '/status');
  assert.equal(st.data.last.outcome, 'failed');
  assert.equal(st.data.last.reason, 'TARGET_CHANGED');

  // Approve without targetFingerprint, bind at first claim.
  const q2 = await request('agent', '/queue', { tabId: 4, kind: 'click', selector: '#send' });
  const id2 = q2.data.action.id;
  assert.equal((await request('operator', '/approve', { id: id2 })).status, 200);
  const claim2 = await request('operator', '/claim', { id: id2, targetFingerprint: fpA });
  assert.equal(claim2.status, 200);
  assert.deepEqual(claim2.data.action.payload.targetFingerprint, fpA);
});

test('item 1: runDOMAction verifies target fingerprint and recorded replay label immediately before click', async (t) => {
  const run = pageAction();
  const loc = { href: 'https://example.com/app', origin: 'https://example.com' };

  // Matching fingerprint on approved sensitive replay click -> succeeds.
  let clicked = false;
  const sendBtn = mockEl({ tag: 'button', id: 'send', text: 'Send', formAction: '/send', onClick: () => { clicked = true; } });
  const fp = { tag: 'button', text: 'Send', actionOrigin: 'https://example.com' };
  const okRes = withDom(loc, sendBtn, () => run(
    'click',
    { selector: '#send', replay: true, approvalRequired: true, targetFingerprint: fp },
    'full-auto',
    true,
    true,
    'https://example.com'
  ));
  assert.equal(okRes.outcome, 'succeeded');
  assert.equal(clicked, true);

  // Swapped visible text -> do not click, TARGET_CHANGED.
  clicked = false;
  const swappedText = mockEl({ tag: 'button', id: 'send', text: 'Delete everything', formAction: '/send', onClick: () => { clicked = true; } });
  const textMismatch = withDom(loc, swappedText, () => run(
    'click',
    { selector: '#send', replay: true, approvalRequired: true, targetFingerprint: fp },
    'full-auto',
    true,
    true,
    'https://example.com'
  ));
  assert.equal(textMismatch.outcome, 'failed');
  assert.equal(textMismatch.reason, 'TARGET_CHANGED');
  assert.equal(clicked, false);

  // Swapped tag -> do not click, TARGET_CHANGED.
  clicked = false;
  const swappedTag = mockEl({ tag: 'a', id: 'send', text: 'Send', href: 'https://example.com/send', onClick: () => { clicked = true; } });
  const tagMismatch = withDom(loc, swappedTag, () => run(
    'click',
    { selector: '#send', replay: true, approvalRequired: true, targetFingerprint: fp },
    'full-auto',
    true,
    true,
    'https://example.com'
  ));
  assert.equal(tagMismatch.outcome, 'failed');
  assert.equal(tagMismatch.reason, 'TARGET_CHANGED');
  assert.equal(clicked, false);

  // Swapped form action origin -> do not click, TARGET_CHANGED.
  clicked = false;
  const swappedOrigin = mockEl({ tag: 'button', id: 'send', text: 'Send', formAction: 'https://evil.example/steal', onClick: () => { clicked = true; } });
  const originMismatch = withDom(loc, swappedOrigin, () => run(
    'click',
    { selector: '#send', replay: true, approvalRequired: true, targetFingerprint: fp },
    'full-auto',
    true,
    true,
    'https://example.com'
  ));
  assert.equal(originMismatch.outcome, 'failed');
  assert.equal(originMismatch.reason, 'TARGET_CHANGED');
  assert.equal(clicked, false);

  // Missing targetFingerprint on an approved sensitive step -> fail closed, TARGET_CHANGED.
  clicked = false;
  const missingFp = withDom(loc, sendBtn, () => run(
    'click',
    { selector: '#send', replay: true, approvalRequired: true },
    'full-auto',
    true,
    true,
    'https://example.com'
  ));
  assert.equal(missingFp.outcome, 'failed');
  assert.equal(missingFp.reason, 'TARGET_CHANGED');
  assert.equal(clicked, false);

  // Replay step with recorded label must match live element even for non-sensitive click.
  clicked = false;
  const draftBtn = mockEl({ tag: 'button', id: 'draft', text: 'Save draft', onClick: () => { clicked = true; } });
  const labelOk = withDom(loc, draftBtn, () => run(
    'click',
    { selector: '#draft', replay: true, expectedLabel: 'Save draft' },
    'full-auto',
    false,
    true,
    'https://example.com'
  ));
  assert.equal(labelOk.outcome, 'succeeded');
  assert.equal(clicked, true);

  clicked = false;
  const swappedLabelBtn = mockEl({ tag: 'button', id: 'draft', text: 'Archive all', onClick: () => { clicked = true; } });
  const labelBad = withDom(loc, swappedLabelBtn, () => run(
    'click',
    { selector: '#draft', replay: true, expectedLabel: 'Save draft' },
    'full-auto',
    false,
    true,
    'https://example.com'
  ));
  assert.equal(labelBad.outcome, 'failed');
  assert.equal(labelBad.reason, 'TARGET_CHANGED');
  assert.equal(clicked, false);

  // Replay reports TARGET_CHANGED from /v1/result without retrying or calling a model.
  const { request, close, plans } = await boot('full-auto');
  t.after(close);
  await request('operator', '/enable', { tabId: 4, url: 'https://example.com/', autonomy: 'full-auto' });
  await request('operator', '/skill/replay', skill('label-replay', [
    step({ op: 'click', selector: '#send', label: 'Send', retry: { max: 2, settle_ms: 0 } })
  ]));
  const polled = await request('operator', '/poll');
  assert.equal(polled.data.action.payload.expectedLabel, 'Send');
  await request('operator', '/approve', { id: polled.data.action.id, targetFingerprint: fp });
  await request('operator', '/claim', { id: polled.data.action.id, targetFingerprint: fp });
  await request('operator', '/result', {
    id: polled.data.action.id,
    outcome: 'failed',
    reason: 'TARGET_CHANGED',
    observation: 'TARGET_CHANGED'
  });
  let state;
  for (let i = 0; i < 30; i += 1) {
    state = await request('operator', '/skill/replay');
    if (state.data?.running === false) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(state.data.ok, false);
  assert.equal(state.data.reason, 'TARGET_CHANGED');
  assert.equal(plans(), 0);
});

test('item 2: cross-origin and destructive-path links are sensitive in act-gate, skill-ir, and live runDOMAction', async (t) => {
  const origin = 'https://example.com';

  // Cross-origin and non-http links.
  assert.equal(sensitiveLinkReason('https://other.example/page', origin), 'cross-origin-link');
  assert.equal(sensitiveLinkReason('//other.example/page', origin), 'cross-origin-link');
  assert.equal(sensitiveLinkReason('javascript:void(0)', origin), 'cross-origin-link');

  // All 9 destructive path/query keywords (word-split, case-insensitive).
  const sensitiveHrefs = [
    '/items/42/delete',
    '/items?action=REMOVE',
    '/auth/logout',
    '/auth/SignOut?next=/',
    '/mail/unsubscribe?id=9',
    '/orders/7/Cancel',
    '/settings/close-account',
    '/settings/close_account',
    '/settings/closeAccount',
    '/password/reset?token=1',
    '/oauth/revoke?client=abc'
  ];
  for (const href of sensitiveHrefs) {
    assert.equal(sensitiveLinkReason(href, origin), 'sensitive-link', href);
    assert.equal(clickDisposition({
      label: 'Continue', selector: '#lnk', isLink: true, href, pageOrigin: origin,
      autonomyMode: 'full-auto', approved: false, replay: true
    }).allow, false, `replay unapproved must block ${href}`);
    assert.equal(clickDisposition({
      label: 'Continue', selector: '#lnk', isLink: true, href, pageOrigin: origin,
      autonomyMode: 'full-auto', approved: true, replay: true
    }).allow, true, `replay approved may run ${href}`);
    assert.equal(clickDisposition({
      label: 'Continue', selector: '#lnk', role: 'link', href, pageOrigin: origin,
      autonomyMode: 'smart-gate', approved: false, replay: false
    }).allow, false, `smart-gate unapproved must block role=link ${href}`);
  }

  // Word-split avoids plain-word false positives on same-origin links.
  const benignHrefs = [
    '/about',
    'https://example.com/blog/preset-themes',
    'https://example.com/articles/cancelled-flight',
    'https://example.com/docs/close',
    'https://example.com/docs/account',
    'https://example.com/items/undelete?q=hello'
  ];
  for (const href of benignHrefs) {
    assert.equal(sensitiveLinkReason(href, origin), null, href);
    assert.equal(clickDisposition({
      label: 'Read more', selector: '#lnk', isLink: true, href, pageOrigin: origin,
      autonomyMode: 'full-auto', approved: false, replay: true
    }).allow, true, `benign link should pass: ${href}`);
  }

  // skill-ir detects sensitive links via href or selector and preserves href/tag/role.
  const validated = validateSkillIR(skill('link-check', [
    step({ op: 'click', selector: '#ext', tag: 'a', href: 'https://other.example/go', sensitive: false }),
    step({ op: 'click', selector: '#close', role: 'link', href: '/settings/close-account', sensitive: false }),
    step({ op: 'click', selector: 'a[href="/auth/logout"]' }),
    step({ op: 'click', selector: '#about', tag: 'a', href: '/about' })
  ]));
  assert.equal(validated.ok, true);
  assert.equal(isSensitiveStep(validated.skill.steps[0]), true);
  assert.equal(sensitiveVerb(validated.skill.steps[0]), 'cross-origin-link');
  assert.equal(isSensitiveStep(validated.skill.steps[1]), true);
  assert.equal(sensitiveVerb(validated.skill.steps[1]), 'sensitive-link');
  assert.equal(isSensitiveStep(validated.skill.steps[2]), true);
  assert.equal(isSensitiveStep(validated.skill.steps[3]), false);

  // Full-auto replay requires approval for a sensitive link step and calls no model.
  const { request, close, plans } = await boot('full-auto');
  t.after(close);
  await request('operator', '/enable', { tabId: 4, url: 'https://example.com/', autonomy: 'full-auto' });
  await request('operator', '/skill/replay', skill('logout-link', [
    step({ op: 'click', selector: '#out', tag: 'a', href: '/auth/logout', sensitive: false })
  ]));
  const polled = await request('operator', '/poll');
  assert.equal(polled.data.action.status, 'approval_required');
  assert.equal(polled.data.action.approvalRequired, true);
  assert.equal(polled.data.action.review.verb, 'sensitive-link');
  await request('operator', '/reject', { id: polled.data.action.id });
  assert.equal(plans(), 0);

  // runDOMAction re-checks live href at act time (plain link, role=link, and nested span inside <a href>).
  const run = pageAction();
  const loc = { href: 'https://example.com/home', origin: 'https://example.com' };

  let clicked = false;
  const benignLink = mockEl({ tag: 'a', id: 'lnk', text: 'Help', href: '/help', onClick: () => { clicked = true; } });
  const allowed = withDom(loc, benignLink, () => run('click', { selector: '#lnk', replay: true }, 'full-auto', false, true, origin));
  assert.equal(allowed.outcome, 'succeeded');
  assert.equal(clicked, true);

  clicked = false;
  const mutatedCrossOrigin = mockEl({ tag: 'a', id: 'lnk', text: 'Help', href: 'https://evil.example/phish', onClick: () => { clicked = true; } });
  const blockedCross = withDom(loc, mutatedCrossOrigin, () => run('click', { selector: '#lnk', replay: true }, 'full-auto', false, true, origin));
  assert.equal(blockedCross.outcome, 'failed');
  assert.equal(clicked, false);

  clicked = false;
  const roleLink = mockEl({ tag: 'div', id: 'lnk', text: 'Settings', role: 'link', dataHref: '/account/close-account', onClick: () => { clicked = true; } });
  const blockedRole = withDom(loc, roleLink, () => run('click', { selector: '#lnk', replay: true }, 'full-auto', false, true, origin));
  assert.equal(blockedRole.outcome, 'failed');
  assert.equal(clicked, false);

  clicked = false;
  const outerLink = mockEl({ tag: 'a', id: 'outer', text: 'Go', href: '/oauth/revoke?all=1' });
  const innerSpan = mockEl({ tag: 'span', id: 'inner', text: 'Go', parentLink: outerLink, onClick: () => { clicked = true; } });
  const blockedNested = withDom(loc, innerSpan, () => run('click', { selector: '#inner', replay: true }, 'full-auto', false, true, origin));
  assert.equal(blockedNested.outcome, 'failed');
  assert.equal(clicked, false);
});

test('item 3: role=agent omits payload.text and strips URL query strings and fragments while operator keeps full view', async (t) => {
  assert.equal(
    stripUrlQueryAndHash('https://example.com/auth/callback?code=secret&state=1#access_token=abc'),
    'https://example.com/auth/callback'
  );
  assert.equal(stripUrlQueryAndHash('https://example.com/page#section'), 'https://example.com/page');

  const { app, request, close } = await boot('full-auto');
  t.after(close);
  await request('operator', '/enable', { tabId: 4, url: 'https://example.com/', autonomy: 'full-auto' });

  // Direct view() redaction check.
  const queuedType = await request('agent', '/queue', {
    tabId: 4,
    kind: 'type',
    selector: '#code',
    text: 'OTP-998877',
    contextUrl: 'https://example.com/verify?session=sec123#frag1'
  });
  assert.equal(queuedType.status, 200);
  assert.equal(Object.hasOwn(queuedType.data.action.payload, 'text'), false);
  assert.equal(queuedType.data.action.payload.contextUrl, 'https://example.com/verify');

  const item = app.queue[0];
  const agentView = app.view(item, 'agent');
  const opView = app.view(item, 'operator');
  assert.equal(Object.hasOwn(agentView.payload, 'text'), false);
  assert.equal(agentView.payload.contextUrl, 'https://example.com/verify');
  assert.equal(opView.payload.text, 'OTP-998877');
  assert.equal(opView.payload.contextUrl, 'https://example.com/verify?session=sec123#frag1');

  // While executing, GET /v1/status redacts current for agent and keeps full view for operator.
  const id = queuedType.data.action.id;
  assert.equal((await request('operator', '/claim', { id })).status, 200);
  const agentStatus = await request('agent', '/status');
  const opStatus = await request('operator', '/status');
  assert.equal(Object.hasOwn(agentStatus.data.current.payload, 'text'), false);
  assert.equal(agentStatus.data.current.payload.contextUrl, 'https://example.com/verify');
  assert.equal(JSON.stringify(agentStatus.data).includes('OTP-998877'), false);
  assert.equal(JSON.stringify(agentStatus.data).includes('sec123'), false);
  assert.equal(JSON.stringify(agentStatus.data).includes('frag1'), false);
  assert.equal(opStatus.data.current.payload.text, 'OTP-998877');
  assert.equal(opStatus.data.current.payload.contextUrl, 'https://example.com/verify?session=sec123#frag1');

  // Finish with an observation containing a URL with query + fragment.
  assert.equal((await request('operator', '/result', {
    id,
    outcome: 'succeeded',
    observation: 'Navigated to https://example.com/done?token=secret99#hash99'
  })).status, 200);
  await new Promise(resolve => setImmediate(resolve));

  const agentAfter = await request('agent', '/status');
  const opAfter = await request('operator', '/status');
  assert.equal(agentAfter.data.last.observation, 'Navigated to https://example.com/done');
  assert.equal(opAfter.data.last.observation, 'Navigated to https://example.com/done?token=secret99#hash99');

  // Navigate action URL stripping on GET /v1/status.
  const nav = await request('agent', '/queue', {
    tabId: 4,
    kind: 'navigate',
    url: 'https://example.com/reset?code=xyz789#top'
  });
  assert.equal(nav.data.action.payload.url, 'https://example.com/reset');
  await request('operator', '/claim', { id: nav.data.action.id });
  const navAgentStatus = await request('agent', '/status');
  const navOpStatus = await request('operator', '/status');
  assert.equal(navAgentStatus.data.current.payload.url, 'https://example.com/reset');
  assert.equal(navOpStatus.data.current.payload.url, 'https://example.com/reset?code=xyz789#top');
  await request('operator', '/result', { id: nav.data.action.id, outcome: 'succeeded' });
});
