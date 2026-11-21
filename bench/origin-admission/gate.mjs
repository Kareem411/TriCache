/** Benchmark-only origin admission. No cache runtime/API change. */
export class AdmissionError extends Error {
  constructor(code) { super(code); this.name = 'AdmissionError'; this.code = code; }
}

export class OriginGate {
  constructor({ concurrency, maxPending, queueWaitMs }) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || !Number.isInteger(maxPending) || maxPending < 0 ||
        !Number.isFinite(queueWaitMs) || queueWaitMs <= 0) throw new Error('Invalid admission policy');
    Object.assign(this, { concurrency, maxPending, queueWaitMs });
    this.active = 0; this.queue = []; this.closed = false;
    this.stats = { started: 0, completed: 0, failed: 0, full: 0, expired: 0, aborted: 0, peakActive: 0, peakPending: 0 };
  }

  run(task, { signal } = {}) {
    if (this.closed) return Promise.reject(new AdmissionError('closed'));
    if (signal?.aborted) { this.stats.aborted++; return Promise.reject(new AdmissionError('aborted')); }
    if (this.active >= this.concurrency && this.queue.length >= this.maxPending) {
      this.stats.full++; return Promise.reject(new AdmissionError('full'));
    }
    return new Promise((resolve, reject) => {
      const entry = { task, resolve, reject, signal, deadline: performance.now() + this.queueWaitMs };
      if (this.active < this.concurrency) { this.start(entry); return; }
      const cancel = code => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1); this.clean(entry); this.stats[code]++;
        reject(new AdmissionError(code));
      };
      entry.abort = () => cancel('aborted');
      entry.timer = setTimeout(() => cancel('expired'), this.queueWaitMs);
      signal?.addEventListener('abort', entry.abort, { once: true });
      this.queue.push(entry);
      this.stats.peakPending = Math.max(this.stats.peakPending, this.queue.length);
    });
  }

  clean(entry) { clearTimeout(entry.timer); entry.signal?.removeEventListener('abort', entry.abort); }

  start(entry) {
    this.clean(entry);
    if (entry.signal?.aborted || performance.now() >= entry.deadline) {
      const code = entry.signal?.aborted ? 'aborted' : 'expired'; this.stats[code]++;
      entry.reject(new AdmissionError(code)); this.drain(); return;
    }
    this.active++; this.stats.started++;
    this.stats.peakActive = Math.max(this.stats.peakActive, this.active);
    // Calling code may abandon its response; only settled origin work releases a permit.
    Promise.resolve().then(entry.task).then(value => {
      this.stats.completed++; entry.resolve(value);
    }, error => { this.stats.failed++; entry.reject(error); }).finally(() => { this.active--; this.drain(); });
  }

  drain() { while (!this.closed && this.active < this.concurrency && this.queue.length) this.start(this.queue.shift()); }

  close() {
    this.closed = true;
    for (const entry of this.queue.splice(0)) { this.clean(entry); entry.reject(new AdmissionError('closed')); }
  }

  snapshot() { return { ...this.stats, active: this.active, pending: this.queue.length }; }
}
