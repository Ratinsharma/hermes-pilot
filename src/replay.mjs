/**
 * Replays a skill through the bridge queue and ControlArbiter.
 * Does not call Hermes. Does not heal. A failed assertion stops the run.
 * Sensitive steps stay on the approval queue in every autonomy mode, including full-auto.
 * Captcha pauses without a tool. Resume re-reads the assertion. Pay never dispatches.
 */
import { randomUUID } from 'node:crypto';
import { needsApproval } from './control.mjs';
import { captchaPauseView, CAPTCHA_TIMELINE, detectCaptcha, parsePageHtml, normalizeScan } from '../extension/page-scan.js';
import { evaluateAssertion, isSensitiveStep, planCard, sanitizeEvidence, skillIrHash, validateSkillIR } from './skill-ir.mjs';
import { assessUnattended, makeNotification, NOTIFY_REASONS } from './unattended.mjs';

export function settleReplayReceipt(item) {
  if (!item || item.receiptSettled) return;
  item.receiptSettled = true;
  if (typeof item.resolveReceipt === 'function') item.resolveReceipt(item);
}

export function settleReplayDecision(item, decision) {
  if (!item || item.decisionSettled) return;
  item.decisionSettled = true;
  if (typeof item.resolveDecision === 'function') item.resolveDecision(decision);
}

function note(bridge, reason, skill) {
  const entry = makeNotification(reason, skill?.name, bridge.now());
  if (!Array.isArray(bridge.notifications)) bridge.notifications = [];
  bridge.notifications.push(entry);
  return entry;
}

function finish(bridge, state, skill) {
  if (state.ok === true && state.modelCalls === 0 && state.healed === false && skill) {
    const hash = skillIrHash(skill);
    if (!bridge.suiteA) bridge.suiteA = new Map();
    bridge.suiteA.set(hash, {
      hash,
      name: skill.name,
      origins: [...(skill.origins || [])],
      modelCalls: 0,
      passed: true
    });
  }
  if (bridge.replayUnattended && NOTIFY_REASONS.has(state.reason)) {
    state.notification = note(bridge, state.reason, skill);
  } else if (!state.ok && bridge.notifications?.length) {
    state.notification = bridge.notifications[bridge.notifications.length - 1];
  }
  state.panelRequired = bridge.replayUnattended !== true;
  state.healed = false;
  bridge.replayState = state;
  return state;
}

async function runStep(bridge, skill, step) {
  const built = bridge.enqueueReplayStep(step, skill);
  if (built.error) {
    return {
      ok: false,
      reason: built.error,
      paySheet: built.paySheet || null,
      focusTab: built.focusTab === true,
      tabId: built.tabId || null,
      timeline: built.timeline || null,
      dispatch: built.dispatch === false ? false : true,
      screenshot: built.screenshot === undefined ? null : built.screenshot,
      solver: built.solver === true
    };
  }
  const item = built.item;
  item.decisionPromise = new Promise(resolve => { item.resolveDecision = resolve; });
  item.receiptPromise = new Promise(resolve => { item.resolveReceipt = resolve; });
  if (needsApproval(item.action)) {
    const decision = await item.decisionPromise;
    if (decision !== 'approved') return { ok: false, reason: decision === 'stopped' ? 'STOPPED' : 'APPROVAL_DENIED' };
  }
  const finished = await item.receiptPromise;
  if (item.gateReason) {
    const view = item.gateReason === 'CAPTCHA_PAUSE' ? captchaPauseView(bridge.active?.tabId) : null;
    return {
      ok: false,
      reason: item.gateReason,
      paySheet: item.gateSheet || null,
      focusTab: view ? true : false,
      tabId: view?.tabId || bridge.active?.tabId || null,
      timeline: view?.timeline || null,
      dispatch: false,
      screenshot: null,
      solver: false
    };
  }
  if (item.aborted || bridge.replayHalted) return { ok: false, reason: 'STOPPED' };
  const outcome = finished.observed || finished.outcome;
  if (outcome !== 'succeeded') {
    if (finished.reason === 'TARGET_CHANGED') {
      return { ok: false, reason: 'TARGET_CHANGED', detail: finished.observation || 'TARGET_CHANGED' };
    }
    return { ok: false, reason: 'STEP_FAILED', detail: outcome || 'uncertain' };
  }
  const check = evaluateAssertion(step.assertion, finished.evidence || null);
  if (!check.ok) return { ok: false, reason: 'ASSERTION_FAILED', detail: check.reason };
  return { ok: true };
}

async function runLoop(bridge, skill, startIndex = 0) {
  const hermes = bridge.hermes;
  const origPlan = hermes?.plan;
  const origDesk = hermes?.planDesktop;
  let modelCalls = 0;
  if (hermes && typeof origPlan === 'function') {
    hermes.plan = async (...args) => {
      modelCalls += 1;
      return origPlan.apply(hermes, args);
    };
  }
  if (hermes && typeof origDesk === 'function') {
    hermes.planDesktop = async (...args) => {
      modelCalls += 1;
      return origDesk.apply(hermes, args);
    };
  }
  try {
    for (let index = startIndex; index < skill.steps.length; index += 1) {
      if (bridge.replayHalted) {
        return finish(bridge, { running: false, ok: false, reason: 'STOPPED', index, modelCalls, healed: false }, skill);
      }
      bridge.replayState = {
        running: true,
        index,
        modelCalls,
        healed: false,
        ok: null,
        reason: null,
        panelRequired: bridge.replayUnattended !== true,
        solver: false,
        focusTab: false
      };
      const step = skill.steps[index];
      let attempt = await runStep(bridge, skill, step);
      let used = 0;
      while (replayRetryDecision(attempt.reason, step, used)) {
        if (bridge.replayHalted) {
          attempt = { ok: false, reason: 'STOPPED', dispatch: false };
          break;
        }
        used += 1;
        if (step.retry?.settle_ms > 0) await new Promise(resolve => setTimeout(resolve, step.retry.settle_ms));
        if (bridge.replayHalted) {
          attempt = { ok: false, reason: 'STOPPED', dispatch: false };
          break;
        }
        attempt = await runStep(bridge, skill, step);
        if (attempt.reason === 'STOPPED' || attempt.reason === 'APPROVAL_DENIED') break;
      }
      if (!attempt.ok) {
        if (attempt.reason === 'CAPTCHA_PAUSE') {
          bridge.captchaHold = { skill, index, step };
        }
        const view = attempt.reason === 'CAPTCHA_PAUSE' ? captchaPauseView(bridge.active?.tabId) : null;
        return finish(bridge, {
          running: false,
          ok: false,
          reason: attempt.reason,
          index,
          modelCalls,
          healed: false,
          detail: attempt.detail || null,
          paySheet: attempt.paySheet || null,
          focusTab: view ? true : attempt.focusTab === true,
          tabId: view?.tabId || attempt.tabId || bridge.active?.tabId || null,
          timeline: view?.timeline || attempt.timeline || null,
          dispatch: attempt.reason === 'CAPTCHA_PAUSE' ? false : attempt.dispatch !== false,
          screenshot: null,
          solver: false,
          paused: attempt.reason === 'CAPTCHA_PAUSE'
        }, skill);
      }
    }
    bridge.captchaHold = null;
    return finish(bridge, {
      running: false, ok: true, reason: null, index: skill.steps.length, modelCalls, healed: false, focusTab: false, screenshot: null, solver: false
    }, skill);
  } finally {
    if (!bridge.captchaHold) bridge.planArmed = false;
    if (hermes && typeof origPlan === 'function') hermes.plan = origPlan;
    if (hermes && typeof origDesk === 'function') hermes.planDesktop = origDesk;
  }
}

export function replayRetryDecision(reason, step, used) {
  if (reason === 'STOPPED' || reason === 'APPROVAL_DENIED') return false;
  if (reason !== 'ASSERTION_FAILED') return false;
  if (isSensitiveStep(step)) return false;
  const max = Number.isInteger(step?.retry?.max) ? step.retry.max : 0;
  return used < max;
}

function rejectStart(bridge, skill, reason, failures = null) {
  const notification = NOTIFY_REASONS.has(reason) ? note(bridge, reason, skill) : null;
  bridge.replayUnattended = false;
  bridge.replayState = {
    running: false,
    ok: false,
    reason,
    failures: failures || [reason],
    modelCalls: 0,
    healed: false,
    notification,
    panelRequired: true,
    screenshot: null,
    solver: false
  };
  return { error: reason, failures: failures || [reason] };
}

export function startSkillReplay(bridge, ir, options = {}) {
  if (bridge.replayTask) return { error: 'REPLAY_IN_PROGRESS' };
  const validated = validateSkillIR(ir);
  if (!validated.ok) return { error: 'INVALID_IR', errors: validated.errors };
  if (!bridge.active || bridge.active.mode !== 'browser') return { error: 'NOT_ARMED' };
  if (bridge.queue.length || bridge.current || bridge.planning) return { error: 'SESSION_BUSY' };
  const skill = validated.skill;
  if (options.heal === true || ir?.heal === true) return rejectStart(bridge, skill, 'HEAL_FORBIDDEN');
  if (!Array.isArray(skill.origins) || !skill.origins.includes(bridge.active.origin)) {
    return rejectStart(bridge, skill, 'ORIGIN_NOT_ALLOWLISTED');
  }
  const hash = skillIrHash(skill);
  bridge.replayHalted = false;
  bridge.captchaHold = null;
  bridge.confirmRunId = randomUUID();
  bridge.runConfirms = new Map();
  const pref = bridge.unattendedByName?.get(skill.name) || null;
  const suite = bridge.suiteA?.get(hash) || null;
  const verdict = assessUnattended({ pref, skill, hash, suite, healRequested: false });
  if (pref?.on === true && !verdict.ok) return rejectStart(bridge, skill, verdict.failures[0], verdict.failures);
  bridge.loadedSkill = skill;
  bridge.replayUnattended = verdict.unattended === true;
  bridge.planArmed = true;
  bridge.replayState = {
    running: true,
    index: 0,
    modelCalls: 0,
    healed: false,
    ok: null,
    reason: null,
    panelRequired: bridge.replayUnattended !== true,
    solver: false,
    focusTab: false,
    screenshot: null,
    solver: false
  };
  const task = runLoop(bridge, skill, 0);
  bridge.replayTask = task;
  task.finally(() => {
    if (bridge.replayTask === task) bridge.replayTask = null;
  });
  return { ok: true, plan: planCard(skill), modelCalls: 0, panelRequired: bridge.replayUnattended !== true };
}

export function continueSkillReplay(bridge, input) {
  if (bridge.replayTask) return { error: 'REPLAY_IN_PROGRESS' };
  const hold = bridge.captchaHold;
  if (!hold) return { error: 'NOT_PAUSED' };
  if (!bridge.active || bridge.active.mode !== 'browser') return { error: 'NOT_ARMED' };
  const sentPage = typeof input?.html === 'string' || (input?.scan && typeof input.scan === 'object');
  if (typeof input?.html === 'string') bridge.pageScan = parsePageHtml(input.html);
  else if (input?.scan && typeof input.scan === 'object') bridge.pageScan = normalizeScan(input.scan);
  if (!sentPage && !bridge.pageScan) {
    const view = captchaPauseView(bridge.active?.tabId);
    bridge.replayState = {
      running: false, ok: false, index: hold.index, modelCalls: 0, healed: false,
      panelRequired: bridge.replayUnattended !== true, ...view
    };
    return { ok: true, resumed: false, ...bridge.replayState };
  }
  if (detectCaptcha(bridge.pageScan)) {
    const view = captchaPauseView(bridge.active?.tabId);
    bridge.replayState = {
      running: false,
      ok: false,
      index: hold.index,
      modelCalls: 0,
      healed: false,
      panelRequired: bridge.replayUnattended !== true,
      solver: false,
      ...view
    };
    return { ok: true, resumed: false, ...bridge.replayState };
  }
  const evidence = sanitizeEvidence(input?.evidence);
  const check = evaluateAssertion(hold.step.assertion, evidence);
  if (!check.ok) {
    bridge.captchaHold = null;
    return finish(bridge, {
      running: false,
      ok: false,
      reason: 'ASSERTION_FAILED',
      index: hold.index,
      modelCalls: 0,
      healed: false,
      detail: check.reason,
      focusTab: false,
      screenshot: null,
      solver: false,
      dispatch: false
    }, hold.skill);
  }
  const nextIndex = hold.index + 1;
  bridge.captchaHold = null;
  if (nextIndex >= hold.skill.steps.length) {
    return finish(bridge, {
      running: false, ok: true, reason: null, index: nextIndex, modelCalls: 0, healed: false, focusTab: false, screenshot: null, solver: false
    }, hold.skill);
  }
  bridge.replayHalted = false;
  bridge.planArmed = true;
  bridge.replayState = {
    running: true,
    index: nextIndex,
    modelCalls: 0,
    healed: false,
    ok: null,
    reason: null,
    panelRequired: bridge.replayUnattended !== true,
    solver: false,
    focusTab: false,
    timeline: null,
    screenshot: null,
    solver: false
  };
  const task = runLoop(bridge, hold.skill, nextIndex);
  bridge.replayTask = task;
  task.finally(() => {
    if (bridge.replayTask === task) bridge.replayTask = null;
  });
  return { ok: true, resumed: true, modelCalls: 0, timeline: CAPTCHA_TIMELINE, plan: planCard(hold.skill) };
}
