/**
 * Click and type gates. Code decides. An IR flag and page copy cannot lower this.
 * Pay stays blocked in every autonomy mode.
 * Password and payment fields are never filled.
 * During replay, submit, send, post, delete, form submit, Enter, and Space need approval in every mode.
 * Outside replay, full-auto may run those clicks. Supervised and smart-gate must not submit on Enter unapproved.
 */

const PAY = /pay_now|checkout_btn|\bpayment\b|\bplace[\s_-]*order\b|\bconfirm[\s_-]*order\b|\bconfirm\b|\b(pay|purchase|buy|checkout|transfer)\b|#(pay|purchase|buy|checkout)\b/i;
const SEND_VERB = /\b(send|submit|post|delete)\b|#(send|submit|post|delete)\b/i;
const STAYS_BLOCKED = /\b(remove|publish)\b/i;
const PASSWORD_RE = /user_password|passwd|(?:^|[^a-z0-9])password(?:$|[^a-z0-9])|(?:^|[^a-z0-9])pwd(?:$|[^a-z0-9])|(?:^|[^a-z0-9])pass(?:$|[^a-z0-9])/i;
const PAYMENT_RE = /card[\s_-]*number|cardnumber|cc-num|cc-number|cc-exp|cc-csc|cc-name|credit-card|(?:^|[^a-z0-9])cvv2(?:$|[^a-z0-9])|(?:^|[^a-z0-9])cvv(?:$|[^a-z0-9])|(?:^|[^a-z0-9])cvc(?:$|[^a-z0-9])|(?:^|[^a-z0-9])iban(?:$|[^a-z0-9])|(?:^|[^a-z0-9])pan(?:$|[^a-z0-9])|(?:^|[^a-z0-9])cc(?:$|[^a-z0-9])/i;
const PAY_TOKEN = new Set(['pay', 'purchase', 'buy', 'checkout', 'transfer', 'payment']);
const SECRET_TOKEN = new Set(['otp', 'passcode', 'pin', 'cvv', 'cvc', 'securitycode']);
const SENSITIVE_LINK_TOKENS = new Set([
  'delete', 'remove', 'logout', 'signout', 'unsubscribe', 'cancel', 'reset', 'revoke', 'closeaccount'
]);

export function identifierTokens(value) {
  return String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map(part => part.toLowerCase())
    .filter(Boolean);
}

export function hasSecretToken(value) {
  const parts = identifierTokens(value);
  if (parts.some(part => SECRET_TOKEN.has(part))) return true;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === 'security' && parts[i + 1] === 'code') return true;
  }
  for (let i = 0; i < parts.length - 2; i += 1) {
    if (parts[i] === 'one' && parts[i + 1] === 'time' && parts[i + 2] === 'code') return true;
  }
  return false;
}

export function isPayText(value) {
  const raw = String(value || '');
  if (PAY.test(raw)) return true;
  const parts = identifierTokens(raw);
  if (parts.some(part => PAY_TOKEN.has(part))) return true;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if ((parts[i] === 'place' || parts[i] === 'confirm') && parts[i + 1] === 'order') return true;
    if (parts[i] === 'pay' && parts[i + 1] === 'now') return true;
  }
  return false;
}

export function fieldBlob(field = {}) {
  return [
    field.type, field.inputType, field.autocomplete, field.name, field.id,
    field.selector, field.label, field.ariaLabel, field.placeholder, field.title
  ].map(part => String(part || '').toLowerCase()).join(' ');
}

export function classifyField(field = {}) {
  const type = String(field.type || field.inputType || '').toLowerCase();
  const blob = fieldBlob(field);
  if (type === 'password' || PASSWORD_RE.test(blob)) return 'password';
  if (PAYMENT_RE.test(blob)) return 'payment';
  const parts = [
    field.type, field.inputType, field.autocomplete, field.name, field.id,
    field.selector, field.label, field.ariaLabel, field.placeholder, field.title
  ];
  if (parts.some(part => hasSecretToken(part))) return 'payment';
  return 'plain';
}

function luhnDigits(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const n0 = digits.charCodeAt(i) - 48;
    if (n0 < 0 || n0 > 9) return false;
    let n = n0;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function isLuhnCardNumber(value) {
  const text = String(value ?? '');
  const spans = text.match(/[\d\s.-]+/g) || [];
  for (const span of spans) {
    const digits = span.replace(/[\s.-]/g, '');
    if (digits.length < 13 || digits.length > 19) continue;
    if (luhnDigits(digits)) return true;
  }
  return false;
}

function isEnterKey(key) {
  return /^enter$/i.test(String(key || '').trim());
}

function isSpaceKey(key) {
  return /^(space|spacebar| )$/i.test(String(key || '').trim());
}

export function hasSensitiveLinkPath(pathAndQuery) {
  let text = String(pathAndQuery || '');
  try { text = decodeURIComponent(text); } catch { /* keep raw */ }
  const parts = identifierTokens(text);
  if (parts.some(part => SENSITIVE_LINK_TOKENS.has(part))) return true;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === 'close' && parts[i + 1] === 'account') return true;
    if (parts[i] === 'sign' && parts[i + 1] === 'out') return true;
    if (parts[i] === 'log' && parts[i + 1] === 'out') return true;
  }
  return false;
}

export function extractSelectorHref(selector) {
  const raw = String(selector || '');
  const match = raw.match(/\[\s*href\s*(?:[*^$|~]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*(?:[is]\s*)?\]/i);
  if (!match) return '';
  return String(match[1] ?? match[2] ?? match[3] ?? '').trim();
}

export function sensitiveLinkReason(href, pageOrigin = '') {
  const raw = String(href || '').trim();
  if (!raw) return null;
  let baseOrigin = '';
  let baseUrl = '';
  if (typeof pageOrigin === 'string' && pageOrigin.trim()) {
    try {
      const b = new URL(pageOrigin.trim());
      if (b.protocol === 'http:' || b.protocol === 'https:') {
        baseOrigin = b.origin;
        baseUrl = b.href;
      }
    } catch { baseOrigin = ''; baseUrl = ''; }
  }
  let parsed = null;
  try {
    parsed = baseUrl ? new URL(raw, baseUrl) : new URL(raw);
  } catch {
    if (!baseUrl && (raw.startsWith('/') || raw.startsWith('?') || raw.startsWith('#'))) {
      const noHash = raw.split('#')[0];
      return hasSensitiveLinkPath(noHash) ? 'sensitive-link' : null;
    }
    return 'cross-origin-link';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'cross-origin-link';
  if (!baseOrigin || parsed.origin !== baseOrigin) return 'cross-origin-link';
  if (hasSensitiveLinkPath(`${parsed.pathname}${parsed.search}`)) return 'sensitive-link';
  return null;
}

export function clickDisposition({
  label = '',
  selector = '',
  context = '',
  inputType = '',
  inFormSubmit = false,
  isLink = false,
  tag = '',
  role = '',
  href = '',
  pageOrigin = '',
  autonomyMode = 'supervised',
  approved = false,
  replay = false,
  pressEnter = false,
  key = ''
} = {}) {
  const blob = `${label} ${selector} ${context}`;
  if (isPayText(blob)) return { allow: false, observation: 'Pay click blocked' };

  const formSubmit = inFormSubmit === true || String(inputType).toLowerCase() === 'submit';
  const sendVerb = SEND_VERB.test(blob);
  const staysBlocked = STAYS_BLOCKED.test(blob);
  const tagLower = String(tag || '').toLowerCase();
  const roleLower = String(role || '').toLowerCase();
  const effectiveHref = String(href || '').trim() || extractSelectorHref(selector);
  const linkLike = isLink === true || tagLower === 'a' || tagLower === 'area' || roleLower === 'link' || Boolean(effectiveHref);
  const linkSensitive = linkLike && Boolean(effectiveHref) && sensitiveLinkReason(effectiveHref, pageOrigin) !== null;
  const enter = pressEnter === true || isEnterKey(key);
  const space = isSpaceKey(key);
  const approvedOk = approved === true;

  if (replay === true) {
    if (staysBlocked) return { allow: false, observation: 'Consequential button blocked outside Full Auto mode' };
    const needs = formSubmit || sendVerb || enter || space || linkSensitive;
    if (!needs) return { allow: true, observation: 'DOM click dispatched' };
    if (approvedOk) return { allow: true, observation: 'DOM click dispatched' };
    if (formSubmit || enter) return { allow: false, observation: 'Form submission blocked outside Full Auto mode' };
    if (linkSensitive) return { allow: false, observation: 'Sensitive link blocked without approval' };
    return { allow: false, observation: 'Consequential button blocked outside Full Auto mode' };
  }

  if (autonomyMode === 'full-auto') return { allow: true, observation: 'DOM click dispatched' };

  const gatedEnter = enter && (autonomyMode === 'supervised' || autonomyMode === 'smart-gate');
  if (staysBlocked) return { allow: false, observation: 'Consequential button blocked outside Full Auto mode' };
  if (gatedEnter && !approvedOk) return { allow: false, observation: 'Form submission blocked outside Full Auto mode' };
  if (formSubmit || sendVerb || linkSensitive) {
    if (approvedOk) return { allow: true, observation: 'DOM click dispatched' };
    if (formSubmit) return { allow: false, observation: 'Form submission blocked outside Full Auto mode' };
    if (linkSensitive) return { allow: false, observation: 'Sensitive link blocked without approval' };
    return { allow: false, observation: 'Consequential button blocked outside Full Auto mode' };
  }
  return { allow: true, observation: 'DOM click dispatched' };
}

export function controlSurfaceBlob(el) {
  if (!el || el.nodeType !== 1) return '';
  const nodes = [];
  const add = (node) => {
    if (node && node.nodeType === 1 && !nodes.includes(node)) nodes.push(node);
  };
  add(el);
  try { add(el.closest?.('button, a, [role="button"]')); } catch { /* not an element */ }
  try { add(el.closest?.('form')); } catch { /* not an element */ }
  if (el.form) add(el.form);
  return nodes.map(node => describeControl(node)).join(' ');
}

function labelledByText(node) {
  let raw = '';
  try { raw = String(node?.getAttribute?.('aria-labelledby') || ''); } catch { raw = ''; }
  const ids = raw.trim().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!ids.length) return '';
  let root = null;
  try { root = node.getRootNode?.() || null; } catch { root = null; }
  const doc = node.ownerDocument || null;
  const bits = [];
  for (const id of ids) {
    let el = null;
    try {
      if (root && typeof root.getElementById === 'function') el = root.getElementById(id);
      else if (doc && typeof doc.getElementById === 'function') el = doc.getElementById(id);
    } catch { el = null; }
    if (!el && doc && typeof doc.getElementById === 'function') {
      try { el = doc.getElementById(id); } catch { el = null; }
    }
    if (el) bits.push(el.innerText || el.textContent || '');
  }
  return bits.join(' ');
}

function describeControl(node) {
  const tag = String(node.tagName || '').toLowerCase();
  const type = String(node.getAttribute?.('type') || node.type || '').toLowerCase();
  const bits = [
    node.getAttribute?.('aria-label'),
    labelledByText(node),
    tag === 'form' ? '' : node.innerText,
    node.getAttribute?.('title'),
    node.getAttribute?.('placeholder'),
    node.getAttribute?.('alt'),
    node.id,
    node.getAttribute?.('name'),
    node.getAttribute?.('class'),
    node.getAttribute?.('action'),
    node.getAttribute?.('role'),
    type
  ];
  if (typeof node.querySelectorAll === 'function') {
    let images = [];
    try { images = [...node.querySelectorAll('img')].slice(0, 4); } catch { images = []; }
    for (const image of images) bits.push(image.getAttribute?.('alt'));
  }
  if (tag === 'button' || tag === 'a' || type === 'submit' || type === 'button' || node.getAttribute?.('role') === 'button') {
    bits.push(node.getAttribute?.('value'));
  }
  if (tag === 'form' && typeof node.querySelectorAll === 'function') {
    let buttons;
    try { buttons = [...node.querySelectorAll('button, input[type="submit"], [role="button"]')].slice(0, 8); }
    catch { buttons = []; }
    for (const button of buttons) bits.push(button.innerText, button.getAttribute?.('value'), button.id, button.getAttribute?.('class'));
  }
  return bits.filter(part => part != null && String(part).trim()).join(' ');
}
