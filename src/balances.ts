import { formatUnits, getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { CHAINS } from './chains.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { call, failure } from './http.ts';
import { lookup } from './lookup.ts';
import { chainIdOf, given } from './propose.ts';
import { isObject, quote } from './rpc.ts';
import { address } from './simulate.ts';
import { collectSecuritySignals } from './trust.ts';

type BalanceEntry = {
  tokenAddress: Address | null;
  native: boolean;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  balance: string;
  formatted: string | null;
};

type ChainBalances = {
  chain: string;
  chainId: number;
  balances: BalanceEntry[];
  truncated: boolean;
};

type Target = { chain: string; chainId: number };
type Query = { trusted: boolean; excludeSpam: boolean; limit: number; paginate: boolean };

const CHAIN_DEADLINE_MS = 120_000;
const LIMIT_DEFAULT = 100;
const LIMIT_MAX = 200;
const PAGES_MAX = 10;
const BALANCES_MAX = 500;
const DECIMALS_MAX = 36;
const DIGITS_RE = /^[0-9]{1,78}$/;
const INT_RE = /^[0-9]{1,6}$/;
const SELF_HOSTED = '--chains needs the hosted Safe API: unset SAFE_TX_SERVICE_URL or use --chain.';

const OPTIONS = {
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  chain: { type: 'string', description: 'The chain slug, for example sep. Or use --chains.' },
  chains: { type: 'string', description: 'The chain slugs separated by commas, or all.' },
  trusted: { type: 'boolean', description: 'Show only tokens that the service trusts.' },
  'include-spam': { type: 'boolean',
    description: 'Include tokens that the service marks as spam.' },
  limit: { type: 'string',
    description: 'Maximum balances to read per chain (1 to 200, default 100).' },
} satisfies Record<string, Option>;

const invalid = (what: string) => new CliError('server_error', `the service gave a bad ${what}`);

function parseLimit(raw: string | undefined): { limit: number; paginate: boolean } {
  if (raw === undefined) return { limit: LIMIT_DEFAULT, paginate: true };
  if (!INT_RE.test(raw)) {
    throw new CliError('usage', `--limit must be a whole number from 1 to ${LIMIT_MAX}`);
  }
  const value = Number(raw);
  if (value < 1 || value > LIMIT_MAX) {
    throw new CliError('usage', `--limit must be a whole number from 1 to ${LIMIT_MAX}`);
  }
  return { limit: value, paginate: false };
}

function parseDecimals(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return value >= 0 && value <= DECIMALS_MAX ? value : null;
}

function parseTokenMeta(raw: unknown) {
  const token = isObject(raw) ? raw : null;
  if (token === null) return { decimals: null, symbol: null, name: null };
  return {
    decimals: parseDecimals(token.decimals),
    symbol: typeof token.symbol === 'string' ? token.symbol : null,
    name: typeof token.name === 'string' ? token.name : null,
  };
}

function parseErc20(rawAddr: unknown, rawToken: unknown, balance: string): BalanceEntry {
  if (typeof rawAddr !== 'string' || !isAddress(rawAddr, { strict: false })) {
    throw invalid('tokenAddress');
  }
  const { decimals, symbol, name } = parseTokenMeta(rawToken);
  const formatted = decimals === null ? null : formatUnits(BigInt(balance), decimals);
  return { tokenAddress: getAddress(rawAddr), native: false, symbol, name, decimals,
    balance, formatted };
}

function parseEntry(raw: unknown): BalanceEntry {
  if (!isObject(raw)) throw invalid('balance entry');
  const balance = typeof raw.balance === 'string' ? raw.balance : '';
  if (!DIGITS_RE.test(balance)) throw invalid('balance amount');
  const rawAddr = raw.tokenAddress ?? null;
  if (rawAddr !== null) return parseErc20(rawAddr, raw.token, balance);
  return { tokenAddress: null, native: true, symbol: null, name: null, decimals: 18,
    balance, formatted: formatUnits(BigInt(balance), 18) };
}

/** Extracts a safe relative path from a Transaction Service `next` pagination URL, or null. */
function nextPagePath(next: unknown, chain: string, safe: Address): string | null {
  if (typeof next !== 'string' || next === '') return null;
  const parsed = URL.parse(next);
  if (parsed === null) return null;
  const prefix = `/tx-service/${chain}`;
  const path = parsed.pathname.startsWith(prefix)
    ? parsed.pathname.slice(prefix.length) : parsed.pathname;
  const expected = `/api/v2/safes/${safe}/balances/`;
  if (path.toLowerCase() !== expected.toLowerCase()) return null;
  return `${expected}${parsed.search}`;
}

function firstPath(safe: Address, q: Query): string {
  const params = [`exclude_spam=${q.excludeSpam ? 'true' : 'false'}`];
  if (q.trusted) params.push('trusted=true');
  params.push(`limit=${q.limit}`);
  return `/api/v2/safes/${safe}/balances/?${params.join('&')}`;
}

async function fetchPage(chain: string, path: string, signal: AbortSignal) {
  const reply = await call(chain, 'GET', path, undefined, signal);
  const error = failure(reply);
  if (error !== null) throw error;
  const body = isObject(reply.body) ? reply.body : null;
  if (body === null || !Array.isArray(body.results)) throw invalid('balances page');
  return { results: body.results.map(parseEntry), next: body.next };
}

async function readChain(target: Target, safe: Address, q: Query): Promise<ChainBalances> {
  const signal = AbortSignal.timeout(CHAIN_DEADLINE_MS);
  const balances: BalanceEntry[] = [];
  let path: string | null = firstPath(safe, q);
  let truncated = false;
  for (let page = 0; path !== null && page < PAGES_MAX; page++) {
    const got = await fetchPage(target.chain, path, signal);
    balances.push(...got.results);
    if (!q.paginate || got.next === null || got.next === undefined) {
      path = null;
      break;
    }
    if (balances.length >= BALANCES_MAX) {
      truncated = true;
      break;
    }
    path = nextPagePath(got.next, target.chain, safe);
  }
  if (path !== null) truncated = true;
  return { chain: target.chain, chainId: target.chainId, balances, truncated };
}

async function targetsOf(values: Values, safe: Address) {
  const chain = given(values, 'chain');
  if (chain !== undefined) {
    return { targets: [{ chain, chainId: await chainIdOf(chain) }], absent: [] as string[] };
  }
  if (process.env.SAFE_TX_SERVICE_URL) throw new CliError('usage', SELF_HOSTED);
  const raw = given(values, 'chains') ?? '';
  const slugs = raw === 'all' ? Object.keys(CHAINS)
    : [...new Set(raw.split(',').map((s) => s.trim()))];
  const states = await lookup(safe, slugs);
  const errors = states.flatMap((s) => (s.status === 'error' ? [`${s.chain}: ${s.error}`] : []));
  if (errors.length > 0) {
    throw new CliError('network_error', ['the lookup failed; cannot read balances on:', ...errors]);
  }
  return {
    targets: states.filter((s) => s.status === 'deployed')
      .map((s) => ({ chain: s.chain, chainId: s.chainId })),
    absent: states.filter((s) => s.status === 'absent').map((s) => s.chain),
  };
}

function entryLine(e: BalanceEntry): string {
  if (e.native) return `  native: ${e.formatted ?? e.balance} (raw ${e.balance} wei)`;
  const sym = e.symbol === null ? 'unknown' : quote(e.symbol);
  const amt = e.formatted === null ? `${e.balance} raw` : `${e.formatted} (raw ${e.balance})`;
  const dec = e.decimals === null ? 'unknown decimals' : `${e.decimals} decimals`;
  const name = e.name === null || e.name === '' ? '' : `, name ${quote(e.name)}`;
  return `  ${sym} (${String(e.tokenAddress)}): ${amt}, ${dec}${name}`;
}

function chainLines(c: ChainBalances): string[] {
  const more = c.truncated ? ' (truncated)' : '';
  const head = `Chain: ${c.chain} (${c.chainId}) — ${c.balances.length} balance(s)${more}`;
  return c.balances.length === 0 ? [head, '  (no non-zero balances)']
    : [head, ...c.balances.map(entryLine)];
}

async function balances(values: Values): Promise<Result> {
  if ((values.chain === undefined) === (values.chains === undefined)) {
    throw new CliError('usage', 'give either --chain <slug> or --chains <slugs|all>');
  }
  const safe = address(values, 'safe');
  const { limit, paginate } = parseLimit(given(values, 'limit'));
  const query: Query = {
    trusted: values.trusted === true,
    excludeSpam: values['include-spam'] !== true,
    limit, paginate,
  };
  const { targets, absent } = await targetsOf(values, safe);
  const chains: ChainBalances[] = [];
  for (const target of targets) chains.push(await readChain(target, safe, query));
  const scanEntries: [string, string | null | undefined][] = [];
  for (const c of chains) {
    for (const b of c.balances) {
      if (b.native) continue;
      scanEntries.push([`${c.chain}:token.symbol`, b.symbol]);
      scanEntries.push([`${c.chain}:token.name`, b.name]);
    }
  }
  const securitySignals = collectSecuritySignals(scanEntries);
  const sigLines = securitySignals.length > 0
    ? [`WARNING Possible prompt-injection in ${securitySignals.length} token field(s)`] : [];
  const head = `Safe ${safe}: balances on ${chains.length} chain(s).`;
  const footer = absent.length > 0 ? ['', `Absent on: ${absent.join(', ')}`] : [];
  return {
    data: { safe, chains, absent, securitySignals },
    text: [head, ...sigLines, ...chains.flatMap((c) => ['', ...chainLines(c)]), ...footer],
  };
}

export const BALANCES: Command = {
  name: 'balances', writes: false, options: OPTIONS, run: balances,
  summary: 'Show native and ERC-20 token balances of a Safe on one or more chains. Read only.',
};
