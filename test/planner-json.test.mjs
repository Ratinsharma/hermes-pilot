import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHermesStep } from '../src/hermes-client.mjs';

test('JSON wrapped in prose is extracted and still validated', () => {
  const step = parseHermesStep('Sure! Here is the result: {"kind":"done","message":"Heading is Quarterly update"} Hope that helps.');
  assert.equal(step.kind, 'done');
});
test('prose with no object still fails', () => {
  assert.throws(() => parseHermesStep('The heading is Quarterly update.'), /MODEL_DID_NOT_RETURN_JSON/);
});
test('extracted object with a disallowed kind is rejected', () => {
  assert.throws(() => parseHermesStep('ok {"kind":"run-shell","cmd":"x"}'), /MODEL_ACTION_NOT_ALLOWED/);
});
test('braces inside strings do not end the object early', () => {
  const step = parseHermesStep('x {"kind":"done","message":"a } b"} y');
  assert.equal(step.message, 'a } b');
});
