import test from 'node:test';
import assert from 'node:assert/strict';
import { ControlArbiter, needsApproval } from '../src/control.mjs';

const action = (kind = 'draft', overrides = {}) => ({
  id: 'a1', target: 'browser:tab-1', kind, payload: { text: 'Hello' }, ...overrides
});
const executor = () => ({ perform: async () => {}, verify: async () => 'succeeded' });

test('draft allowed within lease; send blocked without exact one-time approval', async () => {
  const a = new ControlArbiter(); a.grant('browser:tab-1');
  assert.equal((await a.execute(action(), executor())).ok, true);
  assert.equal((await a.execute(action('send'), executor())).reason, 'EXACT_APPROVAL_REQUIRED');
  const approval = a.approve(action('send'));
  assert.equal((await a.execute(action('send'), executor(), approval.token)).ok, true);
  assert.equal((await a.execute(action('send'), executor(), approval.token)).reason, 'EXACT_APPROVAL_REQUIRED');
});

test('modifying email content invalidates prior approval', async () => {
  const a = new ControlArbiter(); a.grant('browser:tab-1');
  const email = action('send', { recipient: 'original@example.test' });
  const { token } = a.approve(email);
  const changed = { ...email, recipient: 'attacker@example.test' };
  assert.equal((await a.execute(changed, executor(), token)).reason, 'EXACT_APPROVAL_REQUIRED');
});

test('manual input revokes authority and all approvals', async () => {
  const a = new ControlArbiter(); a.grant('browser:tab-1');
  const { token } = a.approve(action('send'));
  a.humanActivity();
  assert.equal((await a.execute(action('send'), executor(), token)).reason, 'HUMAN_OWNS_CONTROL');
});

test('expired lease, wrong target and invalid actions fail closed', async () => {
  let time = 10;
  const a = new ControlArbiter({ now: () => time });
  a.grant('browser:tab-1', 100);
  assert.equal((await a.execute(action('draft', { target: 'desktop:window-9' }), executor())).reason, 'WRONG_TARGET');
  time = 111;
  assert.equal((await a.execute(action(), executor())).reason, 'STALE_OR_EXPIRED_LEASE');
  assert.equal(needsApproval(action('unknown-tool')), true);
});

test('stop during in-flight action prevents the next dispatch and verifies uncertain outcome', async () => {
  const a = new ControlArbiter(); a.grant('browser:tab-1');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const started = a.execute(action(), {
    perform: async () => { await gate; }, verify: async () => 'uncertain'
  });
  const stop = a.stop('voice-stop');
  assert.equal(stop.inFlightMayComplete, true);
  assert.equal((await a.execute(action('navigate'), executor())).reason, 'HUMAN_OWNS_CONTROL');
  release();
  const outcome = await started;
  assert.equal(outcome.receipt.outcome, 'uncertain');
  assert.equal(outcome.receipt.interrupted, true);
});

test('perform timeout is not retried automatically; outcome is verified', async () => {
  const a = new ControlArbiter(); a.grant('browser:tab-1');
  let calls = 0;
  const result = await a.execute(action('draft'), {
    perform: async () => { calls++; throw new Error('timeout'); },
    verify: async () => 'succeeded'
  });
  assert.equal(calls, 1);
  assert.equal(result.receipt.outcome, 'succeeded');
});

test('global in-flight guard rejects concurrent actions', async () => {
  const a = new ControlArbiter(); a.grant('browser:tab-1');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = a.execute(action(), { perform: async () => gate, verify: async () => 'succeeded' });
  assert.equal((await a.execute(action('click'), executor())).reason, 'ACTION_IN_FLIGHT');
  release(); await first;
});

test('sensitive typing and external destinations require explicit approval', () => {
  assert.equal(needsApproval(action('type', { sensitive: true })), true);
  assert.equal(needsApproval(action('navigate', { externalDestination: true })), true);
  assert.equal(needsApproval(action('read')), false);
});
