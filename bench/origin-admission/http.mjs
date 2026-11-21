import { request, Agent } from 'node:http';

export const agent = new Agent({ keepAlive: true, maxSockets: 2048, maxFreeSockets: 256 });
export function json(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value));
}
export async function body(request) {
  const chunks = []; let length = 0;
  for await (const chunk of request) { length += chunk.length; if (length > 2 * 1024 ** 2) throw new Error('Body too large'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}
export function call(url, token, { method = 'GET', data, timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = data === undefined ? undefined : JSON.stringify(data);
    const req = request(url, { method, agent, headers: { authorization: `Bearer ${token}`,
      ...(payload && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }) } }, response => {
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > 8 * 1024 ** 2) req.destroy(new Error('Response too large')); else chunks.push(chunk); });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve({ status: response.statusCode, value: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch { reject(new Error('Invalid JSON response')); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('hard-timeout')), timeoutMs);
    req.on('close', () => clearTimeout(timer)); req.on('error', reject);
    if (payload) req.write(payload); req.end();
  });
}
export async function checked(url, token, options) {
  const result = await call(url, token, options);
  if (result.status !== 200) throw new Error(`${url}: HTTP ${result.status}: ${JSON.stringify(result.value)}`);
  return result.value;
}
export const payload = key => ({ key, version: 1, body: 'x'.repeat(256) });
