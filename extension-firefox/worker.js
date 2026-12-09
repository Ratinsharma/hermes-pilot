import './firefox-shim.js';
import { classifyField, clickDisposition, isLuhnCardNumber, isPayText } from './act-gate.js';
import { childFrameSelector, frameOriginOk, markerForSelector, pickChildFrame, probeFromChild, readEvidence, readTargetMeta, shouldRepeatLookup } from './frame-target.js';
import { abortBeforeAttempt, applyPanelClose, claimAfterLiveScan, panelCloseDecision, publishLiveScan, resumeAllowed, unattendedView } from './live-scan.js';
import { blocksOnCheckout, captchaFrame, describeTarget, detectCaptcha, focusDecision, mergePageScans, scanPage } from './page-scan.js';

const API = 'http://127.0.0.1:8787/v1';

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

let workerBusy = false;
let isPaused = false;
let recordingActive = false;
let abortEpoch = 0;
let backgroundHold = false;
let needRearm = false;
let panelPorts = 0;
let resumeChain = Promise.resolve();
let abortDone = Promise.resolve();
let pollTimer = null;

// The operator token is only ever typed into the side panel by the user.
// Read it on every call so that re-pairing takes effect immediately.
async function getToken() {
  try {
    const { operatorToken } = await chrome.storage.session.get('operatorToken');
    return operatorToken || '';
  } catch {
    return '';
  }
}

async function api(path, body = null) {
  const tok = await getToken();
  if (!tok) throw new Error('NO_TOKEN');
  const res = await fetch(`${API}${path}`, {
    method: body === null ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
    body: body === null ? undefined : JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || String(res.status));
  return data;
}

async function waitForTabLoad(tabId, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (t.status === 'complete' && /^https?:\/\//.test(t.url || '')) return t;
    } catch { break; }
    await new Promise(r => setTimeout(r, 150));
  }
  try { return await chrome.tabs.get(tabId); } catch { return null; }
}

async function ensureInjected(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['hud.js', 'monitor.js'] });
  } catch {}
}

// Executed inside the target webpage. Must stay self-contained: Chrome serializes this function.
function runDOMAction(op, payload, autonomyMode, approved) {
  const PAY = /pay_now|checkout_btn|\bpayment\b|\bplace[\s_-]*order\b|\bconfirm[\s_-]*order\b|\bconfirm\b|\b(pay|purchase|buy|checkout|transfer)\b|#(pay|purchase|buy|checkout)\b/i;
  const SEND = /\b(send|submit|post|delete)\b|#(send|submit|post|delete)\b/i;
  const PASSWORD_RE = /user_password|passwd|(?:^|[^a-z0-9])password(?:$|[^a-z0-9])|(?:^|[^a-z0-9])pwd(?:$|[^a-z0-9])|(?:^|[^a-z0-9])pass(?:$|[^a-z0-9])/i;
  const PAYMENT_RE = /card[\s_-]*number|cardnumber|cc-num|cc-number|cc-exp|cc-csc|cc-name|credit-card|(?:^|[^a-z0-9])cvv2(?:$|[^a-z0-9])|(?:^|[^a-z0-9])cvv(?:$|[^a-z0-9])|(?:^|[^a-z0-9])cvc(?:$|[^a-z0-9])|(?:^|[^a-z0-9])iban(?:$|[^a-z0-9])|(?:^|[^a-z0-9])pan(?:$|[^a-z0-9])|(?:^|[^a-z0-9])cc(?:$|[^a-z0-9])/i;
  const cardShaped = (value) => {
    const spans = String(value ?? '').match(/[\d\s.-]+/g) || [];
    for (const span of spans) {
      const digits = span.replace(/[\s.-]/g, '');
      if (digits.length < 13 || digits.length > 19) continue;
      let sum = 0;
      let alt = false;
      let ok = true;
      for (let i = digits.length - 1; i >= 0; i -= 1) {
        let n = digits.charCodeAt(i) - 48;
        if (n < 0 || n > 9) { ok = false; break; }
        if (alt) { n *= 2; if (n > 9) n -= 9; }
        sum += n;
        alt = !alt;
      }
      if (ok && sum % 10 === 0) return true;
    }
    return false;
  };
  const tokensOf = (value) => String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map(part => part.toLowerCase())
    .filter(Boolean);
  const secretNamed = (value) => {
    const parts = tokensOf(value);
    if (parts.some(part => part === 'otp' || part === 'passcode' || part === 'pin' || part === 'cvv' || part === 'cvc' || part === 'securitycode')) return true;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (parts[i] === 'security' && parts[i + 1] === 'code') return true;
    }
    for (let i = 0; i < parts.length - 2; i += 1) {
      if (parts[i] === 'one' && parts[i + 1] === 'time' && parts[i + 2] === 'code') return true;
    }
    return false;
  };
  // executeScript passes replay as the fifth argument. The declared shape stays four parameters.
  const replay = (arguments.length > 4 && arguments[4] === true) || payload?.replay === true;
  approved = approved === true;
  const expectedOrigin = typeof arguments[5] === 'string' ? arguments[5] : '';
  if (expectedOrigin) {
    let liveOrigin = '';
    try { liveOrigin = String(location.origin || ''); } catch { liveOrigin = ''; }
    if (liveOrigin !== expectedOrigin) return { outcome: 'failed', observation: 'Frame unreachable' };
  }
  const KeyEvt = globalThis.KeyboardEvent;

  const describe = (node) => {
    if (!node || node.nodeType !== 1) return '';
    const tag = String(node.tagName || '').toLowerCase();
    const type = String(node.getAttribute?.('type') || node.type || '').toLowerCase();
    let labelled = '';
    try {
      const raw = String(node.getAttribute?.('aria-labelledby') || '');
      const ids = raw.trim().split(/\s+/).filter(Boolean).slice(0, 8);
      const root = node.getRootNode?.() || node.ownerDocument || null;
      const bitsLabel = [];
      for (const id of ids) {
        const found = root?.getElementById?.(id);
        if (found) bitsLabel.push(found.innerText || found.textContent || '');
      }
      labelled = bitsLabel.join(' ');
    } catch { labelled = ''; }
    const bits = [
      node.getAttribute?.('aria-label'), labelled, tag === 'form' ? '' : node.innerText, node.getAttribute?.('title'), node.getAttribute?.('placeholder'), node.getAttribute?.('alt'), node.id,
      node.getAttribute?.('name'), node.getAttribute?.('class'), node.getAttribute?.('action'),
      node.getAttribute?.('role'), type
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
      let buttons = [];
      try { buttons = [...node.querySelectorAll('button, input[type="submit"], [role="button"]')].slice(0, 8); } catch { buttons = []; }
      for (const button of buttons) bits.push(button.innerText, button.getAttribute?.('value'), button.id, button.getAttribute?.('class'));
    }
    return bits.filter(part => part != null && String(part).trim()).join(' ');
  };
  const surface = (el) => {
    const nodes = [];
    const add = (node) => { if (node && node.nodeType === 1 && !nodes.includes(node)) nodes.push(node); };
    add(el);
    try { add(el?.closest?.('button, a, [role="button"]')); } catch { /* ignore */ }
    try { add(el?.closest?.('form')); } catch { /* ignore */ }
    if (el?.form) add(el.form);
    return `${nodes.map(describe).join(' ')} ${payload?.selector || ''}`;
  };
  const isPay = (el) => {
    const blob = surface(el);
    if (PAY.test(blob)) return true;
    return tokensOf(blob).some(part => part === 'pay' || part === 'purchase' || part === 'buy' || part === 'checkout' || part === 'transfer' || part === 'payment');
  };
  const formOf = (el) => el?.closest?.('form') || el?.form || null;
  const isFormSubmit = (el) => {
    if (!el) return false;
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || el.type || '').toLowerCase();
    if (type === 'submit' || type === 'image') return true;
    return tag === 'button' && type !== 'button' && type !== 'reset' && !!formOf(el);
  };
  const SENSITIVE_LINK_TOKENS = new Set([
    'delete', 'remove', 'logout', 'signout', 'unsubscribe', 'cancel', 'reset', 'revoke', 'closeaccount'
  ]);
  const hasSensitiveLinkPath = (pathAndQuery) => {
    let text = String(pathAndQuery || '');
    try { text = decodeURIComponent(text); } catch { /* keep raw */ }
    const parts = tokensOf(text);
    if (parts.some(part => SENSITIVE_LINK_TOKENS.has(part))) return true;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (parts[i] === 'close' && parts[i + 1] === 'account') return true;
      if (parts[i] === 'sign' && parts[i + 1] === 'out') return true;
      if (parts[i] === 'log' && parts[i + 1] === 'out') return true;
    }
    return false;
  };
  const sensitiveLinkReason = (href, pageOrigin) => {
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
        return hasSensitiveLinkPath(raw.split('#')[0]) ? 'sensitive-link' : null;
      }
      return 'cross-origin-link';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'cross-origin-link';
    if (!baseOrigin || parsed.origin !== baseOrigin) return 'cross-origin-link';
    if (hasSensitiveLinkPath(`${parsed.pathname}${parsed.search}`)) return 'sensitive-link';
    return null;
  };
  const normText = (value, max = 160) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const pageBase = () => {
    let href = '';
    try { href = String(document?.location?.href || document?.baseURI || (typeof location !== 'undefined' ? location.href : '') || ''); } catch { href = ''; }
    let origin = '';
    try {
      if (href) {
        const u = new URL(href);
        if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.origin;
      }
    } catch { origin = ''; }
    if (!origin) {
      try { origin = String(document?.location?.origin || (typeof location !== 'undefined' ? location.origin : '') || expectedOrigin || ''); } catch { origin = expectedOrigin || ''; }
    }
    return { href, origin };
  };
  const resolveTargetUrl = (raw, base) => {
    const val = String(raw || '').trim();
    if (!val) return { href: '', origin: '' };
    const baseForUrl = base.href || (base.origin ? `${base.origin}/` : '');
    try {
      const u = baseForUrl ? new URL(val, baseForUrl) : new URL(val);
      const origin = (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : u.protocol;
      return { href: u.href, origin };
    } catch {
      if (!baseForUrl) return { href: val, origin: '' };
      return { href: val, origin: 'invalid:' };
    }
  };
  const readHrefAttr = (node) => {
    if (!node || node.nodeType !== 1) return '';
    try {
      const attr = node.getAttribute?.('href');
      if (typeof attr === 'string' && attr.trim()) return attr.trim();
    } catch { /* ignore */ }
    if (typeof node.href === 'string' && node.href.trim()) return node.href.trim();
    try {
      const r = String(node.getAttribute?.('role') || '').toLowerCase();
      if (r === 'link') {
        const dataHref = node.getAttribute?.('data-href');
        if (typeof dataHref === 'string' && dataHref.trim()) return dataHref.trim();
      }
    } catch { /* ignore */ }
    return '';
  };
  const readFormAction = (node, formEl) => {
    try {
      const fa = node?.getAttribute?.('formaction');
      if (typeof fa === 'string' && fa.trim()) return fa.trim();
    } catch { /* ignore */ }
    try {
      const attr = formEl?.getAttribute?.('action');
      if (typeof attr === 'string' && attr.trim()) return attr.trim();
    } catch { /* ignore */ }
    if (typeof formEl?.action === 'string' && formEl.action.trim()) return formEl.action.trim();
    return '';
  };
  const readLabelledBy = (node) => {
    try {
      const raw = String(node?.getAttribute?.('aria-labelledby') || '');
      const ids = raw.trim().split(/\s+/).filter(Boolean).slice(0, 8);
      if (!ids.length) return '';
      const root = node.getRootNode?.() || node.ownerDocument || null;
      const out = [];
      for (const id of ids) {
        const found = root?.getElementById?.(id);
        if (found) out.push(found.innerText || found.textContent || '');
      }
      return out.join(' ');
    } catch { return ''; }
  };
  const elementMeta = (el) => {
    const tag = String(el?.tagName || '').toLowerCase();
    const role = String(el?.getAttribute?.('role') || '').toLowerCase();
    let linkEl = null;
    if (tag === 'a' || tag === 'area' || role === 'link') linkEl = el;
    else {
      try { linkEl = el?.closest?.('a[href], area[href], [role="link"]') || null; } catch { linkEl = null; }
    }
    const isLink = Boolean(linkEl);
    const form = formOf(el);
    const base = pageBase();
    const rawHref = readHrefAttr(linkEl) || readHrefAttr(el);
    const resolvedLink = resolveTargetUrl(rawHref, base);
    const rawFormAction = readFormAction(el, form);
    const resolvedForm = rawFormAction
      ? resolveTargetUrl(rawFormAction, base)
      : (form ? { href: base.href, origin: base.origin } : { href: '', origin: '' });
    const actionOrigin = rawHref ? resolvedLink.origin : resolvedForm.origin;
    let imgAlt = '';
    try { imgAlt = String(el?.querySelector?.('img')?.getAttribute?.('alt') || ''); } catch { imgAlt = ''; }
    const visibleText = normText(
      tag === 'input'
        ? (el?.getAttribute?.('value') || el?.value || '')
        : (el?.innerText || el?.textContent || '')
    );
    const ariaText = normText(el?.getAttribute?.('aria-label') || '');
    const labelledText = normText(readLabelledBy(el));
    const altText = normText(el?.getAttribute?.('alt') || imgAlt || '');
    const fpText = visibleText || ariaText || labelledText || altText;
    const linkSensitive = (isLink || Boolean(rawHref)) && Boolean(rawHref) && sensitiveLinkReason(resolvedLink.href || rawHref, base.href || base.origin) !== null;
    return {
      isLink,
      href: resolvedLink.href,
      pageOrigin: base.origin,
      linkSensitive,
      visibleText,
      ariaText,
      labelledText,
      altText,
      fingerprint: {
        tag: tag.slice(0, 32),
        text: fpText,
        actionOrigin: String(actionOrigin || '').slice(0, 200)
      }
    };
  };
  const normalizeFp = (fp) => {
    if (!fp || typeof fp !== 'object' || Array.isArray(fp)) return null;
    const tag = String(fp.tag || '').trim().toLowerCase().slice(0, 32);
    if (!tag) return null;
    const text = normText(fp.text, 160);
    const actionOrigin = String(fp.actionOrigin || '').trim().slice(0, 200);
    return { tag, text, actionOrigin };
  };
  const fpMatches = (expected, actual) => {
    const a = normalizeFp(expected);
    const b = normalizeFp(actual);
    if (!a || !b) return false;
    return a.tag === b.tag && a.text === b.text && a.actionOrigin === b.actionOrigin;
  };
  const labelMatches = (meta, expectedLabel) => {
    const want = normText(expectedLabel, 160).toLowerCase();
    if (!want) return true;
    const vis = meta.visibleText.toLowerCase();
    const aria = meta.ariaText.toLowerCase();
    if (vis && vis === want) return true;
    if (aria && aria === want) return true;
    if (!vis && !aria) {
      const lbl = meta.labelledText.toLowerCase();
      const alt = meta.altText.toLowerCase();
      if (lbl && lbl === want) return true;
      if (alt && alt === want) return true;
    }
    return false;
  };
  const commitAllowed = (el, { enter, space, formSubmit, sendVerb, linkSensitive = false }) => {
    if (isPay(el)) return { allow: false, observation: 'Pay click blocked' };
    const stays = /\b(remove|publish)\b/i.test(surface(el));
    if (replay) {
      if (stays) return { allow: false, observation: 'Consequential button blocked outside Full Auto mode' };
      const needs = formSubmit || sendVerb || enter || space || linkSensitive;
      if (!needs) return { allow: true, observation: 'DOM click dispatched' };
      if (approved) return { allow: true, observation: 'DOM click dispatched' };
      if (formSubmit || enter) return { allow: false, observation: 'Form submission blocked outside Full Auto mode' };
      if (linkSensitive) return { allow: false, observation: 'Sensitive link blocked without approval' };
      return { allow: false, observation: 'Consequential button blocked outside Full Auto mode' };
    }
    if (autonomyMode === 'full-auto') return { allow: true, observation: 'DOM click dispatched' };
    const gatedEnter = enter && (autonomyMode === 'supervised' || autonomyMode === 'smart-gate');
    if (stays) return { allow: false, observation: 'Consequential button blocked outside Full Auto mode' };
    if (gatedEnter && !approved) return { allow: false, observation: 'Form submission blocked outside Full Auto mode' };
    if (formSubmit || sendVerb || linkSensitive) {
      if (approved) return { allow: true, observation: 'DOM click dispatched' };
      if (formSubmit) return { allow: false, observation: 'Form submission blocked outside Full Auto mode' };
      if (linkSensitive) return { allow: false, observation: 'Sensitive link blocked without approval' };
      return { allow: false, observation: 'Consequential button blocked outside Full Auto mode' };
    }
    return { allow: true, observation: 'DOM click dispatched' };
  };
  const submitForm = (el) => {
    const form = formOf(el);
    if (!form) return null;
    const gate = commitAllowed(el, { enter: true, space: false, formSubmit: true, sendVerb: false });
    if (!gate.allow) return gate;
    try { form.requestSubmit(); } catch { try { form.submit(); } catch { /* already blocked or unsupported */ } }
    return null;
  };
  const dispatchKey = (el, key) => {
    if (!KeyEvt || !el) return;
    const opts = { key, code: key === 'Enter' ? 'Enter' : key, keyCode: key === 'Enter' ? 13 : key === 'Escape' ? 27 : key === 'Tab' ? 9 : 0, which: key === 'Enter' ? 13 : 0, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyEvt('keydown', opts));
    el.dispatchEvent(new KeyEvt('keypress', opts));
    el.dispatchEvent(new KeyEvt('keyup', opts));
  };

  const pierce = (shadow, selector) => {
    let node = document;
    const hosts = Array.isArray(shadow) ? shadow : [];
    for (const hostSel of hosts) {
      let host;
      try { host = node.querySelector(hostSel); } catch { return { invalid: true }; }
      if (!host) return { missing: true, selector: hostSel };
      if (!host.shadowRoot) return { closedShadow: true };
      node = host.shadowRoot;
    }
    if (!selector) return { el: null };
    let found;
    try { found = node.querySelector(selector); } catch { return { invalid: true }; }
    if (!found) return { missing: true, selector };
    return { el: found };
  };
  const located = pierce(payload?.shadow, payload?.selector || '');
  if (located.closedShadow) return { outcome: 'failed', observation: 'Closed shadow root' };
  if (located.invalid) return { outcome: 'failed', observation: 'Invalid CSS selector' };
  const hosts = Array.isArray(payload?.shadow) ? payload.shadow : [];
  if (hosts.length && !payload?.selector && op !== 'observe' && op !== 'scroll') {
    return { outcome: 'failed', observation: 'Element not found: shadow' };
  }
  const get = () => located.el || null;
  if (op === 'observe') {
    globalThis.__hermesHud?.setStatus('⚡ Hermes · Observing page');
    return { outcome: 'succeeded', observation: 'Current page observed' };
  }
  if (op === 'scroll') {
    const dir = (payload.direction || 'down').toLowerCase();
    const amt = payload.amount || 500;
    globalThis.__hermesHud?.setStatus(`⚡ Hermes · Scrolling ${dir}`);
    if (dir === 'top') window.scrollTo({ top: 0, behavior: 'smooth' });
    else if (dir === 'bottom') window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
    else if (dir === 'up') window.scrollBy({ top: -amt, behavior: 'smooth' });
    else window.scrollBy({ top: amt, behavior: 'smooth' });
    return { outcome: 'succeeded', observation: `Scrolled ${dir}` };
  }
  if (op === 'press-key') {
    const key = payload.key || 'Enter';
    globalThis.__hermesHud?.setStatus(`⚡ Hermes · Pressing ${key}`);
    if (payload.selector && !get()) return { outcome: 'failed', observation: `Element not found: ${payload.selector}` };
    const el = (payload.selector ? get() : null) || document.activeElement || document.body;
    const enter = /^enter$/i.test(key);
    const space = /^(space|spacebar| )$/i.test(key);
    const inForm = !!formOf(el);
    const gate = commitAllowed(el, { enter: enter && (replay || inForm), space: space && replay, formSubmit: enter && inForm, sendVerb: false });
    if (!gate.allow) return { outcome: 'failed', observation: gate.observation };
    if (payload.selector) {
      const meta = elementMeta(el);
      const keyNeedsApproval = payload?.approvalRequired === true
        || (replay && (enter || space))
        || (!replay && !(autonomyMode === 'full-auto') && enter && inForm);
      if (payload?.targetFingerprint != null || keyNeedsApproval) {
        if (!fpMatches(payload?.targetFingerprint, meta.fingerprint)) {
          return { outcome: 'failed', reason: 'TARGET_CHANGED', observation: 'TARGET_CHANGED' };
        }
      }
      if (replay && typeof payload?.expectedLabel === 'string' && payload.expectedLabel.trim()) {
        if (!labelMatches(meta, payload.expectedLabel)) {
          return { outcome: 'failed', reason: 'TARGET_CHANGED', observation: 'TARGET_CHANGED' };
        }
      }
    }
    dispatchKey(el, key);
    if (enter) {
      const submitted = submitForm(el);
      if (submitted && !submitted.allow) return { outcome: 'failed', observation: submitted.observation };
    }
    return { outcome: 'succeeded', observation: `Pressed key ${key}` };
  }

  let el;
  try { el = get(); } catch { return { outcome: 'failed', observation: 'Invalid CSS selector' }; }
  if (!el) return { outcome: 'failed', observation: `Element not found: ${payload.selector}` };

  globalThis.__hermesHud?.moveTo(el, `Pilot for Hermes · ${op.toUpperCase()}`);

  if (op === 'highlight') {
    el.style.outline = '3px solid #ffbd38';
    el.style.outlineOffset = '2px';
    return { outcome: 'succeeded', observation: 'Highlighted element' };
  }

  if (op === 'type') {
    const tag = el.tagName?.toLowerCase();
    const typ = (el.type || '').toLowerCase();
    const labels = el.labels ? [...el.labels].map(label => label.innerText || '').join(' ') : '';
    const fieldParts = [
      typ, el.getAttribute?.('autocomplete'), el.getAttribute?.('name'), el.id,
      el.getAttribute?.('aria-label'), el.getAttribute?.('placeholder'), labels, payload?.selector
    ];
    const fieldBlob = fieldParts.join(' ').toLowerCase();
    if (typ === 'password' || PASSWORD_RE.test(fieldBlob) || PAYMENT_RE.test(fieldBlob) || fieldParts.some(part => secretNamed(part)) || cardShaped(payload?.text)) {
      return { outcome: 'failed', observation: 'Refused password or payment field' };
    }
    if (el.disabled || el.readOnly || ['hidden', 'file', 'checkbox', 'radio', 'submit', 'button'].includes(typ)) {
      return { outcome: 'failed', observation: 'Refused protected or non-text field' };
    }
    const enterGate = payload.pressEnter ? commitAllowed(el, { enter: true, space: false, formSubmit: !!formOf(el), sendVerb: false }) : null;
    if (enterGate && !enterGate.allow && (replay || enterGate.observation === 'Pay click blocked')) {
      return { outcome: 'failed', observation: enterGate.observation };
    }
    el.focus();
    if (tag === 'input' || tag === 'textarea') {
      const setter = Object.getOwnPropertyDescriptor(tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(el, payload.text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (payload.pressEnter && (!enterGate || enterGate.allow)) {
        dispatchKey(el, 'Enter');
        const submitted = submitForm(el);
        if (submitted && !submitted.allow) return { outcome: 'failed', observation: submitted.observation };
      }
      return { outcome: el.value === payload.text ? 'succeeded' : 'uncertain', observation: 'Field value verified' };
    }
    if (el.isContentEditable) {
      el.textContent = payload.text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload.text }));
      if (payload.pressEnter && (!enterGate || enterGate.allow)) dispatchKey(el, 'Enter');
      return { outcome: el.textContent === payload.text ? 'succeeded' : 'uncertain', observation: 'Editor text verified' };
    }
    return { outcome: 'failed', observation: 'Target not editable' };
  }

  if (op === 'click') {
    const meta = elementMeta(el);
    const sendVerb = SEND.test(surface(el));
    const formSubmit = isFormSubmit(el);
    const linkSensitive = meta.linkSensitive;
    const gate = commitAllowed(el, { enter: false, space: false, formSubmit, sendVerb, linkSensitive });
    if (!gate.allow) return { outcome: 'failed', observation: gate.observation };
    const requiredApproval = payload?.approvalRequired === true
      || (replay && (formSubmit || sendVerb || linkSensitive))
      || (!replay && !(autonomyMode === 'full-auto') && (formSubmit || sendVerb || linkSensitive))
      || (!replay && autonomyMode === 'supervised');
    if (payload?.targetFingerprint != null || requiredApproval) {
      if (!fpMatches(payload?.targetFingerprint, meta.fingerprint)) {
        return { outcome: 'failed', reason: 'TARGET_CHANGED', observation: 'TARGET_CHANGED' };
      }
    }
    if (replay && typeof payload?.expectedLabel === 'string' && payload.expectedLabel.trim()) {
      if (!labelMatches(meta, payload.expectedLabel)) {
        return { outcome: 'failed', reason: 'TARGET_CHANGED', observation: 'TARGET_CHANGED' };
      }
    }
    if (typeof el.click !== 'function') return { outcome: 'failed', observation: 'Target cannot be clicked' };
    el.focus?.();
    el.click();
    return { outcome: 'succeeded', observation: 'DOM click dispatched' };
  }

  return { outcome: 'failed', observation: 'Unsupported action' };
}

async function readArmedScan(tabId, payload) {
  let frameIds = [0];
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    if (Array.isArray(frames) && frames.length) {
      const captchaIds = [];
      const restIds = [];
      for (const frame of frames) {
        if (frame.errorOccurred === true) continue;
        if (captchaFrame(frame.url)) captchaIds.push(frame.frameId);
        else restIds.push(frame.frameId);
      }
      frameIds = captchaIds.concat(restIds.slice(0, 8));
      if (!frameIds.length) frameIds = [0];
    }
  } catch { frameIds = [0]; }
  const scans = [];
  for (const frameId of frameIds) {
    try {
      const read = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: scanPage,
        args: []
      });
      if (read?.[0]?.result) scans.push(read[0].result);
    } catch { /* frame not scriptable */ }
  }
  if (!scans.length) return null;
  const scan = mergePageScans(scans);
  const selector = payload?.selector || '';
  if (!selector) return scan;
  let frameId = 0;
  if (Array.isArray(payload.frame) && payload.frame.length) {
    const resolved = await resolveFrameId(tabId, payload.frame);
    if (!resolved.ok) return scan;
    frameId = resolved.frameId;
  }
  try {
    const read = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: describeTarget,
      args: [payload.shadow || [], selector, null]
    });
    const facts = read?.[0]?.result;
    if (facts?.ok) scan.target = facts;
  } catch { /* control list still decides */ }
  return scan;
}

async function prepareReplay() {
  const status = await api('/status');
  if (!status?.armed || status.mode !== 'browser' || !status.tabId) throw new Error('NOT_ARMED');
  return publishLiveScan(api, () => readArmedScan(status.tabId));
}

// Agent mode: Hermes reads the enabled tab through the same snapshotter the panel uses.
async function agentPage(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['snapshot.js'] });
  const read = await chrome.scripting.executeScript({ target: { tabId }, func: () => captureHermesPage() });
  const page = read?.[0]?.result;
  if (!page) return null;
  // Keep the result under the bridge's body limit.
  return {
    url: String(page.url).slice(0, 1500), title: String(page.title).slice(0, 180), text: page.text,
    controls: page.controls.filter(c => c.selector.length <= 200).map(c => ({ ...c, href: String(c.href || '').slice(0, 500) }))
  };
}

// Last look before acting: the step may have been stopped, cancelled or timed out since it was claimed.
async function agentStillWanted(action, expiresAt) {
  try {
    const live = await api('/status');
    return live.current?.id === action.id && live.current.cancelled !== true && !(expiresAt <= Date.now());
  } catch { return false; }
}

// The person approved a named element on this site. Returns why it must not run, or null.
async function agentTargetProblem(tabId, payload) {
  const read = await chrome.scripting.executeScript({
    target: { tabId },
    func: (selector, tag, label) => {
      let found = [];
      try { found = document.querySelectorAll(selector); } catch { return 'TARGET_CHANGED'; }
      const el = found[0];
      if (found.length !== 1 || el.tagName.toLowerCase() !== tag) return 'TARGET_CHANGED';
      const away = (value) => { try { return new URL(value, location.href).origin !== location.origin; } catch { return true; } };
      const secret = 'input[type="password"], [autocomplete^="cc-"], [autocomplete="one-time-code"], [autocomplete$="-password"]';
      const link = el.closest('a[href]');
      const form = el.form || el.closest('form');
      if (el.matches(secret) || form?.querySelector(secret)) return 'SECRET_FORM_BLOCKED';
      const targets = [link?.getAttribute('href'), el.getAttribute('formaction'), form?.getAttribute('action')];
      if (targets.some(value => value && away(value))) return 'OTHER_SITE_BLOCKED';
      const now = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.getAttribute('title') || el.getAttribute('name') || '')
        .trim().replace(/\s+/g, ' ').slice(0, 80).trim();
      return now === label ? null : 'TARGET_CHANGED';
    },
    args: [payload.selector, payload.expect.tag, payload.expect.label]
  });
  const problem = read?.[0]?.result;
  return problem === null ? null : problem || 'TARGET_CHANGED';
}

async function executeAction(action, state) {
  if (workerBusy) return;
  workerBusy = true;
  try {
    const preview = action.payload || {};
    const scanTab = preview.tabId || state.tabId;
    const needsFp = (action.approvalRequired === true || action.status === 'approved') && Boolean(preview.selector);
    const claimed = await claimAfterLiveScan(
      api,
      () => readArmedScan(scanTab, action.payload || {}),
      action.id,
      () => frameOriginOf(scanTab, 0),
      needsFp ? () => readTargetFingerprint(scanTab, preview) : null
    );
    const p = { ...(claimed.action.payload || {}) };
    if (action.approvalRequired === true || claimed.action.approvalRequired === true) {
      p.approvalRequired = true;
    }
    const payLabel = claimed.action.review?.targetLabel || action.review?.targetLabel || '';
    if (isPayText(`${action.kind} ${p.selector || ''} ${payLabel}`)) {
      try { await api('/result', { id: action.id, outcome: 'failed', observation: 'Pay click blocked' }); } catch { /* bridge already stopped */ }
      return;
    }
    let targetTabId = p.tabId || state.tabId;
    let result = { outcome: 'uncertain', observation: 'Unverified action' };

    try {
      const epoch = abortEpoch;
      const expiresAt = claimed.action.expiresAt;
      if (p.agent === true && (action.kind === 'back' || action.kind === 'navigate')
        && (epoch !== abortEpoch || backgroundHold || !(await agentStillWanted(action, expiresAt)))) {
        result = { outcome: 'failed', observation: 'aborted' };
      } else if (action.kind === 'wait') {
        const rawMs = p.ms;
        let waitMs = 500;
        if (rawMs != null) {
          const ms = Number(rawMs);
          waitMs = Number.isFinite(ms) ? Math.min(10000, Math.max(0, ms)) : 0;
        }
        const started = Date.now();
        while (Date.now() - started < waitMs) {
          if (epoch !== abortEpoch || backgroundHold) break;
          const left = waitMs - (Date.now() - started);
          await new Promise(r => setTimeout(r, Math.min(50, Math.max(left, 0))));
        }
        if (epoch !== abortEpoch || backgroundHold) {
          result = { outcome: 'failed', observation: 'aborted' };
        } else {
          result = { outcome: 'succeeded', observation: `Waited ${waitMs}ms` };
          const evidence = await evidenceFromTab(targetTabId, p.assertSelector || '');
          if (evidence) result.evidence = evidence;
        }
      } else if (action.kind === 'open-tab') {
        const created = await chrome.tabs.create({ url: p.url, active: true });
        const loaded = await waitForTabLoad(created.id);
        await chrome.storage.session.set({ armedTabId: created.id });
        await api('/heartbeat', { tabId: created.id, url: loaded?.url || p.url, follow: true });
        await ensureInjected(created.id);
        result = { outcome: 'succeeded', observation: `Opened tab ${created.id}: ${loaded?.url || p.url}` };
        const evidence = await evidenceFromTab(created.id, p.assertSelector || '');
        if (evidence) result.evidence = evidence;
      } else if (action.kind === 'activate-tab') {
        const allTabs = await chrome.tabs.query({ currentWindow: true });
        let target = p.tabId ? allTabs.find(t => t.id === p.tabId) : null;
        if (!target && p.titleMatch) {
          const q = p.titleMatch.toLowerCase();
          target = allTabs.find(t => (t.title || '').toLowerCase().includes(q) || (t.url || '').toLowerCase().includes(q));
        }
        if (!target) {
          result = { outcome: 'failed', observation: 'Matching tab not found' };
        } else {
          await chrome.tabs.update(target.id, { active: true });
          await chrome.windows.update(target.windowId, { focused: true });
          await chrome.storage.session.set({ armedTabId: target.id });
          if (/^https?:\/\//.test(target.url || '')) {
            await api('/heartbeat', { tabId: target.id, url: target.url, follow: true });
            await ensureInjected(target.id);
          }
          result = { outcome: 'succeeded', observation: `Switched to tab: ${target.title || target.url}` };
          const evidence = await evidenceFromTab(target.id, p.assertSelector || '');
          if (evidence) result.evidence = evidence;
        }
      } else if (action.kind === 'close-tab') {
        const evidence = await evidenceFromTab(targetTabId, p.assertSelector || '');
        await chrome.tabs.remove(targetTabId);
        const [nextActive] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (nextActive && /^https?:\/\//.test(nextActive.url || '')) {
          await chrome.storage.session.set({ armedTabId: nextActive.id });
          await api('/heartbeat', { tabId: nextActive.id, url: nextActive.url, follow: true });
        }
        result = { outcome: 'succeeded', observation: `Closed tab ${targetTabId}` };
        if (evidence) result.evidence = evidence;
      } else if (p.agent === true && (action.kind === 'observe' || action.kind === 'back')) {
        if (action.kind === 'back') {
          await chrome.tabs.goBack(targetTabId);
          await new Promise(r => setTimeout(r, 250));
          const loaded = await waitForTabLoad(targetTabId);
          await api('/heartbeat', { tabId: targetTabId, url: loaded?.url || '' });
          await ensureInjected(targetTabId);
        }
        const page = await agentPage(targetTabId);
        result = page ? { outcome: 'succeeded', observation: 'Page read', page } : { outcome: 'failed', observation: 'PAGE_UNREADABLE' };
      } else if (action.kind === 'navigate') {
        await chrome.tabs.update(targetTabId, { url: p.url });
        // The old page still reads as loaded for a moment.
        if (p.agent === true) await new Promise(r => setTimeout(r, 250));
        const loaded = await waitForTabLoad(targetTabId);
        await api('/heartbeat', { tabId: targetTabId, url: loaded?.url || p.url, follow: true });
        await ensureInjected(targetTabId);
        result = { outcome: 'succeeded', observation: `Navigated to ${loaded?.url || p.url}` };
        if (p.agent === true) result.page = await agentPage(targetTabId);
        const evidence = await evidenceFromTab(targetTabId, p.assertSelector || '');
        if (evidence) result.evidence = evidence;
        else {
          try {
            const u = new URL(loaded?.url || p.url);
            result.evidence = { url: u.href, origin: u.origin, title: loaded?.title || '', text: '', selectorFound: false };
          } catch { /* replay assertion fails closed when evidence is missing */ }
        }
      } else {
        await ensureInjected(targetTabId);
        const approved = action.status === 'approved';
        // Agent steps always run under supervised rules, whatever the panel is set to.
        const autonomy = p.agent === true ? 'supervised' : (state.autonomy || 'supervised');
        const replayOn = p.replay === true || action.review?.replay === true || claimed.action.review?.replay === true;
        const writesDom = action.kind === 'click' || action.kind === 'type' || action.kind === 'press-key';
        let frameId = 0;
        let attempt = 0;
        let attempted = false;
        while (true) {
          if (abortBeforeAttempt({ epoch, abortEpoch, backgroundHold, armed: true })) {
            result = { outcome: 'failed', observation: 'aborted' };
            break;
          }
          const resolved = await resolveFrameId(targetTabId, p.frame);
          let frameBlocked = null;
          if (!resolved.ok) frameBlocked = { outcome: 'failed', observation: 'Frame unreachable' };
          else if (writesDom && (epoch !== abortEpoch || backgroundHold)) frameBlocked = { outcome: 'failed', observation: 'aborted' };
          else if (writesDom && resolved.frameId > 0 && !p.frameOrigin) frameBlocked = { outcome: 'failed', observation: 'Frame unreachable' };
          else if (p.frameOrigin || (writesDom && Array.isArray(p.frameAllowlist) && p.frameAllowlist.length)) {
            const liveOrigin = await frameOriginOf(targetTabId, resolved.frameId);
            const topOrigin = resolved.frameId === 0 ? liveOrigin : await frameOriginOf(targetTabId, 0);
            if (!frameOriginOk(p.frameOrigin, liveOrigin, topOrigin, resolved.frameId, p.frameAllowlist)) {
              frameBlocked = { outcome: 'failed', observation: 'Frame unreachable' };
            }
          }
          if (!frameBlocked && writesDom) {
            let armed = false;
            try {
              const live = await api('/status');
              armed = live.armed === true && live.mode === 'browser' && epoch === abortEpoch && !backgroundHold;
            } catch { armed = false; }
            if (!armed) frameBlocked = { outcome: 'failed', observation: 'aborted' };
          }
          if (!frameBlocked && writesDom) {
            const scan = await readArmedScan(targetTabId, p);
            if (detectCaptcha(scan)) frameBlocked = { outcome: 'failed', observation: 'CAPTCHA_PAUSE' };
            else if (blocksOnCheckout(scan, p.selector || '') || isPayText(`${action.kind} ${p.selector || ''}`)) {
              frameBlocked = { outcome: 'failed', observation: 'Pay click blocked' };
            }
          }
          if (frameBlocked) {
            result = frameBlocked;
            break;
          }
          frameId = resolved.frameId;
          attempted = true;
          const blocked = writesDom
            ? await gateDom(targetTabId, action.kind, p, autonomy, approved, frameId)
            : null;
          if (blocked) result = blocked;
          else {
            const problem = p.agent === true && p.expect ? await agentTargetProblem(targetTabId, p) : null;
            if (problem) { result = { outcome: 'failed', reason: problem, observation: problem }; break; }
            if (p.agent === true && writesDom && !(await agentStillWanted(action, expiresAt))) {
              result = { outcome: 'failed', observation: 'aborted' };
              break;
            }
            const r = await chrome.scripting.executeScript({
              target: { tabId: targetTabId, frameIds: [frameId] },
              func: runDOMAction,
              args: [action.kind, p, autonomy, approved, replayOn].concat([p.frameOrigin || ''])
            });
            result = r[0]?.result || result;
          }
          if (!shouldRepeatLookup(result?.observation, attempt, p.retry)) break;
          attempt += 1;
          const settle = Number.isInteger(p.retry?.settle_ms) ? Math.min(Math.max(p.retry.settle_ms, 0), 5000) : 0;
          if (settle > 0) await new Promise(r => setTimeout(r, settle));
          if (abortBeforeAttempt({ epoch, abortEpoch, backgroundHold, armed: true })) {
            result = { outcome: 'failed', observation: 'aborted' };
            break;
          }
        }
        if (attempted) {
          const evidence = await collectEvidence(targetTabId, p.assertSelector || '', frameId, p.shadow);
          if (evidence && result && result.observation !== 'Closed shadow root') result.evidence = evidence;
        }
      }
    } catch (e) {
      result = { outcome: 'failed', observation: String(e?.message || e).slice(0, 160) };
    }

    try { await api('/result', { id: action.id, ...result }); } catch {
      // A rejected report would leave the step "running" forever.
      try { await api('/result', { id: action.id, outcome: 'failed', observation: 'RESULT_NOT_ACCEPTED' }); } catch {}
    }
    // Immediately check for next queued action in the batch
    setTimeout(pollOnce, 15);
  } catch {
  } finally {
    workerBusy = false;
  }
}

async function watchGates() {
  let replay;
  try { replay = await api('/skill/replay'); } catch { return; }
  if (focusDecision(replay).focus) {
    let tabId = replay.tabId;
    if (!tabId) {
      try { tabId = (await chrome.storage.session.get('armedTabId')).armedTabId; } catch { tabId = null; }
    }
    if (tabId) chrome.tabs.update(tabId, { active: true }).catch(() => {});
  }
  if (replay?.notification?.reason) chrome.action.setBadgeText({ text: '!' }).catch(() => {});
  else if (replay && replay.running === false && replay.ok === true) chrome.action.setBadgeText({ text: '' }).catch(() => {});
  if (replay?.running === true && replay?.reason !== 'CAPTCHA_PAUSE') {
    try {
      const status = await api('/status');
      if (!status?.tabId) return;
      const scan = await readArmedScan(status.tabId);
      if (scan && Array.isArray(scan.iframes)) await api('/skill/page', { scan });
    } catch { /* tab not scriptable */ }
  }
}

async function continueAfterCheck() {
  const status = await api('/status');
  if (!status?.tabId) return;
  let scan = null;
  try { scan = await readArmedScan(status.tabId); } catch { scan = null; }
  if (scan) await api('/skill/page', { scan });
  const evidence = await collectEvidence(status.tabId, '');
  await api('/skill/replay/continue', { evidence, scan });
}

async function honourPanelClosed() {
  if (panelPorts !== 0) return;
  let replay = null;
  let status = null;
  try {
    replay = await api('/skill/replay');
    status = await api('/status');
  } catch { return; }
  const view = unattendedView(replay, status);
  const decision = panelCloseDecision(view);
  if (decision === 'stop') {
    abortEpoch += 1;
    backgroundHold = true;
    needRearm = true;
  }
  let outcome = decision;
  try { outcome = await applyPanelClose(api, async () => {
    const tabId = status?.tabId;
    if (!tabId) return null;
    const tab = await chrome.tabs.get(tabId);
    return tab ? { id: tab.id, url: tab.url } : null;
  }, view); } catch { outcome = 'stop'; }
  if (outcome === 'stop') {
    abortEpoch += 1;
    backgroundHold = true;
    needRearm = true;
    try { await api('/stop', { reason: 'panel-closed' }); } catch { /* already stopped */ }
  }
}

async function pollOnce() {
  if (workerBusy || isPaused) return;
  if (panelPorts === 0 && !backgroundHold) await honourPanelClosed();
  if (backgroundHold || workerBusy || isPaused) return;
  try {
    await watchGates();
    const state = await api('/status');
    if (!state.armed || state.mode !== 'browser') return;
    const { action } = await api('/poll');
    if (action && action.status !== 'approval_required') {
      await executeAction(action, state);
    }
  } catch {}
}

async function syncTabs() {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const httpTabs = tabs.filter(t => /^https?:\/\//.test(t.url || '')).map(t => ({
      id: t.id, title: t.title || '', url: t.url || '', active: t.active
    }));
    await api('/tabs/sync', { tabs: httpTabs });
  } catch {}
}

async function stop(reason) {
  try { await api('/stop', { reason }); } catch {}
}

async function frameOriginOf(tabId, frameId) {
  try {
    const read = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: () => location.origin
    });
    return typeof read?.[0]?.result === 'string' ? read[0].result : '';
  } catch {
    return '';
  }
}

async function resolveFrameId(tabId, selectors) {
  const chain = Array.isArray(selectors) ? selectors.filter(entry => typeof entry === 'string' && entry.trim()) : [];
  if (!chain.length) return { ok: true, frameId: 0 };
  let frames;
  try { frames = await chrome.webNavigation.getAllFrames({ tabId }); } catch { return { ok: false }; }
  if (!Array.isArray(frames)) return { ok: false };
  let parentId = 0;
  if (!frames.some(frame => frame.frameId === 0)) return { ok: false };
  for (const selector of chain) {
    let marker;
    try {
      const read = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [parentId] },
        func: markerForSelector,
        args: [selector, null]
      });
      marker = read?.[0]?.result;
    } catch {
      return { ok: false };
    }
    if (!marker?.ok) return { ok: false };
    const children = frames.filter(frame => frame.parentFrameId === parentId && frame.errorOccurred !== true);
    const probes = [];
    for (const child of children) {
      let injected = null;
      try {
        const read = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [child.frameId] },
          func: () => ({ href: location.href, name: window.name || '' })
        });
        const row = read?.[0]?.result;
        if (typeof row?.href === 'string' && row.href) injected = { href: row.href, name: row.name || '' };
      } catch { /* fall through to the navigation URL */ }
      const probe = probeFromChild(child.frameId, injected, child.url || '');
      if (probe) probes.push(probe);
    }
    const picked = pickChildFrame(marker, probes);
    if (!picked.ok) return { ok: false };
    parentId = picked.frameId;
  }
  return { ok: true, frameId: parentId };
}

async function frameSelectorsFor(tabId, frameId) {
  let frames;
  try { frames = await chrome.webNavigation.getAllFrames({ tabId }); } catch { return null; }
  if (!Array.isArray(frames)) return null;
  const byId = new Map(frames.map(frame => [frame.frameId, frame]));
  const selectors = [];
  let current = byId.get(frameId);
  let guard = 0;
  while (current && current.frameId !== 0 && current.parentFrameId !== -1) {
    if (current.errorOccurred) return null;
    const parent = byId.get(current.parentFrameId);
    if (!parent) return null;
    let probe;
    try {
      const read = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [current.frameId] },
        func: () => ({ href: location.href, name: window.name || '' })
      });
      probe = read?.[0]?.result;
    } catch { return null; }
    if (!probe?.href) return null;
    let picked;
    try {
      const found = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [parent.frameId] },
        func: childFrameSelector,
        args: [probe.href, probe.name || '', null]
      });
      picked = found?.[0]?.result;
    } catch { return null; }
    if (!picked?.ok || typeof picked.selector !== 'string' || !picked.selector) return null;
    selectors.unshift(picked.selector);
    current = parent;
    guard += 1;
    if (guard > 6) return null;
  }
  if (!current) return null;
  return selectors;
}

function sameTargetFingerprint(expected, actual) {
  if (!expected || typeof expected !== 'object' || !actual || typeof actual !== 'object') return false;
  const tagA = String(expected.tag || '').trim().toLowerCase().slice(0, 32);
  const tagB = String(actual.tag || '').trim().toLowerCase().slice(0, 32);
  if (!tagA || !tagB || tagA !== tagB) return false;
  const textA = String(expected.text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const textB = String(actual.text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (textA !== textB) return false;
  return String(expected.actionOrigin || '').trim().slice(0, 200) === String(actual.actionOrigin || '').trim().slice(0, 200);
}

function metaLabelMatches(meta, expectedLabel) {
  const want = String(expectedLabel || '').replace(/\s+/g, ' ').trim().slice(0, 160).toLowerCase();
  if (!want) return true;
  const vis = String(meta?.visibleText || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const aria = String(meta?.ariaLabel || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (vis && vis === want) return true;
  if (aria && aria === want) return true;
  if (!vis && !aria) {
    const lbl = String(meta?.labelledText || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const alt = String(meta?.altText || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (lbl && lbl === want) return true;
    if (alt && alt === want) return true;
  }
  return false;
}

async function readTargetFingerprint(tabId, payload) {
  if (!tabId || !payload?.selector) return null;
  const resolved = await resolveFrameId(tabId, payload.frame);
  if (!resolved.ok) return null;
  if (payload.frameOrigin || (Array.isArray(payload.frameAllowlist) && payload.frameAllowlist.length)) {
    const liveOrigin = await frameOriginOf(tabId, resolved.frameId);
    const topOrigin = resolved.frameId === 0 ? liveOrigin : await frameOriginOf(tabId, 0);
    if (!frameOriginOk(payload.frameOrigin, liveOrigin, topOrigin, resolved.frameId, payload.frameAllowlist)) {
      return null;
    }
  }
  try {
    const read = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [resolved.frameId] },
      func: readTargetMeta,
      args: [payload.shadow || [], payload.selector || '', 'click', null]
    });
    const meta = read?.[0]?.result;
    if (!meta || meta.missing || meta.invalid || meta.closedShadow) return null;
    return meta.targetFingerprint || null;
  } catch {
    return null;
  }
}

async function readTargetForAction(action) {
  const payload = action?.payload || {};
  if (!payload.selector) return { ok: false };
  let tabId = payload.tabId;
  if (!tabId) {
    try {
      const status = await api('/status');
      tabId = status?.tabId || null;
    } catch { tabId = null; }
  }
  if (!tabId) return { ok: false };
  const fp = await readTargetFingerprint(tabId, payload);
  return fp ? { ok: true, targetFingerprint: fp } : { ok: false };
}

async function gateDom(tabId, kind, payload, autonomyMode, approved, frameId = 0) {
  let meta;
  try {
    const read = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: readTargetMeta,
      args: [payload.shadow || [], payload.selector || '', kind, null]
    });
    meta = read?.[0]?.result;
  } catch (e) {
    return { outcome: 'failed', observation: String(e?.message || e).slice(0, 160) };
  }
  if (meta?.closedShadow) return { outcome: 'failed', observation: 'Closed shadow root' };
  if (!meta || meta.invalid) return { outcome: 'failed', observation: 'Invalid CSS selector' };
  if (meta.missing) return { outcome: 'failed', observation: `Element not found: ${payload.selector}` };
  const replay = payload.replay === true;
  if (kind === 'type') {
    const field = { ...(meta.field || {}), selector: payload.selector || '' };
    if (classifyField(field) !== 'plain' || isLuhnCardNumber(payload.text)) {
      return { outcome: 'failed', observation: 'Refused password or payment field' };
    }
  }
  const enterSubmits = (payload.pressEnter === true || /^enter$/i.test(payload.key || '')) && (replay || meta.hasForm || meta.inFormSubmit);
  const decision = clickDisposition({
    label: meta.label,
    selector: payload.selector,
    context: meta.context,
    inputType: meta.inputType,
    inFormSubmit: meta.inFormSubmit || (kind === 'click' && meta.inFormSubmit),
    isLink: meta.isLink === true,
    tag: meta.tag || '',
    role: meta.role || '',
    href: meta.href || '',
    pageOrigin: meta.pageOrigin || payload.frameOrigin || '',
    autonomyMode,
    approved,
    replay,
    pressEnter: payload.pressEnter === true && (replay || meta.hasForm || meta.inFormSubmit),
    key: replay ? (payload.key || (payload.pressEnter ? 'Enter' : '')) : (enterSubmits ? (payload.key || 'Enter') : '')
  });
  if (!decision.allow) {
    if (kind === 'type' && !payload.pressEnter) return null;
    if (kind === 'type' && payload.pressEnter && decision.observation !== 'Pay click blocked' && !replay) {
      payload.pressEnter = false;
      return null;
    }
    return { outcome: 'failed', observation: decision.observation };
  }
  if (kind === 'click' || (kind === 'press-key' && payload.selector)) {
    if (payload.targetFingerprint != null && !sameTargetFingerprint(payload.targetFingerprint, meta.targetFingerprint)) {
      return { outcome: 'failed', reason: 'TARGET_CHANGED', observation: 'TARGET_CHANGED' };
    }
    if (replay && typeof payload.expectedLabel === 'string' && payload.expectedLabel.trim() && !metaLabelMatches(meta, payload.expectedLabel)) {
      return { outcome: 'failed', reason: 'TARGET_CHANGED', observation: 'TARGET_CHANGED' };
    }
  }
  return null;
}

async function evidenceFromTab(tabId, selector) {
  const live = await collectEvidence(tabId, selector || '');
  if (live?.url) return live;
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = new URL(tab.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return { url: url.href, origin: url.origin, title: tab.title || '', text: '', selectorFound: false };
  } catch {
    return null;
  }
}

async function collectEvidence(tabId, selector, frameId = 0, shadow = []) {
  try {
    const read = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: readEvidence,
      args: [Array.isArray(shadow) ? shadow : [], selector || '', null]
    });
    const evidence = read?.[0]?.result || null;
    if (evidence?.closedShadow) return null;
    return evidence;
  } catch {
    return null;
  }
}

function reinjectRecorder(tabId) {
  chrome.scripting.executeScript({
    target: { tabId },
    func: () => { globalThis.__hermesRecording = true; }
  }).catch(() => {});
  chrome.scripting.executeScript({ target: { tabId }, files: ['recorder.js'] }).catch(() => {});
  chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => { globalThis.__hermesRecording = true; }
  }).catch(() => {});
  chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['recorder.js'] }).catch(() => {});
}

async function recordEvent(event, tabId, frameId) {
  if (event.secret === true || isLuhnCardNumber(event.text) || classifyField({
    type: event.inputType,
    inputType: event.inputType,
    autocomplete: event.autocomplete,
    name: event.name,
    id: event.id,
    selector: event.selector,
    label: event.label,
    ariaLabel: event.ariaLabel,
    placeholder: event.placeholder
  }) !== 'plain') {
    delete event.text;
    event.secret = true;
  }
  if (tabId == null) return;
  if (!Number.isInteger(frameId) || frameId <= 0) event.frame = [];
  else {
    const chain = await frameSelectorsFor(tabId, frameId);
    if (!chain) return;
    event.frame = chain;
  }
  api('/skill/record/event', event).catch(() => {});
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'hermes-prepare-replay') {
    prepareReplay()
      .then(data => sendResponse({ ok: true, data }))
      .catch(error => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (message?.type === 'hermes-read-target' && message.action) {
    readTargetForAction(message.action)
      .then(data => sendResponse(data))
      .catch(error => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (message?.type === 'hermes-continue') {
    continueAfterCheck().catch(() => {});
    return;
  }
  if (message?.type === 'hermes-abort') {
    abortEpoch += 1;
    backgroundHold = true;
    needRearm = true;
    abortDone = stop('abort');
    return;
  }
  if (message?.type === 'hermes-record' && message.event) {
    if (recordingActive !== true) return;
    const tabId = sender?.tab?.id;
    if (!Number.isInteger(tabId)) return;
    chrome.storage.session.get('armedTabId').then((stored) => {
      if (stored?.armedTabId !== tabId) return;
      recordEvent({ ...message.event }, tabId, sender?.frameId).catch(() => {});
    }).catch(() => {});
    return;
  }
  if (message?.type === 'hermes-recording') {
    recordingActive = message.active === true;
    if (recordingActive) {
      isPaused = false;
      chrome.storage.session.set({ hermesPaused: false }).catch(() => {});
    } else {
      chrome.storage.session.get('armedTabId').then((stored) => {
        const tabId = stored?.armedTabId;
        if (!Number.isInteger(tabId)) return;
        chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          func: () => { globalThis.__hermesRecording = false; }
        }).catch(() => {});
      }).catch(() => {});
    }
    return;
  }
  if (message?.type === 'trusted-human-input') {
    if (recordingActive && message.source !== 'hud-pause') return;
    isPaused = true;
    chrome.storage.session.set({ hermesPaused: true }).catch(() => {});
  } else if (message?.type === 'hermes-resume') {
    const rearmed = message.rearmed === true;
    resumeChain = resumeChain.then(async () => {
      try { await abortDone; } catch { /* stop already attempted */ }
      let state = { armed: false, mode: null };
      try { state = await api('/status'); } catch { state = { armed: false, mode: null }; }
      if (!resumeAllowed({ armed: state.armed === true, mode: state.mode, held: needRearm, rearmed })) {
        backgroundHold = true;
        return;
      }
      if (rearmed) needRearm = false;
      backgroundHold = false;
      isPaused = false;
      chrome.storage.session.set({ hermesPaused: false }).catch(() => {});
      pollOnce();
    });
  } else if (message?.type === 'hermes-wake') {
    isPaused = false;
    pollOnce();
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port?.name !== 'hermes-panel') return;
  panelPorts += 1;
  port.onDisconnect.addListener(() => {
    panelPorts = Math.max(0, panelPorts - 1);
    if (panelPorts === 0) honourPanelClosed();
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.get('armedTabId').then(({ armedTabId }) => {
    if (tabId === armedTabId) stop('tab-closed');
  });
  syncTabs();
});

chrome.tabs.onCreated.addListener(() => syncTabs());
chrome.tabs.onActivated.addListener(() => syncTabs());
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!recordingActive || info.status !== 'complete') return;
  chrome.storage.session.get('armedTabId').then(({ armedTabId }) => {
    if (tabId === armedTabId) reinjectRecorder(tabId);
  }).catch(() => {});
});

chrome.alarms.create('hermes-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  pollOnce();
  syncTabs();
});

// Fast 120ms background worker poll while service worker is awake
pollTimer = setInterval(pollOnce, 120);
syncTabs();
