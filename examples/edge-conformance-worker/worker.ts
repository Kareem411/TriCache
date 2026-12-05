import { CloudflareKVAdapter, CloudflareDOStorageAdapter } from '../../src/edge';
import { runEdgeStorageConformance } from '../../scripts/lib/edge-conformance';

interface Env {
  CONFORMANCE_TOKEN: string;
  TEST_KV: ConstructorParameters<typeof CloudflareKVAdapter>[0];
  TEST_DO: { get(id: unknown): { fetch(request: Request): Promise<Response> }; idFromName(name: string): unknown };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'POST' || !env.CONFORMANCE_TOKEN || request.headers.get('Authorization') !== `Bearer ${env.CONFORMANCE_TOKEN}`) {
      return new Response('Unauthorized', { status: 401 });
    }
    try {
      if (new URL(request.url).pathname === '/do') return env.TEST_DO.get(env.TEST_DO.idFromName('conformance')).fetch(request);
      const result = await runEdgeStorageConformance(new CloudflareKVAdapter(env.TEST_KV));
      return Response.json({ platform: 'cloudflare-kv-live', ...result });
    } catch { return Response.json({ passed: false, scope: 'provider check failed; inspect private logs' }, { status: 500 }); }
  },
};

export class ConformanceObject {
  constructor(private state: { storage: ConstructorParameters<typeof CloudflareDOStorageAdapter>[0] }) {}
  async fetch(): Promise<Response> {
    const result = await runEdgeStorageConformance(new CloudflareDOStorageAdapter(this.state.storage));
    return Response.json({ platform: 'cloudflare-do-live', ...result });
  }
}
