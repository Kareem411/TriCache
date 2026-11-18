import { Agent, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  response.end(body);
}

export async function readJson(request: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) throw new Error('Request body limit exceeded');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export function makeAgent(concurrency = 16): Agent { return new Agent({ keepAlive: true, maxSockets: concurrency }); }

export function fetchJson<T>(url: string, token: string, options: { method?: string; body?: unknown; timeoutMs?: number; agent?: Agent } = {}): Promise<{ status: number; body: T }> {
  const target = new URL(url);
  if (target.protocol !== 'http:') throw new Error('Benchmark endpoints must use HTTP on the isolated local network');
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const outgoing = request(target, { method: options.method ?? 'GET', agent: options.agent,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }) },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10000) }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { outgoing.destroy(new Error('Response body limit exceeded')); return; }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as T }); }
        catch (error) { reject(error); }
      });
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

export async function checkedJson<T>(url: string, token: string, options?: Parameters<typeof fetchJson>[2]): Promise<T> {
  const response = await fetchJson<T>(url, token, options);
  if (response.status !== 200) throw new Error(`Benchmark endpoint returned HTTP ${response.status}`);
  return response.body;
}
