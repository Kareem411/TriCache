export const operations = ['get', 'gets', 'set', 'add', 'replace', 'cas', 'append', 'prepend', 'delete', 'incr', 'decr'] as const;
type Operation = typeof operations[number];

interface Row {
  second: number;
  key: string;
  keyBytes: number;
  valueBytes: number;
  operation: Operation;
  ttl: number;
}

export function parseRow(line: string, lineNumber: number): Row {
  const fields = line.split(',');
  const [time, key, keyLength, valueLength, client, operation, ttlSeconds] = fields;
  const invalid = () => new Error(`Invalid Twitter CSV at row ${lineNumber}`);
  if (fields.length !== 7 || !key || /[\s"]/u.test(key) || !client || /[\s"]/u.test(client) ||
      !operations.includes(operation as Operation)) throw invalid();
  const integer = (value: string, max: number) => {
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed > max) throw invalid();
    return parsed;
  };
  const second = integer(time, 0xffff_ffff);
  const ttl = integer(ttlSeconds, 0x7fff_ffff);
  const keyBytes = integer(keyLength, 0xffff);
  const valueBytes = integer(valueLength, 0x7fff_ffff);
  if (second + ttl > 0xffff_ffff || keyBytes + valueBytes < 1) throw invalid();
  return { second, key, keyBytes, valueBytes, operation: operation as Operation, ttl };
}

export interface TraceWindow { start: number; measure: number; end: number }
export type MutationModel = 'invalidate' | 'overwrite';
export const capacities = [256 * 1024, 1024 ** 2, 4 * 1024 ** 2, 16 * 1024 ** 2] as const;

export function projectWindow(rows: readonly Row[], window: TraceWindow, model: MutationModel) {
  if (![window.start, window.measure, window.end].every(Number.isSafeInteger) || window.start < 0 ||
      window.start >= window.measure || window.measure >= window.end || window.end - window.start > 600) {
    throw new Error('Expected a bounded window with a nonempty warmup and measurement interval');
  }
  const ids = new Map<string, number>();
  const measuredReadKeys = new Set<number>();
  const known = new Map<number, { bytes: number; expiry: number }>();
  const expirations = new Map<number, number[]>();
  const operationsMeasured = Object.fromEntries(operations.map(op => [op, 0])) as Record<Operation, number>;
  const valueSizes: number[] = [], ttls: number[] = [], lines: string[] = [];
  const objectSizeLimits = capacities.map(bytes => ({ bytes, wtinyLfuAboveWindow: 0, s3fifoAtOrAboveSmallQueue: 0, aboveTotal: 0 }));
  let reads = 0, zeroReads = 0, zeroReadBytes = 0, unknownTtlReads = 0, sizeChanges = 0, warmupRows = 0;
  let readBytes = 0, measuredRows = 0, assumedWrites = 0, expiredKeys = 0;
  let warmupKeys = 0, readKeysAbsentFromWarmup = 0, readsOfKeysAbsentFromWarmup = 0;
  let nextExpirySecond = window.start;
  const emit = (op: 'r' | 'm' | 'w' | 'd', second: number, id: number, bytes: number) => {
    lines.push(`${Number(second >= window.measure)},${op},${second},${id},${bytes}\n`);
  };
  const expireThrough = (second: number) => {
    for (; nextExpirySecond <= second; nextExpirySecond++) {
      for (const id of expirations.get(nextExpirySecond) ?? []) {
        const current = known.get(id);
        if (current?.expiry !== nextExpirySecond) continue;
        emit('d', nextExpirySecond, id, current.bytes);
        known.delete(id);
        if (nextExpirySecond >= window.measure) expiredKeys++;
      }
      expirations.delete(nextExpirySecond);
    }
  };

  for (const row of rows) {
    if (row.second < window.start || row.second >= window.end) continue;
    if (row.second < nextExpirySecond - 1) throw new Error('Expected timestamp-ordered trace rows');
    // All policies see the same expiry removals, even for keys with no later reads.
    expireThrough(row.second);
    const measured = row.second >= window.measure;
    if (measured) { operationsMeasured[row.operation]++; measuredRows++; } else warmupRows++;
    let id = ids.get(row.key);
    if (id === undefined) {
      id = ids.size + 1;
      ids.set(row.key, id);
      if (!measured) warmupKeys++;
    }
    const bytes = row.keyBytes + row.valueBytes;

    if (row.operation === 'get' || row.operation === 'gets') {
      if (measured) {
        reads++;
        readBytes += bytes;
        if (id > warmupKeys) {
          readsOfKeysAbsentFromWarmup++;
          if (!measuredReadKeys.has(id)) readKeysAbsentFromWarmup++;
        }
        measuredReadKeys.add(id);
      }
      if (!row.valueBytes) {
        emit('m', row.second, id, bytes);
        known.delete(id);
        if (measured) { zeroReads++; zeroReadBytes += bytes; }
        continue;
      }
      const previous = known.get(id);
      const resized = previous !== undefined && previous.bytes !== bytes;
      if (resized) {
        emit('d', row.second, id, previous.bytes);
        known.delete(id);
      }
      const current = known.get(id);
      emit('r', row.second, id, bytes);
      if (measured) {
        valueSizes.push(row.valueBytes);
        if (!current || current.expiry < 0) unknownTtlReads++;
        if (resized) sizeChanges++;
        for (const cap of objectSizeLimits) {
          if (bytes > Math.floor(cap.bytes * 0.01)) cap.wtinyLfuAboveWindow++;
          if (bytes >= Math.floor(cap.bytes * 0.10)) cap.s3fifoAtOrAboveSmallQueue++;
          if (bytes > cap.bytes) cap.aboveTotal++;
        }
      }
      // Remember the observed size. A missing write leaves expiry unknown.
      if (!current) known.set(id, { bytes, expiry: -1 });
      continue;
    }

    const isSet = row.operation === 'set';
    const assumeOverwrite = model === 'overwrite' && ['add', 'replace', 'cas'].includes(row.operation);
    if (measured && row.ttl > 0) ttls.push(row.ttl);
    if ((isSet || assumeOverwrite) && row.valueBytes > 0) {
      const expiry = row.ttl ? row.second + row.ttl : 0;
      known.set(id, { bytes, expiry });
      if (expiry > 0 && expiry < window.end) {
        const bucket = expirations.get(expiry) ?? [];
        bucket.push(id);
        expirations.set(expiry, bucket);
      }
      emit('w', row.second, id, bytes);
      if (measured && assumeOverwrite) assumedWrites++;
    } else {
      known.delete(id);
      emit('d', row.second, id, bytes);
    }
  }
  expireThrough(window.end - 1);
  if (!warmupRows || !reads) throw new Error('Trace window needs warmup rows and measured reads');
  const summary = (values: number[]) => {
    values.sort((a, b) => a - b);
    const at = (p: number) => values[Math.ceil(values.length * p) - 1] ?? null;
    return { count: values.length, p50: at(0.5), p95: at(0.95), max: at(1) };
  };
  return { csv: lines.join(''), stats: { window, model, warmupRows, measuredRows, events: lines.length, reads, readBytes,
    zeroReads, zeroReadBytes, unknownTtlReads, sizeChanges, expiredKeys, assumedWrites, operationsMeasured,
    warmupKeys, measuredReadKeys: measuredReadKeys.size, readKeysAbsentFromWarmup, readsOfKeysAbsentFromWarmup,
    nonzeroReadValueBytes: summary(valueSizes), positiveWriteTtlSeconds: summary(ttls), objectSizeLimits } };
}
