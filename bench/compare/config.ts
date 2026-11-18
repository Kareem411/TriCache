export const PROVIDERS = ['tricache-2tier', 'tricache-3tier', 'tricache-2tier-expanded', 'bentocache', 'cache-manager', 'node-redis-csc', 'tricache-3tier-verified', 'tricache-3tier-repeat'] as const;
export const PROFILES = ['hot', 'pressure', 'scan', 'churn', 'cold', 'shift'] as const;
export type Provider = typeof PROVIDERS[number];
export type Profile = typeof PROFILES[number];

export interface CompareConfig {
  quick: boolean;
  verifiedSpillStudy: 'none' | 'all' | 'repeat-pilot';
  cpuProfile: boolean;
  spillShadow: boolean;
  spillShadowCalibration: boolean;
  spillShadowExploration: boolean;
  spillShadowPhaseSnapshots: boolean;
  spillShadowMaxTracked: number;
  spillShadowWindowMs: number;
  providers: Provider[];
  profiles: Profile[];
  repetitions: number;
  requests: number;
  rate: number;
  concurrency: number;
  seed: number;
  l1Entries: number;
  l1Bytes: number;
  diskBytes: number;
  payloadBytes: number;
  ttlMs: number;
  originDelayMs: number;
  appMemoryBytes: number;
  redisMemoryBytes: number;
  heapMb: number;
  sampleMs: number;
  requestTimeoutMs: number;
  output: string;
  redisImage: string;
  skipBuild: boolean;
}

export const MiB = 1024 * 1024;
export const DEFAULT_CONFIG: CompareConfig = {
  quick: false, verifiedSpillStudy: 'none', cpuProfile: false, spillShadow: false, spillShadowCalibration: false,
  spillShadowExploration: false, spillShadowPhaseSnapshots: false, spillShadowMaxTracked: 1024, spillShadowWindowMs: 5000,
  providers: PROVIDERS.filter(provider => provider !== 'tricache-3tier-verified' && provider !== 'tricache-3tier-repeat'), profiles: ['hot', 'pressure', 'churn'],
  repetitions: 3, requests: 5000, rate: 1000, concurrency: 16, seed: 0xdeadbeef,
  l1Entries: 256, l1Bytes: MiB, diskBytes: 8 * MiB, payloadBytes: 2048,
  ttlMs: 60000, originDelayMs: 8, appMemoryBytes: 192 * MiB,
  redisMemoryBytes: 128 * MiB, heapMb: 96, sampleMs: 50,
  requestTimeoutMs: 10000, output: 'bench/results',
  redisImage: 'redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe', skipBuild: false,
};

const NUMERIC_FLAGS: Record<string, keyof CompareConfig> = {
  repetitions: 'repetitions', requests: 'requests', rate: 'rate', concurrency: 'concurrency', seed: 'seed',
  'l1-entries': 'l1Entries', 'l1-bytes': 'l1Bytes', 'disk-bytes': 'diskBytes', 'payload-bytes': 'payloadBytes',
  'ttl-ms': 'ttlMs', 'origin-delay-ms': 'originDelayMs', 'app-memory-bytes': 'appMemoryBytes',
  'redis-memory-bytes': 'redisMemoryBytes', 'heap-mb': 'heapMb', 'sample-ms': 'sampleMs', 'request-timeout-ms': 'requestTimeoutMs',
  'spill-shadow-max-tracked': 'spillShadowMaxTracked', 'spill-shadow-window-ms': 'spillShadowWindowMs',
};

export function parseConfig(args: string[]): CompareConfig {
  const quick = args.includes('--quick');
  const config: CompareConfig = { ...DEFAULT_CONFIG, providers: [...DEFAULT_CONFIG.providers], profiles: [...DEFAULT_CONFIG.profiles] };
  if (quick) Object.assign(config, { quick: true, repetitions: 1, requests: 600, rate: 200, concurrency: 8,
    l1Entries: 64, l1Bytes: 128 * 1024, diskBytes: MiB, payloadBytes: 1024, profiles: ['hot', 'pressure'] });
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--quick') continue;
    if (argument === '--verified-spill-study') { config.verifiedSpillStudy = 'all'; continue; }
    if (argument === '--verified-spill-repeat-pilot') { config.verifiedSpillStudy = 'repeat-pilot'; continue; }
    if (argument === '--cpu-profile') { config.cpuProfile = true; continue; }
    if (argument === '--spill-shadow') { config.spillShadow = true; continue; }
    if (argument === '--spill-shadow-calibration') { config.spillShadowCalibration = true; continue; }
    if (argument === '--spill-shadow-exploration') { config.spillShadowExploration = true; continue; }
    if (argument === '--spill-shadow-phase-snapshots') { config.spillShadowPhaseSnapshots = true; continue; }
    if (argument === '--skip-build') { config.skipBuild = true; continue; }
    if (!argument.startsWith('--')) throw new Error(`Unexpected argument: ${argument}`);
    const equal = argument.indexOf('=');
    const flag = argument.slice(2, equal < 0 ? undefined : equal);
    const value = equal < 0 ? args[++index] : argument.slice(equal + 1);
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${flag}`);
    if (Object.hasOwn(NUMERIC_FLAGS, flag)) {
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 0) throw new Error(`--${flag} must be a non-negative integer`);
      Object.assign(config, { [NUMERIC_FLAGS[flag]]: number });
    } else if (flag === 'providers') config.providers = parseNames(value, PROVIDERS, flag);
    else if (flag === 'profiles') config.profiles = parseNames(value, PROFILES, flag);
    else if (flag === 'output') config.output = value;
    else if (flag === 'redis-image') config.redisImage = value;
    else throw new Error(`Unknown option: --${flag}`);
  }
  for (const key of ['repetitions', 'requests', 'concurrency', 'l1Entries', 'l1Bytes', 'diskBytes', 'payloadBytes', 'ttlMs', 'appMemoryBytes', 'redisMemoryBytes', 'heapMb', 'sampleMs', 'requestTimeoutMs'] as const) {
    if (config[key] <= 0) throw new Error(`${key} must be positive`);
  }
  if (config.repetitions > 20 || config.requests > 100000 || config.concurrency > 128 || config.l1Entries > 100000 || config.payloadBytes > 65536) {
    throw new Error('Benchmark limits exceeded (20 repetitions, 100,000 requests/entries, 128 concurrency, 64KiB payload)');
  }
  if (config.seed > 0xffffffff || config.sampleMs < 10 || config.ttlMs < 1000 || config.requestTimeoutMs > 120000) throw new Error('Invalid seed, sampling interval, TTL, or timeout');
  if (config.rate > 100000 || config.rate && config.requests / config.rate > 300) throw new Error('Offered load must fit a bounded, at-most-five-minute trial');
  if (config.l1Bytes < 2 * (config.payloadBytes + 512)) throw new Error('L1 budget must fit at least two payloads plus envelope headroom');
  if (config.heapMb * MiB >= config.appMemoryBytes) throw new Error('Application memory must exceed the V8 heap limit to leave native/tmpfs headroom');
  if (config.spillShadowMaxTracked < 1 || config.spillShadowMaxTracked > 4096 || config.spillShadowWindowMs < 100 || config.spillShadowWindowMs > 300000) {
    throw new Error('Spill shadow limits: 1–4096 tracked entries and 100–300000ms observation window');
  }
  if (!config.spillShadow && args.some(argument => argument.startsWith('--spill-shadow-'))) throw new Error('Spill shadow settings require --spill-shadow');
  if (config.spillShadowExploration && !config.spillShadowCalibration) throw new Error('Spill shadow exploration requires --spill-shadow-calibration');
  if (config.spillShadow && !config.providers.includes('tricache-3tier')) throw new Error('--spill-shadow requires tricache-3tier in the provider list');
  if (config.providers.includes('tricache-3tier-verified') && config.verifiedSpillStudy === 'none') throw new Error('Verified provider requires a verified spill study flag');
  if (config.providers.includes('tricache-3tier-repeat') && config.verifiedSpillStudy !== 'repeat-pilot') throw new Error('Repeat provider requires --verified-spill-repeat-pilot');
  if (config.verifiedSpillStudy !== 'none' && (config.cpuProfile || config.spillShadow || config.providers.some(provider => !provider.startsWith('tricache-')) ||
      (config.verifiedSpillStudy === 'all' ? !config.providers.includes('tricache-3tier-verified')
        : !config.providers.includes('tricache-3tier-repeat') || !config.providers.includes('tricache-3tier-verified')))) {
    throw new Error('Verified study requires its enforcing provider and TriCache-only controls, without profiling/shadow');
  }
  return config;
}

function parseNames<T extends string>(text: string, names: readonly T[], flag: string): T[] {
  const values = text.split(',');
  if (!values.length || new Set(values).size !== values.length || values.some(value => !names.includes(value as T))) throw new Error(`Invalid --${flag}: ${text}`);
  return values as T[];
}

export function entryLimit(config: CompareConfig, expanded = false): number {
  const bytes = config.l1Bytes + (expanded ? config.diskBytes : 0);
  const requested = config.l1Entries + (expanded ? Math.floor(config.diskBytes / (config.payloadBytes + 512)) : 0);
  return Math.max(2, Math.min(requested, Math.floor(bytes / (config.payloadBytes + 512))));
}

export function providerOrder(providers: Provider[], repetition: number, profileIndex: number): Provider[] {
  const order = repetition % 2 ? [...providers].reverse() : [...providers];
  const offset = (repetition + profileIndex) % order.length;
  return [...order.slice(offset), ...order.slice(0, offset)];
}

/** Fresh Redis containers provide isolation; paired keys must hash identically across adapters. */
export function trialNamespace(profile: Profile, repetition: number, traceHash: string): string {
  return `bench-${profile}-${repetition}-${traceHash.slice(0, 16)}`;
}
