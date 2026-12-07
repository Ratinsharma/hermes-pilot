import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyField, clickDisposition } from '../extension/act-gate.js';

test('supervised approved submit send and delete run; unapproved and pay do not', () => {
  assert.equal(clickDisposition({
    label: 'Send', selector: '#draft', autonomyMode: 'supervised', approved: false
  }).allow, false);
  assert.match(clickDisposition({
    label: 'Send', selector: '#ok', autonomyMode: 'supervised', approved: false
  }).observation, /blocked/i);

  assert.equal(clickDisposition({
    label: 'Send', selector: '#ok', autonomyMode: 'supervised', approved: true
  }).allow, true);
  assert.equal(clickDisposition({
    label: 'Delete', selector: '#row', autonomyMode: 'supervised', approved: true
  }).allow, true);
  assert.equal(clickDisposition({
    label: 'Continue', inputType: 'submit', inFormSubmit: true, autonomyMode: 'supervised', approved: true
  }).allow, true);
  assert.match(clickDisposition({
    label: 'Continue', inputType: 'submit', inFormSubmit: true, autonomyMode: 'supervised', approved: false
  }).observation, /Form submission blocked/);

  assert.equal(clickDisposition({
    label: 'Pay now', selector: '#pay', autonomyMode: 'supervised', approved: true
  }).allow, false);
  assert.equal(clickDisposition({
    label: 'Pay now', selector: '#pay', autonomyMode: 'full-auto', approved: true
  }).observation, 'Pay click blocked');
  assert.equal(clickDisposition({
    label: 'Remove', selector: '#row', autonomyMode: 'supervised', approved: true
  }).allow, false);

  assert.equal(clickDisposition({
    label: 'Send', selector: '#send', autonomyMode: 'full-auto', approved: false
  }).allow, true);
});

test('password and payment fields are classified and never treated as plain text', () => {
  assert.equal(classifyField({ type: 'password' }), 'password');
  assert.equal(classifyField({ type: 'text', autocomplete: 'cc-number' }), 'payment');
  assert.equal(classifyField({ type: 'text', name: 'cardnumber' }), 'payment');
  assert.equal(classifyField({ type: 'text', autocomplete: 'username' }), 'plain');
});

test('worker asks the gate and passes the approved flag into the page function', () => {
  const worker = readFileSync(new URL('../extension/worker.js', import.meta.url), 'utf8');
  assert.match(worker, /clickDisposition\(/);
  assert.match(worker, /classifyField\(/);
  assert.match(worker, /action\.status === 'approved'/);
  assert.match(worker, /Pay click blocked/);
  assert.match(worker, /Refused password or payment field/);
  assert.match(worker, /runDOMAction\(op, payload, autonomyMode, approved\)/);
});
