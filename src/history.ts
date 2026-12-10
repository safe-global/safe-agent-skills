import { formatEther, getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { call, failure } from './http.ts';
import { chainIdOf, given } from './propose.ts';
import { isObject, quote } from './rpc.ts';
import { address } from './simulate.ts';

type HistoryEntry = {
  txType: string;
  executionDate: string | null;
  txHash: string | null;
  from: Address | null;
  to: Address | null;
  value: string | null;
  operation: number | null;
  nonce: string | null;
  safeTxHash: string | null;
  isSuccessful: boolean | null;
  module: Address | null;
  method: string | null;
  transfersCount: number;
};

const DEADLINE_MS = 60_000;
const LIMIT_DEFAULT = 20;
const LIMIT_MAX = 100;
const OFFSET_MAX = 100_000;
const INT_RE = /^[0-9]{1,7}$/;
const DIGITS_RE = /^[0-9]{1,78}$/;

const TYPE_MAP: Record<string, string> = {
  multisig: 'MULTISIG_TRANSACTION',
  module: 'MODULE_TRANSACTION',
  incoming: 'ETHEREUM_TRANSACTION',
};

const OPTIONS = {
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  limit: { type: 'string',
    description: 'Maximum transactions to fetch (1 to 100, default 20).' },
  offset: { type: 'string', description: 'Number of transactions to skip (default 0).' },
  type: { type: 'string', description: 'Filter by type: multisig, module or incoming.' },
} satisfies Record<string, Option>;

const invalid = (what: string) => new CliError('server_error', `the service gave a bad ${what}`);

function parseIntRange(raw: string | undefined, name: string, fallback: number,
  min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!INT_RE.test(raw)) {
    throw new CliError('usage', `--${name} must be a whole number from ${min} to ${max}`);
  }
  const value = Number(raw);
  if (value < min || value > max) {
    throw new CliError('usage', `--${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function parseType(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const mapped = TYPE_MAP[raw.toLowerCase()];
  if (mapped === undefined) {
    throw new CliError('usage', '--type must be one of: multisig, module, incoming');
  }
  return mapped;
}

function optAddress(value: unknown): Address | null {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) return null;
  return getAddress(value);
}

function optText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function optWhole(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && DIGITS_RE.test(value)) return value;
  return null;
}

function methodOf(raw: Record<string, unknown>): string | null {
  const decoded = isObject(raw.dataDecoded) ? raw.dataDecoded : null;
  return decoded === null ? null : optText(decoded.method);
}

function parseEntry(raw: unknown): HistoryEntry {
  if (!isObject(raw)) throw invalid('history entry');
  const txType = optText(raw.txType);
  if (txType === null) throw invalid('txType');
  const txHash = optText(raw.transactionHash) ?? optText(raw.txHash);
  const operation = raw.operation === 0 || raw.operation === 1 ? raw.operation : null;
  const isSuccessful = typeof raw.isSuccessful === 'boolean' ? raw.isSuccessful : null;
  const transfers = Array.isArray(raw.transfers) ? raw.transfers.length : 0;
  return {
    txType, executionDate: optText(raw.executionDate), txHash,
    from: optAddress(raw.from), to: optAddress(raw.to), value: optWhole(raw.value),
    operation, nonce: optWhole(raw.nonce), safeTxHash: optText(raw.safeTxHash),
    isSuccessful, module: optAddress(raw.module), method: methodOf(raw),
    transfersCount: transfers,
  };
}

function statusTag(ok: boolean | null): string {
  if (ok === true) return 'ok';
  if (ok === false) return 'failed';
  return 'unknown';
}

function valueText(value: string | null): string {
  if (value === null || value === '0') return '0 wei';
  return `${formatEther(BigInt(value))} native (${value} wei)`;
}

const maybe = (value: string | null, format: (v: string) => string) =>
  (value === null ? [] : [format(value)]);

function entryDetails(e: HistoryEntry): string[] {
  const from = e.txType === 'ETHEREUM_TRANSACTION' ? e.from : null;
  const val = e.value !== null && e.value !== '0' ? e.value : null;
  return [
    ...maybe(e.nonce, (v) => `nonce ${v}`),
    ...maybe(e.module, (v) => `module ${v}`),
    ...maybe(from, (v) => `from ${v}`),
    ...maybe(e.to, (v) => `to ${v}`),
    ...maybe(val, (v) => `value ${valueText(v)}`),
    ...maybe(e.method, (v) => `method ${quote(v)}`),
    ...(e.transfersCount > 0 ? [`${e.transfersCount} transfer(s)`] : []),
    ...(e.isSuccessful === null ? [] : [`status ${statusTag(e.isSuccessful)}`]),
  ];
}

function entryLines(e: HistoryEntry): string[] {
  const date = e.executionDate ?? 'unknown date';
  const head = `${date}  ${quote(e.txType)}  ${entryDetails(e).join(', ')}`;
  const hashes = [
    ...(e.txHash === null ? [] : [`  txHash: ${e.txHash}`]),
    ...(e.safeTxHash === null ? [] : [`  safeTxHash: ${e.safeTxHash}`]),
  ];
  return [head, ...hashes];
}

function parseHistoryPage(body: unknown): { count: number; entries: HistoryEntry[] } {
  const page = isObject(body) ? body : null;
  if (page === null || !Array.isArray(page.results)) throw invalid('history page');
  const entries = page.results.map(parseEntry);
  const count = typeof page.count === 'number' && Number.isSafeInteger(page.count)
    ? page.count : entries.length;
  return { count, entries };
}

async function history(values: Values): Promise<Result> {
  const safe = address(values, 'safe');
  const limit = parseIntRange(given(values, 'limit'), 'limit', LIMIT_DEFAULT, 1, LIMIT_MAX);
  const offset = parseIntRange(given(values, 'offset'), 'offset', 0, 0, OFFSET_MAX);
  const filter = parseType(given(values, 'type'));
  const chain = given(values, 'chain') ?? '';
  const chainId = await chainIdOf(chain);
  const path = `/api/v2/safes/${safe}/all-transactions/?limit=${limit}&offset=${offset}`;
  const reply = await call(chain, 'GET', path, undefined, AbortSignal.timeout(DEADLINE_MS));
  const error = failure(reply);
  if (error !== null) throw error;
  const { count, entries } = parseHistoryPage(reply.body);
  const transactions = filter === null ? entries : entries.filter((e) => e.txType === filter);
  const head = `Safe ${safe} on ${chain} (${chainId}): showing ${transactions.length} ` +
    `transaction(s) (offset ${offset}, limit ${limit}, total ${count}).`;
  const lines = transactions.length === 0 ? [head, 'No executed transactions matched.']
    : [head, ...transactions.flatMap((e) => ['', ...entryLines(e)])];
  return {
    data: { safe, chain, chainId, count, offset, limit, transactions },
    text: lines,
  };
}

export const HISTORY: Command = {
  name: 'history', writes: false, options: OPTIONS, run: history,
  summary: 'Show executed transactions of a Safe (multisig, module and incoming transfers). ' +
    'Read only.',
};
