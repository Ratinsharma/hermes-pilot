import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addSkill, listSkills, loadSkill, recordRun } from '../src/skill-library.mjs';

function root() {
  return mkdtempSync(join(tmpdir(), 'hermes-skills-'));
}

function skill(name, step) {
  return {
    name,
    version: 1,
    origins: ['https://example.com'],
    bindings: { query: { origin: 'https://example.com', value: 'hermes pilot' } },
    steps: [step]
  };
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

test('library is files on disk: list, add, load, unhealed pass, heal rate', () => {
  const dir = root();
  const originalFetch = globalThis.fetch;
  let networked = false;
  globalThis.fetch = () => { networked = true; throw new Error('network'); };
  try {
    const added = addSkill(dir, skill('example-search', step()));
    assert.equal(added.ok, true);
    assert.equal(existsSync(join(dir, 'example-search', 'SKILL.md')), true);
    assert.equal(existsSync(join(dir, 'example-search', 'scripts', 'skill.ir.json')), true);
    const loaded = loadSkill(dir, 'example-search');
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.skill.origins, ['https://example.com']);
    let listed = listSkills(dir);
    assert.equal(listed.skills.length, 1);
    assert.equal(listed.skills[0].lastUnhealedPass, null);
    assert.equal(listed.skills[0].healRate, 0);
    assert.equal(Object.hasOwn(listed.skills[0], 'rank'), false);

    assert.equal(recordRun(dir, {
      name: 'example-search',
      at: '2026-01-01T00:00:00.000Z',
      unhealedPass: true,
      healed: false,
      modelCalls: 0,
      password: 'hunter2',
      token: 'sekret',
      card: '4242424242424242'
    }).ok, true);
    assert.equal(recordRun(dir, {
      name: 'example-search',
      at: '2026-01-02T00:00:00.000Z',
      unhealedPass: false,
      healed: true,
      modelCalls: 1
    }).healRate, 0.5);
    listed = listSkills(dir);
    assert.equal(listed.skills[0].lastUnhealedPass, '2026-01-01T00:00:00.000Z');
    assert.equal(listed.skills[0].healRate, 0.5);
    const log = readFileSync(join(dir, 'runs.json'), 'utf8');
    assert.equal(log.includes('hunter2'), false);
    assert.equal(log.includes('sekret'), false);
    assert.equal(log.includes('4242'), false);
    assert.equal(networked, false);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a skill with a pay step cannot be listed or loaded', () => {
  const dir = root();
  try {
    const pay = skill('pay-skill', step({ op: 'click', selector: '#pay', label: 'Pay now' }));
    const added = addSkill(dir, pay);
    assert.equal(added.ok, false);
    assert.equal(added.error, 'PAY_NOT_LISTABLE');
    assert.equal(existsSync(join(dir, 'pay-skill')), false);

    const expectPay = skill('expect-pay', step({ op: 'click', selector: '#place', expect: { amount: '10.00', currency: 'EUR' } }));
    assert.equal(addSkill(dir, expectPay).error, 'PAY_NOT_LISTABLE');

    mkdirSync(join(dir, 'pay-skill', 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'pay-skill', 'scripts', 'skill.ir.json'), `${JSON.stringify(pay, null, 2)}\n`);
    assert.equal(loadSkill(dir, 'pay-skill').error, 'PAY_NOT_LISTABLE');
    assert.deepEqual(listSkills(dir).skills, []);
    assert.equal(addSkill(dir, skill('../outside', step())).error, 'BAD_NAME');
    const secret = skill('secret-skill', step({
      op: 'type', selector: '#pw', inputType: 'password', text: 'hunter2'
    }));
    assert.equal(addSkill(dir, secret).ok, false);
    assert.equal(existsSync(join(dir, 'secret-skill')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('library source has no listener and no fetch', () => {
  const src = readFileSync(new URL('../src/skill-library.mjs', import.meta.url), 'utf8');
  assert.equal(/fetch\s*\(|https?\.request|createServer|\.listen\(/.test(src), false);
});
