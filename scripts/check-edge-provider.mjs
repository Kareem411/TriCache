#!/usr/bin/env node
// Node 24 tooling; no provider resources or credentials are created or discovered.
import { runEdgeStorageConformance } from './lib/edge-conformance.ts';

if (!process.argv.includes('--confirm-disposable')) {
  console.error('Provide --confirm-disposable and dedicated TRICACHE_CONFORMANCE_UPSTASH_URL/TOKEN for a disposable test database.');
  process.exitCode = 2;
} else {
  const url = process.env.TRICACHE_CONFORMANCE_UPSTASH_URL;
  const token = process.env.TRICACHE_CONFORMANCE_UPSTASH_TOKEN;
  if (!url || !token) {
    console.error('Live Upstash conformance not run: dedicated test URL/token are missing. No pass is recorded.');
    process.exitCode = 2;
  } else {
    try {
      const { UpstashRedisAdapter } = await import('../dist/edge/index.js');
      const result = await runEdgeStorageConformance(new UpstashRedisAdapter({ url, token }));
      console.log(JSON.stringify({ provider: 'upstash-live', ...result }, null, 2));
    } catch {
      // Provider errors can echo URLs, credentials or payloads. Keep console output redacted.
      console.error('Live Upstash conformance failed. Inspect the disposable provider privately; no success is claimed.');
      process.exitCode = 1;
    }
  }
}
