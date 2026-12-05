import { describe, expect, it, vi } from 'vitest';
import { closeRedisProbe, connectRedisProbe } from './helpers/redis-probe.js';

function makeProbe(isOpen: boolean, error?: Error) {
  const probe = {
    isOpen,
    connect: vi.fn(async () => {
      if (error) throw error;
      probe.isOpen = true;
    }),
    destroy: vi.fn(() => {
      if (!probe.isOpen) throw new Error('The client is closed');
      probe.isOpen = false;
    }),
  };
  return probe;
}

describe('Live-Redis fixture probe lifecycle', () => {
  it('keeps a successful connection open for the integration tests', async () => {
    const probe = makeProbe(false);
    expect(await connectRedisProbe(probe, true)).toBe(true);
    expect(probe.isOpen).toBe(true);
    expect(probe.destroy).not.toHaveBeenCalled();
  });

  it('skips an absent optional backend without destroying an already-closed client', async () => {
    const probe = makeProbe(false, new Error('ECONNREFUSED'));
    expect(await connectRedisProbe(probe, false)).toBe(false);
    expect(probe.destroy).not.toHaveBeenCalled();
  });

  it('closes a still-open socket after an optional connection failure', async () => {
    const probe = makeProbe(true, new Error('Handshake failed'));
    expect(await connectRedisProbe(probe, false)).toBe(false);
    expect(probe.destroy).toHaveBeenCalledTimes(1);
    expect(probe.isOpen).toBe(false);
  });

  it('reports a required backend failure instead of masking it with a cleanup error', async () => {
    const error = new Error('ECONNREFUSED');
    const probe = makeProbe(false, error);
    const result = connectRedisProbe(probe, true);
    await expect(result).rejects.toThrow('Required integration Redis is unreachable; verify TEST_REDIS_URL');
    await expect(result).rejects.toMatchObject({ cause: error });
    expect(probe.destroy).not.toHaveBeenCalled();
  });

  it('closes a still-open socket when a required backend fails', async () => {
    const probe = makeProbe(true, new Error('Handshake failed'));
    await expect(connectRedisProbe(probe, true)).rejects.toThrow('Required integration Redis is unreachable');
    expect(probe.destroy).toHaveBeenCalledTimes(1);
    expect(probe.isOpen).toBe(false);
  });

  it('makes repeated teardown safe after the client has closed', () => {
    const probe = makeProbe(true);
    closeRedisProbe(probe);
    closeRedisProbe(probe);
    expect(probe.destroy).toHaveBeenCalledTimes(1);
  });
});
