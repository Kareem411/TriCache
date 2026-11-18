/** Minimal probe contract so connection-failure cleanup can be tested without Redis. */
export interface RedisProbe {
  readonly isOpen: boolean;
  connect(): Promise<unknown>;
  destroy(): void;
}

export function closeRedisProbe(probe: RedisProbe): void {
  if (probe.isOpen) probe.destroy();
}

/** Optional local Redis may be absent; an explicitly required backend must fail loudly. */
export async function connectRedisProbe(probe: RedisProbe, required: boolean): Promise<boolean> {
  try {
    await probe.connect();
    return true;
  } catch (error) {
    closeRedisProbe(probe);
    if (required) {
      throw new Error('Required integration Redis is unreachable; verify TEST_REDIS_URL', { cause: error });
    }
    return false;
  }
}
