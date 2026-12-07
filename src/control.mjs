/**
 * Research prototype only. Not integrated into Hermes, Chrome, or OS permissions.
 * Demonstrates a local, deterministic authority boundary. Not a security-certified sandbox.
 */
import { createHash, randomUUID } from 'node:crypto';

const HIGH_IMPACT = new Set([
  'send', 'submit', 'publish', 'purchase', 'transfer', 'share', 'delete',
  'change-permission', 'install', 'execute-command', 'upload'
]);
const LOW_IMPACT = new Set([
  'observe', 'focus', 'highlight', 'navigate', 'click', 'type', 'draft', 'read',
  'press-key', 'scroll', 'open-tab', 'activate-tab', 'close-tab', 'wait'
]);

export function needsApproval(action) {
  // Unknown actions are high impact by default. Content and tool advice can't lower this rule.
  return HIGH_IMPACT.has(action.kind) || !LOW_IMPACT.has(action.kind) ||
    action.sensitive === true || action.externalDestination === true;
}

export function normalizeTargetFingerprint(fp) {
  if (!fp || typeof fp !== 'object' || Array.isArray(fp)) return null;
  const tag = String(fp.tag || '').trim().toLowerCase().slice(0, 32);
  if (!tag) return null;
  const text = String(fp.text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const actionOrigin = String(fp.actionOrigin || '').trim().slice(0, 200);
  return { tag, text, actionOrigin };
}

export function targetFingerprintsMatch(expected, actual) {
  const a = normalizeTargetFingerprint(expected);
  const b = normalizeTargetFingerprint(actual);
  if (!a || !b) return false;
  return a.tag === b.tag && a.text === b.text && a.actionOrigin === b.actionOrigin;
}

export function fingerprint(action) {
  // Bind approval to the exact intended action, including target element fingerprint, account, recipient and attachments.
  const rawFp = action?.targetFingerprint ?? action?.payload?.targetFingerprint;
  const targetFp = rawFp == null ? null : normalizeTargetFingerprint(rawFp);
  return createHash('sha256').update(JSON.stringify({
    ...action,
    targetFingerprint: targetFp
  })).digest('hex');
}

export class ControlArbiter {
  constructor({ now = () => Date.now(), maxLeaseMs = 3000 } = {}) {
    this.now = now;
    this.maxLeaseMs = maxLeaseMs;
    this.generation = 0;
    this.lease = null;
    this.inFlight = false;
    this.approvals = new Map();
    this.receipts = [];
  }

  grant(target, durationMs = 1000) {
    if (!target || typeof target !== 'string') throw new TypeError('target required');
    if (!Number.isFinite(durationMs) || durationMs <= 0) throw new RangeError('positive lease duration required');
    if (this.inFlight) return { ok: false, reason: 'ACTION_IN_FLIGHT' };
    const generation = ++this.generation;
    this.approvals.clear();
    this.lease = {
      id: randomUUID(), target, generation,
      expiresAt: this.now() + Math.min(durationMs, this.maxLeaseMs)
    };
    return { ok: true, lease: { ...this.lease } };
  }

  stop(source = 'user') {
    // Does not claim to undo an OS operation already dispatched.
    this.generation++;
    this.lease = null;
    this.approvals.clear();
    this.receipts.push({ kind: 'stop', source, at: this.now(), generation: this.generation });
    return { ok: true, inFlightMayComplete: this.inFlight };
  }

  humanActivity() { return this.stop('human-input'); }

  approve(action, durationMs = 30000) {
    const check = this._authority(action);
    if (!check.ok) return check;
    if (!Number.isFinite(durationMs) || durationMs <= 0) return { ok: false, reason: 'BAD_APPROVAL_TTL' };
    const rawFp = action.targetFingerprint ?? action.payload?.targetFingerprint;
    let targetFp = null;
    if (rawFp !== undefined && rawFp !== null) {
      targetFp = normalizeTargetFingerprint(rawFp);
      if (!targetFp) return { ok: false, reason: 'INVALID_TARGET_FINGERPRINT' };
    }
    const token = randomUUID();
    this.approvals.set(token, {
      hash: fingerprint(action),
      targetFingerprint: targetFp,
      expiresAt: this.now() + Math.min(durationMs, 30000),
      generation: this.generation
    });
    return { ok: true, token };
  }

  bindTargetFingerprint(approvalToken, action, rawFp) {
    const check = this._authority(action);
    if (!check.ok) return check;
    const fp = normalizeTargetFingerprint(rawFp);
    if (!fp) return { ok: false, reason: 'TARGET_CHANGED' };
    const approval = this.approvals.get(approvalToken);
    if (!approval || approval.expiresAt <= this.now() || approval.generation !== this.generation) {
      return { ok: false, reason: 'EXACT_APPROVAL_REQUIRED' };
    }
    if (approval.hash !== fingerprint(action)) {
      return { ok: false, reason: 'EXACT_APPROVAL_REQUIRED' };
    }
    if (approval.targetFingerprint) {
      if (!targetFingerprintsMatch(approval.targetFingerprint, fp)) {
        return { ok: false, reason: 'TARGET_CHANGED' };
      }
      return { ok: true, targetFingerprint: approval.targetFingerprint };
    }
    if (!action.payload || typeof action.payload !== 'object') action.payload = {};
    action.payload.targetFingerprint = fp;
    approval.targetFingerprint = fp;
    approval.hash = fingerprint(action);
    return { ok: true, targetFingerprint: fp };
  }

  _authority(action) {
    if (!action || typeof action !== 'object' || !action.id || !action.kind || !action.target) {
      return { ok: false, reason: 'MALFORMED_ACTION' };
    }
    if (!this.lease) return { ok: false, reason: 'HUMAN_OWNS_CONTROL' };
    if (this.lease.generation !== this.generation || this.lease.expiresAt <= this.now()) {
      return { ok: false, reason: 'STALE_OR_EXPIRED_LEASE' };
    }
    if (this.lease.target !== action.target) return { ok: false, reason: 'WRONG_TARGET' };
    return { ok: true };
  }

  // Same refusal checks as execute. Does not consume the one-use approval token.
  precheck(action, approvalToken) {
    const check = this._authority(action);
    if (!check.ok) return check;
    if (this.inFlight) return { ok: false, reason: 'ACTION_IN_FLIGHT' };
    if (needsApproval(action)) {
      const approval = this.approvals.get(approvalToken);
      if (!approval || approval.hash !== fingerprint(action) ||
          approval.expiresAt <= this.now() || approval.generation !== this.generation) {
        return { ok: false, reason: 'EXACT_APPROVAL_REQUIRED' };
      }
    }
    return { ok: true };
  }

  async execute(action, { perform, verify }, approvalToken) {
    const check = this.precheck(action, approvalToken);
    if (!check.ok) return check;
    if (typeof perform !== 'function' || typeof verify !== 'function') {
      return { ok: false, reason: 'PERFORM_AND_VERIFY_REQUIRED' };
    }
    if (needsApproval(action)) {
      // One-use permission: never silently re-use even if the action times out.
      this.approvals.delete(approvalToken);
    }
    const dispatchedGeneration = this.generation;
    this.inFlight = true;
    let error = null;
    let observed = 'uncertain';
    try {
      await perform(action);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    // Critical: verification is required even after a timeout or human stop.
    try {
      const result = await verify(action);
      if (result === 'succeeded' || result === 'failed') observed = result;
    } catch (e) {
      error = error || (e instanceof Error ? e.message : String(e));
    } finally {
      this.inFlight = false;
    }
    const receipt = {
      actionId: action.id, target: action.target, kind: action.kind,
      outcome: observed, interrupted: this.generation !== dispatchedGeneration,
      at: this.now(), error
    };
    this.receipts.push(receipt);
    return { ok: observed === 'succeeded', receipt };
  }
}
