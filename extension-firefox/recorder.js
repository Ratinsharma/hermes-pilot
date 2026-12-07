// Injected while the operator is recording. Trusted events only.
// Password and payment values are not sent. Page text is not an origin or a binding.
// origin is this frame's origin. A cross-origin child must not be recorded as the top origin.
// Selectors saved from here must survive navigation: no data-hermes-ref.
if (!globalThis.__hermesSkillRecorder) {
  globalThis.__hermesSkillRecorder = true;

  const PASSWORD_RE = /user_password|passwd|(?:^|[^a-z0-9])password(?:$|[^a-z0-9])|(?:^|[^a-z0-9])pwd(?:$|[^a-z0-9])|(?:^|[^a-z0-9])pass(?:$|[^a-z0-9])/i;
  const PAYMENT_RE = /card[\s_-]*number|cardnumber|cc-num|cc-number|cc-exp|cc-csc|cc-name|credit-card|(?:^|[^a-z0-9])cvv2(?:$|[^a-z0-9])|(?:^|[^a-z0-9])cvv(?:$|[^a-z0-9])|(?:^|[^a-z0-9])cvc(?:$|[^a-z0-9])|(?:^|[^a-z0-9])iban(?:$|[^a-z0-9])|(?:^|[^a-z0-9])pan(?:$|[^a-z0-9])|(?:^|[^a-z0-9])cc(?:$|[^a-z0-9])/i;
  const SECRET_TOKEN = new Set(['otp', 'passcode', 'pin', 'cvv', 'cvc', 'securitycode']);
  const tokensOf = (value) => String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map(part => part.toLowerCase())
    .filter(Boolean);
  const secretNamed = (value) => {
    const parts = tokensOf(value);
    if (parts.some(part => SECRET_TOKEN.has(part))) return true;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (parts[i] === 'security' && parts[i + 1] === 'code') return true;
    }
    for (let i = 0; i < parts.length - 2; i += 1) {
      if (parts[i] === 'one' && parts[i + 1] === 'time' && parts[i + 2] === 'code') return true;
    }
    return false;
  };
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

  const fieldBlob = (el) => {
    const labels = el.labels ? [...el.labels].map(label => label.innerText || label.textContent || '').join(' ') : '';
    return [
      el.getAttribute?.('type'), el.type, el.getAttribute?.('autocomplete'),
      el.getAttribute?.('name'), el.id, el.getAttribute?.('aria-label'),
      el.getAttribute?.('placeholder'), el.getAttribute?.('title'), labels
    ].join(' ').toLowerCase();
  };

  const isSecret = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const type = String(el.getAttribute?.('type') || el.type || '').toLowerCase();
    const blob = fieldBlob(el);
    if (type === 'password' || PASSWORD_RE.test(blob)) return true;
    if (PAYMENT_RE.test(blob)) return true;
    const named = [
      el.getAttribute?.('autocomplete'), el.getAttribute?.('name'), el.id,
      el.getAttribute?.('aria-label'), el.getAttribute?.('placeholder')
    ];
    if (named.some(part => secretNamed(part))) return true;
    return cardShaped(el.value);
  };

  const selectorFor = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && !/data-hermes-ref/i.test(el.id)) {
      const idSel = `#${CSS.escape(el.id)}`;
      try { if (document.querySelectorAll(idSel).length === 1) return idSel; } catch { /* keep looking */ }
    }
    for (const attr of ['data-testid', 'name', 'aria-label', 'placeholder', 'title']) {
      const value = el.getAttribute(attr);
      if (value && value.length < 80) {
        const sel = `${el.tagName.toLowerCase()}[${attr}="${CSS.escape(value)}"]`;
        try { if (document.querySelectorAll(sel).length === 1) return sel; } catch { /* keep looking */ }
      }
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement && parts.length < 6) {
      let part = node.tagName.toLowerCase();
      if (node.id && !/data-hermes-ref/i.test(node.id)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter(child => child.tagName === node.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ').slice(0, 450);
  };

  const shadowChain = (el) => {
    const chain = [];
    let node = el;
    while (node && chain.length < 6) {
      const root = node.getRootNode?.();
      if (!root || root === document || !root.host) break;
      chain.unshift(selectorFor(root.host));
      node = root.host;
    }
    return chain.filter(Boolean);
  };

  const send = (event) => {
    try { chrome.runtime.sendMessage({ type: 'hermes-record', event }); } catch { /* panel may be closed */ }
  };

  const fieldMeta = (el) => {
    const labels = el.labels ? [...el.labels].map(label => label.innerText || label.textContent || '').join(' ') : '';
    return {
      inputType: String(el.getAttribute?.('type') || el.type || '').toLowerCase(),
      autocomplete: String(el.getAttribute?.('autocomplete') || ''),
      name: String(el.getAttribute?.('name') || ''),
      id: String(el.id || ''),
      ariaLabel: String(el.getAttribute?.('aria-label') || ''),
      placeholder: String(el.getAttribute?.('placeholder') || ''),
      label: String(el.getAttribute?.('aria-label') || labels || '').trim().replace(/\s+/g, ' ').slice(0, 80)
    };
  };

  const isSubmitControl = (el) => {
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || el.type || '').toLowerCase();
    if (type === 'submit' || type === 'image') return true;
    const form = el.closest?.('form');
    return tag === 'button' && type !== 'button' && type !== 'reset' && !!form;
  };

  addEventListener('click', (event) => {
    if (globalThis.__hermesRecording !== true) return;
    if (!event.isTrusted) return;
    const el = event.target?.closest?.('a,button,input,textarea,select,[role="button"],[role="link"]') || event.target;
    if (!el || el.nodeType !== 1) return;
    const meta = fieldMeta(el);
    const submit = isSubmitControl(el);
    if (isSecret(el)) {
      send({
        op: submit ? 'submit' : 'click',
        selector: selectorFor(el),
        origin: location.origin,
        ...meta,
        secret: true,
        frame: [],
        shadow: shadowChain(el)
      });
      return;
    }
    const tag = String(el.tagName || '').toLowerCase();
    const role = String(el.getAttribute?.('role') || '').toLowerCase();
    const linkEl = (tag === 'a' || tag === 'area' || role === 'link')
      ? el
      : (el.closest?.('a[href], area[href], [role="link"]') || null);
    const rawHref = (linkEl?.getAttribute?.('href') || (typeof linkEl?.href === 'string' ? linkEl.href : '') || (role === 'link' ? (el.getAttribute?.('data-href') || '') : '')).trim();
    let resolvedHref = '';
    if (rawHref) {
      try { resolvedHref = new URL(rawHref, location.href).href.slice(0, 2000); } catch { resolvedHref = rawHref.slice(0, 2000); }
    }
    let imgAlt = '';
    try { imgAlt = el.querySelector?.('img')?.getAttribute?.('alt') || ''; } catch { imgAlt = ''; }
    const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('alt') || imgAlt || el.getAttribute('value') || meta.label || el.id || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    const eventPayload = {
      op: submit ? 'submit' : 'click',
      selector: selectorFor(el),
      origin: location.origin,
      label,
      tag,
      role,
      ...meta,
      inputType: submit ? 'submit' : meta.inputType,
      frame: [],
      shadow: shadowChain(el)
    };
    if (resolvedHref) eventPayload.href = resolvedHref;
    send(eventPayload);
  }, true);

  addEventListener('change', (event) => {
    if (globalThis.__hermesRecording !== true) return;
    if (!event.isTrusted) return;
    const el = event.target;
    if (!el || el.nodeType !== 1) return;
    const meta = fieldMeta(el);
    const secret = isSecret(el);
    const payload = {
      op: 'type',
      selector: selectorFor(el),
      origin: location.origin,
      ...meta,
      secret,
      frame: [],
      shadow: shadowChain(el)
    };
    if (!secret) payload.text = String(el.value ?? '').slice(0, 4000);
    send(payload);
  }, true);
}
