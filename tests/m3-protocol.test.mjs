import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkM3Protocol, validateM3Protocol } from '../bench/compare/m3-protocol.mjs';

const proposed = readFileSync(new URL('../bench/compare/m3-local-protocol.proposed.json', import.meta.url));
const fresh = () => JSON.parse(proposed);
const agreementFor = bytes => ({ schemaVersion: 1, scope: 'local-synthetic',
  protocolSha256: createHash('sha256').update(bytes).digest('hex'), agreedByRole: 'workspace-user', agreedAt: '2026-12-02T12:00:00Z' });

test('the proposal is valid for review but cannot pass the agreement gate', () => {
  assert.deepEqual(validateM3Protocol(fresh()), []);
  const report = checkM3Protocol(proposed);
  assert.equal(report.protocolValid, true);
  assert.equal(report.readyForRehearsal, false);
  assert.match(report.agreementErrors.join('\n'), /not been agreed/);
});

test('an agreed local protocol never claims that scenarios, deployment, or M3 passed', () => {
  const report = checkM3Protocol(proposed, agreementFor(proposed));
  assert.equal(report.readyForRehearsal, true);
  assert.equal(report.scenarioMatrixRun, false);
  assert.equal(report.deploymentQualified, false);
  assert.equal(report.milestoneAccepted, false);
});

test('changing a limit or even the exact file bytes invalidates previous agreement', () => {
  const changed = fresh(); changed.limits.healthyRequestP99Ms++;
  for (const bytes of [Buffer.from(JSON.stringify(changed)), Buffer.concat([proposed, Buffer.from('\n')])]) {
    const report = checkM3Protocol(bytes, agreementFor(proposed));
    assert.equal(report.protocolValid, true);
    assert.equal(report.readyForRehearsal, false);
    assert.match(report.agreementErrors.join('\n'), /does not match/);
  }
});

test('rollout overlap must fit fleet physical, connection, memory and CPU budgets', () => {
  const protocol = fresh(); protocol.topology.maxReplicasIncludingOverlap = 4;
  const errors = validateM3Protocol(protocol).join('\n');
  for (const name of ['fleetOriginConcurrency', 'fleetOriginConnections', 'fleetMemoryBytes', 'fleetCpus']) assert.match(errors, new RegExp(name));
});

test('a smaller HTTP connection pool cannot hide queued physical work', () => {
  const protocol = fresh(); protocol.topology.originConnectionsPerReplica = 3;
  assert.match(validateM3Protocol(protocol).join('\n'), /hidden socket queue/);
});

test('memory checks include Redis, the origin, and native headroom beyond heap', () => {
  const protocol = fresh();
  protocol.resources.app.heapMiB = 256;
  protocol.resources.fleetMemoryBytes = 3 * protocol.resources.app.memoryBytes;
  const errors = validateM3Protocol(protocol).join('\n');
  assert.match(errors, /headroom/);
  assert.match(errors, /origin, and Redis/);
});

test('missing, misspelled and unknown fields cannot silently use defaults', () => {
  const protocol = fresh();
  delete protocol.limits.peakFleetOriginAttemptsPerSecond;
  protocol.limits.peakOriginAttemptsPerSecond = 120;
  const errors = validateM3Protocol(protocol).join('\n');
  assert.match(errors, /peakFleetOriginAttemptsPerSecond is required/);
  assert.match(errors, /peakOriginAttemptsPerSecond is unsupported/);
});

test('null, strings, fractions, infinities and unsafe numbers cannot become numeric agreements', () => {
  for (const value of [null, '12', 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const protocol = fresh(); protocol.topology.fleetOriginConcurrency = value;
    assert.match(validateM3Protocol(protocol).join('\n'), /fleetOriginConcurrency must be an integer/);
  }
});

test('correctness, isolation, queue and retry invariants cannot be weakened', () => {
  for (const field of ['unexpectedErrors', 'wrongNamespaceValues', 'forbiddenCachedResponses', 'queuedOriginCallers']) {
    const protocol = fresh(); protocol.limits[field] = 1;
    assert.match(validateM3Protocol(protocol).join('\n'), new RegExp(`${field} must be an integer between 0 and 0`));
  }
  const protocol = fresh(); protocol.workload.automaticRetries = 1;
  assert.match(validateM3Protocol(protocol).join('\n'), /automaticRetries/);
});

test('a partial scenario matrix cannot pass protocol validation', () => {
  for (const mutate of [values => values.slice(1), values => [...values.slice(1), values[1]], values => [...values, 'unreviewed']]) {
    const protocol = fresh(); protocol.scenarios = mutate(protocol.scenarios);
    assert.match(validateM3Protocol(protocol).join('\n'), /every required M3 scenario exactly once/);
  }
});

test('detection and latency limits must be compatible with the selected contract', () => {
  const protocol = fresh();
  protocol.limits.maxStaleMs = 100;
  protocol.limits.invalidationObservationMs = 100;
  protocol.limits.healthyRequestP99Ms = protocol.workload.requestDeadlineMs + 1;
  const errors = validateM3Protocol(protocol).join('\n');
  assert.match(errors, /selected detection window/);
  assert.match(errors, /configured detection deadline/);
  assert.match(errors, /fit the request deadline/);
});

test('a scenario must exceed capacity and keep the strict read contract', () => {
  const protocol = fresh();
  protocol.workload.distinctKeysPerReplica = protocol.topology.originConcurrencyPerReplica;
  assert.match(validateM3Protocol(protocol).join('\n'), /exercise overload/);
  protocol.readContract.rejectCachedReadsOnInvalidationLoss = false;
  assert.match(validateM3Protocol(protocol).join('\n'), /must be true/);
});

test('unsupported scope and invalid agreement records never authorize the local gate', () => {
  for (const change of [{ scope: 'staging' }, { agreedByRole: '' }, { agreedAt: 'not-a-date' }, { agreedAt: '2026-02-30T12:00:00Z' }, { extra: 'unreviewed' }]) {
    assert.equal(checkM3Protocol(proposed, { ...agreementFor(proposed), ...change }).readyForRehearsal, false);
  }
  const protocol = fresh(); protocol.scope = 'staging';
  assert.match(validateM3Protocol(protocol).join('\n'), /does not qualify staging/);
});

test('malformed JSON cannot pass a correctly hashed agreement', () => {
  const bytes = Buffer.from('{broken');
  const report = checkM3Protocol(bytes, agreementFor(bytes));
  assert.equal(report.readyForRehearsal, false);
  assert.deepEqual(report.protocolErrors, ['protocol must contain valid JSON']);
});

test('CLI review, blocked gate and agreed gate run without creating rehearsal artifacts', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'tricache-m3-protocol-'));
  const cli = fileURLToPath(new URL('../scripts/check-m3-protocol.mjs', import.meta.url));
  try {
    const protocol = path.join(directory, 'protocol.json'), agreement = path.join(directory, 'agreement.json');
    writeFileSync(protocol, proposed); writeFileSync(agreement, JSON.stringify(agreementFor(proposed)));
    const run = args => {
      const result = spawnSync(process.execPath, [cli, '--protocol', protocol, ...args], { cwd: directory, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.error, undefined); assert.equal(result.stderr, '');
      return { status: result.status, report: JSON.parse(result.stdout) };
    };
    const review = run(['--review']); assert.equal(review.status, 0); assert.equal(review.report.readyForRehearsal, false);
    const blocked = run([]); assert.equal(blocked.status, 2); assert.equal(blocked.report.readyForRehearsal, false);
    const agreed = run(['--agreement', agreement]); assert.equal(agreed.status, 0); assert.equal(agreed.report.readyForRehearsal, true);
    for (const { report } of [review, blocked, agreed]) assert.equal(report.scenarioMatrixRun, false);
    assert.deepEqual(readdirSync(directory).sort(), ['agreement.json', 'protocol.json']);
    for (const args of [['--unknown'], ['--review', '--review'], ['--agreement'], ['--protocol', protocol]]) assert.equal(run(args).status, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
