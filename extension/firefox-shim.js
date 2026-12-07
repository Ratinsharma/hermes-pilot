/**
 * Firefox-only adapter. Chrome objects that already have sidePanel are not mutated.
 * sidebar_action stands in for sidePanel. A frame or Chrome-only API Firefox cannot
 * see rejects. No Safari.
 */
export const UNSEEN = 'FRAME_UNSEEN';

export function unseenError(api) {
  const error = new Error('Frame unreachable');
  error.code = UNSEEN;
  error.api = api;
  return error;
}

export function framesFirefoxCanSee(frames) {
  if (!Array.isArray(frames)) return { ok: false, reason: UNSEEN, frames: [] };
  const visible = [];
  for (const frame of frames) {
    if (!frame || !Number.isInteger(frame.frameId) || frame.frameId < 0) continue;
    if (frame.errorOccurred === true) continue;
    const url = String(frame.url || frame.href || '');
    if (frame.frameId !== 0 && !/^https?:\/\//i.test(url)) continue;
    visible.push(frame);
  }
  return { ok: true, frames: visible };
}

function failClosed(name) {
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') return undefined;
      return () => Promise.reject(unseenError(`${name}.${String(prop)}`));
    }
  });
}

function installSidePanel(chrome) {
  const sidebar = chrome.sidebarAction;
  let wired = false;
  chrome.sidePanel = {
    setPanelBehavior() {
      if (!sidebar || typeof sidebar.open !== 'function') return Promise.reject(unseenError('sidebar_action'));
      const action = chrome.action;
      if (!wired && action?.onClicked && typeof action.onClicked.addListener === 'function') {
        wired = true;
        action.onClicked.addListener(() => {
          Promise.resolve(sidebar.open()).catch(() => {});
        });
      }
      return Promise.resolve();
    },
    open(details) {
      if (!sidebar || typeof sidebar.open !== 'function') return Promise.reject(unseenError('sidebar_action'));
      return Promise.resolve(sidebar.open(details));
    },
    setOptions() {
      return Promise.reject(unseenError('sidePanel.setOptions'));
    }
  };
}

function wrapGetAllFrames(chrome, visible) {
  const nav = chrome.webNavigation;
  if (!nav || typeof nav.getAllFrames !== 'function') {
    chrome.webNavigation = { getAllFrames: () => Promise.reject(unseenError('webNavigation.getAllFrames')) };
    return;
  }
  const original = nav.getAllFrames.bind(nav);
  nav.getAllFrames = async (details) => {
    if (!details || !Number.isInteger(details.tabId)) throw unseenError('webNavigation.getAllFrames');
    let frames;
    try { frames = await original(details); } catch { throw unseenError('webNavigation.getAllFrames'); }
    const seen = framesFirefoxCanSee(frames);
    if (!seen.ok) throw unseenError('webNavigation.getAllFrames');
    visible.set(details.tabId, new Set(seen.frames.map(frame => frame.frameId)));
    return seen.frames;
  };
}

function wrapExecuteScript(chrome, visible) {
  const scripting = chrome.scripting;
  if (!scripting || typeof scripting.executeScript !== 'function') {
    chrome.scripting = { executeScript: () => Promise.reject(unseenError('scripting.executeScript')) };
    return;
  }
  const original = scripting.executeScript.bind(scripting);
  scripting.executeScript = async (details) => {
    if (details?.target?.allFrames === true) throw unseenError('scripting.executeScript');
    const ids = details?.target?.frameIds;
    if (Array.isArray(ids)) {
      const known = visible.get(details.target.tabId);
      for (const id of ids) {
        if (!Number.isInteger(id) || id < 0) throw unseenError('scripting.executeScript');
        if (id === 0) continue;
        if (!known || !known.has(id)) throw unseenError('scripting.executeScript');
      }
    }
    return original(details);
  };
}

export function applyFirefoxShim(root = globalThis) {
  if (!root || typeof root !== 'object') return { ok: false, applied: false, reason: UNSEEN };
  const chrome = root.chrome && typeof root.chrome === 'object'
    ? root.chrome
    : (root.browser && typeof root.browser === 'object' ? root.browser : null);
  if (!chrome) return { ok: false, applied: false, reason: UNSEEN };
  if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
    return { ok: true, applied: false, browser: 'chrome' };
  }
  if (!root.chrome) root.chrome = chrome;
  const visible = new Map();
  installSidePanel(chrome);
  wrapGetAllFrames(chrome, visible);
  wrapExecuteScript(chrome, visible);
  chrome.debugger = failClosed('debugger');
  for (const name of ['offscreen', 'tabGroups', 'userScripts']) {
    if (!chrome[name]) chrome[name] = failClosed(name);
  }
  return { ok: true, applied: true, browser: 'firefox' };
}

const live = globalThis.chrome || globalThis.browser;
if (live && typeof live === 'object' && typeof live.sidePanel?.setPanelBehavior !== 'function') {
  applyFirefoxShim(globalThis);
}
