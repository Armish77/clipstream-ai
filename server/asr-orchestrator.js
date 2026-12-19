// Bounded ASR job coordination.
//
// Hosted Groq transcription shares one free-tier quota. Running many worker
// processes at once increases the chance of 429 outages and memory spikes.
// This FIFO bounds concurrent ASR workers; the heavy-job gate still serializes
// whole hosted processing pipelines. Every exit path releases the counter so an
// outage or timeout cannot strand the queue.
export const DEFAULT_ASR_QUEUE_MAX = 32;

export function resolveAsrConcurrency(env = process.env) {
  const fromEnv = parseInt(env.CLIPSTREAM_ASR_CONCURRENCY || '', 10);
  if (Number.isFinite(fromEnv) && fromEnv >= 1) return Math.min(fromEnv, 8);
  return (env.RENDER === 'true' || env.LOW_MEMORY === '1') ? 1 : 4;
}

export function createAsrOrchestrator({ maxConcurrent, queueMax = DEFAULT_ASR_QUEUE_MAX, run = (task) => task() } = {}) {
  const limit = Math.max(1, Number(maxConcurrent) || 1);
  const cap = Math.max(0, Number(queueMax));
  let active = 0;
  const waiters = [];

  const acquire = () => {
    if (active < limit) { active++; return Promise.resolve(); }
    if (waiters.length >= cap) {
      const err = new Error('Transcription queue is full. Try again shortly.');
      err.code = 'ASR_QUEUE_FULL';
      return Promise.reject(err);
    }
    return new Promise((resolve) => waiters.push(resolve));
  };

  const release = () => {
    const next = waiters.shift();
    if (next) { next(); return; }
    active = Math.max(0, active - 1);
  };

  return {
    async runTask(task) {
      await acquire();
      try {
        return await run(task);
      } finally {
        release();
      }
    },
    snapshot() {
      return { limit, active, queued: waiters.length, queueMax: cap };
    },
  };
}
