/**
 * Copies extension/ into a Firefox MV3 folder and wires the sidePanel shim.
 * Does not modify extension/. No Safari.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const FIREFOX_WORKER_BANNER = "import './firefox-shim.js';\n";

export const FIREFOX_MANIFEST = {
  manifest_version: 3,
  name: 'Pilot for Hermes',
  description: 'Pilot for Hermes. Visible browser co-pilot. Beta. Replay asks before detected sensitive steps and calls no model while checks pass.',
  version: '0.9.0',
  icons: {
    16: 'icons/icon-16.png',
    32: 'icons/icon-32.png',
    48: 'icons/icon-48.png',
    128: 'icons/icon-128.png'
  },
  browser_specific_settings: {
    gecko: {
      id: 'pilot-for-hermes@hermes.local',
      strict_min_version: '140.0',
      data_collection_permissions: { required: ['none'] }
    }
  },
  permissions: ['scripting', 'tabs', 'storage', 'alarms', 'webNavigation'],
  host_permissions: [
    'http://127.0.0.1:8787/*',
    'http://*/*',
    'https://*/*'
  ],
  background: {
    scripts: ['worker.js'],
    type: 'module'
  },
  sidebar_action: {
    default_panel: 'panel.html',
    default_title: 'Pilot for Hermes'
  },
  action: {
    default_title: 'Pilot for Hermes',
    default_icon: {
      16: 'icons/icon-16.png',
      32: 'icons/icon-32.png',
      48: 'icons/icon-48.png',
      128: 'icons/icon-128.png'
    }
  }
};

export function assembleFirefox(options = {}) {
  const source = options.source || join(repoRoot, 'extension');
  const dest = options.dest || join(repoRoot, 'extension-firefox');
  if (/safari/i.test(String(dest))) {
    const error = new Error('SAFARI_NOT_SUPPORTED');
    error.code = 'SAFARI_NOT_SUPPORTED';
    throw error;
  }
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(source)) {
    if (!/\.(js|html|css)$/.test(name)) continue;
    if (/safari/i.test(name)) continue;
    const text = readFileSync(join(source, name), 'utf8');
    const body = name === 'worker.js' && !text.startsWith(FIREFOX_WORKER_BANNER)
      ? FIREFOX_WORKER_BANNER + text
      : text;
    writeFileSync(join(dest, name), body);
  }
  writeFileSync(join(dest, 'manifest.json'), `${JSON.stringify(FIREFOX_MANIFEST, null, 2)}\n`);
  const iconsDir = join(source, 'icons');
  if (existsSync(iconsDir) && statSync(iconsDir).isDirectory()) {
    cpSync(iconsDir, join(dest, 'icons'), { recursive: true });
  }
  return { dest, manifest: FIREFOX_MANIFEST };
}

function isDirectRun() {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return import.meta.url === pathToFileURL(arg).href; } catch { return false; }
}

if (isDirectRun()) {
  const dest = process.argv[2];
  const built = assembleFirefox(dest ? { dest: resolve(dest) } : {});
  console.log(built.dest);
}
