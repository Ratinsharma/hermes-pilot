/**
 * Unattended replay preconditions. Default is off.
 * A stored confirm from another run does not count.
 * Sensitive steps still need a confirm for this exact payload in this run.
 */
import { createHash } from 'node:crypto';
import { isSensitiveStep, sensitiveVerb, skillIrHash } from './skill-ir.mjs';

export const NOTIFY_REASONS = new Set([
  'ASSERTION_FAILED',
  'SENSITIVE_UNCONFIRMED',
  'TARGET_CHANGED',
  'DIRTY_SKILL',
  'ORIGIN_MISMATCH',
  'ORIGIN_NOT_ALLOWLISTED',
  'HEAL_FORBIDDEN',
  'SUITE_A_REQUIRED'
]);

export function sameOrigins(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export function payloadDigest(step) {
  return createHash('sha256').update(JSON.stringify({
    origin: step?.origin || '',
    verb: sensitiveVerb(step) || step?.op || '',
    selector: step?.selector || '',
    url: step?.url || '',
    text: typeof step?.text === 'string' ? step.text : '',
    binding: step?.binding || '',
    key: step?.key || ''
  })).digest('hex');
}

export function sensitiveConfirmed(step, runConfirms, runId) {
  if (!isSensitiveStep(step)) return true;
  if (!runId || typeof runId !== 'string') return false;
  return runConfirms?.get(payloadDigest(step)) === runId;
}

export function assessUnattended({ pref, skill, hash, suite, healRequested }) {
  if (!pref || pref.on !== true) return { ok: true, unattended: false, failures: [] };
  const failures = [];
  const current = hash || skillIrHash(skill);
  if (pref.hash !== current) failures.push('DIRTY_SKILL');
  if (!sameOrigins(pref.origins, skill?.origins)) failures.push('ORIGIN_MISMATCH');
  if (!suite || suite.passed !== true || suite.modelCalls !== 0 || suite.hash !== current) failures.push('SUITE_A_REQUIRED');
  else if (!sameOrigins(suite.origins, skill?.origins)) failures.push('ORIGIN_MISMATCH');
  if (healRequested === true) failures.push('HEAL_FORBIDDEN');
  for (const step of skill?.steps || []) {
    if (step?.origin && !(skill.origins || []).includes(step.origin)) failures.push('ORIGIN_MISMATCH');
  }
  const unique = [...new Set(failures)];
  return { ok: unique.length === 0, unattended: unique.length === 0, failures: unique };
}

export function makeNotification(reason, skillName, at) {
  return { reason, skill: skillName || '', at };
}
