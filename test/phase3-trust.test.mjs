import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LocalBridge } from '../src/bridge.mjs';
import { SkillRecorder } from '../src/recorder.mjs';
import { planCard, skillIrHash } from '../src/skill-ir.mjs';
import { frameOriginOk } from '../extension/frame-target.js';
import '../extension/recovery.js';

const { initialSession, reduceSession } = globalThis.PilotRecovery;

function read(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

function step(extra) {
  return {
    op: 'click',
    selector: '#ok',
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

function skill(steps, origins = ['https://example.com']) {
  return { name: 'phase3', version: 1, origins, bindings: {}, steps };
}

async function boot() {
  const app = new LocalBridge({
    operatorToken: 'a'.repeat(48),
    agentToken: 'b'.repeat(48),
    allowAgentQueue: true,
    autonomyMode: 'full-auto',
    hermes: { health: async () => ({ ok: true }), plan: async () => { throw new Error('replay called a model'); } }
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

test('child frame origin must match the step and the allowlist', () => {
  const top = 'https://fixtures.pilot.test';
  const child = 'https://guest.pilot.test';
  assert.equal(frameOriginOk(top, child, top, 4), false);
  assert.equal(frameOriginOk(child, child, top, 4), true);
  assert.equal(frameOriginOk(child, child, top, 4, [top]), false);
  assert.equal(frameOriginOk(child, child, top, 4, [top, child]), true);
  assert.equal(frameOriginOk(top, top, top, 0, [top]), true);
});

test('recorder keeps a cross-origin frame origin and the plan card shows it', () => {
  const rec = new SkillRecorder();
  assert.equal(rec.start('https://fixtures.pilot.test').ok, true);
  const secret = rec.observe({
    op: 'type', origin: 'https://fixtures.pilot.test', selector: '#pw', inputType: 'password', text: 'hunter2'
  });
  assert.equal(secret.stored, false);
  assert.equal(JSON.stringify(rec.steps).includes('hunter2'), false);
  assert.equal(rec.observe({
    op: 'click', origin: 'https://guest.pilot.test', selector: '#guest-target', label: 'Guest', frame: ['#guest']
  }).stored, true);
  const stopped = rec.stop();
  assert.equal(stopped.ok, true);
  assert.ok(stopped.skill.origins.includes('https://guest.pilot.test'));
  const card = planCard(stopped.skill);
  assert.equal(card.steps.at(-1).frameOrigin, 'https://guest.pilot.test');
  assert.deepEqual(card.steps.at(-1).frame, ['#guest']);
  assert.ok(card.origins.includes('https://guest.pilot.test'));
  const again = skillIrHash(stopped.skill);
  assert.equal(again, skillIrHash(JSON.parse(JSON.stringify(stopped.skill))));
});

test('armed plan blocks an origin outside the allowlist and still gates pay and send', async (t) => {
  const { app, request, close } = await boot();
  t.after(close);
  await request('operator', '/enable', { tabId: 3, url: 'https://example.com/', autonomy: 'full-auto' });
  const ir = skill([
    step(),
    step({ op: 'navigate', url: 'https://evil.example/', origin: 'https://example.com', assertion: { type: 'url-includes', text: 'evil' } })
  ]);
  const nav = app.enqueueReplayStep(ir.steps[1], ir);
  assert.equal(nav.error, 'ORIGIN_MISMATCH');
  const pay = app.enqueueReplayStep(step({ selector: '#pay', label: 'Pay now' }), ir);
  assert.equal(pay.error, 'PAY_BLOCKED');
  const started = await request('operator', '/skill/replay', skill([step({ selector: '#send' })]));
  assert.equal(started.status, 200);
  assert.equal(started.data.plan.steps[0].sensitive, true);
  const polled = await request('operator', '/poll');
  assert.equal(polled.data.action.status, 'approval_required');
  assert.equal(polled.data.action.payload.frameAllowlist.includes('https://example.com'), true);

  const stray = await request('operator', '/heartbeat', { tabId: 3, url: 'https://evil.example/', follow: true });
  assert.equal(stray.status, 409);
  assert.equal(stray.data.error, 'ORIGIN_NOT_ALLOWLISTED');
  const after = await request('operator', '/skill/replay');
  assert.equal(after.data.running, false);
  assert.equal((await request('operator', '/status')).data.armed, false);
  assert.equal((await request('operator', '/poll')).data.action, null);
});

test('stop aborts a replay; reloading the skill keeps the IR hash and does not resume', async (t) => {
  const { request, close } = await boot();
  t.after(close);
  await request('operator', '/enable', { tabId: 8, url: 'https://example.com/' });
  const ir = skill([step({ op: 'observe', selector: undefined })]);
  delete ir.steps[0].selector;
  const started = await request('operator', '/skill/replay', ir);
  assert.equal(started.status, 200);
  assert.equal(started.data.modelCalls, 0);
  const stopped = await request('operator', '/stop', { reason: 'socket-drop' });
  assert.equal(stopped.data.aborted, true);
  const state = await request('operator', '/skill/replay');
  assert.equal(state.data.running, false);
  assert.equal(state.data.reason, 'STOPPED');
  const first = await request('operator', '/skill/load', ir);
  const second = await request('operator', '/skill/load', ir);
  assert.equal(first.status, 200);
  assert.equal(first.data.hash, second.data.hash);
  assert.equal(first.data.plan.hash, first.data.hash);
  assert.equal((await request('operator', '/status')).data.current, null);
  assert.equal((await request('operator', '/poll')).data.action, null);
});

test('sample skill is operator-only and has a stable hash', async (t) => {
  const { request, close } = await boot();
  t.after(close);
  assert.equal((await request(null, '/skill/sample')).status, 401);
  assert.equal((await request('agent', '/skill/sample')).status, 404);
  const sample = await request('operator', '/skill/sample');
  assert.equal(sample.status, 200);
  assert.equal(sample.data.operatorToken, undefined);
  assert.equal(sample.data.hash, sample.data.plan.hash);
  const loaded = await request('operator', '/skill/load', sample.data.skill);
  assert.equal(loaded.data.hash, sample.data.hash);
  assert.equal(JSON.stringify(sample.data).includes('operatorToken'), false);
});

test('recovery leaves a crashed run in draft with the same hash', () => {
  let session = reduceSession(initialSession(), { type: 'paired' });
  session = reduceSession(session, { type: 'attached' });
  session = reduceSession(session, { type: 'loaded', hash: 'abc' });
  session = reduceSession(session, { type: 'replay-start' });
  assert.equal(session.running, true);
  session = reduceSession(session, { type: 'socket-drop' });
  assert.equal(session.running, false);
  assert.equal(session.phase, 'draft');
  assert.equal(session.hash, 'abc');
  session = reduceSession(session, { type: 'reconnected' });
  assert.equal(session.running, false);
  assert.equal(session.phase, 'draft');
  assert.equal(session.hash, 'abc');
  session = reduceSession(session, { type: 'replay-start' });
  session = reduceSession(session, { type: 'abort' });
  assert.equal(session.running, false);
  assert.equal(session.phase, 'draft');
});

test('panel, HUD, install path, and listing stay inside the allowed claims', () => {
  const panel = read('../extension/panel.html') + read('../extension/panel.js') + read('../extension/panel.css');
  const hud = read('../extension/hud.js');
  const manifest = read('../extension/manifest.json');
  const worker = read('../extension/worker.js');
  const install = read('../docs/install.md');
  const listing = read('../docs/store-listing.md');
  for (const text of [panel, hud, manifest, listing, install]) {
    assert.equal(/official/i.test(text), false);
  }
  assert.match(panel, /Pilot for Hermes/);
  assert.match(panel, /#041c1c/);
  assert.match(panel, /Not affiliated with Nous Research/);
  assert.match(panel, /Pair the local Hermes socket/);
  assert.match(panel, /Attach one tab/);
  assert.match(panel, /Replay the sample skill/);
  assert.match(hud, /#ffbd38/);
  assert.match(hud, /Pilot for Hermes/);
  assert.match(worker, /frameOriginOk\(p\.frameOrigin, liveOrigin, topOrigin, resolved\.frameId, p\.frameAllowlist\)/);
  assert.match(worker, /hermes-abort/);
  assert.match(worker, /observation: 'aborted'/);
  assert.match(install, /Replay sample skill/);
  assert.match(install, /IR hash/);
  for (const banned of ['beats Claude', 'beats Gemini', 'injection-proof', 'solves CAPTCHAs', 'buys for you', 'every browser']) {
    assert.equal(listing.toLowerCase().includes(banned.toLowerCase()), false);
  }
  assert.match(listing, /no model call when checks pass/);
  assert.match(listing, /human confirm/);
  assert.match(listing, /Payment detection is wording-based and can miss a pay button/);
  assert.equal(/Payment always stops/i.test(listing), false);
});

test('an approval is flagged only when something sensitive is detected', () => {
  const bridge = new LocalBridge();
  const view = (kind, payload, review = {}) => bridge.view({ action: { id: '1', kind, payload }, status: 'approval_required', review });
  assert.equal(view('navigate', { url: 'https://www.wikipedia.org/' }).flagged, null);
  assert.equal(view('click', { selector: '#next' }, { targetLabel: 'Send' }).flagged, 'send');
  assert.equal(view('press-key', { key: 'Enter' }).flagged, 'submit');
});
