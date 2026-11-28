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
      try {
        state = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (state.period !== period || !Number.isSafeInteger(state.seconds) || state.seconds < 0 ||
            !Number.isSafeInteger(state.bytes) || state.bytes < 0) {
          throw new Error('Live usage ledger needs reconciliation.');
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (requireExisting) throw new Error('Live usage ledger missing. Reconcile provider usage before enabling live.');
      }
      if (seconds > maxSeconds - state.seconds || bytes > maxBytes - state.bytes) {
        throw new Error('Live quota does not have enough capacity for this session.');
      }
      const next = { period, seconds: state.seconds + seconds, bytes: state.bytes + bytes };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = file + '.pending';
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
