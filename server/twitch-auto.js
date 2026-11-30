// Automatic Twitch clipping for a creator's OWN channel, built only from
// authorized parts: the creator connected with the clips:edit OAuth grant,
// and the trigger is their channel's public chat velocity (anonymous,
// read-only IRC — the same signal the live engine counts). When chat
// surges, the server calls Helix Create Clip with the creator's token;
// Twitch itself creates the clip from the live broadcast. No stream
// recording, no scraping, no third-party channels.
import tls from 'tls';

// Chat-surge detection, mirroring the live engine's maths: the message
// rate of the last few seconds is compared with the trailing baseline;
// a surge needs both the ratio and a minimum absolute rate, and triggers
// are separated by a gap so one hype moment makes one clip.
export function createSurgeDetector({ baselineSec = 180, recentSec = 10, ratio = 2.2, minRecentRate = 0.4, gapSec = 60, now = () => Date.now() } = {}) {
  const perSec = new Map();
  let lastTriggerAt = -Infinity;
  const nowSec = () => Math.floor(now() / 1000);
  function prune(t) {
    for (const k of perSec.keys()) if (k < t - baselineSec - recentSec - 5) perSec.delete(k);
  }
  return {
    add(tsMs = now()) {
      const t = Math.floor(tsMs / 1000);
      perSec.set(t, (perSec.get(t) || 0) + 1);
      prune(t);
    },
    check() {
      const t = nowSec();
      if (t - lastTriggerAt < gapSec) return false;
      let base = 0, baseN = 0, recent = 0, recentN = 0;
      for (let s = t - baselineSec - recentSec; s < t - recentSec; s++) { base += perSec.get(s) || 0; baseN++; }
      for (let s = t - recentSec; s <= t; s++) { recent += perSec.get(s) || 0; recentN++; }
      if (!baseN || !recentN) return false;
      const baseRate = base / baseN;
      const recentRate = recent / recentN;
      if (recentRate < minRecentRate) return false;
      if (baseRate <= 0) return false; // no baseline yet — a busy start is not a surge
      if (recentRate < baseRate * ratio) return false;
      lastTriggerAt = t;
      return true;
    },
    stats() {
      const t = nowSec();
      let total = 0;
      for (const v of perSec.values()) total += v;
      return { messages: total, lastTriggerAt: lastTriggerAt === -Infinity ? null : lastTriggerAt * 1000 };
    },
  };
}

// Anonymous read-only Twitch chat monitor (same pattern as the live
// engine): counts PRIVMSG lines, answers PING, reconnects while running.
export function createChatMonitor({ login, onMessage, connectTls = tls.connect }) {
  let sock = null;
  let stopped = false;
  let retryTimer = null;
  const channel = String(login || '').toLowerCase();
  function connect() {
    if (stopped) return;
    try {
      sock = connectTls(6697, 'irc.chat.twitch.tv', { servername: 'irc.chat.twitch.tv' }, () => {
        sock.write(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}\r\nJOIN #${channel}\r\n`);
      });
    } catch { scheduleRetry(); return; }
    let rest = '';
    sock.on('data', (chunk) => {
      rest += chunk.toString('utf8');
      let idx;
      while ((idx = rest.indexOf('\r\n')) >= 0) {
        const line = rest.slice(0, idx); rest = rest.slice(idx + 2);
        if (line.startsWith('PING')) { try { sock.write('PONG :tmi.twitch.tv\r\n'); } catch { /* closed */ } }
        else if (line.includes(' PRIVMSG #')) onMessage(Date.now());
      }
    });
    const retry = () => { if (!stopped) scheduleRetry(); };
    sock.on('error', retry);
    sock.on('close', retry);
  }
  function scheduleRetry() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, 10000);
    retryTimer.unref?.();
  }
  connect();
  return {
    close() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      try { sock?.destroy(); } catch { /* already gone */ }
    },
  };
}

// One auto-clipper per app user. makeClip(userId) is injected by the
// server wiring: it refreshes the token, calls Helix Create Clip and
// records the clip id, throwing on failure. A surge fires at most one
// in-flight clip, and the detector's gap enforces the cooldown.
export function createTwitchAutoClipper({ makeClip, monitorFactory = createChatMonitor, detectorFactory = createSurgeDetector, tickMs = 5000 }) {
  const running = new Map();
  function start(userId, login) {
    if (running.has(userId)) return status(userId);
    const detector = detectorFactory();
    const state = { login, clipsMade: 0, lastClipAt: null, lastError: null, startedAt: Date.now(), firing: false, monitor: null, timer: null };
    state.monitor = monitorFactory({ login, onMessage: (ts) => detector.add(ts) });
    state.timer = setInterval(async () => {
      if (state.firing || !detector.check()) return;
      state.firing = true;
      try {
        await makeClip(userId);
        state.clipsMade += 1;
        state.lastClipAt = Date.now();
        state.lastError = null;
      } catch (err) {
        state.lastError = err.message;
      } finally { state.firing = false; }
    }, tickMs);
    state.timer.unref?.();
    running.set(userId, state);
    return status(userId);
  }
  function stop(userId) {
    const state = running.get(userId);
    if (!state) return;
    clearInterval(state.timer);
    state.monitor?.close();
    running.delete(userId);
  }
  function status(userId) {
    const state = running.get(userId);
    if (!state) return { running: false, clipsMade: 0, lastClipAt: null, lastError: null };
    return { running: true, clipsMade: state.clipsMade, lastClipAt: state.lastClipAt, lastError: state.lastError, since: state.startedAt };
  }
  return { start, stop, status, isRunning: (userId) => running.has(userId) };
}
