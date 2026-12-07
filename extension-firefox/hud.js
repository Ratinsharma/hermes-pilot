// In-page High-Speed Ghost Cursor & Floating Status HUD.
if (!globalThis.__hermesHud) {
  let cursor = null;
  let ring = null;
  let pill = null;
  let lastX = Math.round(window.innerWidth * 0.5);
  let lastY = Math.round(window.innerHeight * 0.5);
  let hideTimer = null;

  function ensureUI() {
    if (cursor && document.documentElement.contains(cursor)) return;

    cursor = document.createElement('div');
    cursor.setAttribute('aria-hidden', 'true');
    Object.assign(cursor.style, {
      position: 'fixed',
      left: `${lastX}px`,
      top: `${lastY}px`,
      width: '22px',
      height: '22px',
      pointerEvents: 'none',
      zIndex: '2147483647',
      transition: 'left 90ms cubic-bezier(0.22, 1, 0.36, 1), top 90ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease',
      transform: 'translate(-4px, -4px)',
      opacity: '0'
    });
    cursor.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style="filter:drop-shadow(0 2px 6px rgba(0,0,242,0.65))"><path d="M4 2L20 11L12.5 13.5L10 21L4 2Z" fill="#0000f2" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/></svg>`;

    ring = document.createElement('div');
    ring.setAttribute('aria-hidden', 'true');
    Object.assign(ring.style, {
      position: 'fixed',
      left: '0px',
      top: '0px',
      width: '0px',
      height: '0px',
      border: '2px solid #0000f2',
      borderRadius: '6px',
      boxShadow: '0 0 18px rgba(0, 0, 242, 0.6), inset 0 0 8px rgba(0, 0, 242, 0.2)',
      pointerEvents: 'none',
      zIndex: '2147483646',
      transition: 'all 90ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease',
      opacity: '0'
    });

    pill = document.createElement('div');
    pill.setAttribute('aria-hidden', 'true');
    Object.assign(pill.style, {
      position: 'fixed',
      right: '16px',
      bottom: '16px',
      background: 'rgba(15, 23, 42, 0.92)',
      color: '#f8fafc',
      padding: '8px 14px',
      borderRadius: '999px',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '12px',
      fontWeight: '600',
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      zIndex: '2147483647',
      boxShadow: '0 8px 24px rgba(0,0,0,0.28), 0 0 0 1px rgba(0,0,242,0.45)',
      backdropFilter: 'blur(8px)',
      opacity: '0',
      transition: 'opacity 150ms ease'
    });

    const labelSpan = document.createElement('span');
    labelSpan.className = '__hermes_pill_text';
    labelSpan.textContent = 'Pilot for Hermes';

    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.textContent = 'Pause (Esc)';
    Object.assign(pauseBtn.style, {
      background: '#ef4444',
      color: '#fff',
      border: 'none',
      borderRadius: '999px',
      padding: '3px 9px',
      fontSize: '11px',
      fontWeight: '700',
      cursor: 'pointer'
    });
    pauseBtn.onclick = (e) => {
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: 'trusted-human-input', source: 'hud-pause' });
      pill.style.opacity = '0';
    };

    pill.appendChild(labelSpan);
    pill.appendChild(pauseBtn);

    document.documentElement.appendChild(ring);
    document.documentElement.appendChild(cursor);
    document.documentElement.appendChild(pill);
  }

  function show(statusText) {
    ensureUI();
    clearTimeout(hideTimer);
    cursor.style.opacity = '1';
    pill.style.opacity = '1';
    if (statusText) {
      const span = pill.querySelector('.__hermes_pill_text');
      if (span) span.textContent = statusText;
    }
    hideTimer = setTimeout(() => {
      if (cursor) cursor.style.opacity = '0';
      if (ring) ring.style.opacity = '0';
      if (pill) pill.style.opacity = '0';
    }, 3500);
  }

  globalThis.__hermesHud = {
    moveTo(el, statusText) {
      try {
        ensureUI();
        el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const tx = Math.max(4, Math.min(window.innerWidth - 16, r.left + r.width / 2));
        const ty = Math.max(4, Math.min(window.innerHeight - 16, r.top + r.height / 2));
        lastX = tx;
        lastY = ty;
        cursor.style.left = `${tx}px`;
        cursor.style.top = `${ty}px`;
        Object.assign(ring.style, {
          left: `${Math.max(0, r.left - 3)}px`,
          top: `${Math.max(0, r.top - 3)}px`,
          width: `${Math.max(16, r.width + 6)}px`,
          height: `${Math.max(16, r.height + 6)}px`,
          opacity: '1'
        });
        show(statusText);
      } catch {}
    },
    setStatus(statusText) {
      try { show(statusText); } catch {}
    },
    hide() {
      if (cursor) cursor.style.opacity = '0';
      if (ring) ring.style.opacity = '0';
      if (pill) pill.style.opacity = '0';
    }
  };
}
