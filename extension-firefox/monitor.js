// Installed into active tabs. Genuine manual input or Escape pauses automation cleanly.
if (!globalThis.__hermesTogetherHumanMonitor) {
  globalThis.__hermesTogetherHumanMonitor = true;
  let lastSentAt = 0;
  const handler = (event) => {
    if (globalThis.__hermesRecording) return;
    if (!event.isTrusted) return;
    if (event.type === 'keydown' && event.key !== 'Escape' && event.target?.tagName === 'BODY') {
      // Allow Escape anywhere; for other keys, pause immediately
    }
    const now = Date.now();
    if (now - lastSentAt < 600) return;
    lastSentAt = now;
    try {
      chrome.runtime.sendMessage({ type: 'trusted-human-input', key: event.key || null });
    } catch {}
  };
  for (const type of ['pointerdown', 'keydown', 'touchstart']) {
    addEventListener(type, handler, { capture: true, passive: true });
  }
}
