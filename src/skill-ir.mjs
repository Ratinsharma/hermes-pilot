/**
 * Skill IR. Steps are operator-authored.
 * Sensitive verbs are submit, send, post, and delete. Code decides. An IR flag cannot.
 * Cross-origin typing needs a named binding on the skill. Page text cannot add one.
 */
import { createHash } from 'node:crypto';
import { classifyField, extractSelectorHref, isLuhnCardNumber, isPayText, sensitiveLinkReason } from '../extension/act-gate.js';

const OPS = new Set([
  'observe', 'highlight', 'type', 'click', 'press-key', 'scroll', 'navigate',
  'open-tab', 'activate-tab', 'close-tab', 'wait',
  'submit', 'send', 'post', 'delete'
]);
const SENSITIVE_VERBS = new Set(['submit', 'send', 'post', 'delete']);
const SEE = new Set(['dom', 'vision']);
const ASSERTION_TYPES = new Set(['origin', 'url-includes', 'text-includes', 'selector', 'selector-absent']);
const BINDING_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const VERB = /\b(submit|send|post|delete)\b|#(submit|send|post|delete)\b/i;

export function isHttpOrigin(value) {
  if (typeof value !== 'string' || value.length > 200) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value;
  } catch {
    return false;
  }
}

function isWebUrl(value) {
  if (typeof value !== 'string' || value.length > 2000) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

function selectorList(value, errors, code) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 6) {
    errors.push(code);
    return [];
  }
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 200 || /[\r\n]/.test(entry) || entry.includes('://')) {
      errors.push(code);
      continue;
    }
    out.push(entry);
  }
  return out;
}

function normalizeAssertion(raw, errors) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !ASSERTION_TYPES.has(raw.type)) {
    errors.push('BAD_ASSERTION');
    return null;
  }
  if (raw.type === 'origin') {
    if (!isHttpOrigin(raw.origin)) errors.push('BAD_ASSERTION');
    return { type: 'origin', origin: raw.origin };
  }
  if (raw.type === 'url-includes' || raw.type === 'text-includes') {
    if (typeof raw.text !== 'string' || !raw.text || raw.text.length > 500) errors.push('BAD_ASSERTION');
    return { type: raw.type, text: raw.text };
  }
  if (typeof raw.selector !== 'string' || !raw.selector.trim() || raw.selector.length > 450) errors.push('BAD_ASSERTION');
  return { type: raw.type, selector: raw.selector };
}

export function sensitiveVerb(step) {
  if (!step || typeof step !== 'object') return null;
  const op = String(step.op || '').toLowerCase();
  if (SENSITIVE_VERBS.has(op)) return op;
  const shadow = Array.isArray(step.shadow) ? step.shadow.join(' ') : '';
  const frame = Array.isArray(step.frame) ? step.frame.join(' ') : '';
  const blob = `${step.selector || ''} ${step.label || ''} ${step.id || ''} ${shadow} ${frame}`;
  const match = blob.match(VERB);
  if (match) return (match[1] || match[2]).toLowerCase();
  const inputType = String(step.inputType || step.type || '').toLowerCase();
  if (inputType === 'submit' || step.inFormSubmit === true) return 'submit';
  if (step.pressEnter === true) return 'submit';
  if (op === 'press-key' && /^(enter|space|spacebar| )$/i.test(String(step.key || '').trim())) return 'submit';
  if (op === 'click') {
    const href = (typeof step.href === 'string' && step.href.trim())
      ? step.href.trim()
      : extractSelectorHref(step.selector);
    if (href) {
      const linkReason = sensitiveLinkReason(href, step.origin || '');
      if (linkReason) return linkReason;
    }
  }
  return null;
}

export function isSensitiveStep(step) {
  return sensitiveVerb(step) !== null;
}

function stepPath(step) {
  return [
    step.selector,
    ...(Array.isArray(step.shadow) ? step.shadow : []),
    ...(Array.isArray(step.frame) ? step.frame : [])
  ].filter(Boolean).join(' ');
}

export function isPayStep(step) {
  if (!step || typeof step !== 'object') return false;
  return isPayText([
    step.op, step.selector, step.label, step.name, step.id, step.context, step.ariaLabel, stepPath(step)
  ].filter(Boolean).join(' '));
}

export function isCredentialStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.secret === true) return true;
  return classifyField({
    type: step.inputType || step.type,
    inputType: step.inputType,
    autocomplete: step.autocomplete,
    name: step.name,
    id: step.id,
    selector: stepPath(step),
    label: step.label,
    ariaLabel: step.ariaLabel || step['aria-label'],
    placeholder: step.placeholder
  }) !== 'plain';
}

export function replayText(step, skill) {
  if (step.op !== 'type') return { text: undefined };
  if (step.binding) {
    const binding = skill.bindings?.[step.binding];
    if (!binding || binding.origin !== step.origin) return { error: 'BINDING_ORIGIN_MISMATCH' };
    return { text: binding.value };
  }
  if (typeof step.text !== 'string') return { error: 'INVALID_TEXT' };
  return { text: step.text };
}

export function validateSkillIR(input) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['IR_NOT_OBJECT'] };
  if (input.version != null && input.version !== 1) errors.push('BAD_VERSION');
  const name = typeof input.name === 'string' && input.name.trim() && input.name.length <= 80 ? input.name.trim() : '';
  if (!name) errors.push('BAD_NAME');
  if (input.instructions != null || input.pageText != null) errors.push('PAGE_TEXT_NOT_AUTHORITY');

  const bindings = {};
  const rawBindings = input.bindings == null ? {} : input.bindings;
  if (!rawBindings || typeof rawBindings !== 'object' || Array.isArray(rawBindings)) errors.push('BAD_BINDINGS');
  else {
    for (const [key, val] of Object.entries(rawBindings)) {
      try {
        if (!BINDING_NAME.test(key)) {
          errors.push('BAD_BINDING_NAME');
          continue;
        }
        if (classifyField({ name: key, id: key, label: key }) !== 'plain') {
          errors.push('SECRET_BINDING');
          continue;
        }
        const proto = val && typeof val === 'object' ? Object.getPrototypeOf(val) : null;
        const plain = !!val && typeof val === 'object' && !Array.isArray(val) && (proto === Object.prototype || proto === null);
        if (!plain) {
          errors.push('BAD_BINDING');
          continue;
        }
        const origin = val.origin;
        const value = val.value;
        if (typeof value === 'string' && isLuhnCardNumber(value)) {
          errors.push('SECRET_VALUE_FORBIDDEN');
          continue;
        }
        if (!isHttpOrigin(origin)) {
          errors.push('BAD_BINDING_ORIGIN');
          continue;
        }
        if (value != null && (typeof value !== 'string' || value.length > 4000)) {
          errors.push('BAD_BINDING_VALUE');
          continue;
        }
        bindings[key] = { origin, value: value == null ? '' : value };
      } catch {
        errors.push('BAD_BINDING');
      }
    }
  }

  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 40) errors.push('BAD_STEPS');

  const explicitOrigins = Array.isArray(input.origins);
  const declared = [];
  if (input.origins != null) {
    if (!explicitOrigins || !input.origins.length) errors.push('BAD_ORIGINS');
    else {
      for (const origin of input.origins) {
        if (!isHttpOrigin(origin)) errors.push('BAD_ORIGINS');
        else if (!declared.includes(origin)) declared.push(origin);
      }
    }
  }

  let home = declared[0] || null;
  const steps = [];
  for (const raw of input.steps || []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push('BAD_STEP');
      continue;
    }
    if (raw.instructions != null || raw.pageText != null) errors.push('PAGE_TEXT_NOT_AUTHORITY');
    const op = typeof raw.op === 'string' ? raw.op : '';
    if (!OPS.has(op)) errors.push('BAD_OP');
    if (!isHttpOrigin(raw.origin)) errors.push('BAD_ORIGIN');
    else if (explicitOrigins && declared.length && !declared.includes(raw.origin)) errors.push('ORIGIN_NOT_DECLARED');
    if (!home && isHttpOrigin(raw.origin)) home = raw.origin;

    const needsSelector = ['highlight', 'type', 'click', 'submit', 'send', 'post', 'delete'].includes(op);
    let selector;
    if (raw.selector == null || raw.selector === '') {
      if (needsSelector) errors.push('BAD_SELECTOR');
    } else if (typeof raw.selector !== 'string' || !raw.selector.trim() || raw.selector.length > 450 || /data-hermes-ref/i.test(raw.selector)) errors.push('BAD_SELECTOR');
    else selector = raw.selector;

    let url;
    if (op === 'navigate' || op === 'open-tab') {
      if (!isWebUrl(raw.url)) errors.push('INVALID_URL');
      else url = raw.url;
    }
    if (op === 'press-key' && (typeof raw.key !== 'string' || !raw.key.trim() || raw.key.length > 32)) errors.push('INVALID_KEY');

    const frame = selectorList(raw.frame, errors, 'BAD_FRAME');
    const shadow = selectorList(raw.shadow, errors, 'BAD_SHADOW');
    let retry = { max: 0, settle_ms: 300 };
    if (raw.retry != null) {
      const maxOk = Number.isInteger(raw.retry?.max) && raw.retry.max >= 0 && raw.retry.max <= 2;
      const settleOk = raw.retry.settle_ms == null || (Number.isInteger(raw.retry.settle_ms) && raw.retry.settle_ms >= 0 && raw.retry.settle_ms <= 5000);
      if (typeof raw.retry !== 'object' || !maxOk || !settleOk) errors.push('BAD_RETRY');
      else retry = { max: raw.retry.max, settle_ms: raw.retry.settle_ms == null ? 300 : raw.retry.settle_ms };
    }
    const see = raw.see == null ? 'dom' : raw.see;
    if (!SEE.has(see)) errors.push('BAD_SEE');
    if (raw.captcha != null && typeof raw.captcha !== 'boolean') errors.push('BAD_CAPTCHA');
    const assertion = normalizeAssertion(raw.assertion, errors);

    let binding;
    if (raw.binding != null) {
      if (typeof raw.binding !== 'string' || !Object.prototype.hasOwnProperty.call(bindings, raw.binding)) errors.push('UNKNOWN_BINDING');
      else binding = raw.binding;
    }
    if (op === 'type') {
      const cross = Boolean(home) && isHttpOrigin(raw.origin) && raw.origin !== home;
      if (cross && !binding) errors.push('CROSS_ORIGIN_TYPE_NEEDS_BINDING');
      if (binding && bindings[binding] && bindings[binding].origin !== raw.origin) errors.push('BINDING_ORIGIN_MISMATCH');
      if (binding && typeof raw.text === 'string' && raw.text.length) errors.push('BINDING_TEXT_FORBIDDEN');
      if (!binding && typeof raw.text !== 'string') errors.push('INVALID_TEXT');
      if (typeof raw.text === 'string' && raw.text.length > 4000) errors.push('INVALID_TEXT');
    }
    if (typeof raw.text === 'string' && isLuhnCardNumber(raw.text)) errors.push('SECRET_VALUE_FORBIDDEN');
    if (binding && isCredentialStep(raw)) errors.push('SECRET_BINDING');
    if (isCredentialStep(raw) && typeof raw.text === 'string' && raw.text.length) errors.push('SECRET_VALUE_FORBIDDEN');
    if (isCredentialStep(raw) && !(typeof raw.text === 'string' && raw.text.length) && !binding) errors.push('SECRET_FIELD_BLOCKED');

    const step = {
      op, origin: raw.origin, assertion, frame, shadow, retry,
      see: SEE.has(see) ? see : 'dom',
      captcha: raw.captcha === true
    };
    if (selector) step.selector = selector;
    if (url) step.url = url;
    if (binding) step.binding = binding;
    else if (op === 'type' && typeof raw.text === 'string' && !isLuhnCardNumber(raw.text)) step.text = raw.text;
    if (typeof raw.label === 'string' && raw.label.trim()) step.label = raw.label.trim().slice(0, 80);
    if (typeof raw.key === 'string') step.key = raw.key;
    if (typeof raw.direction === 'string' && raw.direction.length <= 16) step.direction = raw.direction;
    if (Number.isFinite(raw.amount)) step.amount = raw.amount;
    if (op === 'wait') {
      const ms = Number(raw.ms);
      step.ms = Number.isFinite(ms) ? Math.min(10000, Math.max(0, ms)) : 0;
    } else if (Number.isFinite(raw.ms)) step.ms = raw.ms;
    if (raw.pressEnter === true) step.pressEnter = true;
    if (raw.inputType) step.inputType = String(raw.inputType).slice(0, 40);
    if (raw.autocomplete) step.autocomplete = String(raw.autocomplete).slice(0, 80);
    if (raw.name) step.name = String(raw.name).slice(0, 80);
    if (raw.id) step.id = String(raw.id).slice(0, 80);
    if (typeof raw.href === 'string' && raw.href.trim()) step.href = raw.href.trim().slice(0, 2000);
    if (typeof raw.tag === 'string' && raw.tag.trim()) step.tag = raw.tag.trim().toLowerCase().slice(0, 32);
    if (typeof raw.role === 'string' && raw.role.trim()) step.role = raw.role.trim().toLowerCase().slice(0, 32);
    if (isCredentialStep(raw)) step.secret = true;
    if (raw.expect != null) {
      const expect = raw.expect;
      const amount = expect && typeof expect === 'object' && !Array.isArray(expect) ? expect.amount : null;
      const currency = expect && typeof expect === 'object' && !Array.isArray(expect) ? expect.currency : undefined;
      const amountOk = typeof amount === 'string' && /^\d{1,8}(\.\d{1,2})?$/.test(amount);
      const currencyOk = currency == null || (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency));
      if (!amountOk || !currencyOk) errors.push('BAD_EXPECT');
      else step.expect = currency ? { amount, currency } : { amount };
    }
    steps.push(step);
  }

  if (!declared.length) {
    for (const step of steps) {
      if (isHttpOrigin(step.origin) && !declared.includes(step.origin)) declared.push(step.origin);
    }
  }
  if (!declared.length) errors.push('BAD_ORIGINS');
  if (errors.length) return { ok: false, errors };
  return { ok: true, skill: { name, version: 1, origins: declared, bindings, steps } };
}

export function skillIrHash(skill) {
  const body = JSON.stringify({
    name: skill?.name || '',
    version: skill?.version || 1,
    origins: skill?.origins || [],
    bindings: skill?.bindings || {},
    steps: skill?.steps || []
  });
  return createHash('sha256').update(body).digest('hex');
}

export function planCard(skill) {
  const origins = [];
  for (const origin of skill.origins || []) {
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  for (const step of skill.steps || []) {
    if (step.origin && !origins.includes(step.origin)) origins.push(step.origin);
  }
  return {
    name: skill.name,
    hash: skillIrHash(skill),
    origins,
    steps: (skill.steps || []).map((step, index) => ({
      index,
      op: step.op,
      selector: step.selector || null,
      origin: step.origin,
      frame: Array.isArray(step.frame) ? step.frame : [],
      frameOrigin: Array.isArray(step.frame) && step.frame.length ? step.origin : null,
      sensitive: isSensitiveStep(step),
      verb: sensitiveVerb(step),
      pay: isPayStep(step),
      secret: isCredentialStep(step),
      captcha: step.captcha === true,
      see: step.see,
      binding: step.binding || null
    }))
  };
}

export function evaluateAssertion(assertion, evidence) {
  if (!assertion || !evidence || typeof evidence !== 'object') return { ok: false, reason: 'NO_EVIDENCE' };
  if (assertion.type === 'origin') return { ok: evidence.origin === assertion.origin, reason: 'ORIGIN' };
  if (assertion.type === 'url-includes') return { ok: typeof evidence.url === 'string' && evidence.url.includes(assertion.text), reason: 'URL' };
  if (assertion.type === 'text-includes') return { ok: typeof evidence.text === 'string' && evidence.text.includes(assertion.text), reason: 'TEXT' };
  if (assertion.type === 'selector') return { ok: evidence.selectorFound === true, reason: 'SELECTOR' };
  if (assertion.type === 'selector-absent') return { ok: evidence.selectorFound === false, reason: 'SELECTOR_ABSENT' };
  return { ok: false, reason: 'UNKNOWN_ASSERTION' };
}

export function sanitizeEvidence(input) {
  if (!input || typeof input !== 'object') return null;
  let origin = null;
  let url = null;
  try {
    const parsed = new URL(input.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    origin = parsed.origin;
    url = parsed.href.slice(0, 500);
  } catch {
    return null;
  }
  return {
    url,
    origin,
    title: String(input.title || '').slice(0, 200),
    text: String(input.text || '').slice(0, 2000),
    selectorFound: input.selectorFound === true
  };
}

export function renderSkillMarkdown(skill) {
  const lines = [
    `# ${skill.name}`,
    '',
    'Pilot for Hermes skill. Replay calls no model while assertions pass.',
    '',
    `Origins: ${(skill.origins || []).join(', ') || 'none'}`,
    ''
  ];
  const names = Object.keys(skill.bindings || {});
  if (names.length) {
    lines.push('Bindings:');
    for (const key of names) lines.push(`- ${key} @ ${skill.bindings[key].origin}`);
    lines.push('');
  }
  lines.push('Steps:');
  skill.steps.forEach((step, index) => {
    const verb = sensitiveVerb(step);
    const mark = verb ? ` sensitive:${verb}` : '';
    const target = step.selector || step.url || step.op;
    lines.push(`${index + 1}. ${step.op} ${target} @ ${step.origin}${mark}`);
  });
  lines.push('');
  return lines.join('\n');
}
