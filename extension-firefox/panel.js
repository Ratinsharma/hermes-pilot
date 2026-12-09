const API = 'http://127.0.0.1:8787/v1';
const $ = id => document.getElementById(id);
let token = '', armedTabId = null, chosenTabId = null, activeMode = 'inactive', pendingId = null, pendingFingerprint = null, pendingFingerprintFor = null, tickBusy = false, currentRun = null;
let isPaused = false;
let lastLoggedActionId = null;
let recordingOn = false;
let currentSkill = null;
let currentMarkdown = '';
let lastRecordUrl = '';
let lastTimeline = '';
let session = globalThis.PilotRecovery.initialSession();
let reconnectTimer = null;
let linkDropNoted = false;

const log = (s) => {
  const old = $('log').textContent;
  $('log').textContent = `${new Date().toLocaleTimeString()}  ${s}\n${old}`.slice(0, 3500);
};

async function tab() {
  if (chosenTabId) {
    try { return await chrome.tabs.get(chosenTabId); } catch { chosenTabId = null; }
  }
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0];
}

async function refreshTabs() {
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const select = $('target-tab');
  const previous = chosenTabId;
  select.replaceChildren();

  const autoOpt = document.createElement('option');
  autoOpt.value = '';
  autoOpt.textContent = 'Active tab (Auto)';
  select.appendChild(autoOpt);

  for (const t of tabs.filter(t => /^https?:\/\//.test(t.url || ''))) {
    const opt = document.createElement('option');
    opt.value = String(t.id);
    opt.textContent = (t.title || new URL(t.url).hostname).slice(0, 50);
    select.appendChild(opt);
  }

  if (previous && tabs.some(t => t.id === previous)) {
    select.value = String(previous);
  } else {
    const active = tabs.find(t => t.active && /^https?:\/\//.test(t.url || ''));
    if (active) {
      chosenTabId = active.id;
      $('tab').textContent = `Target: ${(active.title || active.url).slice(0, 45)}`;
    }
  }
}

async function api(path, body = null) {
  if (!token) throw Error('Not paired with local bridge');
  const response = await fetch(`${API}${path}`, {
    method: body === null ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === null ? undefined : JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || String(response.status));
  return data;
}

function applySession(event) {
  session = globalThis.PilotRecovery.reduceSession(session, event);
  paintRecovery();
}

function paintRecovery() {
  if (!recordingOn) $('skill-pill').textContent = session.phase === 'replaying' ? 'Replaying' : 'Draft';
  $('beat-pair').classList.toggle('done', session.paired && session.link === 'up');
  $('beat-tab').classList.toggle('done', session.attached && session.link === 'up');
  $('beat-sample').classList.toggle('done', session.phase === 'replaying');
  const live = session.paired && session.link === 'up';
  $('manual-pair-box').hidden = live;
  $('replay-sample').disabled = !(live && session.attached);
}

const HERMES_HELP = {
  HERMES_AGENT_NOT_CONFIGURED: 'Agent mode is not set up.',
  HERMES_AGENT_NEEDS_NODE_22: 'Agent mode needs Node.js 22 or newer.',
  AGENT_PROFILE_HAS_OTHER_TOOLS: 'The Hermes agent profile has other tools switched on. Leave only the browser toolset.',
  AGENT_BLOCKED_ON_THIS_PAGE: 'Agent mode will not run on this page.',
  HERMES_HTTP_401: 'Hermes refused the agent key. Check HERMES_AGENT_TOKEN.',
  TAB_CHANGED: 'Stopped because the enabled tab changed.',
  HERMES_TOKEN_NOT_CONFIGURED: 'Hermes is not set up. New tasks need it; replaying a skill does not.',
  PLANNER_PROFILE_HAS_ACTIVE_TOOLS: 'Your Hermes profile has tools turned on. Use a profile with every toolset off.'
};

function dropLink(reason) {
  if (linkDropNoted) return;
  linkDropNoted = true;
  if (currentRun) currentRun.cancelled = true;
  currentRun = null;
  chrome.runtime.sendMessage({ type: 'hermes-abort' }).catch(() => {});
  const auth = reason === 'AUTH_REQUIRED';
  applySession({ type: auth ? 'bridge-restart' : 'socket-drop' });
  if (auth) {
    token = '';
    chrome.storage.session.remove(['operatorToken']).catch(() => {});
    $('connection').textContent = 'Bridge restarted. Pair the local Hermes socket again.';
    $('connection-pill').textContent = 'Not paired';
    $('connection-pill').className = 'pill';
    return;
  }
  armedTabId = null;
  activeMode = 'inactive';
  $('mode').textContent = 'Inactive';
  $('mode').className = 'pill';
  $('connection').textContent = 'Socket dropped. Reconnecting…';
  $('connection-pill').textContent = 'Reconnecting';
  $('connection-pill').className = 'pill';
  log('Run stopped. A crashed run does not continue.');
  if (!reconnectTimer) reconnectTimer = setInterval(() => { tryReconnect().catch(() => {}); }, 1000);
}

async function tryReconnect() {
  if (!token) return;
  try {
    const state = await api('/status');
    if (reconnectTimer) { clearInterval(reconnectTimer); reconnectTimer = null; }
    linkDropNoted = false;
    applySession({ type: 'reconnected' });
    activeMode = state.mode;
    armedTabId = state.mode === 'browser' ? state.tabId : null;
    if (armedTabId) applySession({ type: 'attached' });
    $('connection').textContent = '✓ Reconnected. The crashed run stays stopped.';
    $('connection-pill').textContent = 'Connected';
    $('connection-pill').className = 'pill success';
    log('Reconnected. Draft kept. Replay does not resume.');
  } catch (e) {
    if (String(e.message) === 'AUTH_REQUIRED') {
      if (reconnectTimer) { clearInterval(reconnectTimer); reconnectTimer = null; }
      linkDropNoted = false;
      dropLink('AUTH_REQUIRED');
    }
  }
}

async function stop(reason = 'user-stop') {
  if (currentRun) currentRun.cancelled = true;
  chrome.runtime.sendMessage({ type: 'hermes-abort' }).catch(() => {});
  applySession({ type: 'abort' });
  try { await api('/stop', { reason }); } catch (e) { log(e.message); }
  armedTabId = null;
  activeMode = 'inactive';
  isPaused = false;
  $('resume').hidden = true;
  await chrome.storage.session.remove(['armedTabId', 'hermesPaused']);
  $('mode').textContent = 'Inactive';
  $('mode').className = 'pill';
  $('approval').hidden = true;
  $('current').hidden = true;
  pendingId = null;
  pendingFingerprint = null;
  pendingFingerprintFor = null;
}

async function pause() {
  if (currentRun) currentRun.paused = true;
  isPaused = true;
  $('mode').textContent = 'Paused (Human Control)';
  $('mode').className = 'pill';
  $('resume').hidden = false;
  $('task-status').textContent = 'Paused: Human interaction detected. Click Resume to continue.';
  log('Paused: Human interaction detected.');
}

async function resume() {
  if (!armedTabId) {
    const t = await tab();
    if (t) await enableTab(t);
  }
  isPaused = false;
  $('resume').hidden = true;
  $('mode').textContent = 'Browser enabled';
  $('mode').className = 'pill success';
  $('task-status').textContent = 'Resumed task execution…';
  log('Resumed automation.');
  if (currentRun) currentRun.paused = false;
  chrome.runtime.sendMessage({ type: 'hermes-resume' }).catch(() => {});
  tick();
}

async function checkHermes() {
  try {
    const result = await api('/hermes/health');
    $('hermes-status').textContent = result.ok
      ? '✓ Hermes connected; restricted tool-free planner verified.'
      : 'Hermes unavailable';
  } catch (e) {
    $('hermes-status').textContent = HERMES_HELP[e.message] || `Hermes not ready (${e.message}).`;
  }
}

async function connect() {
  token = $('token').value.trim();
  try {
    await api('/status');
    await chrome.storage.session.set({ operatorToken: token });
    linkDropNoted = false;
    applySession({ type: 'paired' });
    $('connection').textContent = '✓ Paired with localhost bridge';
    $('connection-pill').textContent = 'Connected';
    $('connection-pill').className = 'pill success';
    log('Paired manually (operator role).');
    $('token').value = '';
    await checkHermes();
  } catch (e) {
    token = '';
    $('connection').textContent = `Pairing failed: ${e.message}`;
    $('connection-pill').textContent = 'Failed';
    $('connection-pill').className = 'pill';
  }
}

async function enableTab(t) {
  if (!token) {
    log('Not paired. Paste the operator token and click Pair local bridge.');
    return false;
  }
  if (!t || !/^https?:\/\//.test(t.url || '')) {
    log('Please select or open an HTTP(S) tab first.');
    return false;
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['hud.js', 'monitor.js'] });
    const autonomy = $('autonomy-mode')?.value || 'supervised';
    await api('/enable', { tabId: t.id, url: t.url, autonomy });
    armedTabId = t.id;
    chosenTabId = t.id;
    activeMode = 'browser';
    isPaused = false;
    $('resume').hidden = true;
    await chrome.storage.session.set({ armedTabId: t.id, hermesPaused: false });
    $('mode').textContent = 'Browser enabled';
    $('mode').className = 'pill success';
    $('tab').textContent = `Armed: ${(t.title || t.url).slice(0, 45)}`;
    applySession({ type: 'attached' });
    log(`Control enabled for tab: ${(t.title || t.url).slice(0, 40)}`);
    chrome.runtime.sendMessage({ type: 'hermes-resume', rearmed: true }).catch(() => {});
    return true;
  } catch (e) {
    log('Enable failed: ' + e.message);
    return false;
  }
}

async function enable() {
  const t = await tab();
  if (t) await enableTab(t);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function capture() {
  const status = await api('/status');
  const activeId = status.tabId || armedTabId;
  const t = await chrome.tabs.get(activeId);
  if (!t || !/^https?:\/\//.test(t.url || '')) throw Error('Active tab is not an HTTP(S) page');
  armedTabId = t.id;
  chosenTabId = t.id;
  const result = await chrome.scripting.executeScript({ target: { tabId: t.id }, func: captureHermesPage });
  const snapshot = result[0]?.result;
  if (!snapshot) throw Error('Could not capture page controls');
  return snapshot;
}

async function awaitReceipt(id, run) {
  for (let i = 0; i < 300; i++) {
    if (run.cancelled) throw Error('Stopped by user');
    while (run.paused) {
      await sleep(150);
      if (run.cancelled) throw Error('Stopped by user');
    }
    const status = await api('/status');
    if (status.last?.actionId === id) {
      if (status.tabId) { armedTabId = status.tabId; chosenTabId = status.tabId; }
      return status.last;
    }
    if (!status.armed) throw Error('Browser control was stopped');
    await sleep(100);
  }
  throw Error('Action timed out. Outcome uncertain; review the page before retrying.');
}

async function runTask() {
  if (currentRun) return log('A task is already running');
  const goal = $('goal').value.trim();
  if (!goal) return log('Enter a task first');

  if (activeMode === 'inactive') {
    const t = await tab();
    const ok = await enableTab(t);
    if (!ok) return;
  }

  const run = { cancelled: false, paused: false };
  currentRun = run;
  $('run').disabled = true;
  $('resume').hidden = true;
  isPaused = false;
  chrome.runtime.sendMessage({ type: 'hermes-resume' }).catch(() => {});
  const history = [];

  try {
    if ($('agent-mode').checked) return await runAgentTask(goal, run);
    for (let stepNumber = 0; stepNumber < 25; stepNumber++) {
      if (run.cancelled) throw Error('Stopped');
      while (run.paused) {
        await sleep(150);
        if (run.cancelled) throw Error('Stopped');
      }

      $('task-status').textContent = `Planning step ${stepNumber + 1}…`;
      const snap = await capture();
      const next = await api('/hermes/step', {
        tabId: armedTabId,
        task: goal,
        snapshot: snap,
        history
      });

      if (run.cancelled) throw Error('Stopped');
      if (next.done) {
        $('task-status').textContent = next.message || 'Task complete.';
        log('Hermes: ' + (next.message || 'Task complete!'));
        return;
      }

      const actionsToRun = next.batch && Array.isArray(next.actions) ? next.actions : [next.action];
      if (next.fast) log(`⚡ Fast-compiled ${actionsToRun.length} action(s) in <5ms`);

      chrome.runtime.sendMessage({ type: 'hermes-wake' }).catch(() => {});

      for (const act of actionsToRun) {
        if (run.cancelled) throw Error('Stopped');
        log(`→ ${describe(act)}`);
        $('task-status').textContent = `${describe(act)} (${act.approvalRequired ? 'Approval required' : 'Executing…'})`;
        const receipt = await awaitReceipt(act.id, run);
        history.push({ kind: act.kind, outcome: receipt.outcome, observation: receipt.observation || '' });
        if (receipt.outcome !== 'succeeded') {
          $('task-status').textContent = `Action ${receipt.outcome || 'uncertain'}. Review page when ready.`;
          return;
        }
      }

      if (next.completeAfterBatch) {
        $('task-status').textContent = '✓ Completed!';
        log('✓ Task completed.');
        return;
      }
    }
    $('task-status').textContent = '25-step safety limit reached.';
  } catch (e) {
    const unexpected = e.message.startsWith('AGENT_UNEXPECTED_TOOL') && 'Stopped: Hermes tried to use a tool outside browser control.';
    $('task-status').textContent = 'Task paused: ' + (unexpected || HERMES_HELP[e.message] || e.message);
    log('Hermes: ' + e.message);
  } finally {
    if (currentRun === run) currentRun = null;
    $('run').disabled = false;
  }
}

async function runAgentTask(goal, run) {
  const status = await api('/status');
  await api('/agent/start', { tabId: status.tabId, task: goal });
  chrome.runtime.sendMessage({ type: 'hermes-wake' }).catch(() => {});
  for (;;) {
    if (run.cancelled) throw Error('Stopped by user');
    const state = await api('/agent');
    if (!state.running) {
      if (state.error) throw Error(state.error);
      $('task-status').textContent = state.message || 'Task complete.';
      log('Hermes: ' + (state.message || 'Task complete.'));
      return;
    }
    // "hermes-wake" also unpauses, so never send it while the person has paused.
    if (!run.paused && !isPaused) {
      $('task-status').textContent = `Hermes is working · step ${state.steps}`;
      chrome.runtime.sendMessage({ type: 'hermes-wake' }).catch(() => {});
    }
    await sleep(400);
  }
}

async function refreshAgentMode() {
  try {
    const on = (await api('/agent')).configured === true;
    $('agent-row').hidden = !on;
    // Agent mode has its own Hermes profile, so a missing planner is not "Hermes not set up".
    if (on && $('hermes-status').textContent === HERMES_HELP.HERMES_TOKEN_NOT_CONFIGURED) {
      $('hermes-status').textContent = 'Agent mode is ready. The step planner is not set up, so tick Agent mode to run tasks.';
      $('agent-mode').checked = true;
    }
  } catch { $('agent-row').hidden = true; }
}

const STEP_NAMES = { back: 'Go back', observe: 'Read', navigate: 'Open', 'open-tab': 'Open new tab', click: 'Click', type: 'Type into', 'press-key': 'Press', scroll: 'Scroll' };

function describe(action) {
  const p = action.payload || {};
  if (p.agent) {
    const name = action.review?.targetLabel || p.selector || '';
    const left = action.expiresAt ? Math.max(0, Math.ceil((action.expiresAt - Date.now()) / 1000)) : null;
    const what = action.kind === 'navigate' ? `Open ${p.url}`
      : action.kind === 'type' ? `Type "${p.text}" into "${name}"`
        : action.kind === 'press-key' ? `Press ${p.key} in "${name}"`
          : action.kind === 'click' ? `Click "${name}"${action.review?.href ? ` (goes to ${action.review.href})` : ''}`
            : action.kind === 'back' ? 'Go back one page'
              : action.kind === 'scroll' ? `Scroll ${p.direction}` : 'Read the page';
    return `${what} on ${action.review?.origin || ''}${left !== null && action.status === 'approval_required' ? ` · ${left}s left` : ''}`;
  }
  const target = String(p.selector || p.url || p.key || p.titleMatch || p.direction || 'page').slice(0, 120);
  const origin = action.review?.origin && !p.url ? ` on ${action.review.origin}` : '';
  return `${STEP_NAMES[action.kind] || action.kind} ${target}${origin}${action.kind === 'type' ? ' (text hidden)' : ''}`;
}

function paintApprovalNote(action) {
  const note = $('approval-note');
  note.className = action.flagged ? 'caution' : 'note';
  note.textContent = action.flagged
    ? `Possible "${action.flagged}" step: it may change or send something. Check the target before approving.`
    : 'Check the target, then approve.';
}

function renderPlan(plan) {
  const root = $('plan-card');
  root.replaceChildren();
  if (!plan) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = recordingOn ? 'Recording. Password and payment values are not stored.' : 'No skill loaded.';
    root.appendChild(empty);
    return;
  }
  const origins = document.createElement('p');
  origins.textContent = `Allowlist: ${(plan.origins || []).join(', ') || 'none'}`;
  root.appendChild(origins);
  if (plan.hash) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Technical details';
    const hash = document.createElement('p');
    hash.textContent = `IR hash: ${plan.hash}`;
    details.append(summary, hash);
    root.appendChild(details);
  }
  for (const step of plan.steps || []) {
    const row = document.createElement('p');
    row.className = step.sensitive || step.pay || step.secret ? 'plan-step sensitive' : 'plan-step';
    const bits = [`${step.index + 1}. ${step.op}`, step.selector || '', `@ ${step.origin}`];
    if (step.frameOrigin) bits.push(`frame ${(step.frame || []).join(' > ')} origin ${step.frameOrigin}`);
    if (step.sensitive) bits.push(`SENSITIVE ${step.verb || step.op}`);
    if (step.pay) bits.push('PAY BLOCKED');
    if (step.secret) bits.push('SECRET NOT FILLED');
    row.textContent = bits.filter(Boolean).join(' ');
    root.appendChild(row);
  }
}

function downloadText(filename, text, type) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type }));
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}

async function toggleRecord() {
  if (!recordingOn) {
    if (activeMode === 'inactive') {
      const t = await tab();
      if (!await enableTab(t)) return;
    }
    await api('/skill/record', { active: true });
    const t = await tab();
    await chrome.runtime.sendMessage({ type: 'hermes-recording', active: true }).catch(() => {});
    if (t?.id) {
      await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => { globalThis.__hermesRecording = true; }
      }).catch(() => {});
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['recorder.js'] });
      await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        func: () => { globalThis.__hermesRecording = true; }
      }).catch(() => {});
      await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['recorder.js'] }).catch(() => {});
    }
    recordingOn = true;
    lastRecordUrl = t?.url || '';
    $('record').textContent = 'Stop recording';
    $('skill-pill').textContent = 'Recording';
    renderPlan(null);
    log('Recording armed tab. Password and payment values are not stored.');
    return;
  }
  const data = await api('/skill/record', { active: false });
  recordingOn = false;
  await chrome.runtime.sendMessage({ type: 'hermes-recording', active: false }).catch(() => {});
  if (armedTabId) {
    await chrome.scripting.executeScript({
      target: { tabId: armedTabId, allFrames: true },
      func: () => { globalThis.__hermesRecording = false; }
    }).catch(() => {});
  }
  $('record').textContent = 'Record';
  currentSkill = data.skill;
  currentMarkdown = data.markdown || '';
  applySession({ type: 'loaded', hash: data.hash || data.plan?.hash || '' });
  renderPlan(data.plan);
  log(`Recorded ${data.skill.steps.length} step(s).`);
}

async function saveSkill() {
  if (!currentSkill) return log('Load or record a skill first.');
  if (!currentMarkdown) {
    const data = await api('/skill/load', currentSkill);
    currentSkill = data.skill;
    currentMarkdown = data.markdown || '';
    renderPlan(data.plan);
  }
  downloadText('SKILL.md', currentMarkdown, 'text/markdown');
  downloadText('skill.ir.json', JSON.stringify(currentSkill, null, 2), 'application/json');
  log('Saved SKILL.md and skill.ir.json.');
}

async function loadSkillFile(file) {
  const ir = JSON.parse(await file.text());
  const data = await api('/skill/load', ir);
  currentSkill = data.skill;
  currentMarkdown = data.markdown || '';
  applySession({ type: 'loaded', hash: data.hash || data.plan?.hash || '' });
  renderPlan(data.plan);
  await refreshUnattended();
  log(`Draft ${data.skill.name}. IR hash ${data.hash || data.plan?.hash || ''}.`);
}

async function replaySample() {
  if (!session.paired || session.link !== 'up') return log('Pair the local Hermes socket first.');
  if (!session.attached || activeMode === 'inactive') return log('Attach one tab first.');
  const sample = await api('/skill/sample');
  const data = await api('/skill/load', sample.skill);
  if (!data.hash || data.hash !== sample.hash) return log('Sample hash mismatch. Replay stopped.');
  currentSkill = data.skill;
  currentMarkdown = data.markdown || '';
  applySession({ type: 'loaded', hash: data.hash });
  renderPlan(data.plan);
  await replaySkill();
}

async function replaySkill() {
  if (!currentSkill) return log('Load or record a skill first.');
  if (activeMode === 'inactive') {
    const t = await tab();
    if (!await enableTab(t)) return;
  }
  const prepared = await new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: 'hermes-prepare-replay' }, (response) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(response);
    });
  });
  if (!prepared?.ok) return log(prepared?.error || 'Live scan failed.');
  chrome.runtime.sendMessage({ type: 'hermes-resume' }).catch(() => {});
  const data = await api('/skill/replay', currentSkill);
  applySession({ type: 'loaded', hash: data.plan?.hash || session.hash });
  applySession({ type: 'replay-start' });
  renderPlan(data.plan);
  log('Replay started. No model call. Sensitive steps wait for approval.');
}

async function heartbeat() {
  if (!token || activeMode === 'inactive' || isPaused) return;
  try {
    const status = await api('/status');
    const activeId = status.tabId || armedTabId;
    if (!activeId) return;
    const t = await chrome.tabs.get(activeId);
    if (t && /^https?:\/\//.test(t.url || '')) {
      armedTabId = t.id;
      await api('/heartbeat', { tabId: t.id, url: t.url, follow: true });
      if (recordingOn) {
        if (t.url !== lastRecordUrl) {
          lastRecordUrl = t.url;
          await chrome.scripting.executeScript({
            target: { tabId: t.id },
            func: () => { globalThis.__hermesRecording = true; }
          }).catch(() => {});
          await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['recorder.js'] }).catch(() => {});
          await chrome.scripting.executeScript({
            target: { tabId: t.id, allFrames: true },
            func: () => { globalThis.__hermesRecording = true; }
          }).catch(() => {});
          await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['recorder.js'] }).catch(() => {});
          await api('/skill/record/event', { op: 'navigate', url: t.url });
        }
        const plan = await api('/skill/plan');
        if (plan.plan) renderPlan(plan.plan);
      }
    }
  } catch (e) {
    const msg = String(e?.message || e);
    if (msg === 'Failed to fetch' || e?.name === 'TypeError' || msg === 'AUTH_REQUIRED') dropLink(msg);
    else {
      if (session.running || msg === 'ORIGIN_NOT_ALLOWLISTED') {
        chrome.runtime.sendMessage({ type: 'hermes-abort' }).catch(() => {});
        applySession({ type: 'abort' });
      }
      armedTabId = null;
      $('mode').textContent = 'Inactive';
      $('mode').className = 'pill';
    }
  }
}

async function tick() {
  if (tickBusy || !token) return;
  tickBusy = true;
  try {
    const state = await api('/status');
    if (!state.armed) {
      armedTabId = null;
      activeMode = 'inactive';
      $('mode').textContent = 'Inactive';
      $('mode').className = 'pill';
      $('approval').hidden = true;
      $('current').hidden = true;
      $('captcha-pause').hidden = true;
      $('pay-sheet').hidden = true;
      $('action').textContent = 'No active session';
      return;
    }
    activeMode = state.mode;
    armedTabId = state.mode === 'browser' ? state.tabId : null;
    if (!isPaused) {
      $('mode').textContent = 'Browser enabled';
      $('mode').className = 'pill success';
    }
    if (state.last && state.last.actionId !== lastLoggedActionId) {
      lastLoggedActionId = state.last.actionId;
      log(`${state.last.kind || 'action'}: ${state.last.outcome}${state.last.observation ? ' — ' + state.last.observation.slice(0, 90) : ''}`);
    }

    const replay = await api('/skill/replay');
    paintReplay(replay);

    const { action } = await api('/poll');
    if (!action) {
      $('action').textContent = 'No work queued';
      $('current').hidden = true;
      $('approval').hidden = true;
      pendingId = null;
      pendingFingerprint = null;
      pendingFingerprintFor = null;
      return;
    }

    const fpLabel = (pendingFingerprintFor === action.id && pendingFingerprint)
      ? ` · [${pendingFingerprint.tag}] ${pendingFingerprint.text || '(no text)'}${pendingFingerprint.actionOrigin ? ' -> ' + pendingFingerprint.actionOrigin : ''}`
      : '';
    const label = action.review?.targetLabel;
    $('current').hidden = false;
    $('action').textContent = describe(action) + (!action.payload?.agent && label && label !== action.payload?.selector ? ` · ${label}` : '') + fpLabel;
    if (action.status === 'approval_required') {
      if (pendingId !== action.id) {
        pendingId = action.id;
        pendingFingerprint = action.payload?.targetFingerprint || null;
        pendingFingerprintFor = action.id;
        if (!pendingFingerprint && action.payload?.selector) {
          chrome.runtime.sendMessage({ type: 'hermes-read-target', action }, (res) => {
            if (chrome.runtime.lastError) return;
            if (pendingFingerprintFor === action.id && !pendingFingerprint && res?.ok && res.targetFingerprint) {
              pendingFingerprint = res.targetFingerprint;
            }
          });
        }
      }
      paintApprovalNote(action);
      $('approval').hidden = false;
    } else {
      $('approval').hidden = true;
      pendingId = null;
      pendingFingerprint = null;
      pendingFingerprintFor = null;
    }
  } catch (e) {
    const msg = String(e?.message || e);
    if (msg === 'Failed to fetch' || e?.name === 'TypeError' || msg === 'AUTH_REQUIRED') dropLink(msg);
  } finally {
    tickBusy = false;
  }
}

$('connect').onclick = connect;
$('target-tab').onchange = () => { chosenTabId = Number($('target-tab').value) || null; };
$('refresh-tabs').onclick = refreshTabs;
refreshTabs().catch(() => {});
$('check-hermes').onclick = () => { checkHermes().finally(refreshAgentMode); };
setTimeout(refreshAgentMode, 1500);
setInterval(refreshAgentMode, 5000);
$('run').onclick = runTask;
$('enable').onclick = enable;
$('stop').onclick = () => stop();
$('resume').onclick = resume;

$('autonomy-mode').onchange = async () => {
  try {
    await api('/autonomy', { mode: $('autonomy-mode').value });
    log(`Switched policy to: ${$('autonomy-mode').value}`);
  } catch (e) {
    log('Failed to update autonomy: ' + e.message);
  }
};

$('reject').onclick = async () => {
  if (!pendingId) return;
  try {
    await api('/reject', { id: pendingId });
    log('Action rejected without dispatch.');
    $('approval').hidden = true;
    pendingId = null;
    pendingFingerprint = null;
    pendingFingerprintFor = null;
  } catch (e) {
    log(e.message);
  }
};

$('record').onclick = () => toggleRecord().catch(e => log(e.message));
$('save-skill').onclick = () => saveSkill().catch(e => log(e.message));
$('load-skill').onclick = () => $('skill-file').click();
$('skill-file').onchange = () => {
  const file = $('skill-file').files?.[0];
  $('skill-file').value = '';
  if (file) loadSkillFile(file).catch(e => log(e.message));
};
function paintReplay(replay) {
  const showCaptcha = replay?.reason === 'CAPTCHA_PAUSE';
  $('captcha-pause').hidden = !showCaptcha;
  if (showCaptcha) $('captcha-timeline').textContent = replay.timeline || 'Solve the check, then continue.';
  if (replay?.timeline && replay.timeline !== lastTimeline) {
    lastTimeline = replay.timeline;
    log(replay.timeline);
  }
  const pay = replay?.paySheet || null;
  $('pay-sheet').hidden = !pay;
  if (pay) {
    $('pay-merchant').textContent = pay.merchant || 'Merchant unread';
    $('pay-amount').textContent = pay.amount || 'Amount unread';
    $('pay-currency').textContent = pay.currency || 'Currency unread';
    $('pay-confirm').disabled = pay.confirmEnabled !== true;
  }
}

async function refreshUnattended() {
  try {
    const data = await api('/skill/unattended');
    $('unattended').checked = data.on === true;
  } catch {
    $('unattended').checked = false;
  }
}

$('replay-skill').onclick = () => replaySkill().catch(e => log(e.message));
$('replay-sample').onclick = () => replaySample().catch(e => log(e.message));
$('unattended').onchange = async () => {
  try {
    await api('/skill/unattended', { on: $('unattended').checked === true });
    log($('unattended').checked ? 'Unattended on for this skill.' : 'Unattended off.');
  } catch (e) {
    $('unattended').checked = false;
    log(e.message);
  }
};
$('captcha-continue').onclick = () => {
  chrome.runtime.sendMessage({ type: 'hermes-continue' }).catch(() => {});
  log('Solve the check, then continue.');
};
$('pay-confirm').onclick = async () => {
  try {
    const data = await api('/skill/pay/confirm', {});
    if (data.clicked !== false) return log('Pay confirm refused.');
    if (armedTabId) chrome.tabs.update(armedTabId, { active: true }).catch(() => {});
    log('Tab focused. Pay was not clicked.');
  } catch (e) {
    log(e.message);
  }
};

$('approve').onclick = async () => {
  if (!pendingId) return;
  const approveBody = pendingFingerprintFor === pendingId && pendingFingerprint
    ? { id: pendingId, targetFingerprint: pendingFingerprint }
    : { id: pendingId };
  try {
    await api('/approve', approveBody);
    log('Approved a single exact action.');
    $('approval').hidden = true;
    pendingId = null;
    pendingFingerprint = null;
    pendingFingerprintFor = null;
    chrome.runtime.sendMessage({ type: 'hermes-wake' }).catch(() => {});
    tick();
  } catch (e) {
    log(e.message);
  }
};

try { chrome.runtime.connect({ name: 'hermes-panel' }); } catch { /* worker wakes on the next panel message */ }

setInterval(tick, 200);
setInterval(heartbeat, 1500);

chrome.runtime.onMessage.addListener(m => {
  if (m?.type === 'trusted-human-input') {
    if (recordingOn && m.source !== 'hud-pause') return;
    pause();
  }
});

async function init() {
  try {
    const saved = await chrome.storage.session.get(['operatorToken', 'armedTabId']);
    if (saved.operatorToken) {
      token = saved.operatorToken;
      const state = await api('/status');
      activeMode = state.mode;
      armedTabId = state.mode === 'browser' ? state.tabId : null;
      linkDropNoted = false;
      applySession({ type: 'paired' });
      if (state.mode === 'browser' && state.tabId) applySession({ type: 'attached' });
      $('connection').textContent = '✓ Paired with localhost bridge';
      $('connection-pill').textContent = 'Connected';
      $('connection-pill').className = 'pill success';
      await checkHermes();
      return;
    }
  } catch (e) {
    const msg = String(e?.message || e);
    if (token && msg !== 'AUTH_REQUIRED') {
      dropLink(msg);
      return;
    }
    token = '';
  }
  $('connection').textContent = 'Not paired. Start the bridge, then paste its operator token below.';
  $('connection-pill').textContent = 'Not paired';
  $('connection-pill').className = 'pill';
}
init();
