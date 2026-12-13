import { lstatSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { decodeFunctionResult, encodeFunctionData, erc20Abi, formatUnits, getAddress, isAddress,
  maxUint256, parseUnits, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { findMultiSend, toSafeTx } from './build.ts';
import type { Call } from './build.ts';
import { chainIdOf } from './chains.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { writeNew } from './export.ts';
import { readRegularFileSync } from './fs-safe.ts';
import { given } from './propose.ts';
import { CONFIG_URL, isObject, quote, rpc } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';
import { address, connect, QUANTITY_RE, resultOf, rpcOption } from './simulate.ts';

export type PayoutInput = { to: Address; amount: string; token: Address | null };
type TokenMeta = { decimals: number; symbol: string | null };
type ScaledPayout = PayoutInput & { raw: bigint; decimals: number; symbol: string | null };

const MAX_PAYOUTS = 100;
const MAX_FILE_BYTES = 1024 * 1024;
const DECIMALS_MAX = 36;
const DECIMAL_RE = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;

const OPTIONS = {
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  to: { type: 'string', description: 'Recipient address (in place of --batch).' },
  amount: { type: 'string', description: 'Human decimal amount, for example 12.5 (with --to).' },
  token: { type: 'string', description: 'Optional ERC-20 token address (omit for native coin).' },
  batch: { type: 'string',
    description: 'CSV or JSON payout file (in place of --to and --amount).' },
  out: { type: 'string',
    description: 'Write a Transaction Builder JSON file to this new path (never overwrites).' },
  'skip-balance-check': { type: 'boolean',
    description: 'Skip checking the Safe balance against transfer totals.' },
  'rpc-url': { type: 'string',
    description: 'The JSON-RPC URL (default: the public RPC in the Safe Config Service).' },
} satisfies Record<string, Option>;

const usage = (msg: string) => new CliError('usage', msg);

function checkAddr(raw: unknown, where: string): Address {
  if (typeof raw !== 'string' || !isAddress(raw)) {
    throw usage(`${where}: not a valid address (wrong EIP-55 checksum?)`);
  }
  const addr = getAddress(raw);
  if (addr === zeroAddress) throw usage(`${where}: zero address is not allowed`);
  return addr;
}

function checkAmount(raw: unknown, where: string): string {
  if (typeof raw !== 'string' || !DECIMAL_RE.test(raw)) {
    throw usage(`${where}: amount must be a positive decimal string`);
  }
  if (/^0(?:\.0+)?$/.test(raw)) throw usage(`${where}: amount must be greater than 0`);
  return raw;
}

/** Scales a positive decimal string to base units without silent truncation or uint256 overflow. */
export function parseExactUnits(amount: string, decimals: number, where = 'amount'): bigint {
  const dot = amount.indexOf('.');
  if (dot !== -1 && amount.length - dot - 1 > decimals) {
    throw usage(`${where}: "${amount}" has more than ${decimals} decimal places`);
  }
  const raw = parseUnits(amount, decimals);
  if (raw <= 0n || raw > maxUint256) {
    throw usage(`${where}: "${amount}" is out of uint256 range`);
  }
  return raw;
}

/** Parses a CSV payout list: `to,amount[,token]` with optional header row. */
export function parsePayoutCsv(text: string): PayoutInput[] {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = clean.replaceAll('\r\n', '\n').split('\n')
    .map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
  if (lines.length === 0) throw usage('--batch CSV file is empty');
  const start = /^to\s*,\s*amount/i.test(lines[0] ?? '') ? 1 : 0;
  const rows = lines.slice(start);
  if (rows.length === 0) throw usage('--batch CSV file has no payout rows');
  if (rows.length > MAX_PAYOUTS) {
    throw usage(`--batch has more than MAX_PAYOUTS = ${MAX_PAYOUTS} rows`);
  }
  return rows.map((row, idx) => {
    const cols = row.split(',').map((c) => c.trim());
    if (cols.length < 2 || cols.length > 3) {
      throw usage(`CSV row ${idx + 1}: expected "to,amount" or "to,amount,token"`);
    }
    const tokenCol = cols[2] ?? '';
    return {
      to: checkAddr(cols[0], `CSV row ${idx + 1} to`),
      amount: checkAmount(cols[1], `CSV row ${idx + 1} amount`),
      token: tokenCol === '' ? null : checkAddr(tokenCol, `CSV row ${idx + 1} token`),
    };
  });
}

/** Parses a JSON payout array: `[{ to, amount, token? }]`. */
export function parsePayoutJson(text: string): PayoutInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw usage('--batch JSON file is not valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw usage('--batch JSON must be a non-empty array of { to, amount, token? }');
  }
  if (parsed.length > MAX_PAYOUTS) {
    throw usage(`--batch has more than MAX_PAYOUTS = ${MAX_PAYOUTS} entries`);
  }
  return parsed.map((item, idx) => {
    if (!isObject(item)) throw usage(`JSON entry ${idx + 1}: expected an object`);
    const rawTok = item.token ?? null;
    if (typeof item.amount !== 'string') {
      throw usage(`JSON entry ${idx + 1}.amount: must be a decimal string, not a JSON number`);
    }
    const token = rawTok === null || rawTok === '' ? null
      : checkAddr(rawTok, `JSON entry ${idx + 1}.token`);
    return {
      to: checkAddr(item.to, `JSON entry ${idx + 1}.to`),
      amount: checkAmount(item.amount, `JSON entry ${idx + 1}.amount`),
      token,
    };
  });
}

function readBatchFile(path: string): PayoutInput[] {
  const read = readRegularFileSync(path, { maxBytes: MAX_FILE_BYTES, noFollow: false });
  if (!read.ok) {
    const err = read.error;
    if (err.kind === 'not_regular') throw usage(`--batch ${path}: not a regular file`);
    if (err.kind === 'too_large') throw usage(`--batch ${path}: exceeds ${MAX_FILE_BYTES} bytes`);
    const detail = err.kind === 'missing' || err.kind === 'open_error' ? err.message : err.kind;
    throw usage(`--batch ${path}: ${detail}`);
  }
  const text = read.value.text;
  const trimmed = text.trimStart();
  return trimmed.startsWith('[') ? parsePayoutJson(text) : parsePayoutCsv(text);
}

function checkOutPath(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const path = resolve(raw);
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    throw new CliError('refused', `--out: ${path} exists; never overwrites an existing file`);
  }
  if (statSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw usage(`--out: ${dirname(path)} is not a directory`);
  }
  return path;
}

function payoutsFromValues(values: Values): PayoutInput[] {
  const batchFile = given(values, 'batch');
  if (batchFile !== undefined) {
    if (values.to !== undefined || values.amount !== undefined || values.token !== undefined) {
      throw usage('--batch does not combine with --to, --amount, or --token');
    }
    return readBatchFile(batchFile);
  }
  if (values.to === undefined || values.amount === undefined) {
    throw usage('give --to and --amount, or --batch <file>');
  }
  const token = values.token === undefined ? null : checkAddr(given(values, 'token'), '--token');
  return [{ to: checkAddr(given(values, 'to'), '--to'),
    amount: checkAmount(given(values, 'amount'), '--amount'), token }];
}

async function readTokenMeta(ep: RpcEndpoint, token: Address): Promise<TokenMeta> {
  const decCall = encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' });
  const decRaw = resultOf(ep, 'eth_call decimals()', await rpc(ep, 'eth_call',
    [{ to: token, data: decCall }, 'latest']));
  let decimals: number;
  try {
    decimals = decodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', data: decRaw });
  } catch {
    throw new CliError('refused', `token ${token} did not return valid ERC-20 decimals()`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > DECIMALS_MAX) {
    throw new CliError('refused', `token ${token} returned invalid decimals: ${decimals}`);
  }
  const symCall = encodeFunctionData({ abi: erc20Abi, functionName: 'symbol' });
  let symbol: string | null;
  try {
    const symRaw = resultOf(ep, 'eth_call symbol()', await rpc(ep, 'eth_call',
      [{ to: token, data: symCall }, 'latest']));
    symbol = decodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', data: symRaw });
  } catch {
    symbol = null;
  }
  return { decimals, symbol };
}

async function checkNativeBalance(ep: RpcEndpoint, safe: Address, need: bigint): Promise<void> {
  if (need === 0n) return;
  const balHex = resultOf(ep, 'eth_getBalance',
    await rpc(ep, 'eth_getBalance', [safe, 'latest']), QUANTITY_RE);
  const have = BigInt(balHex);
  if (have < need) {
    throw new CliError('refused', 'insufficient native balance: need ' +
      `${formatUnits(need, 18)}, Safe holds ${formatUnits(have, 18)}`);
  }
}

async function checkTokenBalance(ep: RpcEndpoint, safe: Address, token: Address, need: bigint,
  meta: TokenMeta | undefined): Promise<void> {
  const callData = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [safe] });
  const rawBal = resultOf(ep, 'eth_call balanceOf()',
    await rpc(ep, 'eth_call', [{ to: token, data: callData }, 'latest']));
  const have = decodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', data: rawBal });
  if (have >= need) return;
  const dec = meta?.decimals ?? 18;
  const sym = meta?.symbol ? ` ${quote(meta.symbol)}` : '';
  throw new CliError('refused', `insufficient balance of ${token}${sym}: need ` +
    `${formatUnits(need, dec)}, Safe holds ${formatUnits(have, dec)}`);
}

async function checkBalances(ep: RpcEndpoint, safe: Address, payouts: ScaledPayout[],
  tokens: Map<string, TokenMeta>): Promise<void> {
  const nativeNeed = payouts.filter((p) => p.token === null).reduce((s, p) => s + p.raw, 0n);
  await checkNativeBalance(ep, safe, nativeNeed);
  const byToken = new Map<Address, bigint>();
  for (const p of payouts) {
    if (p.token !== null) byToken.set(p.token, (byToken.get(p.token) ?? 0n) + p.raw);
  }
  for (const [token, need] of byToken) {
    await checkTokenBalance(ep, safe, token, need, tokens.get(token.toLowerCase()));
  }
}

function encodePayoutCall(p: ScaledPayout): Call {
  if (p.token === null) {
    return { to: p.to, value: p.raw, data: '0x', method: null, args: null };
  }
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [p.to, p.raw] });
  return { to: p.token, value: 0n, data: data.toLowerCase() as Hex,
    method: 'transfer', args: null };
}

function payoutLine(p: ScaledPayout, i: number): string {
  const unit = p.token === null ? 'native'
    : `${p.symbol ? quote(p.symbol) : 'ERC20'} (${p.token})`;
  return `  ${i + 1}. ${p.amount} ${unit} (raw ${p.raw}) -> ${p.to}`;
}

async function scalePayouts(ep: RpcEndpoint, inputs: PayoutInput[]) {
  const tokens = new Map<string, TokenMeta>();
  for (const p of inputs) {
    if (p.token === null || tokens.has(p.token.toLowerCase())) continue;
    tokens.set(p.token.toLowerCase(), await readTokenMeta(ep, p.token));
  }
  const payouts: ScaledPayout[] = inputs.map((p) => {
    const meta = p.token === null ? { decimals: 18, symbol: null }
      : (tokens.get(p.token.toLowerCase()) ?? { decimals: 18, symbol: null });
    return { ...p, raw: parseExactUnits(p.amount, meta.decimals, `payout to ${p.to}`),
      decimals: meta.decimals, symbol: meta.symbol };
  });
  return { payouts, tokens };
}

function writeBuilderFile(outFile: string, chainId: number, safe: Address, calls: Call[]): void {
  const doc = {
    version: '1.0', chainId: String(chainId),
    meta: { name: `Transfer (${calls.length} payout(s))`, createdFromSafeAddress: safe },
    transactions: calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })),
  };
  writeNew(outFile, `${JSON.stringify(doc, null, 2)}\n`);
}

function formatTransferResult(meta: {
  chain: string; chainId: number; safe: Address; payouts: ScaledPayout[];
  safeTx: { to: Address; value: bigint; data: Hex; operation: 0 | 1 };
  multiSend: Address | null; file: string | null;
}): Result {
  const opName = meta.safeTx.operation === 1 ? 'delegatecall' : 'call';
  return {
    data: meta,
    text: [
      `Safe ${meta.safe} on ${meta.chain} (${meta.chainId}): ${meta.payouts.length} transfer(s):`,
      ...meta.payouts.map(payoutLine),
      `Safe transaction: to ${meta.safeTx.to}, value ${meta.safeTx.value} wei, ` +
        `operation ${meta.safeTx.operation} (${opName})`,
      `Data: ${meta.safeTx.data}`,
      ...(meta.file === null ? [] : [`Wrote Transaction Builder JSON: ${meta.file}`]),
    ],
  };
}

async function packTransferCalls(ep: RpcEndpoint, chain: string, chainId: number,
  safe: Address, calls: Call[]) {
  const msco = calls.length === 1 ? null : await findMultiSend(ep, chain, chainId, safe);
  const multiSend = msco === null ? null : msco.address;
  return { multiSend, safeTx: toSafeTx(calls, multiSend) };
}

async function txTransfer(values: Values): Promise<Result> {
  const chain = given(values, 'chain') ?? '';
  const chainId = chainIdOf(chain);
  const safe = address(values, 'safe');
  const outFile = checkOutPath(given(values, 'out'));
  const inputs = payoutsFromValues(values);
  const ep = await connect({ chain, chainId, ep: rpcOption(values) }, CONFIG_URL);
  const { payouts, tokens } = await scalePayouts(ep, inputs);
  if (values['skip-balance-check'] !== true) await checkBalances(ep, safe, payouts, tokens);
  const calls = payouts.map(encodePayoutCall);
  const { multiSend, safeTx } = await packTransferCalls(ep, chain, chainId, safe, calls);
  if (outFile !== null) writeBuilderFile(outFile, chainId, safe, calls);
  return formatTransferResult({ chain, chainId, safe, payouts, safeTx, multiSend, file: outFile });
}

export const TX_TRANSFER: Command = {
  name: 'tx transfer', writes: false, options: OPTIONS, run: txTransfer,
  summary: 'Build a native or ERC-20 transfer (or CSV/JSON batch payout) with onchain decimals ' +
    'and balance checks. Read only.',
};
