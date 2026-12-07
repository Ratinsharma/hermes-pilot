/**
 * Frame chain and open-shadow lookup. Replay injects with frameIds.
 * Closed shadow and an unmatched frame fail closed. No debugger. No model.
 */

function locate(root, shadow, selector) {
  let node = root;
  if (!node || typeof node.querySelector !== 'function') {
    return { ok: false, reason: 'FRAME_UNREACHABLE', observation: 'Frame unreachable' };
  }
  const hosts = Array.isArray(shadow) ? shadow : [];
  for (const hostSel of hosts) {
    if (typeof hostSel !== 'string' || !hostSel.trim()) {
      return { ok: false, reason: 'BAD_SELECTOR', observation: 'Invalid CSS selector' };
    }
    let host;
    try { host = node.querySelector(hostSel); } catch {
      return { ok: false, reason: 'BAD_SELECTOR', observation: 'Invalid CSS selector' };
    }
    if (!host) return { ok: false, reason: 'NOT_FOUND', observation: `Element not found: ${hostSel}` };
    if (!host.shadowRoot) return { ok: false, reason: 'CLOSED_SHADOW', observation: 'Closed shadow root' };
    node = host.shadowRoot;
  }
  if (!selector) return { ok: true, el: null, root: node };
  let el;
  try { el = node.querySelector(selector); } catch {
    return { ok: false, reason: 'BAD_SELECTOR', observation: 'Invalid CSS selector' };
  }
  if (!el) return { ok: false, reason: 'NOT_FOUND', observation: `Element not found: ${selector}` };
  return { ok: true, el, root: node };
}

export function locateInRoot(root, shadow, selector) {
  return locate(root, shadow, selector);
}

export function childFrameSelector(childHref, childName, doc) {
  function cssIdent(value) {
    const text = String(value);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(text);
    return text.replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);
  }
  function selectorFrom(el, scope) {
    if (!el || el.nodeType !== 1) return '';
    const tag = String(el.tagName || 'iframe').toLowerCase();
    if (el.id) {
      const idSel = `#${cssIdent(el.id)}`;
      try { if (scope.querySelectorAll(idSel).length === 1) return idSel; } catch { /* unnamed */ }
    }
    const attr = el.getAttribute?.('name') || '';
    if (attr) {
      const sel = `${tag}[name="${cssIdent(attr)}"]`;
      try { if (scope.querySelectorAll(sel).length === 1) return sel; } catch { /* unnamed */ }
    }
    return '';
  }
  const root = doc || document;
  const list = [...root.querySelectorAll('iframe,frame')];
  const href = String(childHref || '');
  const name = String(childName || '');
  let hits = name ? list.filter(el => (el.getAttribute?.('name') || '') === name || (el.id || '') === name) : [];
  if (hits.length !== 1 && href) {
    hits = list.filter(el => (el.src || el.getAttribute?.('src') || '') === href);
  }
  if (hits.length !== 1) return { ok: false, reason: 'FRAME_UNREACHABLE' };
  const selector = selectorFrom(hits[0], root);
  if (!selector) return { ok: false, reason: 'FRAME_UNREACHABLE' };
  return { ok: true, selector };
}

export function markerForSelector(selector, doc) {
  const root = doc || document;
  let el;
  try { el = root.querySelector(selector); } catch {
    return { ok: false, reason: 'FRAME_UNREACHABLE' };
  }
  if (!el || el.nodeType !== 1) return { ok: false, reason: 'FRAME_UNREACHABLE' };
  const tag = String(el.tagName || '').toLowerCase();
  if (tag !== 'iframe' && tag !== 'frame') return { ok: false, reason: 'FRAME_UNREACHABLE' };
  let src = '';
  try { src = el.src || el.getAttribute?.('src') || ''; } catch { src = ''; }
  return { ok: true, name: el.getAttribute?.('name') || '', id: el.id || '', src };
}

export function pickChildFrame(marker, probes) {
  if (!marker || marker.ok === false) return { ok: false, reason: 'FRAME_UNREACHABLE' };
  const usable = (Array.isArray(probes) ? probes : []).filter(probe => probe && Number.isInteger(probe.frameId));
  const name = String(marker.name || '');
  const id = String(marker.id || '');
  const src = String(marker.src || '');
  let hits = name ? usable.filter(probe => probe.name === name) : [];
  if (hits.length !== 1 && id) hits = usable.filter(probe => probe.name === id);
  if (hits.length !== 1 && src) hits = usable.filter(probe => sameFrameUrl(probe.href, src) || sameFrameUrl(probe.url, src));
  if (hits.length !== 1) return { ok: false, reason: 'FRAME_UNREACHABLE' };
  return { ok: true, frameId: hits[0].frameId };
}

function canonicalFrameUrl(value) {
  const text = String(value || '');
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return text;
    const path = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    return `${url.origin}${path}${url.search}`;
  } catch {
    return text;
  }
}

function sameFrameUrl(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  const a = canonicalFrameUrl(left);
  const b = canonicalFrameUrl(right);
  return Boolean(a) && a === b;
}

// Child injection can fail or omit window.name after a cross-origin navigation.
// webNavigation's URL still identifies the frame when that URL is unique.
export function probeFromChild(frameId, injected, navUrl) {
  if (!Number.isInteger(frameId)) return null;
  const href = typeof injected?.href === 'string' ? injected.href : '';
  const name = typeof injected?.name === 'string' ? injected.name : '';
  const url = typeof navUrl === 'string' ? navUrl : '';
  if (!href && !url) return null;
  return { frameId, href: href || url, name, url };
}

// Live frame origin must equal the step origin.
// A matching top origin does not authorize a different child.
// When an allowlist is present, that top origin must be on it too.
export function frameOriginOk(expected, targetOrigin, topOrigin, frameId = 0, allowlist = null) {
  const want = String(expected || '');
  const target = String(targetOrigin || '');
  if (!want || !target || target !== want) return false;
  if (Array.isArray(allowlist)) {
    if (!allowlist.includes(target)) return false;
    const top = String(topOrigin || '');
    if (!top || !allowlist.includes(top)) return false;
  }
  void frameId;
  return true;
}

export function shouldRepeatLookup(observation, attempt, retry) {
  if (!String(observation || '').startsWith('Element not found')) return false;
  const max = Number.isInteger(retry?.max) ? retry.max : 0;
  const capped = Math.min(Math.max(max, 0), 2);
  return attempt < capped;
}

// Self-contained: Chrome serializes this function into the target frame.
export function readTargetMeta(shadow, selector, op, doc) {
  function labelledBy(node) {
    let raw = '';
    try { raw = String(node?.getAttribute?.('aria-labelledby') || ''); } catch { raw = ''; }
    const ids = raw.trim().split(/\s+/).filter(Boolean).slice(0, 8);
    if (!ids.length) return '';
    let root = null;
    try { root = node.getRootNode?.() || node.ownerDocument || null; } catch { root = null; }
    const bits = [];
    for (const id of ids) {
      let el = null;
      try { el = root?.getElementById?.(id) || null; } catch { el = null; }
      if (el) bits.push(el.innerText || el.textContent || '');
    }
    return bits.join(' ');
  }
  function normText(value, max = 160) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  }
  function pageBase(rootDoc) {
    let href = '';
    try { href = String(rootDoc?.location?.href || rootDoc?.baseURI || (typeof location !== 'undefined' ? location.href : '') || ''); } catch { href = ''; }
    let origin = '';
    try {
      if (href) {
        const u = new URL(href);
        if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.origin;
      }
    } catch { origin = ''; }
    if (!origin) {
      try { origin = String(rootDoc?.location?.origin || (typeof location !== 'undefined' ? location.origin : '') || ''); } catch { origin = ''; }
    }
    return { href, origin };
  }
  function resolveTargetUrl(raw, base) {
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
  }
  function readHrefAttr(node) {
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
  }
  function readFormAction(node, formEl) {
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
  }
  function metaFrom(el, rootDoc) {
    const pick = (node, withText) => {
      if (!node || node.nodeType !== 1) return '';
      const tag = String(node.tagName || '').toLowerCase();
      const type = String(node.getAttribute?.('type') || node.type || '').toLowerCase();
      const bits = [
        node.getAttribute?.('aria-label'), node.getAttribute?.('title'), node.getAttribute?.('alt'), node.id, node.getAttribute?.('name'),
        node.getAttribute?.('class'), node.getAttribute?.('action'), node.getAttribute?.('role'), type
      ];
      if (typeof node.querySelectorAll === 'function') {
        let images = [];
        try { images = [...node.querySelectorAll('img')].slice(0, 4); } catch { images = []; }
        for (const image of images) bits.push(image.getAttribute?.('alt'));
      }
      if (withText) bits.push(node.innerText, node.textContent, node.getAttribute?.('value'), labelledBy(node));
      if (tag === 'form') {
        let buttons = [];
        try { buttons = [...node.querySelectorAll('button, input[type="submit"], [role="button"]')].slice(0, 8); } catch { buttons = []; }
        for (const button of buttons) bits.push(button.innerText, button.getAttribute?.('value'), button.id, button.getAttribute?.('class'));
      }
      return bits.filter(Boolean).join(' ');
    };
    const button = el.closest?.('button, a, [role="button"]');
    const form = el.closest?.('form') || el.form || null;
    const type = String(el.getAttribute?.('type') || el.type || '').toLowerCase();
    const tag = String(el.tagName || '').toLowerCase();
    const role = String(el.getAttribute?.('role') || '').toLowerCase();
    let linkEl = null;
    if (tag === 'a' || tag === 'area' || role === 'link') linkEl = el;
    else {
      try { linkEl = el.closest?.('a[href], area[href], [role="link"]') || null; } catch { linkEl = null; }
    }
    const isLink = Boolean(linkEl);
    const base = pageBase(rootDoc);
    const rawHref = readHrefAttr(linkEl) || readHrefAttr(el);
    const resolvedLink = resolveTargetUrl(rawHref, base);
    const rawFormAction = readFormAction(el, form);
    const resolvedForm = rawFormAction
      ? resolveTargetUrl(rawFormAction, base)
      : (form ? { href: base.href, origin: base.origin } : { href: '', origin: '' });
    const actionOrigin = rawHref ? resolvedLink.origin : resolvedForm.origin;
    let imgAlt = '';
    try { imgAlt = String(el.querySelector?.('img')?.getAttribute?.('alt') || ''); } catch { imgAlt = ''; }
    const visibleText = normText(
      tag === 'input'
        ? (el.getAttribute?.('value') || el.value || '')
        : (el.innerText || el.textContent || '')
    );
    const ariaText = normText(el.getAttribute?.('aria-label') || '');
    const labelledText = normText(labelledBy(el));
    const altText = normText(el.getAttribute?.('alt') || imgAlt || '');
    const fpText = visibleText || ariaText || labelledText || altText;
    const targetFingerprint = {
      tag: tag.slice(0, 32),
      text: fpText,
      actionOrigin: String(actionOrigin || '').slice(0, 200)
    };
    const labels = el.labels ? [...el.labels].map(label => label.innerText || '').join(' ') : '';
    return {
      label: pick(el, true).slice(0, 240),
      context: `${pick(button, true)} ${pick(form, false)}`.slice(0, 500),
      inputType: type,
      inFormSubmit: type === 'submit' || type === 'image' || (tag === 'button' && type !== 'button' && type !== 'reset' && !!form),
      hasForm: !!form,
      tag,
      role,
      isLink,
      href: resolvedLink.href,
      pageOrigin: base.origin,
      visibleText,
      ariaLabel: ariaText,
      labelledText,
      altText,
      targetFingerprint,
      field: {
        type,
        inputType: type,
        autocomplete: String(el.getAttribute?.('autocomplete') || ''),
        name: String(el.getAttribute?.('name') || ''),
        id: String(el.id || ''),
        label: labels.slice(0, 120),
        ariaLabel: String(el.getAttribute?.('aria-label') || ''),
        placeholder: String(el.getAttribute?.('placeholder') || '')
      }
    };
  }
  function locateInRoot(root, hosts, sel) {
    let node = root;
    if (!node || typeof node.querySelector !== 'function') return { ok: false, reason: 'FRAME_UNREACHABLE' };
    const list = Array.isArray(hosts) ? hosts : [];
    for (const hostSel of list) {
      let host;
      try { host = node.querySelector(hostSel); } catch { return { ok: false, reason: 'BAD_SELECTOR' }; }
      if (!host) return { ok: false, reason: 'NOT_FOUND' };
      if (!host.shadowRoot) return { ok: false, reason: 'CLOSED_SHADOW' };
      node = host.shadowRoot;
    }
    if (!sel) return { ok: true, el: null };
    let el;
    try { el = node.querySelector(sel); } catch { return { ok: false, reason: 'BAD_SELECTOR' }; }
    if (!el) return { ok: false, reason: 'NOT_FOUND' };
    return { ok: true, el };
  }
  const rootDoc = doc || document;
  const hosts = Array.isArray(shadow) ? shadow : [];
  if ((!selector || selector === '') && op === 'press-key' && hosts.length === 0) {
    const el = rootDoc.activeElement || rootDoc.body;
    if (!el) return { missing: true };
    return metaFrom(el, rootDoc);
  }
  const located = locateInRoot(rootDoc, hosts, selector || '');
  if (!located.ok) {
    if (located.reason === 'CLOSED_SHADOW') return { closedShadow: true };
    if (located.reason === 'BAD_SELECTOR') return { invalid: true };
    return { missing: true };
  }
  if (!located.el) return { missing: true };
  return metaFrom(located.el, rootDoc);
}

// Self-contained: Chrome serializes this function into the target frame.
export function readEvidence(shadow, selector, doc) {
  function locateInRoot(root, hosts, sel) {
    let node = root;
    if (!node || typeof node.querySelector !== 'function') return { ok: false, reason: 'FRAME_UNREACHABLE' };
    const list = Array.isArray(hosts) ? hosts : [];
    for (const hostSel of list) {
      let host;
      try { host = node.querySelector(hostSel); } catch { return { ok: false, reason: 'BAD_SELECTOR' }; }
      if (!host) return { ok: false, reason: 'NOT_FOUND' };
      if (!host.shadowRoot) return { ok: false, reason: 'CLOSED_SHADOW' };
      node = host.shadowRoot;
    }
    if (!sel) return { ok: true, el: null };
    let found;
    try { found = node.querySelector(sel); } catch { return { ok: false, reason: 'BAD_SELECTOR' }; }
    if (!found) return { ok: false, reason: 'NOT_FOUND' };
    return { ok: true, el: found };
  }
  const rootDoc = doc || document;
  const href = rootDoc.location?.href || '';
  const origin = rootDoc.location?.origin || '';
  const title = rootDoc.title || '';
  const text = String(rootDoc.body?.innerText || '').slice(0, 2000);
  const located = locateInRoot(rootDoc, shadow, selector || '');
  return {
    url: href,
    origin,
    title,
    text,
    selectorFound: selector ? located.ok === true && !!located.el : false,
    closedShadow: located.reason === 'CLOSED_SHADOW'
  };
}
