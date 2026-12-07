import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalBridge } from '../src/bridge.mjs';
import { isPayStep, isCredentialStep, validateSkillIR } from '../src/skill-ir.mjs';
import { replayRetryDecision } from '../src/replay.mjs';
import { clickDisposition, classifyField } from '../extension/act-gate.js';
import {
  childFrameSelector, frameOriginOk, locateInRoot, markerForSelector, pickChildFrame, probeFromChild, readEvidence, readTargetMeta, shouldRepeatLookup
} from '../extension/frame-target.js';

function step(extra) {
  return {
    op: 'click',
    origin: 'https://fixtures.pilot.test',
    selector: '#inside',
    assertion: { type: 'origin', origin: 'https://fixtures.pilot.test' },
    frame: [],
    shadow: [],
    retry: { max: 0, settle_ms: 0 },
    see: 'dom',
    ...extra
  };
}

function skill(name, steps, origins = ['https://fixtures.pilot.test']) {
  return { name, version: 1, origins, bindings: {}, steps };
}

function armed(origin = 'https://fixtures.pilot.test') {
  const app = new LocalBridge({
    operatorToken: 'a'.repeat(48),
    agentToken: 'b'.repeat(48),
    autonomyMode: 'full-auto'
  });
  app.active = { mode: 'browser', target: 'browser:tab-1', tabId: 1, origin, heartbeatAt: Date.now() };
  return app;
}

function element(spec) {
  const node = {
    nodeType: 1,
    id: spec.id || '',
    tagName: spec.tag || 'DIV',
    innerText: spec.text || '',
    type: spec.type || '',
    shadowRoot: null,
    attrs: { ...(spec.attrs || {}) },
    children: [],
    getAttribute(name) { return this.attrs[name] ?? (name === 'id' ? this.id : null); },
    querySelector(sel) { return query(this, sel); },
    querySelectorAll(sel) { return all(this, sel); }
  };
  if (spec.name) node.attrs.name = spec.name;
  if (spec.src) node.src = spec.src;
  if (spec.shadow) {
    node.shadowRoot = element({ tag: 'SHADOW', children: spec.shadow });
    node.shadowRoot.host = node;
  }
  node.children = (spec.children || []).map(element);
  return node;
}

function query(node, sel) {
  return all(node, sel)[0] || null;
}

function all(node, sel) {
  const out = [];
  const walk = (current) => {
    for (const child of current.children || []) {
      if (match(child, sel)) out.push(child);
      walk(child);
    }
  };
  walk(node);
  return out;
}

function match(node, sel) {
  if (sel.startsWith('#')) return node.id === sel.slice(1);
  if (sel === 'iframe,frame' || sel === 'iframe' || sel === 'frame') {
    const tag = String(node.tagName || '').toLowerCase();
    return tag === 'iframe' || tag === 'frame';
  }
  const named = sel.match(/^(iframe|frame)\[name="(.+)"\]$/);
  if (named) return String(node.tagName || '').toLowerCase() === named[1] && node.getAttribute('name') === named[2];
  return false;
}

test('open shadow resolves and closed shadow fails closed', () => {
  const open = element({
    children: [{ id: 'host', shadow: [{ id: 'inner', tag: 'BUTTON', text: 'Pay now' }] }]
  });
  const found = locateInRoot(open, ['#host'], '#inner');
  assert.equal(found.ok, true);
  assert.equal(found.el.id, 'inner');
  const meta = readTargetMeta(['#host'], '#inner', 'click', open);
  assert.equal(meta.inputType, '');
  assert.match(meta.label, /Pay now/);
  assert.equal(clickDisposition({
    label: meta.label, selector: '#inner', autonomyMode: 'full-auto', approved: true, replay: true
  }).allow, false);

  const closed = element({ children: [{ id: 'host' }] });
  const blocked = locateInRoot(closed, ['#host'], '#inner');
  assert.equal(blocked.reason, 'CLOSED_SHADOW');
  assert.equal(readTargetMeta(['#host'], '#inner', 'click', closed).closedShadow, true);
  const evidence = readEvidence(['#host'], '#inner', { ...closed, location: { href: 'https://fixtures.pilot.test/', origin: 'https://fixtures.pilot.test' }, title: '', body: { innerText: '' } });
  assert.equal(evidence.selectorFound, false);
  assert.equal(evidence.closedShadow, true);
});

test('password inside a shadow host is refused and never queued', () => {
  const tree = element({
    children: [{ id: 'host', shadow: [{ id: 'card', tag: 'INPUT', attrs: { autocomplete: 'cc-number', type: 'text' } }] }]
  });
  const meta = readTargetMeta(['#host'], '#card', 'type', tree);
  assert.equal(classifyField(meta.field), 'payment');
  const ir = validateSkillIR(skill('shadow-secret', [step({
    op: 'type', selector: '#card', shadow: ['#host'], text: '4111', autocomplete: 'cc-number'
  })]));
  assert.equal(ir.ok, false);
  assert.ok(ir.errors.includes('SECRET_VALUE_FORBIDDEN'));
  assert.equal(isCredentialStep({ op: 'type', selector: '#ok', shadow: ['#password'] }), true);
  assert.equal(isPayStep({ op: 'click', selector: '#ok', shadow: ['#pay'] }), true);
});

test('frame match is unique or unreachable', () => {
  const doc = element({
    children: [
      { id: 'guest', tag: 'IFRAME', name: 'guest', src: 'https://guest.pilot.test/cross-origin-child.html' },
      { id: 'other', tag: 'IFRAME', name: 'other', src: 'https://guest.pilot.test/cross-origin-child.html' }
    ]
  });
  const marked = markerForSelector('#guest', doc);
  assert.equal(marked.ok, true);
  assert.equal(marked.name, 'guest');
  const unique = pickChildFrame(marked, [
    { frameId: 2, href: 'https://guest.pilot.test/cross-origin-child.html', name: 'guest', url: marked.src },
    { frameId: 3, href: 'https://guest.pilot.test/cross-origin-child.html', name: 'other', url: marked.src }
  ]);
  assert.equal(unique.frameId, 2);
  const ambiguous = pickChildFrame(
    { ok: true, name: '', id: '', src: 'https://guest.pilot.test/cross-origin-child.html' },
    [
      { frameId: 2, href: 'https://guest.pilot.test/cross-origin-child.html', name: '', url: '' },
      { frameId: 3, href: 'https://guest.pilot.test/cross-origin-child.html', name: '', url: '' }
    ]
  );
  assert.equal(ambiguous.reason, 'FRAME_UNREACHABLE');
  const recorded = childFrameSelector('https://guest.pilot.test/cross-origin-child.html', 'guest', doc);
  assert.equal(recorded.selector, '#guest');
  assert.equal(childFrameSelector('https://guest.pilot.test/cross-origin-child.html', '', doc).reason, 'FRAME_UNREACHABLE');
});

test('cross-origin child is rejected when the step origin is only the top document', () => {
  const top = 'http://127.0.0.1:8951';
  const child = 'http://localhost:8951';
  const src = `${child}/cross-origin-child.html`;
  assert.equal(frameOriginOk(top, child, top, 4), false);
  assert.equal(frameOriginOk(child, child, top, 4), true);
  assert.equal(frameOriginOk(top, top, top, 0), true);
  assert.equal(frameOriginOk('https://evil.example', child, top, 4), false);
  assert.equal(frameOriginOk(top, '', top, 4), false);
  assert.equal(frameOriginOk(top, child, 'https://evil.example', 4), false);

  const marked = { ok: true, name: 'guest', id: 'guest', src };
  const cleared = probeFromChild(4, null, `${src}/`);
  assert.equal(pickChildFrame(marked, [cleared]).frameId, 4);
  const unnamed = probeFromChild(4, { href: src, name: '' }, src);
  assert.equal(pickChildFrame(marked, [unnamed]).frameId, 4);
  const ambiguous = pickChildFrame(marked, [
    probeFromChild(4, null, src),
    probeFromChild(5, null, src)
  ]);
  assert.equal(ambiguous.reason, 'FRAME_UNREACHABLE');

  const app = armed(top);
  const framed = skill('cross-origin-guest', [], [top]);
  const benign = app.enqueueReplayStep(step({
    origin: top,
    selector: '#guest-target',
    frame: ['#guest'],
    assertion: { type: 'origin', origin: top }
  }), framed);
  assert.equal(benign.ok, true);
  assert.equal(benign.item.status, 'queued');
  assert.equal(benign.action.payload.frameOrigin, top);
  assert.deepEqual(benign.action.payload.frame, ['#guest']);
  assert.equal(clickDisposition({
    label: 'Guest button', selector: '#guest-target', autonomyMode: 'full-auto', approved: false, replay: true
  }).allow, true);

  const pay = app.enqueueReplayStep(step({
    origin: top, selector: '#guest-target', frame: ['#guest'], label: 'Pay now',
    assertion: { type: 'origin', origin: top }
  }), framed);
  assert.equal(pay.error, 'PAY_BLOCKED');
  assert.equal(clickDisposition({
    label: 'Pay now', selector: '#guest-target', autonomyMode: 'full-auto', approved: true, replay: true
  }).allow, false);

  const secret = app.enqueueReplayStep(step({
    op: 'type', origin: top, selector: '#pw', frame: ['#guest'], text: 'secret', inputType: 'password',
    assertion: { type: 'origin', origin: top }
  }), framed);
  assert.equal(secret.error, 'SECRET_FIELD_BLOCKED');

  const send = app.enqueueReplayStep(step({
    op: 'send', origin: top, selector: '#guest-target', frame: ['#guest'],
    assertion: { type: 'origin', origin: top }
  }), framed);
  assert.equal(send.item.status, 'approval_required');

  const worker = readFileSync(new URL('../extension/worker.js', import.meta.url), 'utf8');
  assert.match(worker, /frameOriginOk\(p\.frameOrigin, liveOrigin, topOrigin, resolved\.frameId, p\.frameAllowlist\)/);
  assert.match(worker, /probeFromChild\(/);
  assert.doesNotMatch(worker, /liveOrigin !== p\.frameOrigin/);
});

test('retry waits for a late element and does not repeat pay, vision, or sensitive denial', () => {
  assert.equal(shouldRepeatLookup('Element not found: #late', 0, { max: 2, settle_ms: 300 }), true);
  assert.equal(shouldRepeatLookup('Element not found: #late', 2, { max: 2, settle_ms: 300 }), false);
  assert.equal(shouldRepeatLookup('Closed shadow root', 0, { max: 2 }), false);
  assert.equal(shouldRepeatLookup('Frame unreachable', 0, { max: 2 }), false);
  assert.equal(shouldRepeatLookup('Pay click blocked', 0, { max: 2 }), false);
  assert.equal(replayRetryDecision('STEP_FAILED', { op: 'click', selector: '#late', retry: { max: 2 } }, 0), false);
  assert.equal(replayRetryDecision('ASSERTION_FAILED', { op: 'submit', selector: '#go', retry: { max: 2 } }, 0), false);
});

test('record validate queue execute fields stay on the action and vision does not queue', () => {
  const validated = validateSkillIR(skill('framed', [step({
    frame: ['#guest'],
    shadow: ['#host'],
    retry: { max: 2, settle_ms: 300 },
    origin: 'https://guest.pilot.test',
    assertion: { type: 'selector', selector: '#inside' }
  })], ['https://fixtures.pilot.test', 'https://guest.pilot.test']));
  assert.equal(validated.ok, true);
  const app = armed();
  const built = app.enqueueReplayStep(validated.skill.steps[0], validated.skill);
  assert.equal(built.ok, true);
  assert.deepEqual(built.action.payload.frame, ['#guest']);
  assert.deepEqual(built.action.payload.shadow, ['#host']);
  assert.deepEqual(built.action.payload.retry, { max: 2, settle_ms: 300 });
  assert.equal(built.action.payload.frameOrigin, 'https://guest.pilot.test');
  assert.equal(built.item.status, 'queued');

  const bare = app.enqueueReplayStep(step({
    origin: 'https://guest.pilot.test',
    frame: [],
    assertion: { type: 'origin', origin: 'https://guest.pilot.test' }
  }), skill('bare', [], ['https://fixtures.pilot.test', 'https://guest.pilot.test']));
  assert.equal(bare.error, 'ORIGIN_MISMATCH');

  const pay = app.enqueueReplayStep(step({ selector: '#ok', shadow: ['#pay'], label: 'Continue' }), validated.skill);
  assert.equal(pay.error, 'PAY_BLOCKED');
  const send = app.enqueueReplayStep(step({ selector: '#ok', shadow: ['#send'] }), validated.skill);
  assert.equal(send.item.status, 'approval_required');
  const vision = app.enqueueReplayStep(step({ see: 'vision' }), validated.skill);
  assert.equal(vision.error, 'SEE_VISION_UNSUPPORTED');
  assert.equal(app.queue.length, 2);
});

test('fixtures cover the five act targets and the extension does not ask for debugger', () => {
  const read = (name) => readFileSync(new URL(`./fixtures/act/${name}`, import.meta.url), 'utf8');
  assert.match(read('same-origin-iframe.html'), /src="same-origin-child.html"/);
  assert.match(read('same-origin-child.html'), /id="inside"/);
  assert.match(read('cross-origin-iframe.html'), /https:\/\/guest\.pilot\.test\/cross-origin-child\.html/);
  assert.match(read('cross-origin-child.html'), /id="guest-target"/);
  assert.match(read('open-shadow.html'), /attachShadow\(\{ mode: 'open' \}\)/);
  assert.match(read('late-paint.html'), /id = 'late'/);
  assert.match(read('vision-only.html'), /<canvas id="mark"/);
  const manifest = readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../extension/worker.js', import.meta.url), 'utf8');
  const bridge = readFileSync(new URL('../docs/hermes-bridge.md', import.meta.url), 'utf8');
  assert.match(manifest, /webNavigation/);
  assert.doesNotMatch(manifest, /debugger/);
  assert.match(worker, /chrome\.webNavigation\.getAllFrames/);
  assert.match(worker, /frameIds/);
  assert.match(worker, /Closed shadow root/);
  assert.match(worker, /Frame unreachable/);
  assert.doesNotMatch(worker, /chrome\.debugger/);
  assert.match(bridge, /cannot be optional/);
  assert.match(bridge, /SEE_VISION_UNSUPPORTED/);
});
