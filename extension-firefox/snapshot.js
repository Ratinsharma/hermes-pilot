// Smart Semantic Snapshotter v2: pierces open Shadow DOM, ranks main viewport
// inputs/controls ahead of navbars, and tags elements with stable data-hermes-ref
// attributes so selectors never break regardless of DOM nesting depth.
function captureHermesPage() {
  const visible = (e) => {
    if (!e || e.nodeType !== 1) return false;
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };

  function collectElements(root, out = []) {
    const query = 'input,textarea,select,button,a[href],[role="button"],[role="searchbox"],[role="textbox"],[role="combobox"],[role="tab"],[role="menuitem"],[contenteditable="true"]';
    for (const el of root.querySelectorAll(query)) {
      out.push(el);
    }
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) {
        collectElements(host.shadowRoot, out);
      }
    }
    return out;
  }

  function selectorFor(el, refId) {
    if (el.id) {
      const s = '#' + CSS.escape(el.id);
      try { if (document.querySelectorAll(s).length === 1) return s; } catch {}
    }
    for (const attr of ['data-testid', 'aria-label', 'name', 'placeholder']) {
      const value = el.getAttribute(attr);
      if (value && value.length < 80) {
        const s = el.tagName.toLowerCase() + `[${attr}="${CSS.escape(value)}"]`;
        try { if (document.querySelectorAll(s).length === 1) return s; } catch {}
      }
    }
    el.setAttribute('data-hermes-ref', refId);
    return `[data-hermes-ref="${refId}"]`;
  }

  const all = collectElements(document);
  // Old tags would let one selector match two elements.
  for (const el of all) el.removeAttribute?.('data-hermes-ref');
  const scored = [];
  let refCounter = 1;
  const vh = window.innerHeight || 800;

  for (const el of all) {
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (['password', 'hidden', 'file'].includes(type) || !visible(el)) continue;

    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    const label = (
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      el.innerText ||
      el.getAttribute('title') ||
      el.getAttribute('name') ||
      ''
    ).trim().replace(/\s+/g, ' ').slice(0, 80);

    // Priority ranking: inputs/textareas/searchboxes & elements inside the visible viewport first
    let priority = 0;
    if (tag === 'input' || tag === 'textarea' || el.isContentEditable || role === 'searchbox' || role === 'textbox' || role === 'combobox') {
      priority += 100;
    } else if (tag === 'button' || role === 'button') {
      priority += 60;
    } else if (role === 'tab') {
      priority += 50;
    } else {
      priority += 20;
    }
    if (r.top >= 0 && r.top <= vh) priority += 40;
    if (label.toLowerCase().includes('search') || type === 'search') priority += 50;
    if (el.closest('nav, header')) priority -= 15;

    const refId = `h${refCounter++}`;
    const selector = selectorFor(el, refId);
    if (!selector) continue;

    scored.push({
      priority,
      ctrl: {
        selector,
        tag,
        kind: type || role || (el.isContentEditable ? 'textbox' : ''),
        // Where a link goes, so the approval card can show it. Query and fragment dropped.
        href: (() => { const a = el.closest('a[href]'); if (!a) return ''; try { const u = new URL(a.href); return u.origin + u.pathname; } catch { return ''; } })(),
        label
      }
    });
  }

  scored.sort((a, b) => b.priority - a.priority);
  const controls = scored.slice(0, 100).map(x => x.ctrl);

  return {
    url: location.href,
    title: document.title,
    text: (document.body?.innerText || '').slice(0, 4500),
    controls
  };
}
