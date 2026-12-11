import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Address } from 'viem';
import { currentAuthStatus } from './auth.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { call } from './http.ts';
import { lookup } from './lookup.ts';
import type { ChainState } from './lookup.ts';
import { defaultPorts } from './runtime.ts';
import { isObject } from './rpc.ts';
import { address } from './simulate.ts';
import { readQuota } from './status.ts';
import { asUntrusted, collectSecuritySignals } from './trust.ts';
import type { SecuritySignal, Untrusted } from './trust.ts';

const MAX_BRIEF_CHAINS = 5;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;
const DEADLINE_MS = 30_000;
const CACHE_TTL_MS = 24 * 3600 * 1000;
const MAX_CACHED_SAFES = 64;
const BALANCE_RE = /^[0-9]{1,78}$/;

export type BriefChainSnapshot = {
  chain: string;
  shortName: string;
  chainId: number;
  version: string | null;
  threshold: string;
  ownerCount: number;
  nonce: string;
  guard: string | null;
  moduleCount: number;
  pendingCount: number | null;
  proposerCount: number | null;
  topBalances: { symbol: Untrusted<string>; balance: string }[];
  pendingNotes: { nonce: string; safeTxHash: string; note: Untrusted<string> }[];
};

export type BriefEnvelope = {
  trusted: {
    safe: Address;
    timestampMs: number;
    deployedOn: string[];
    authSource: string;
    quotaRemaining: number | null;
    chains: Omit<BriefChainSnapshot, 'topBalances' | 'pendingNotes'>[];
  };
  untrusted: {
    balancesByChain: Record<string, { symbol: Untrusted<string>; balance: string }[]>;
    queueNotesByChain: Record<string, {
      nonce: string; safeTxHash: string; note: Untrusted<string>;
    }[]>;
  };
  securitySignals: SecuritySignal[];
  nextActions: string[];
};

const OPTIONS = {
  safe: { type: 'string', required: true, description: 'The Safe address.' },
  chain: { type: 'string', description: 'Optional single chain slug (e.g. sep, eth).' },
  chains: { type: 'string', description: 'Optional comma-separated chain slugs.' },
  simulate: { type: 'boolean', description: 'Include simulation guidance in nextActions.' },
  limit: { type: 'string',
    description: `Max balances/queue items per chain (default ${DEFAULT_LIMIT}, ` +
      `max ${MAX_LIMIT}).` },
} satisfies Record<string, Option>;

function parseLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
    throw new CliError('usage', `--limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return n;
}

function resolveSlugs(values: Values): string[] | undefined {
  const one = typeof values.chain === 'string' ? values.chain.trim() : '';
  const many = typeof values.chains === 'string' ? values.chains.trim() : '';
  if (one !== '' && many !== '') {
    throw new CliError('usage', 'give at most one of --chain or --chains');
  }
  if (one !== '') return [one];
  if (many !== '') return [...new Set(many.split(',').map((s) => s.trim()).filter(Boolean))];
  return undefined;
}

const rowsOf = (body: unknown, limit: number): unknown[] =>
  (isObject(body) && Array.isArray(body.results)
    ? (body.results as unknown[]).slice(0, limit) : []);

const validBalance = (v: unknown) => (typeof v === 'string' && BALANCE_RE.test(v) ? v : '0');

function extractBalances(body: unknown, limit: number) {
  const out: { symbol: Untrusted<string>; balance: string }[] = [];
  for (const row of rowsOf(body, limit)) {
    if (!isObject(row)) continue;
    const tok = isObject(row.token) ? row.token : null;
    const sym = typeof tok?.symbol === 'string' && tok.symbol !== '' ? tok.symbol : 'NATIVE';
    out.push({ symbol: asUntrusted(sym), balance: validBalance(row.balance) });
  }
  return out;
}

function pendingNoteOf(row: Record<string, unknown>): string {
  for (const k of ['notes', 'originName', 'origin']) {
    if (typeof row[k] === 'string') return row[k];
  }
  return '';
}

function extractPending(body: unknown, limit: number) {
  const out: { nonce: string; safeTxHash: string; note: Untrusted<string> }[] = [];
  for (const row of rowsOf(body, limit)) {
    if (!isObject(row)) continue;
    const nonce = typeof row.nonce === 'string' || typeof row.nonce === 'number'
      ? String(row.nonce) : '?';
    const hash = typeof row.safeTxHash === 'string' ? row.safeTxHash : '';
    out.push({ nonce, safeTxHash: hash, note: asUntrusted(pendingNoteOf(row)) });
  }
  return out;
}

const QUOTA_RE = /^[0-9]{1,15}$/;

type SafeReply = { body: unknown; remaining: number | null };

async function safeGet(chain: string, path: string, signal: AbortSignal): Promise<SafeReply> {
  try {
    const reply = await call(chain, 'GET', path, undefined, signal);
    const hdr = reply.headers.get('x-ratelimit-remaining') ?? '';
    const remaining = QUOTA_RE.test(hdr) ? Number(hdr) : null;
    return { body: reply.status >= 200 && reply.status < 300 ? reply.body : null, remaining };
  } catch (error) {
    if (error instanceof CliError) return { body: null, remaining: null };
    throw error;
  }
}

async function fetchChainSnapshot(
  c: Extract<ChainState, { status: 'deployed' }>, safe: Address, limit: number, signal: AbortSignal,
): Promise<{ snapshot: BriefChainSnapshot; remaining: number | null }> {
  const [balRes, qRes, propRes] = await Promise.all([
    safeGet(c.chain, `/api/v2/safes/${safe}/balances/?exclude_spam=true&limit=${limit}`, signal),
    safeGet(c.chain, `/queue/api/v1/safes/${safe}/multisig-transactions` +
      `?chainId=${c.chainId}&executed=false&limit=${limit}`, signal),
    safeGet(c.chain, `/queue/api/v1/delegates?safe=${safe}&limit=20`, signal),
  ]);
  const topBalances = extractBalances(balRes.body, limit);
  const pendingNotes = extractPending(qRes.body, limit);
  const pendingCount = qRes.body === null ? null : pendingNotes.length;
  const proposerCount = isObject(propRes.body) && Array.isArray(propRes.body.results)
    ? propRes.body.results.length : null;
  const remaining = propRes.remaining ?? qRes.remaining ?? balRes.remaining;
  return {
    remaining,
    snapshot: {
      chain: c.chain, shortName: c.shortName ?? c.chain, chainId: c.chainId, version: c.version,
      threshold: String(c.threshold), ownerCount: c.owners.length, nonce: String(c.nonce),
      guard: c.guard, moduleCount: c.modules.length, pendingCount,
      proposerCount, topBalances, pendingNotes,
    },
  };
}

function chainActions(
  s: BriefChainSnapshot, safe: Address, simulateHint: boolean,
): string[] {
  const out: string[] = [];
  if (s.pendingCount !== null && s.pendingCount > 0) {
    const sim = simulateHint ? ' --simulate' : '';
    out.push(`safe queue --chain ${s.chain} --safe ${safe}${sim}`);
  }
  if (s.proposerCount === 0) {
    out.push(`safe proposer new-key --keychain safe-proposer-${s.chain}`);
  }
  return out;
}

/** Builds a trust-partitioned single-turn brief envelope from collected chain snapshots. */
export function buildBriefEnvelope(opts: {
  safe: Address;
  timestampMs: number;
  authSource: string;
  quotaRemaining: number | null;
  snapshots: BriefChainSnapshot[];
  simulateHint: boolean;
}): BriefEnvelope {
  const entries: [string, string][] = [];
  const balancesByChain: BriefEnvelope['untrusted']['balancesByChain'] = {};
  const queueNotesByChain: BriefEnvelope['untrusted']['queueNotesByChain'] = {};
  const nextActions: string[] = [];
  let missingApiData = opts.authSource === 'none';
  for (const s of opts.snapshots) {
    balancesByChain[s.chain] = s.topBalances;
    queueNotesByChain[s.chain] = s.pendingNotes;
    for (const b of s.topBalances) entries.push([`${s.chain}:token.symbol`, b.symbol]);
    for (const p of s.pendingNotes) entries.push([`${s.chain}:queue.note#${p.nonce}`, p.note]);
    nextActions.push(...chainActions(s, opts.safe, opts.simulateHint));
    if (s.pendingCount === null || s.proposerCount === null) missingApiData = true;
  }
  if (missingApiData) {
    nextActions.push(
      'safe init  # configure Safe API key to read pending queue, proposers, and full balances',
    );
  }
  const securitySignals = collectSecuritySignals(entries);
  const chains = opts.snapshots.map((s) => ({
    chain: s.chain, shortName: s.shortName, chainId: s.chainId, version: s.version,
    threshold: s.threshold, ownerCount: s.ownerCount, nonce: s.nonce, guard: s.guard,
    moduleCount: s.moduleCount, pendingCount: s.pendingCount, proposerCount: s.proposerCount,
  }));
  return {
    trusted: {
      safe: opts.safe, timestampMs: opts.timestampMs,
      deployedOn: opts.snapshots.map((s) => s.chain),
      authSource: opts.authSource, quotaRemaining: opts.quotaRemaining, chains,
    },
    untrusted: { balancesByChain, queueNotesByChain },
    securitySignals,
    nextActions,
  };
}

function validChainList(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.length > 0 && v.every((c) => typeof c === 'string') ? v : undefined;
}

function readCachedChains(dir: string, safe: Address, now: number): string[] | undefined {
  const path = join(dir, 'brief-chains.json');
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const entry = isObject(parsed) ? parsed[safe.toLowerCase()] : undefined;
    if (!isObject(entry) || typeof entry.at !== 'number' || now - entry.at > CACHE_TTL_MS) {
      return undefined;
    }
    return validChainList(entry.chains);
  } catch {
    return undefined;
  }
}

function writeCachedChains(dir: string, safe: Address, chains: string[], now: number): void {
  if (chains.length === 0) return;
  const path = join(dir, 'brief-chains.json');
  let store: Record<string, { at: number; chains: string[] }> = {};
  try {
    const raw: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    if (isObject(raw)) store = raw as Record<string, { at: number; chains: string[] }>;
  } catch { store = {}; }
  store[safe.toLowerCase()] = { at: now, chains };
  const entries = Object.entries(store);
  const trimmed = entries.length > MAX_CACHED_SAFES
    ? Object.fromEntries(entries.slice(entries.length - MAX_CACHED_SAFES)) : store;
  const tmp = join(dir, `.brief-chains.${randomUUID()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${JSON.stringify(trimmed)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch {
    rmSync(tmp, { force: true });
  }
}

function pickSlugs(
  explicit: string[] | undefined, dir: string, safe: Address, now: number,
): string[] | undefined {
  if (explicit === undefined) return readCachedChains(dir, safe, now);
  return explicit.length === 1 && explicit[0] === 'all' ? undefined : explicit;
}

async function resolveQuota(
  fetched: readonly { remaining: number | null }[], firstChain: string | undefined,
  signal: AbortSignal,
): Promise<number | null> {
  const fromHeader = fetched.find((f) => f.remaining !== null)?.remaining ?? null;
  if (fromHeader !== null) return fromHeader;
  return (await readQuota(firstChain, signal)).quota?.remaining ?? null;
}

async function brief(values: Values): Promise<Result> {
  const ports = defaultPorts();
  const safe = address(values, 'safe');
  const limit = parseLimit(values.limit);
  const explicitSlugs = resolveSlugs(values);
  const slugs = pickSlugs(explicitSlugs, ports.configDir, safe, ports.clock());
  const states = await lookup(safe, slugs);
  const deployed = states.filter((c) => c.status === 'deployed').slice(0, MAX_BRIEF_CHAINS);
  if (explicitSlugs === undefined || explicitSlugs[0] === 'all') {
    writeCachedChains(ports.configDir, safe, deployed.map((d) => d.chain), ports.clock());
  }
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const fetched = await Promise.all(
    deployed.map((c) => fetchChainSnapshot(c, safe, limit, signal)),
  );
  const snapshots = fetched.map((f) => f.snapshot);
  const quotaRemaining = await resolveQuota(fetched, deployed[0]?.chain, signal);
  const envelope = buildBriefEnvelope({
    safe, timestampMs: ports.clock(), authSource: currentAuthStatus().source,
    quotaRemaining, snapshots, simulateHint: values.simulate === true,
  });
  const lines = [
    `Safe Brief: ${safe} (${envelope.trusted.deployedOn.join(', ') || 'not deployed'})`,
    ...envelope.trusted.chains.map(
      (c) => `  ${c.chain}: v${c.version ?? '?'} ${c.threshold}/${c.ownerCount} ` +
        `nonce ${c.nonce}, pending ${c.pendingCount ?? 'n/a'}, ` +
        `proposers ${c.proposerCount ?? 'n/a'}`,
    ),
    ...(envelope.securitySignals.length > 0
      ? [`Security signals: ${envelope.securitySignals.length} suspected untrusted field(s)`] : []),
  ];
  return { data: envelope, text: lines };
}

export const BRIEF: Command = {
  name: 'brief', writes: false, options: OPTIONS, run: brief,
  summary: 'Single-turn, trust-partitioned Safe snapshot: deployed chains, balances, pending ' +
    'queue, proposers, injection signals, and next actions.',
};
