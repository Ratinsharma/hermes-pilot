/**
 * Deterministic zero-latency (<5ms) intent compiler for direct browser commands.
 * Translates explicit user instructions into validated action batches against the
 * live DOM snapshot without waiting on a cloud LLM round-trip.
 * Returns null for open-ended/ambiguous tasks so HermesClient.plan() handles them.
 */

function splitClauses(task) {
  const clauses = [];
  let cur = '';
  let quote = null;
  const s = task.trim();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if ((ch === '"' || ch === "'") && s[i - 1] !== '\\') {
      quote = quote === ch ? null : (quote || ch);
      cur += ch;
      continue;
    }
    if (!quote) {
      const rest = s.slice(i);
      const sep = rest.match(/^(?:\s*[;,]\s*|\s+(?:and\s+then|then|and)\s+)/i);
      if (sep) {
        if (cur.trim()) clauses.push(cur.trim());
        cur = '';
        i += sep[0].length - 1;
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) clauses.push(cur.trim());
  return clauses;
}

function normalizeUrl(raw) {
  const cleaned = raw.trim().replace(/[.,;!?]+$/, '');
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(cleaned)) {
    return 'https://' + cleaned;
  }
  return null;
}

function scoreControl(ctrl, query, preferredTags) {
  const q = query.toLowerCase().replace(/\b(the|a|an|field|box|bar|button|link|input|tab|in|it)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const label = (ctrl.label || '').toLowerCase();
  const kind = (ctrl.kind || '').toLowerCase();
  const tag = (ctrl.tag || '').toLowerCase();
  const selector = (ctrl.selector || '').toLowerCase();

  let score = 0;
  if (preferredTags.includes(tag) || preferredTags.includes(kind)) score += 30;
  if (!q) return score;

  if (label === q) score += 100;
  else if (label.includes(q)) score += 65;

  const words = q.split(' ').filter(w => w.length > 1);
  for (const w of words) {
    if (label.includes(w)) score += 25;
    if (kind.includes(w) || tag.includes(w) || selector.includes(w)) score += 15;
    if (w === 'search' && (kind === 'search' || kind === 'searchbox' || label.includes('search') || label.includes('find') || label.includes('query'))) {
      score += 45;
    }
    if ((w === 'prompt' || w === 'chat' || w === 'message' || w === 'draft') && (tag === 'textarea' || kind === 'textbox' || ctrl.contentEditable)) {
      score += 35;
    }
  }
  return score;
}

function findControl(controls, query, preferredTags) {
  if (!Array.isArray(controls) || !controls.length) return null;
  let best = null;
  let bestScore = 0;
  for (const ctrl of controls) {
    const sc = scoreControl(ctrl, query, preferredTags);
    if (sc > bestScore) {
      bestScore = sc;
      best = ctrl;
    }
  }
  return bestScore >= 30 ? best : null;
}

function findFirstInput(controls) {
  if (!Array.isArray(controls)) return null;
  return controls.find(c =>
    ['input', 'textarea'].includes(c.tag) ||
    ['search', 'searchbox', 'textbox', 'text'].includes(c.kind)
  ) || null;
}

export function compileFastIntent({ task, snapshot, history = [] }) {
  if (typeof task !== 'string' || !task.trim() || history.length > 0) return null;
  const controls = snapshot?.controls || [];
  const clauses = splitClauses(task);
  if (!clauses.length || clauses.length > 6) return null;

  const actions = [];
  let lastTargetSelector = null;

  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    let m;

    // 1. Open new tab or navigate
    if ((m = clause.match(/^(?:open(?:\s+a)?\s+new\s+tab(?:\s+(?:to|with|for))?|open)\s+(\S+)$/i))) {
      const url = normalizeUrl(m[1]);
      if (url) {
        actions.push({ kind: 'open-tab', url });
        continue;
      }
    }
    if ((m = clause.match(/^(?:go\s+to|navigate\s+to|visit)\s+(\S+)$/i))) {
      const url = normalizeUrl(m[1]);
      if (url) {
        actions.push({ kind: 'navigate', url });
        continue;
      }
    }

    // 2. Close tab
    if (/^close\s+(?:this\s+|current\s+)?tab$/i.test(clause)) {
      actions.push({ kind: 'close-tab' });
      continue;
    }

    // 3. Switch / activate tab
    if ((m = clause.match(/^(?:switch\s+to|activate\s+tab|focus\s+tab)\s+(.+)$/i))) {
      actions.push({ kind: 'activate-tab', titleMatch: m[1].trim() });
      continue;
    }

    // 4. Scroll
    if ((m = clause.match(/^scroll\s+(up|down|top|bottom)(?:\s+(\d+))?$/i))) {
      actions.push({
        kind: 'scroll',
        direction: m[1].toLowerCase(),
        amount: m[2] ? Number(m[2]) : 500
      });
      continue;
    }

    // 5. Press key
    if ((m = clause.match(/^press\s+(enter|return|tab|escape|esc|space|backspace|arrowdown|arrowup)(?:\s+key)?$/i))) {
      const k = m[1].toLowerCase();
      actions.push({ kind: 'press-key', key: k === 'return' ? 'Enter' : k === 'esc' ? 'Escape' : k[0].toUpperCase() + k.slice(1) });
      continue;
    }

    // 6. Highlight element
    if ((m = clause.match(/^highlight\s+(?:the\s+)?(.+)$/i))) {
      const ctrl = findControl(controls, m[1], ['input', 'textarea', 'searchbox', 'button', 'a']);
      if (!ctrl) return null;
      lastTargetSelector = ctrl.selector;
      actions.push({ kind: 'highlight', selector: ctrl.selector });
      continue;
    }

    // 7. Type text into target (or into previously highlighted target)
    if ((m = clause.match(/^(?:type|enter|write|input|fill(?:\s+in)?)\s+["']([^"']+)["'](?:\s+(?:in|into|on)\s+(.+))?$/i))) {
      const text = m[1];
      const targetDesc = (m[2] || '').trim();
      let selector = null;
      if (!targetDesc || /^(?:it|there|that|the\s+field)$/i.test(targetDesc)) {
        selector = lastTargetSelector || findFirstInput(controls)?.selector;
      } else {
        const ctrl = findControl(controls, targetDesc, ['input', 'textarea', 'searchbox', 'textbox']);
        selector = ctrl?.selector || null;
      }
      if (!selector) return null;
      lastTargetSelector = selector;
      actions.push({ kind: 'type', selector, text });
      continue;
    }

    // 8. Search for <query>
    if ((m = clause.match(/^search(?:\s+for)?\s+["']?([^"']+?)["']?$/i))) {
      const ctrl = findControl(controls, 'search', ['input', 'search', 'searchbox', 'textarea']) || findFirstInput(controls);
      if (!ctrl) return null;
      lastTargetSelector = ctrl.selector;
      actions.push({ kind: 'type', selector: ctrl.selector, text: m[1].trim(), pressEnter: true });
      continue;
    }

    // 9. Click element
    if ((m = clause.match(/^(?:click|tap|select|press)(?:\s+on)?\s+(?:the\s+)?(.+)$/i))) {
      const ctrl = findControl(controls, m[1], ['button', 'a', 'tab', 'menuitem']);
      if (!ctrl) return null;
      lastTargetSelector = ctrl.selector;
      actions.push({ kind: 'click', selector: ctrl.selector });
      continue;
    }

    // Unrecognized clause -> fall back to LLM planner
    return null;
  }

  if (!actions.length) return null;
  return {
    kind: 'batch',
    actions,
    fast: true,
    completeAfterBatch: !actions.some(a => a.kind === 'open-tab' || a.kind === 'navigate'),
    message: `Compiled ${actions.length} instant action(s).`
  };
}
