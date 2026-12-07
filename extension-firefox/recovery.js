// Session recovery for the panel. A dropped socket or a bridge restart
// leaves the skill in Draft and does not leave a run running.
globalThis.PilotRecovery = {
  initialSession() {
    return { paired: false, attached: false, hash: null, phase: 'draft', running: false, link: 'down' };
  },
  reduceSession(state, event) {
    const next = { ...state };
    if (!event || typeof event.type !== 'string') return state;
    if (event.type === 'paired') {
      next.paired = true;
      next.link = 'up';
    } else if (event.type === 'attached') {
      next.attached = true;
    } else if (event.type === 'loaded') {
      next.hash = typeof event.hash === 'string' ? event.hash : next.hash;
      next.phase = 'draft';
      next.running = false;
    } else if (event.type === 'replay-start') {
      if (!next.paired || !next.attached || !next.hash) return state;
      next.phase = 'replaying';
      next.running = true;
    } else if (event.type === 'socket-drop') {
      next.link = 'reconnecting';
      next.running = false;
      next.phase = 'draft';
    } else if (event.type === 'reconnected') {
      next.paired = true;
      next.link = 'up';
      next.running = false;
      next.phase = 'draft';
    } else if (event.type === 'bridge-restart') {
      next.paired = false;
      next.attached = false;
      next.link = 'down';
      next.running = false;
      next.phase = 'draft';
    } else if (event.type === 'abort') {
      next.running = false;
      next.phase = 'draft';
      next.attached = false;
    } else {
      return state;
    }
    return next;
  }
};
