import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProbeReplica } from '../bench/compare/probe-replica.mjs';

const fixture = fileURLToPath(new URL('./fixtures/rehearsal-child.mjs', import.meta.url));
const options = { startupMs: 1000, replyMs: 150, exitMs: 150, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] };
async function cleanup(child) {
  const exit = await child.terminate();
  if (exit.pid) assert.throws(() => process.kill(exit.pid, 0), { code: 'ESRCH' });
  assert.equal(child.pending.size, 0);
}

for (const mode of ['startup-crash', 'startup-stall']) {
  test(`bounds ${mode} and awaits cleanup`, { timeout: 5000 }, async () => {
    const child = new ProbeReplica(fixture, [mode], options);
    try { await assert.rejects(child.ready, /exited|disconnected|startup timed out/); }
    finally { await cleanup(child); }
  });
}

test('handles a spawn error without an unhandled rejection', { timeout: 5000 }, async () => {
  const child = new ProbeReplica(fixture, [], { ...options, execPath: `${fixture}.missing` });
  try { await assert.rejects(child.ready, /ENOENT/); }
  finally { await cleanup(child); }
});

test('correlates concurrent replies and ignores a late timed-out reply', { timeout: 5000 }, async () => {
  const child = new ProbeReplica(fixture, [], options);
  try {
    await child.ready;
    const slow = child.call('read', '80'), fast = child.call('read', '5');
    assert.equal((await fast).value, '5');
    assert.equal((await slow).value, '80');
    await assert.rejects(child.call('read', '200'), /reply timed out/);
    // The previous reply arrives while this request is pending.
    assert.equal((await child.call('read', '100')).value, '100');
    assert.equal((await child.stop()).code, 0);
  } finally { await cleanup(child); }
});

for (const op of ['stall', 'crash']) {
  test(`bounds a ${op} during a request`, { timeout: 5000 }, async () => {
    const child = new ProbeReplica(fixture, [], options);
    try {
      await child.ready;
      await assert.rejects(child.call(op), /reply timed out|exited|disconnected/);
    } finally { await cleanup(child); }
  });
}

for (const mode of ['exit-stall', 'ignore-term']) {
  test(`bounds ${mode} and forces termination when needed`, { timeout: 5000 }, async () => {
    const child = new ProbeReplica(fixture, [mode], options);
    try {
      await child.ready;
      await assert.rejects(child.stop(), /exit timed out/);
    } finally { await cleanup(child); }
  });
}
