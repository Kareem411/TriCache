import { fork } from 'node:child_process';

// One message listener and a bounded pending map per owned process. Late replies
// cannot satisfy a different request, including after a request has timed out.
export class ProbeReplica {
  constructor(file, args, { startupMs = 10000, replyMs = 10000, exitMs = 3000, ...forkOptions } = {}) {
    this.replyMs = replyMs;
    this.exitMs = exitMs;
    this.pending = new Map();
    this.sequence = 0;
    this.child = fork(file, args, { execArgv: [], ...forkOptions });
    this.closed = new Promise(resolve => {
      this.child.once('close', (code, signal) => {
        this.exit = { pid: this.child.pid, code, signal };
        this.fail(new Error(`Replica exited: code=${code}, signal=${signal}`));
        resolve(this.exit);
      });
    });
    this.child.on('error', error => this.fail(error));
    this.child.on('disconnect', () => this.fail(new Error('Replica IPC disconnected')));
    this.ready = new Promise((resolve, reject) => {
      this.startup = { resolve, reject, timer: setTimeout(() => this.fail(new Error('Replica startup timed out')), startupMs) };
    });
    // The caller may still be registering ownership when a spawn fails.
    this.ready.catch(() => {});
    this.child.on('message', message => {
      if (!message || typeof message !== 'object') return;
      if (message.ready === true && this.startup) {
        clearTimeout(this.startup.timer);
        this.startup.resolve();
        this.startup = null;
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message);
    });
  }

  fail(error) {
    this.failure ??= error;
    if (this.startup) {
      clearTimeout(this.startup.timer);
      this.startup.reject(error);
      this.startup = null;
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async call(op, key) {
    await this.ready;
    if (this.failure) throw this.failure;
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Replica reply timed out: ${op} (${id})`));
      }, this.replyMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.send({ id, op, key }, error => {
        if (error) this.fail(error);
      });
    });
  }

  async waitForExit(timeout = this.exitMs) {
    let timer;
    try {
      return await Promise.race([this.closed, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Replica exit timed out')), timeout);
      })]);
    } finally { clearTimeout(timer); }
  }

  async stop() {
    if (this.failure) throw this.failure;
    this.child.send({ id: ++this.sequence, op: 'stop' }, error => { if (error) this.fail(error); });
    const result = await this.waitForExit();
    if (result.code !== 0) throw new Error(`Replica stopped unsuccessfully: ${JSON.stringify(result)}`);
    return result;
  }

  async terminate() {
    if (!this.exit) {
      this.child.kill('SIGTERM');
      try { await this.waitForExit(); }
      catch {
        this.child.kill('SIGKILL');
        await this.waitForExit();
      }
    }
    return this.exit;
  }
}
