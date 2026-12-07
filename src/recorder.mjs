/**
 * Records operator actions in the armed tab into skill IR.
 * Password and payment values are never stored.
 * A binding is stored only when the operator names it. Page text is not a binding or an origin.
 */
import { classifyField, isLuhnCardNumber } from '../extension/act-gate.js';
import { isCredentialStep, isHttpOrigin, validateSkillIR } from './skill-ir.mjs';

const BINDING_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

function cleanList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(entry => typeof entry === 'string' && entry.trim() && entry.length <= 200 && !entry.includes('://') && !/[\r\n]/.test(entry))
    .slice(0, 6);
}

export function cleanSelector(value) {
  if (typeof value !== 'string') return '';
  const selector = value.trim();
  if (!selector || selector.length > 450 || selector.includes('://') || /data-hermes-ref/i.test(selector)) return '';
  return selector;
}

export class SkillRecorder {
  constructor() {
    this.active = false;
    this.home = null;
    this.steps = [];
    this.bindings = {};
    this.notes = [];
  }

  start(origin) {
    if (!isHttpOrigin(origin)) return { ok: false, error: 'BAD_ORIGIN' };
    this.active = true;
    this.home = origin;
    this.steps = [];
    this.bindings = {};
    this.notes = [];
    return { ok: true, origin };
  }

  origins() {
    const list = [];
    if (this.home) list.push(this.home);
    for (const step of this.steps) {
      if (step.origin && !list.includes(step.origin)) list.push(step.origin);
    }
    return list;
  }

  stop() {
    this.active = false;
    if (!this.steps.length) return { ok: false, error: 'EMPTY_RECORDING', notes: this.notes.slice() };
    const validated = validateSkillIR({
      name: 'recorded-skill',
      version: 1,
      origins: this.origins(),
      bindings: this.bindings,
      steps: this.steps
    });
    if (!validated.ok) return { ok: false, error: 'INVALID_IR', errors: validated.errors, notes: this.notes.slice() };
    return { ok: true, skill: validated.skill, notes: this.notes.slice() };
  }

  observe(event) {
    if (!this.active) return { ok: false, error: 'NOT_RECORDING' };
    if (!event || typeof event !== 'object') return { ok: false, error: 'BAD_EVENT' };
    const op = event.op === 'type' ? 'type' : event.op === 'navigate' ? 'navigate' : event.op === 'click' ? 'click' : event.op === 'submit' ? 'submit' : '';
    if (!op) return { ok: false, error: 'BAD_OP' };

    let origin = event.origin;
    let url;
    if (op === 'navigate') {
      let parsed;
      try { parsed = new URL(event.url); } catch { return { ok: false, error: 'INVALID_URL' }; }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
        return { ok: false, error: 'INVALID_URL' };
      }
      origin = parsed.origin;
      url = parsed.href;
    }
    if (!isHttpOrigin(origin)) return { ok: false, error: 'BAD_ORIGIN' };

    const namedSecret = classifyField({
      name: event.bindingName, id: event.name || event.id, selector: event.selector, label: event.label
    }) !== 'plain';
    const secret = isCredentialStep(event) || event.secret === true || namedSecret
      || String(event.inputType || '').toLowerCase() === 'password' || isLuhnCardNumber(event.text);
    if (secret) {
      this.notes.push({ redacted: true, op, origin, selector: cleanSelector(event.selector) || null });
      return { ok: true, redacted: true, stored: false };
    }

    const selector = cleanSelector(event.selector);
    if ((op === 'click' || op === 'type' || op === 'submit') && !selector) return { ok: false, error: 'BAD_SELECTOR' };

    let binding;
    if (op === 'type' && origin !== this.home) {
      if (event.bindingSource !== 'operator' || !BINDING_NAME.test(String(event.bindingName || ''))) {
        this.notes.push({ error: 'CROSS_ORIGIN_TYPE_NEEDS_BINDING', origin });
        return { ok: false, error: 'CROSS_ORIGIN_TYPE_NEEDS_BINDING' };
      }
      binding = event.bindingName;
      this.bindings[binding] = {
        origin,
        value: typeof event.text === 'string' ? event.text.slice(0, 4000) : ''
      };
    }

    const step = {
      op,
      origin,
      assertion: { type: 'origin', origin },
      frame: cleanList(event.frame).filter(entry => !/data-hermes-ref/i.test(entry)),
      shadow: cleanList(event.shadow).filter(entry => !/data-hermes-ref/i.test(entry)),
      retry: { max: 0, settle_ms: 300 },
      see: 'dom',
      captcha: false
    };
    if (selector) step.selector = selector;
    if (url) step.url = url;
    if (typeof event.label === 'string' && event.label.trim()) step.label = event.label.trim().slice(0, 80);
    if (typeof event.href === 'string' && event.href.trim()) step.href = event.href.trim().slice(0, 2000);
    if (typeof event.tag === 'string' && event.tag.trim()) step.tag = event.tag.trim().toLowerCase().slice(0, 32);
    if (typeof event.role === 'string' && event.role.trim()) step.role = event.role.trim().toLowerCase().slice(0, 32);
    if (op === 'submit') step.inputType = 'submit';
    else if (typeof event.inputType === 'string' && event.inputType.trim()) step.inputType = event.inputType.trim().toLowerCase().slice(0, 40);
    if (op === 'type') {
      if (binding) step.binding = binding;
      else step.text = typeof event.text === 'string' ? event.text.slice(0, 4000) : '';
    }
    this.steps.push(step);
    return { ok: true, stored: true, redacted: false };
  }
}
