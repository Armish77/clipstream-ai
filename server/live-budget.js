import fs from 'node:fs';
import path from 'node:path';

// Reserve the entire bounded session before opening a source. Reservations are
// never refunded on crashes, and a provider-confirmed period change is required.
export function createLiveBudget({ file, period, maxSeconds, maxBytes, requireExisting = false }) {
  if (!period || !Number.isSafeInteger(maxSeconds) || maxSeconds <= 0 ||
      !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('Live usage limits and provider billing period are required.');
  }
  return {
    reserve({ seconds, bytes }) {
      if (!Number.isSafeInteger(seconds) || seconds < 0 || !Number.isSafeInteger(bytes) || bytes <= 0) {
        throw new Error('Invalid live usage reservation.');
      }
      let state = { period, seconds: 0, bytes: 0 };
      let raw = null;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (requireExisting) throw new Error('Live usage ledger missing. Reconcile provider usage before enabling live.');
      }
      if (raw !== null) {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { parsed = null; }
        if (!parsed || parsed.period !== period || !Number.isSafeInteger(parsed.seconds) || parsed.seconds < 0 ||
            !Number.isSafeInteger(parsed.bytes) || parsed.bytes < 0) {
          throw new Error('Live usage ledger needs reconciliation.');
        }
        state = parsed;
      }
      if (seconds > maxSeconds - state.seconds || bytes > maxBytes - state.bytes) {
        throw new Error('Live quota does not have enough capacity for this session.');
      }
      const next = { period, seconds: state.seconds + seconds, bytes: state.bytes + bytes };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = file + '.pending';
      // A crash between open and rename leaves a stale temp file; with the
      // 'wx' flag every later reserve would throw EEXIST and brick live
      // starts until manual cleanup. Clear any stale file first.
      fs.rmSync(temporary, { force: true });
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(next));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, file);
      return next;
    },
  };
}
