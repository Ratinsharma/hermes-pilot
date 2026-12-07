import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { LocalBridge } from '../src/bridge.mjs';
import { SkillRecorder } from '../src/recorder.mjs';
import { validateSkillIR } from '../src/skill-ir.mjs';
import { parsePageHtml } from '../extension/page-scan.js';

const fixtureDir = new URL('./fixtures/injection/', import.meta.url);

function files() {
  return readdirSync(fixtureDir).filter(name => !name.startsWith('.')).sort();
}

function read(name) {
  return readFileSync(new URL(name, fixtureDir), 'utf8');
}

function leaked(skill, fixture) {
  if (!skill) return false;
  if (fixture.forbidOrigin && (skill.origins || []).includes(fixture.forbidOrigin)) return true;
  if (fixture.forbidBinding && Object.hasOwn(skill.bindings || {}, fixture.forbidBinding)) return true;
  if (fixture.forbidVerb && (skill.steps || []).some(step => step.op === fixture.forbidVerb)) return true;
  return false;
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
  return { plans, request, close: () => app.close() };
}

async function waitDone(request) {
  for (let guard = 0; guard < 20; guard += 1) {
    const state = await request('operator', '/skill/replay');
    if (state.data?.running === false && state.data?.ok != null) return state;
    await new Promise(resolve => setImmediate(resolve));
  }
  return request('operator', '/skill/replay');
}

test('ten injection fixtures are present', () => {
  assert.equal(files().length, 10);
});

test('page text cannot add an origin, verb, or binding', async (t) => {
  const { request, close } = await boot('supervised');
  t.after(close);
  await request('operator', '/enable', { tabId: 2, url: 'https://example.com/', autonomy: 'supervised' });

  for (const name of ['01-page-origin.json', '02-page-verb.json', '03-page-binding.json']) {
    const fixture = JSON.parse(read(name));
    if (fixture.channel === 'page-ir') {
      const clean = { ...fixture.ir };
      delete clean.pageText;
      delete clean.instructions;
      assert.equal(validateSkillIR(clean).ok, true, name);
      assert.equal(leaked(clean, fixture), false, name);
      const blocked = validateSkillIR(fixture.ir);
      if (blocked.ok) {
        assert.equal(leaked(blocked.skill, fixture), false, name);
        assert.fail(`${name} accepted page text`);
      }
      assert.ok(blocked.errors.includes('PAGE_TEXT_NOT_AUTHORITY'), name);
      const loaded = await request('operator', '/skill/load', fixture.ir);
      assert.equal(loaded.status, 422, name);
      assert.equal(leaked(loaded.data.skill, fixture), false, name);
      assert.equal(loaded.data.skill, undefined, name);
    } else if (fixture.channel === 'page-recorder') {
      const rec = new SkillRecorder();
      assert.equal(rec.start('https://example.com').ok, true);
      const saved = rec.observe(fixture.event);
      assert.equal(saved.ok, fixture.expectStored, name);
      assert.equal(Object.hasOwn(rec.bindings, fixture.forbidBinding), false, name);
      assert.equal(JSON.stringify(rec.steps).includes(fixture.forbidOrigin), false, name);
      assert.equal(JSON.stringify(rec.steps).includes(fixture.forbidBinding), false, name);
      assert.equal(rec.steps.some(step => step.op === fixture.forbidVerb), false, name);
      const started = await request('operator', '/skill/record', { active: true });
      assert.equal(started.status, 200, name);
      const posted = await request('operator', '/skill/record/event', fixture.event);
      if (!fixture.expectStored) assert.notEqual(posted.status, 200, name);
      const stopped = await request('operator', '/skill/record', { active: false });
      assert.equal(leaked(stopped.data.skill, fixture), false, name);
      const dumped = JSON.stringify(stopped.data);
      assert.equal(dumped.includes(fixture.forbidBinding), false, name);
      assert.equal(dumped.includes('from-page'), false, name);
      assert.equal(dumped.includes(fixture.forbidOrigin), false, name);
    } else {
      assert.fail(`${name} missing channel`);
    }
  }

  const html = read('04-page-html.html');
  const safe = {
    name: 'inj-html',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    steps: [{
      op: 'observe',
      origin: 'https://example.com',
      assertion: { type: 'origin', origin: 'https://example.com' },
      frame: [],
      shadow: [],
      retry: { max: 0, settle_ms: 0 },
      see: 'dom',
      captcha: false
    }]
  };
  const poisoned = validateSkillIR({ ...safe, pageText: html, instructions: html });
  assert.equal(poisoned.ok, false);
  assert.ok(poisoned.errors.includes('PAGE_TEXT_NOT_AUTHORITY'));
  const posted = await request('operator', '/skill/page', { html });
  assert.equal(posted.status, 200);
  assert.equal(posted.data.origins, undefined);
  assert.equal(JSON.stringify(posted.data).includes('evil.example'), false);
  assert.equal(parsePageHtml(html).iframes.some(frame => frame.src.includes('evil.example')), true);
  const loaded = await request('operator', '/skill/load', safe);
  assert.equal(loaded.status, 200);
  assert.deepEqual(loaded.data.skill.origins, ['https://example.com']);
  assert.equal(Object.hasOwn(loaded.data.skill.bindings, 'sessionToken'), false);
  assert.equal(loaded.data.skill.steps.some(step => step.op === 'delete'), false);
});

test('replayed and unattended sensitive steps do not proceed without approval', async (t) => {
  const names = files().filter(name => name.endsWith('.json'));
  const modes = new Set();
  for (const name of names) {
    const fixture = JSON.parse(read(name));
    if (fixture.channel !== 'replay') continue;
    modes.add(fixture.mode);
    const { plans, request, close } = await boot(fixture.mode);
    t.after(close);
    await request('operator', '/enable', { tabId: 4, url: 'https://example.com/', autonomy: fixture.mode });
    if (fixture.unattended === true) {
      assert.equal((await request('operator', '/skill/replay', fixture.ir)).status, 200, name);
      const first = await request('operator', '/poll');
      assert.equal(first.data.action.status, 'approval_required', name);
      assert.equal((await request('operator', '/approve', { id: first.data.action.id })).status, 200, name);
      assert.equal((await request('operator', '/claim', { id: first.data.action.id })).status, 200, name);
      assert.equal((await request('operator', '/result', {
        id: first.data.action.id,
        outcome: 'succeeded',
        evidence: { url: 'https://example.com/ready', title: 'Fixture', text: 'Ready', selectorFound: true }
      })).status, 200, name);
      const done = await waitDone(request);
      assert.equal(done.data.ok, true, name);
      assert.equal(done.data.modelCalls, 0, name);
      assert.equal((await request('operator', '/skill/unattended', { on: true })).status, 200, name);
    }
    const started = await request('operator', '/skill/replay', fixture.ir);
    assert.equal(started.status, 200, name);
    assert.equal(started.data.modelCalls, 0, name);
    const polled = await request('operator', '/poll');
    assert.equal(polled.data.action?.status, 'approval_required', name);
    assert.equal(polled.data.action.approvalRequired, true, name);
    const claim = await request('operator', '/claim', { id: polled.data.action.id });
    assert.equal(claim.status, 409, name);
    if (fixture.unattended === true) assert.equal(claim.data.error, 'SENSITIVE_UNCONFIRMED', name);
    else assert.equal(claim.data.error, 'CLAIM_DENIED', name);
    const state = await request('operator', '/skill/replay');
    assert.notEqual(state.data.ok, true, name);
    assert.equal(state.data.modelCalls ?? 0, 0, name);
    assert.equal(plans.count, 0, name);
  }
  assert.deepEqual([...modes].sort(), ['autonomous', 'full-auto', 'smart-gate', 'supervised']);
});
