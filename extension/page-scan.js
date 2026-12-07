/**
 * Structural page scan. Known widget origins and roots only.
 * No solver, no screenshot, no captcha API.
 * Pay merchant, amount, and currency come from marked DOM nodes, never from a model field.
 */

import { isPayText } from './act-gate.js';

const ROOT_TOKENS = ['g-recaptcha', 'h-captcha', 'cf-turnstile', 'arkose', 'arkoselabs', 'geetest'];

function hasRoot(id, className) {
  const tokens = `${id || ''} ${className || ''}`.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean);
  return ROOT_TOKENS.some(token => tokens.includes(token));
}

function hostIs(host, name) {
  return host === name || host.endsWith(`.${name}`);
}

export function captchaFrame(src) {
  let url;
  try { url = new URL(String(src || '')); } catch { return false; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  const path = url.pathname || '/';
  if (host === 'google.com' || host === 'www.google.com' || host === 'www.recaptcha.net' || host === 'recaptcha.net') {
    return path.startsWith('/recaptcha');
  }
  if (hostIs(host, 'hcaptcha.com')) return true;
  if (host === 'challenges.cloudflare.com' || hostIs(host, 'challenges.cloudflare.com')) return true;
  if (hostIs(host, 'arkoselabs.com')) return true;
  if (hostIs(host, 'geetest.com')) return true;
  return false;
}

export function detectCaptcha(scan) {
  if (!scan || typeof scan !== 'object') return false;
  for (const frame of scan.iframes || []) {
    if (captchaFrame(frame?.src)) return true;
  }
  for (const root of scan.roots || []) {
    if (hasRoot(root?.id, root?.className || root?.class)) return true;
  }
  return false;
}

function cleanMerchant(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!text || /\d{8,}/.test(text)) return '';
  return text;
}

function cleanAmount(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 32);
  return /^\d{1,8}(\.\d{1,2})?$/.test(text) ? text : '';
}

function cleanCurrency(value) {
  const text = String(value || '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(text) ? text : '';
}

export function normalizeScan(input) {
  const iframes = [];
  const otherFrames = [];
  for (const frame of (Array.isArray(input?.iframes) ? input.iframes : [])) {
    const src = String(frame?.src || '').slice(0, 500);
    if (!src || /^(javascript|data):/i.test(src)) continue;
    if (captchaFrame(src)) iframes.push({ src });
    else if (otherFrames.length < 20) otherFrames.push({ src });
  }
  iframes.push(...otherFrames);
  const roots = [];
  for (const root of (Array.isArray(input?.roots) ? input.roots : [])) {
    const id = String(root?.id || '').slice(0, 80);
    const className = String(root?.className || root?.class || '').slice(0, 200);
    if (!hasRoot(id, className)) continue;
    if (roots.length < 20) roots.push({ id, className });
  }
  const controls = [];
  for (const control of (Array.isArray(input?.controls) ? input.controls : []).slice(0, 40)) {
    controls.push(cleanControl(control));
  }
  return {
    iframes,
    roots,
    controls,
    target: cleanTarget(input?.target),
    pay: {
      merchant: cleanMerchant(input?.pay?.merchant),
      amount: cleanAmount(input?.pay?.amount),
      currency: cleanCurrency(input?.pay?.currency)
    }
  };
}

function clip(value, max = 80) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanControl(control) {
  return {
    tag: String(control?.tag || '').toLowerCase().slice(0, 20),
    type: String(control?.type || '').toLowerCase().slice(0, 20),
    id: clip(control?.id),
    alt: clip(control?.alt),
    imgAlt: clip(control?.imgAlt),
    text: clip(control?.text),
    value: clip(control?.value),
    ariaLabel: clip(control?.ariaLabel),
    title: clip(control?.title),
    near: clip(control?.near, 240)
  };
}

function cleanTarget(target) {
  if (!target || typeof target !== 'object') return null;
  const row = cleanControl(target);
  const any = row.text || row.value || row.ariaLabel || row.title || row.alt || row.imgAlt || row.id || row.near;
  return any ? row : null;
}

function controlBlob(control) {
  if (!control) return '';
  return [control.text, control.value, control.ariaLabel, control.title, control.alt, control.imgAlt, control.id, control.near]
    .filter(Boolean).join(' ');
}

function idFromSelector(value) {
  const hashes = String(value || '').match(/#([A-Za-z_][\w:-]*)/g);
  if (hashes && hashes.length) return hashes[hashes.length - 1].slice(1);
  const attr = String(value || '').match(/\[\s*id\s*=\s*["']?([^\]"'\s]+)["']?\s*\]/i);
  return attr ? attr[1] : '';
}

export function pageHasPayData(scan) {
  const pay = normalizeScan(scan).pay;
  return Boolean(pay.merchant || pay.amount || pay.currency);
}

// Marked merchant, amount, or currency: block every actuation.
// Otherwise only the resolved target (own facts plus closest button, link, or form).
// A pay control elsewhere on the page does not block a different target.
export function blocksOnCheckout(scan, target) {
  if (pageHasPayData(scan)) return true;
  const normalized = normalizeScan(scan);
  const selector = typeof target === 'object' && target ? String(target.selector || '') : String(target || '');
  const id = idFromSelector(selector);
  const hinted = normalized.target;
  if (hinted) {
    const targetPay = isPayText(controlBlob(hinted));
    const same = !id || !hinted.id || hinted.id === id;
    if (targetPay) return true;
    if (same) return false;
  }
  if (!id) return false;
  const control = normalized.controls.find(entry => entry.id === id);
  return control ? isPayText(controlBlob(control)) : false;
}

export function scanShowsCheckout(scan) {
  const normalized = normalizeScan(scan);
  if (pageHasPayData(normalized)) return true;
  for (const control of normalized.controls) {
    if (isPayText(controlBlob(control))) return true;
  }
  return false;
}

function parseAttrs(raw) {
  const attrs = {};
  const re = /([:@\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(String(raw || '')))) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function textAfter(html, index) {
  const rest = html.slice(index);
  const end = rest.indexOf('<');
  const chunk = end === -1 ? rest : rest.slice(0, end);
  return chunk
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function parsePageHtml(html) {
  const src = String(html || '').slice(0, 100_000);
  const iframes = [];
  const roots = [];
  const controls = [];
  const pay = { merchant: '', amount: '', currency: '' };
  const re = /<([a-zA-Z][\w:-]*)\b([^>]*)>/g;
  let match;
  while ((match = re.exec(src))) {
    const tag = match[1].toLowerCase();
    const attrs = parseAttrs(match[2]);
    if (tag === 'iframe' || tag === 'frame') {
      if (attrs.src) iframes.push({ src: attrs.src });
      continue;
    }
    if (tag === 'input') {
      const type = String(attrs.type || '').toLowerCase();
      if ((type === 'button' || type === 'submit' || type === 'image') && controls.length < 40) {
        controls.push({
          tag, type, id: attrs.id || '', alt: attrs.alt || '', imgAlt: '', text: '',
          value: attrs.value || '', ariaLabel: attrs['aria-label'] || '', title: attrs.title || '', near: ''
        });
      }
      continue;
    }
    if (tag === 'textarea' || tag === 'select' || tag === 'script' || tag === 'style') continue;
    const id = attrs.id || '';
    const className = attrs.class || '';
    if (hasRoot(id, className)) roots.push({ id, className });
    const text = textAfter(src, re.lastIndex);
    if (attrs['data-merchant'] != null && !pay.merchant) pay.merchant = text || attrs['data-merchant'];
    if (attrs['data-amount'] != null && !pay.amount) pay.amount = text || attrs['data-amount'];
    if (attrs['data-currency'] != null && !pay.currency) pay.currency = text || attrs['data-currency'];
    const type = String(attrs.type || '').toLowerCase();
    const role = String(attrs.role || '').toLowerCase();
    const control = tag === 'button' || tag === 'a' || tag === 'img' || role === 'button';
    if (tag === 'img' && controls.length) {
      const prev = controls[controls.length - 1];
      if (!prev.imgAlt && attrs.alt && (prev.tag === 'button' || prev.tag === 'a')) prev.imgAlt = attrs.alt;
    }
    if (control && controls.length < 40) {
      controls.push({
        tag, type, id, alt: attrs.alt || '', imgAlt: '',
        text: tag === 'img' || tag === 'input' ? '' : text,
        value: attrs.value || '', ariaLabel: attrs['aria-label'] || '', title: attrs.title || '', near: ''
      });
    }
  }
  return normalizeScan({ iframes, roots, pay, controls });
}

export const CAPTCHA_TIMELINE = 'Solve the check, then continue.';

export function captchaPauseView(tabId) {
  return {
    reason: 'CAPTCHA_PAUSE',
    focusTab: true,
    tabId: tabId || null,
    timeline: CAPTCHA_TIMELINE,
    dispatch: false,
    screenshot: null,
    solver: false,
    paused: true
  };
}

export function focusDecision(state) {
  if (!state || state.focusTab !== true) return { focus: false };
  if (state.reason !== 'CAPTCHA_PAUSE' && state.reason !== 'PAY_BLOCKED') return { focus: false };
  return { focus: true, tabId: state.tabId || null };
}

export function paySheetFromScan(scan, expect) {
  const normalized = normalizeScan(scan);
  const merchant = normalized.pay.merchant;
  const amount = normalized.pay.amount;
  const currency = normalized.pay.currency;
  const expectedAmount = cleanAmount(expect?.amount);
  const expectedCurrency = cleanCurrency(expect?.currency);
  const have = Boolean(merchant && amount && currency);
  const amountMatch = Boolean(expectedAmount) && amount === expectedAmount;
  const currencyMatch = !expectedCurrency || currency === expectedCurrency;
  return {
    merchant: merchant || null,
    amount: amount || null,
    currency: currency || null,
    confirmEnabled: Boolean(have && amountMatch && currencyMatch),
    clicked: false,
    focusOnly: true
  };
}

// Injected into the page. Must not close over module bindings.
export function scanPage(doc) {
  const root = doc || (typeof document !== 'undefined' ? document : null);
  const empty = { iframes: [], roots: [], controls: [], pay: { merchant: '', amount: '', currency: '' } };
  if (!root || typeof root.querySelectorAll !== 'function') return empty;
  const captchaFrames = [];
  const otherFrames = [];
  const roots = [];
  const seenFrames = new Set();
  function frameIsCaptcha(src) {
    let url;
    try { url = new URL(String(src || '')); } catch { return false; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    const host = url.hostname.toLowerCase();
    const path = url.pathname || '/';
    const ends = (name) => host === name || host.endsWith(`.${name}`);
    if (host === 'google.com' || host === 'www.google.com' || host === 'www.recaptcha.net' || host === 'recaptcha.net') {
      return path.startsWith('/recaptcha');
    }
    if (ends('hcaptcha.com')) return true;
    if (host === 'challenges.cloudflare.com' || ends('challenges.cloudflare.com')) return true;
    if (ends('arkoselabs.com')) return true;
    if (ends('geetest.com')) return true;
    return false;
  }
  function addFrame(frame) {
    if (!frame || seenFrames.has(frame)) return;
    seenFrames.add(frame);
    const src = String(frame?.getAttribute?.('src') || frame?.src || '');
    if (!src) return;
    const row = { src: src.slice(0, 500) };
    if (frameIsCaptcha(src)) captchaFrames.push(row);
    else otherFrames.push(row);
  }
  function addRoots(scope) {
    const sels = [
      '.g-recaptcha', '.h-captcha', '.cf-turnstile', '#g-recaptcha', '#h-captcha', '#cf-turnstile',
      '.arkose', '#arkose', '.geetest_holder', '.geetest_captcha', '#geetest'
    ];
    for (const sel of sels) {
      let found;
      try { found = scope.querySelector?.(sel) || null; } catch { found = null; }
      if (!found) continue;
      roots.push({ id: String(found.id || ''), className: String(found.className || '') });
    }
  }
  const seenScopes = new Set();
  function walkCaptcha(scope) {
    if (!scope || seenScopes.has(scope)) return;
    seenScopes.add(scope);
    let frames = [];
    try { frames = scope.querySelectorAll ? [...scope.querySelectorAll('iframe,frame')] : []; } catch { frames = []; }
    for (const frame of frames) addFrame(frame);
    addRoots(scope);
    let nodes = [];
    try { nodes = scope.querySelectorAll ? [...scope.querySelectorAll('*')] : []; } catch { nodes = []; }
    for (const node of nodes) {
      if (node?.shadowRoot) walkCaptcha(node.shadowRoot);
    }
    const kids = scope.children;
    if (kids && typeof kids.length === 'number') {
      for (let i = 0; i < kids.length; i += 1) {
        if (kids[i]?.shadowRoot) walkCaptcha(kids[i].shadowRoot);
      }
    }
  }
  walkCaptcha(root);
  const iframes = captchaFrames.concat(otherFrames.slice(0, 20));
  function textOf(selector) {
    let el;
    try { el = root.querySelector(selector); } catch { return ''; }
    if (!el) return '';
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return '';
    return String(el.textContent || '').trim().slice(0, 80);
  }
  const controls = [];
  const seen = new Set();
  const rootsSeen = new Set();
  function ownFacts(el) {
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || '').toLowerCase();
    let imgAlt = '';
    try { imgAlt = String(el.querySelector?.('img')?.getAttribute?.('alt') || ''); } catch { imgAlt = ''; }
    const text = tag === 'input' || tag === 'img' ? '' : String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    let labelled = '';
    try {
      const raw = String(el.getAttribute?.('aria-labelledby') || '');
      const ids = raw.trim().split(/\s+/).filter(Boolean).slice(0, 8);
      const doc = el.ownerDocument || null;
      const bits = [];
      for (const id of ids) {
        const node = doc?.getElementById?.(id);
        if (node) bits.push(node.innerText || node.textContent || '');
      }
      labelled = bits.join(' ');
    } catch { labelled = ''; }
    return {
      tag, type,
      id: String(el.id || ''),
      alt: String(el.getAttribute?.('alt') || ''),
      imgAlt,
      text: [text, labelled].filter(Boolean).join(' '),
      value: (tag === 'button' || type === 'button' || type === 'submit' || type === 'image') ? String(el.getAttribute?.('value') || '') : '',
      ariaLabel: [el.getAttribute?.('aria-label') || '', labelled].filter(Boolean).join(' '),
      title: String(el.getAttribute?.('title') || '')
    };
  }
  function nearOf(el) {
    let button = null;
    let form = null;
    try { button = el.closest?.('button, a, [role="button"]') || null; } catch { button = null; }
    try { form = el.closest?.('form') || el.form || null; } catch { form = null; }
    const bits = [];
    if (button && button !== el) {
      const row = ownFacts(button);
      bits.push(row.text, row.value, row.ariaLabel, row.title, row.alt, row.imgAlt, row.id);
    }
    if (form && form !== el) {
      bits.push(form.getAttribute?.('aria-label'), form.getAttribute?.('title'), form.id, form.getAttribute?.('name'), form.getAttribute?.('action'));
    }
    return bits.filter(part => part != null && String(part).trim()).join(' ');
  }
  function addEl(el) {
    if (!el || seen.has(el) || controls.length >= 40) return;
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || '').toLowerCase();
    const role = String(el.getAttribute?.('role') || '').toLowerCase();
    const buttonish = tag === 'button' || tag === 'a' || tag === 'img' || role === 'button'
      || (tag === 'input' && (type === 'button' || type === 'submit' || type === 'image'));
    if (!buttonish && !el.id) return;
    seen.add(el);
    const row = ownFacts(el);
    controls.push({ ...row, near: nearOf(el) });
  }
  function walk(scope) {
    if (!scope || rootsSeen.has(scope) || controls.length >= 40) return;
    rootsSeen.add(scope);
    let nodes = [];
    try { nodes = [...scope.querySelectorAll('button, a, input, img, [role="button"], [id]')]; } catch { nodes = []; }
    for (const el of nodes) addEl(el);
    let hosts = [];
    try { hosts = [...scope.querySelectorAll('*')]; } catch { hosts = []; }
    for (const host of hosts) {
      if (host?.shadowRoot) walk(host.shadowRoot);
    }
  }
  walk(root);
  return {
    iframes,
    roots,
    controls,
    target: null,
    pay: {
      merchant: textOf('[data-merchant]'),
      amount: textOf('[data-amount]'),
      currency: textOf('[data-currency]')
    }
  };
}

export function mergePageScans(scans) {
  const merged = { iframes: [], roots: [], controls: [], target: null, pay: { merchant: '', amount: '', currency: '' } };
  for (const scan of Array.isArray(scans) ? scans : []) {
    if (!scan || typeof scan !== 'object') continue;
    for (const frame of scan.iframes || []) merged.iframes.push(frame);
    for (const entry of scan.roots || []) merged.roots.push(entry);
    for (const control of scan.controls || []) {
      if (merged.controls.length < 40) merged.controls.push(control);
    }
    if (!merged.target && scan.target) merged.target = scan.target;
    if (!merged.pay.merchant && scan.pay?.merchant) merged.pay.merchant = scan.pay.merchant;
    if (!merged.pay.amount && scan.pay?.amount) merged.pay.amount = scan.pay.amount;
    if (!merged.pay.currency && scan.pay?.currency) merged.pay.currency = scan.pay.currency;
  }
  return normalizeScan(merged);
}

// Injected into a frame. Resolves selector through open shadow roots.
export function describeTarget(shadow, selector, doc) {
  const empty = { ok: false, tag: '', type: '', id: '', alt: '', imgAlt: '', text: '', value: '', ariaLabel: '', title: '', near: '' };
  function labelledText(el) {
    let raw = '';
    try { raw = String(el?.getAttribute?.('aria-labelledby') || ''); } catch { raw = ''; }
    const ids = raw.trim().split(/\s+/).filter(Boolean).slice(0, 8);
    if (!ids.length) return '';
    let doc = null;
    try { doc = el.ownerDocument || (el.getRootNode?.() || null); } catch { doc = null; }
    const bits = [];
    for (const id of ids) {
      let node = null;
      try { node = doc?.getElementById?.(id) || null; } catch { node = null; }
      if (node) bits.push(node.innerText || node.textContent || '');
    }
    return bits.join(' ');
  }
  function ownFacts(el) {
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || '').toLowerCase();
    let imgAlt = '';
    try { imgAlt = String(el.querySelector?.('img')?.getAttribute?.('alt') || ''); } catch { imgAlt = ''; }
    const text = tag === 'input' || tag === 'img' ? '' : String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const labelled = labelledText(el);
    return {
      tag, type,
      id: String(el.id || ''),
      alt: String(el.getAttribute?.('alt') || ''),
      imgAlt,
      text: [text, labelled].filter(Boolean).join(' '),
      value: (tag === 'button' || type === 'button' || type === 'submit' || type === 'image') ? String(el.getAttribute?.('value') || '') : '',
      ariaLabel: [el.getAttribute?.('aria-label') || '', labelled].filter(Boolean).join(' '),
      title: String(el.getAttribute?.('title') || '')
    };
  }
  let node = doc || (typeof document !== 'undefined' ? document : null);
  if (!node || typeof node.querySelector !== 'function') return empty;
  const hosts = Array.isArray(shadow) ? shadow : [];
  for (const hostSel of hosts) {
    let host;
    try { host = node.querySelector(hostSel); } catch { return empty; }
    if (!host) return empty;
    if (!host.shadowRoot) return empty;
    node = host.shadowRoot;
  }
  if (!selector) return empty;
  let el;
  try { el = node.querySelector(selector); } catch { return empty; }
  if (!el) return empty;
  const row = ownFacts(el);
  let button = null;
  let form = null;
  try { button = el.closest?.('button, a, [role="button"]') || null; } catch { button = null; }
  try { form = el.closest?.('form') || el.form || null; } catch { form = null; }
  const bits = [];
  if (button && button !== el) {
    const near = ownFacts(button);
    bits.push(near.text, near.value, near.ariaLabel, near.title, near.alt, near.imgAlt, near.id);
  }
  if (form && form !== el) {
    bits.push(form.getAttribute?.('aria-label'), form.getAttribute?.('title'), form.id, form.getAttribute?.('name'), form.getAttribute?.('action'));
  }
  return { ok: true, ...row, near: bits.filter(part => part != null && String(part).trim()).join(' ') };
}
