import { WorkLimit, positiveLimit } from './utils/work-limits.js';

export interface OriginCapacityOptions {
  /** Per-process physical work budget. Batch fills reserve one slot per unique owned key. */
  maxConcurrent: number;
}

export interface OriginRunOptions {
  signal?: AbortSignal;
  /** Caller deadline in milliseconds; zero rejects before starting work. */
  timeoutMs?: number;
  /** Conservative work cost; defaults to one. No queue or implicit retry. */
  weight?: number;
}

export interface OriginCapacityMetrics {
  active: number;
  capacity: number;
  rejected: number;
  started: number;
  completed: number;
  cancelled: number;
  timedOut: number;
  closed: boolean;
}

/** Share one instance across cache loaders and the direct-origin route for the same origin. */
export class OriginCapacityLimiter {
  private readonly work: WorkLimit;
  private readonly pending = new Set<(reason: unknown) => void>();
  private closed = false;
  private started = 0;
  private completed = 0;
  private cancelled = 0;
  private timedOut = 0;

  constructor(options: OriginCapacityOptions) {
    this.work = new WorkLimit(positiveLimit(options?.maxConcurrent, 1024, 'maxConcurrent'), 'shared origin work');
  }

  async run<T>(origin: (signal: AbortSignal) => T | PromiseLike<T>, options: OriginRunOptions = {}): Promise<T> {
    if (typeof origin !== 'function') throw new TypeError('Origin work must be a function');
    const { signal, timeoutMs, weight = 1 } = options;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)) {
      throw new RangeError('timeoutMs must be finite and between 0 and 2147483647');
    }
    if (this.closed) throw new Error('Origin capacity limiter is closed');
    if (signal?.aborted) { this.cancelled++; throw signal.reason ?? new DOMException('Origin caller cancelled', 'AbortError'); }
    if (timeoutMs === 0) { this.timedOut++; throw new DOMException('Origin request deadline exceeded', 'TimeoutError'); }
    const release = this.work.acquire(weight);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandon!: (reason: unknown) => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abandon = reason => {
        if (controller.signal.aborted) return;
        // Reject the wait before signalling a cooperative origin that may settle synchronously.
        reject(reason);
        controller.abort(reason);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onCallerAbort);
      };
    });
    const onCallerAbort = () => {
      if (controller.signal.aborted) return;
      this.cancelled++;
      abandon(signal?.reason ?? new DOMException('Origin caller cancelled', 'AbortError'));
    };
    const onClose = (reason: unknown) => {
      if (controller.signal.aborted) return;
      this.cancelled++;
      abandon(reason);
    };
    this.pending.add(onClose);
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (controller.signal.aborted) return;
        this.timedOut++;
        abandon(new DOMException('Origin request deadline exceeded', 'TimeoutError'));
      }, Math.ceil(timeoutMs));
    }

    this.started++;
    let physical: Promise<T>;
    try { physical = Promise.resolve(origin(controller.signal)); }
    catch (error) { physical = Promise.reject(error); }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
      this.pending.delete(onClose);
      release();
      this.completed++;
    };
    // This handler remains attached after the caller abandons its wait. Only
    // physical settlement releases capacity and observes a late rejection.
    const settled = physical.then(value => { finish(); return value; }, error => { finish(); throw error; });
    return Promise.race([settled, cancelled]);
  }

  /** Reject new work and signal active origins. Ignored cancellation still occupies capacity. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const reason = new DOMException('Origin capacity limiter is closed', 'AbortError');
    for (const abort of this.pending) abort(reason);
  }

  metrics(): OriginCapacityMetrics {
    return { ...this.work.metrics(), started: this.started, completed: this.completed,
      cancelled: this.cancelled, timedOut: this.timedOut, closed: this.closed };
  }

  /** Export once per shared origin budget, separately from per-namespace cache series. */
  toPrometheusText(prefix = 'tricache_origin'): string {
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(prefix)) throw new TypeError('Invalid Prometheus metric prefix');
    const metrics = this.metrics();
    const lines: string[] = [];
    for (const [suffix, value, type, help] of [
      ['active', metrics.active, 'gauge', 'Reserved physical origin work slots'],
      ['capacity', metrics.capacity, 'gauge', 'Configured physical origin work capacity'],
      ['closed', metrics.closed ? 1 : 0, 'gauge', 'Origin budget is closed to new work'],
      ['rejections_total', metrics.rejected, 'counter', 'Origin admissions rejected at capacity'],
      ['started_total', metrics.started, 'counter', 'Physical origin invocations started'],
      ['completed_total', metrics.completed, 'counter', 'Physical origin invocations settled'],
      ['cancelled_total', metrics.cancelled, 'counter', 'Origin waits cancelled by callers or shutdown'],
      ['timeouts_total', metrics.timedOut, 'counter', 'Origin waits rejected by their deadline'],
    ] as const) {
      const name = `${prefix}_${suffix}`;
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${value}`);
    }
    return lines.join('\n') + '\n';
  }
}
