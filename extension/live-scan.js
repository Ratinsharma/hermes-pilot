/**
 * Live-tab scan helpers shared by the extension worker and behaviour tests.
 * The scan is read from the tab, then posted. Callers do not invent a page body.
 * Full-auto for live (non-replay) queue actions is not decided here.
 */

export async function publishLiveScan(api, readScan) {
  let scan = null;
  try { scan = await readScan(); } catch { scan = null; }
  if (!scan || !Array.isArray(scan.iframes)) throw new Error('SCAN_MISSING');
  return api('/skill/page', { scan });
}

export async function replayAfterLiveScan(api, readScan, skill) {
  await publishLiveScan(api, readScan);
  return api('/skill/replay', skill);
}

export async function claimAfterLiveScan(api, readScan, id, readTopOrigin, readTargetFp) {
  await publishLiveScan(api, readScan);
  let topOrigin = '';
  if (typeof readTopOrigin === 'function') {
    try { topOrigin = String(await readTopOrigin() || ''); } catch { topOrigin = ''; }
  }
  const body = { id, topOrigin };
  if (typeof readTargetFp === 'function') {
    try {
      const fp = await readTargetFp();
      if (fp) body.targetFingerprint = fp;
    } catch { /* fail closed inside page */ }
  }
  return api('/claim', body);
}

export function resumeAllowed({ armed, mode, held, rearmed } = {}) {
  if (armed !== true || mode !== 'browser') return false;
  if (held === true && rearmed !== true) return false;
  return true;
}

export function abortBeforeAttempt({ epoch, abortEpoch, backgroundHold, armed } = {}) {
  if (armed === false) return true;
  if (backgroundHold === true) return true;
  if (epoch !== abortEpoch) return true;
  return false;
}

const LIVE_PAUSE = new Set(['CAPTCHA_PAUSE', 'PAY_BLOCKED']);

export function unattendedView(replay, status) {
  const reason = replay?.reason || null;
  const paused = LIVE_PAUSE.has(reason);
  const failed = replay?.running === false && !!reason && !paused;
  const active = replay?.healed !== true && (replay?.running === true || paused);
  const origins = Array.isArray(replay?.plan?.origins) ? replay.plan.origins : [];
  const origin = typeof status?.origin === 'string' ? status.origin : '';
  const preconditionsOk = active
    && status?.armed === true
    && status?.mode === 'browser'
    && origin !== ''
    && origins.includes(origin)
    && replay?.healed !== true
    && !failed;
  return {
    replayRunning: active,
    panelRequired: replay?.panelRequired === true,
    preconditionsOk
  };
}

export function panelCloseDecision(view) {
  if (!view || view.replayRunning !== true) return 'leave';
  if (view.panelRequired === true) return 'stop';
  if (view.preconditionsOk === true) return 'refresh';
  return 'stop';
}

export async function applyPanelClose(api, readTab, view) {
  const decision = panelCloseDecision(view);
  if (decision === 'leave') return 'leave';
  if (decision === 'refresh') {
    const tab = await readTab();
    if (!tab?.id || !tab?.url) return 'stop';
    await api('/heartbeat', { tabId: tab.id, url: tab.url, follow: true });
    return 'refresh';
  }
  await api('/stop', { reason: 'panel-closed' });
  return 'stop';
}
