import pLimit from 'p-limit';
import { AdmissionError } from './gate.mjs';

/** A normal application-level bounded policy around the established limiter. */
export class PLimitControl {
  constructor({ concurrency, maxPending, queueWaitMs }) {
    this.limit = pLimit(concurrency); this.maxPending = maxPending; this.queueWaitMs = queueWaitMs;
    this.concurrency = concurrency; this.closed = false;
    this.stats = { started: 0, completed: 0, failed: 0, full: 0, expired: 0, aborted: 0, peakActive: 0, peakPending: 0 };
    this.waiters = new Set();
  }

  run(task, { signal } = {}) {
    if (this.closed) return Promise.reject(new AdmissionError('closed'));
    if (signal?.aborted) { this.stats.aborted++; return Promise.reject(new AdmissionError('aborted')); }
    if (this.limit.activeCount >= this.concurrency && this.limit.pendingCount >= this.maxPending) {
      this.stats.full++; return Promise.reject(new AdmissionError('full'));
    }
    return new Promise((resolve, reject) => {
      const state = { waiting: true, deadline: performance.now() + this.queueWaitMs };
      const clean = () => { clearTimeout(state.timer); signal?.removeEventListener('abort', state.abort); this.waiters.delete(state); };
      const cancel = code => {
        if (!state.waiting) return;
        state.waiting = false; clean(); this.stats[code]++;
        reject(new AdmissionError(code));
      };
      state.abort = () => cancel('aborted'); state.cancel = () => { if (state.waiting) { state.waiting = false; clean(); reject(new AdmissionError('closed')); } };
      state.timer = setTimeout(() => cancel('expired'), this.queueWaitMs);
      signal?.addEventListener('abort', state.abort, { once: true }); this.waiters.add(state);
      const work = this.limit(async () => {
        if (!state.waiting) return;
        if (this.closed) { state.cancel(); return; }
        if (signal?.aborted || performance.now() >= state.deadline) { cancel(signal?.aborted ? 'aborted' : 'expired'); return; }
        state.waiting = false; clean(); this.stats.started++;
        this.stats.peakActive = Math.max(this.stats.peakActive, this.limit.activeCount);
        try { const value = await task(); this.stats.completed++; resolve(value); }
        catch (error) { this.stats.failed++; reject(error); }
      });
      this.stats.peakPending = Math.max(this.stats.peakPending, this.limit.pendingCount);
      void work.catch(reject);
    });
  }

  close() { this.closed = true; for (const state of this.waiters) state.cancel(); }
  snapshot() { return { ...this.stats, active: this.limit.activeCount, pending: this.limit.pendingCount }; }
}
