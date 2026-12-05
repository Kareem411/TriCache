import { positiveLimit } from './work-limits.js';

export interface SnapshotTransferOptions {
  /** Maximum downloaded snapshot bytes, enforced while streaming. Default: 220 MiB. */
  maxBytes?: number;
  /** Deadline covering the request and response body. Default: 30 seconds. */
  timeoutMs?: number;
}

export interface SnapshotRequestOptions {
  /** Cancel transport work, for example when the owning cache is destroyed. */
  signal?: AbortSignal;
}

export async function snapshotRequest<T>(
  options: SnapshotTransferOptions,
  request: SnapshotRequestOptions | undefined,
  work: (signal: AbortSignal, maxBytes: number) => Promise<T>,
): Promise<T> {
  const maxBytes = positiveLimit(options.maxBytes, 220 * 1024 * 1024, 'maxBytes');
  const timeoutMs = positiveLimit(options.timeoutMs, 30_000, 'timeoutMs');
  const controller = new AbortController();
  const abort = () => controller.abort(request?.signal?.reason);
  request?.signal?.addEventListener('abort', abort, { once: true });
  if (request?.signal?.aborted) abort();
  const timer = setTimeout(() => controller.abort(new Error('Snapshot request timed out')), timeoutMs);
  let stopWaiting!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    stopWaiting = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', stopWaiting, { once: true });
  });
  try {
    controller.signal.throwIfAborted();
    return await Promise.race([work(controller.signal, maxBytes), cancelled]);
  } finally {
    clearTimeout(timer);
    request?.signal?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', stopWaiting);
  }
}

/** Cancel unused error/404/upload bodies without buffering them. */
export function discardSnapshotResponse(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

export async function readSnapshotResponse(response: Response, signal: AbortSignal, maxBytes: number): Promise<Buffer> {
  const advertised = response.headers.get('content-length');
  if (advertised !== null && Number(advertised) > maxBytes) {
    discardSnapshotResponse(response);
    throw new Error('Snapshot exceeds size limit');
  }
  // The deadline can expire after fetch resolves but before this body is read.
  // Release the already-received body instead of leaking it uncancelled.
  if (signal.aborted) {
    discardSnapshotResponse(response);
    signal.throwIfAborted();
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Snapshot exceeds size limit');
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
