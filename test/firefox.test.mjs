import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyFirefoxShim, framesFirefoxCanSee, UNSEEN } from '../extension/firefox-shim.js';
import { assembleFirefox, FIREFOX_MANIFEST, FIREFOX_WORKER_BANNER } from '../scripts/assemble-firefox.mjs';

function read(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

test('chrome manifest and worker stay on sidePanel', () => {
  const manifest = JSON.parse(read('../extension/manifest.json'));
  const worker = read('../extension/worker.js');
  assert.equal(manifest.side_panel.default_path, 'panel.html');
  assert.ok(manifest.permissions.includes('sidePanel'));
  assert.equal(manifest.sidebar_action, undefined);
  assert.equal(manifest.browser_specific_settings, undefined);
  assert.equal(worker.includes('firefox-shim'), false);
  assert.equal(worker.includes('sidebarAction'), false);
  assert.match(worker, /chrome\.sidePanel\.setPanelBehavior/);
});

test('chrome shim call does not mutate sidePanel or frame APIs', () => {
  const setPanelBehavior = () => {};
  const getAllFrames = async () => [{ frameId: 2, errorOccurred: true }];
  const executeScript = async () => [];
  const chrome = { sidePanel: { setPanelBehavior }, webNavigation: { getAllFrames }, scripting: { executeScript } };
  const root = { chrome };
  const result = applyFirefoxShim(root);
  assert.equal(result.applied, false);
  assert.equal(result.browser, 'chrome');
  assert.equal(chrome.sidePanel.setPanelBehavior, setPanelBehavior);
  assert.equal(chrome.webNavigation.getAllFrames, getAllFrames);
  assert.equal(chrome.scripting.executeScript, executeScript);
  assert.equal(chrome.debugger, undefined);
  assert.equal(root.safari, undefined);
});

test('firefox shim maps sidePanel to sidebar_action and fails closed when it cannot see', async () => {
  const opened = [];
  let click = null;
  const chrome = {
    sidebarAction: { open() { opened.push('open'); return Promise.resolve(); } },
    action: { onClicked: { addListener(fn) { click = fn; } } },
    webNavigation: {
      getAllFrames: async () => [
        { frameId: 0, url: 'https://example.com/' },
        { frameId: 2, url: '', errorOccurred: true },
        { frameId: 3, url: 'https://example.com/child' },
        { frameId: 4, url: 'about:blank' }
      ]
    },
    scripting: { executeScript: async () => [{ result: { outcome: 'succeeded' } }] }
  };
  const root = { chrome };
  const installed = applyFirefoxShim(root);
  assert.equal(installed.applied, true);
  assert.equal(installed.browser, 'firefox');
  assert.equal(root.safari, undefined);
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await click();
  assert.deepEqual(opened, ['open']);
  const frames = await chrome.webNavigation.getAllFrames({ tabId: 7 });
  assert.deepEqual(frames.map(frame => frame.frameId), [0, 3]);
  await chrome.scripting.executeScript({ target: { tabId: 7, frameIds: [3] } });
  await assert.rejects(
    () => chrome.scripting.executeScript({ target: { tabId: 7, frameIds: [2] } }),
    error => error.code === UNSEEN
  );
  await assert.rejects(
    () => chrome.scripting.executeScript({ target: { tabId: 7, allFrames: true } }),
    error => error.code === UNSEEN
  );
  await assert.rejects(() => chrome.debugger.attach(), error => error.code === UNSEEN);
  await assert.rejects(() => chrome.offscreen.createDocument(), error => error.code === UNSEEN);

  const blind = { sidebarAction: { open() { return Promise.resolve(); } } };
  applyFirefoxShim({ chrome: blind });
  await assert.rejects(() => blind.webNavigation.getAllFrames({ tabId: 1 }), error => error.code === UNSEEN);
  await assert.rejects(() => blind.scripting.executeScript({ target: { tabId: 1 } }), error => error.code === UNSEEN);
  assert.equal(framesFirefoxCanSee(null).ok, false);
});

test('assemble writes a Firefox folder and leaves the Chrome tree alone', () => {
  const before = read('../extension/worker.js');
  const chromeManifest = read('../extension/manifest.json');
  const dest = mkdtempSync(join(tmpdir(), 'hermes-firefox-'));
  try {
    assert.throws(() => assembleFirefox({ dest: join(dest, 'safari-build') }), /SAFARI_NOT_SUPPORTED/);
    const built = assembleFirefox({ dest });
    const manifest = JSON.parse(readFileSync(join(built.dest, 'manifest.json'), 'utf8'));
    const committed = JSON.parse(read('../extension-firefox/manifest.json'));
    assert.deepEqual(manifest, FIREFOX_MANIFEST);
    assert.deepEqual(committed, FIREFOX_MANIFEST);
    assert.equal(manifest.sidebar_action.default_panel, 'panel.html');
    assert.equal(manifest.side_panel, undefined);
    assert.equal(manifest.permissions.includes('sidePanel'), false);
    assert.equal(manifest.browser_specific_settings.gecko.id, 'pilot-for-hermes@hermes.local');
    assert.equal(manifest.browser_specific_settings.safari, undefined);
    assert.equal(JSON.stringify(manifest).toLowerCase().includes('safari'), false);
    assert.deepEqual(manifest.host_permissions, JSON.parse(chromeManifest).host_permissions);
    const worker = readFileSync(join(built.dest, 'worker.js'), 'utf8');
    assert.equal(worker.startsWith(FIREFOX_WORKER_BANNER), true);
    assert.match(worker, /chrome\.sidePanel\.setPanelBehavior/);
    assert.equal(read('../extension/worker.js'), before);
    assert.equal(read('../extension/manifest.json'), chromeManifest);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});
