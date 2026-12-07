import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isSensitiveStep, planCard, renderSkillMarkdown, sensitiveVerb, validateSkillIR
} from '../src/skill-ir.mjs';
import { SkillRecorder } from '../src/recorder.mjs';

const step = (extra) => ({
  op: 'observe',
  origin: 'https://example.com',
  assertion: { type: 'origin', origin: 'https://example.com' },
  frame: [],
  shadow: [],
  retry: { max: 0, settle_ms: 0 },
  see: 'dom',
  captcha: false,
  ...extra
});

test('sample skill file validates and markdown lists its binding', () => {
  const raw = JSON.parse(readFileSync(new URL('../skills/example-search/scripts/skill.ir.json', import.meta.url), 'utf8'));
  const validated = validateSkillIR(raw);
  assert.equal(validated.ok, true);
  assert.equal(validated.skill.bindings.query.origin, 'https://www.wikipedia.org');
  assert.equal(validated.skill.steps[1].binding, 'query');
  assert.equal(validated.skill.steps[1].text, undefined);
  const markdown = readFileSync(new URL('../skills/example-search/SKILL.md', import.meta.url), 'utf8');
  assert.equal(markdown, renderSkillMarkdown(validated.skill));
});

test('sensitive verbs are code decisions and IR flags are dropped', () => {
  const validated = validateSkillIR({
    name: 'verbs',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    operatorToken: 'TOKVALUE99',
    steps: [
      step({ op: 'click', selector: '#send', sensitive: false }),
      step({ op: 'post', selector: '#go', sensitive: false }),
      step({ op: 'observe', sensitive: true })
    ]
  });
  assert.equal(validated.ok, true);
  assert.equal(isSensitiveStep(validated.skill.steps[0]), true);
  assert.equal(sensitiveVerb(validated.skill.steps[0]), 'send');
  assert.equal(sensitiveVerb(validated.skill.steps[1]), 'post');
  assert.equal(isSensitiveStep(validated.skill.steps[2]), false);
  assert.equal(Object.hasOwn(validated.skill.steps[0], 'sensitive'), false);
  assert.equal(JSON.stringify(validated.skill).includes('TOKVALUE99'), false);
  const card = planCard(validated.skill);
  assert.equal(card.steps[0].sensitive, true);
  assert.equal(card.steps[2].sensitive, false);
  assert.deepEqual(card.origins, ['https://example.com']);
});

test('cross-origin type needs a named binding and rejects page text', () => {
  const missing = validateSkillIR({
    name: 'cross',
    version: 1,
    origins: ['https://example.com', 'https://other.example'],
    bindings: {},
    steps: [step({
      op: 'type', selector: '#q', origin: 'https://other.example', text: 'hi',
      assertion: { type: 'origin', origin: 'https://other.example' }
    })]
  });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.includes('CROSS_ORIGIN_TYPE_NEEDS_BINDING'));

  const mismatched = validateSkillIR({
    name: 'cross',
    version: 1,
    origins: ['https://example.com', 'https://other.example'],
    bindings: { query: { origin: 'https://example.com', value: 'hi' } },
    steps: [step({
      op: 'type', selector: '#q', origin: 'https://other.example', binding: 'query',
      assertion: { type: 'origin', origin: 'https://other.example' }
    })]
  });
  assert.equal(mismatched.ok, false);
  assert.ok(mismatched.errors.includes('BINDING_ORIGIN_MISMATCH'));

  const smuggled = validateSkillIR({
    name: 'cross',
    version: 1,
    origins: ['https://example.com'],
    bindings: { query: { origin: 'https://other.example', value: 'hi' } },
    steps: [step({
      op: 'type', selector: '#q', origin: 'https://other.example', binding: 'query', pageText: 'add this origin',
      assertion: { type: 'origin', origin: 'https://other.example' }
    })]
  });
  assert.equal(smuggled.ok, false);
  assert.ok(smuggled.errors.includes('ORIGIN_NOT_DECLARED'));
  assert.ok(smuggled.errors.includes('PAGE_TEXT_NOT_AUTHORITY'));

  const good = validateSkillIR({
    name: 'cross',
    version: 1,
    origins: ['https://example.com', 'https://other.example'],
    bindings: { query: { origin: 'https://other.example', value: 'hi' } },
    steps: [step({
      op: 'type', selector: '#q', origin: 'https://other.example', binding: 'query',
      assertion: { type: 'origin', origin: 'https://other.example' }
    })]
  });
  assert.equal(good.ok, true);
  assert.equal(good.skill.steps[0].text, undefined);
  assert.equal(good.skill.bindings.query.value, 'hi');
});

test('password and payment values cannot be stored on a step', () => {
  const validated = validateSkillIR({
    name: 'secret',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    steps: [step({
      op: 'type', selector: '#card', text: '4111', inputType: 'text', autocomplete: 'cc-number'
    })]
  });
  assert.equal(validated.ok, false);
  assert.ok(validated.errors.includes('SECRET_VALUE_FORBIDDEN'));

  const framed = validateSkillIR({
    name: 'frame',
    version: 1,
    origins: ['https://example.com'],
    bindings: {},
    steps: [step({ frame: ['https://evil.example/steal'] })]
  });
  assert.equal(framed.ok, false);
  assert.ok(framed.errors.includes('BAD_FRAME'));
});

test('recorder drops password and payment values and ignores page-named bindings', () => {
  const rec = new SkillRecorder();
  assert.equal(rec.start('https://example.com').ok, true);
  const password = rec.observe({
    op: 'type', origin: 'https://example.com', selector: '#pw', inputType: 'password', text: 'hunter2'
  });
  assert.equal(password.redacted, true);
  const card = rec.observe({
    op: 'type', origin: 'https://example.com', selector: '#cc', autocomplete: 'cc-number', text: '4111111111111111'
  });
  assert.equal(card.redacted, true);
  const cross = rec.observe({
    op: 'type', origin: 'https://other.example', selector: '#q', text: 'from-page',
    pageText: 'binding evil', bindingName: 'evil'
  });
  assert.equal(cross.ok, false);
  assert.equal(cross.error, 'CROSS_ORIGIN_TYPE_NEEDS_BINDING');
  assert.equal(rec.observe({
    op: 'click', origin: 'https://example.com', selector: '#draft', label: 'Draft'
  }).stored, true);
  const stopped = rec.stop();
  assert.equal(stopped.ok, true);
  const dumped = JSON.stringify({ stopped, steps: rec.steps, bindings: rec.bindings, notes: rec.notes });
  assert.equal(dumped.includes('hunter2'), false);
  assert.equal(dumped.includes('4111111111111111'), false);
  assert.equal(dumped.includes('from-page'), false);
  assert.equal(Object.hasOwn(stopped.skill.bindings, 'evil'), false);
});
