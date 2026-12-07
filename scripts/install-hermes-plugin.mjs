/** Install or update the local Hermes Together plugin into $HERMES_HOME/plugins/hermes-together. */
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(repoRoot, 'plugin', 'hermes-together');

function resolveHermesHome() {
  if (process.env.HERMES_HOME) return resolve(process.env.HERMES_HOME);
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'hermes') : null;
    if (local && existsSync(local)) return local;
  }
  return join(homedir(), '.hermes');
}

const hermesHome = resolveHermesHome();
const destDir = join(hermesHome, 'plugins', 'hermes-together');

mkdirSync(destDir, { recursive: true });
cpSync(srcDir, destDir, { recursive: true, force: true });
writeFileSync(
  join(destDir, 'install-config.json'),
  JSON.stringify({ repo_path: repoRoot, installed_at: new Date().toISOString() }, null, 2) + '\n',
  'utf8',
);

console.log(`Installed hermes-together plugin to: ${destDir}`);
console.log(`Linked repository path: ${repoRoot}`);
console.log('Next: run `hermes plugins enable hermes-together` (if not already enabled).');
