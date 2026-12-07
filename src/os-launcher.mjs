/**
 * Zero-dependency OS browser launcher & window focuser.
 * Launches Google Chrome or brings an existing Chrome window to the foreground
 * so the user can watch Hermes operate from the desktop level.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function findChromeExecutable() {
  if (process.platform === 'win32') {
    const candidates = [
      process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ].filter(Boolean);
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    return 'chrome.exe';
  }
  if (process.platform === 'darwin') {
    const macPath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    return existsSync(macPath) ? macPath : 'open';
  }
  return 'google-chrome';
}

export function focusChromeWindow() {
  if (process.platform !== 'win32') return Promise.resolve({ ok: true, focused: false });
  return new Promise(resolve => {
    const ps = [
      '$p = Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1;',
      'if ($p) {',
      '  Add-Type -MemberDefinition "[DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\\"user32.dll\\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);" -Name Win32 -Namespace Hermes;',
      '  [Hermes.Win32]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null;',
      '  [Hermes.Win32]::SetForegroundWindow($p.MainWindowHandle) | Out-Null;',
      '  Write-Output "FOCUSED"',
      '} else { Write-Output "NONE" }'
    ].join(' ');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    let out = '';
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.on('close', () => resolve({ ok: true, focused: out.includes('FOCUSED') }));
    child.on('error', () => resolve({ ok: false, focused: false }));
  });
}

export async function launchBrowser({ url } = {}) {
  let targetUrl = null;
  if (url) {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('INVALID_URL');
    targetUrl = u.href;
  }

  const focusRes = await focusChromeWindow();
  if (focusRes.focused && !targetUrl) {
    return { ok: true, launched: false, focused: true };
  }

  const exe = findChromeExecutable();
  const args = [];
  if (targetUrl) args.push(targetUrl);

  const child = spawn(exe, args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: false
  });
  child.unref();

  if (process.platform === 'win32') {
    setTimeout(() => { focusChromeWindow().catch(() => {}); }, 600);
  }
  return { ok: true, launched: true, focused: true, url: targetUrl };
}
