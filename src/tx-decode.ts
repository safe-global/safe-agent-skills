import { maxUint256, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { encodeCall, parseBatch, readSource, toSafeTx } from './build.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { decodeTx, nameText, newFound, newRun, treeLines } from './decode.ts';
import type { Reader } from './decode.ts';
import { MULTISEND_CALL_ONLY } from './deployments.ts';
import { CliError } from './errors.ts';
import { adminRisks, risks, safeChanges } from './guard.ts';
import type { Trusted, Tx } from './guard.ts';
import { call, failure } from './http.ts';
import { dataLine, valueLine } from './proposal.ts';
import { chainIdOf, given, trustedOf } from './propose.ts';
import type { SafeInfo } from './propose.ts';
import { address, isHex, WEI_RE } from './simulate.ts';
import { collectSecuritySignals } from './trust.ts';

const DEADLINE_MS = 120_000;
const RAW_OPTS = ['to', 'value', 'data', 'delegatecall'] as const;
const DEFAULT_MULTISEND = MULTISEND_CALL_ONLY.evm.get('1.4.1')?.[0] ?? null;

const OPTIONS = {
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  to: { type: 'string', description: 'The target address. Or use --from-file.' },
  value: { type: 'string', description: 'The value in whole wei (default 0).' },
  data: { type: 'string', description: 'The calldata as 0x-prefixed hex (default 0x).' },
  delegatecall: { type: 'boolean', description: 'Decode as operation 1 (delegatecall).' },
  'from-file': { type: 'string',
    description: 'In place of --to: a Transaction Builder JSON file; - reads stdin.' },
  safe: { type: 'string',
    description: 'Optional Safe address to check self-calls and trusted contracts against.' },
} satisfies Record<string, Option>;

function parseWei(raw: string | undefined): bigint {
  const text = raw ?? '0';
  if (WEI_RE.test(text) && BigInt(text) <= maxUint256) return BigInt(text);
  throw new CliError('usage', '--value must be a whole number of wei, from 0 to 2^256 - 1');
}

function parseData(raw: string | undefined): Hex {
  const data = raw ?? '0x';
  if (!isHex(data)) {
    throw new CliError('usage', '--data must be 0x and an even number of hex digits');
  }
  return data;
}

async function txFromFile(path: string, chain: string, chainId: number): Promise<Tx> {
  const batch = parseBatch(await readSource(path));
  if (batch.chainId !== String(chainId)) {
    throw new CliError('refused',
      `the file is for chain ${batch.chainId}, not ${chain} (${chainId}). Nothing was decoded.`);
  }
  const calls = batch.transactions.map(encodeCall);
  return toSafeTx(calls, calls.length === 1 ? null : DEFAULT_MULTISEND);
}

function checkSourceOptions(values: Values): void {
  const file = given(values, 'from-file');
  if (file !== undefined) {
    const conflict = RAW_OPTS.find((name) => values[name] !== undefined);
    if (conflict !== undefined) {
      throw new CliError('usage', `--${conflict} does not combine with --from-file`);
    }
    return;
  }
  if (values.to === undefined) {
    throw new CliError('usage', 'give either --to <address> or --from-file <path>');
  }
}

async function txFromValues(values: Values, chain: string, chainId: number): Promise<Tx> {
  const file = given(values, 'from-file');
  if (file !== undefined) return txFromFile(file, chain, chainId);
  return {
    to: address(values, 'to'),
    value: parseWei(given(values, 'value')),
    data: parseData(given(values, 'data')),
    operation: values.delegatecall === true ? 1 : 0,
  };
}

async function readTrusted(chain: string, safe: Address, signal: AbortSignal): Promise<Trusted[]> {
  const reply = await call(chain, 'GET', `/api/v1/safes/${safe}/`, undefined, signal);
  const error = failure(reply);
  if (error !== null) throw error;
  return trustedOf(reply.body as SafeInfo);
}

function warningLines(changes: string[], foundRisks: string[]): string[] {
  const all = [...changes, ...foundRisks];
  return [`Structural warnings (not a verdict):${all.length === 0 ? ' none' : ''}`,
    ...all.map((w) => `  - ${w}`)];
}

function decodeSignals(
  names: Record<string, string>, tokens: Record<string, { symbol?: string }>,
) {
  const entries: [string, string | null | undefined][] = [];
  for (const [addr, name] of Object.entries(names)) entries.push([`name:${addr}`, name]);
  for (const [addr, tok] of Object.entries(tokens)) {
    entries.push([`token.symbol:${addr}`, tok.symbol]);
  }
  return collectSecuritySignals(entries);
}

async function txDecode(values: Values): Promise<Result> {
  checkSourceOptions(values);
  const safe = values.safe === undefined ? null : address(values, 'safe');
  const chain = given(values, 'chain') ?? '';
  const chainId = await chainIdOf(chain);
  const tx = await txFromValues(values, chain, chainId);
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const trusted = safe === null ? [] : await readTrusted(chain, safe, signal);
  const targetSafe = safe ?? zeroAddress;
  const reader: Reader = {
    chain, chainId, signal, run: newRun(), safe: targetSafe, trusted,
    deadline: `not read: DEADLINE_MS = ${DEADLINE_MS} ms passed on ${chain}`,
  };
  const found = newFound();
  const decoded = await decodeTx(reader, tx, found);
  const allChanges = [...safeChanges(tx, targetSafe, trusted), ...found.safeChanges];
  const allRisks = [...risks(tx), ...adminRisks(tx), ...found.risks];
  const securitySignals = decodeSignals(found.names, found.tokens);
  const shown = { names: found.names, tokens: found.tokens };
  const text = [
    `Chain: ${chain} (${chainId})`,
    ...(safe === null ? [] : [`Safe: ${safe}`]),
    `To: ${tx.to}${nameText(shown, tx.to)}`,
    valueLine(tx.value),
    `Operation: ${tx.operation} (${tx.operation === 1 ? 'delegatecall' : 'call'})`,
    dataLine(tx.data),
    ...treeLines(decoded, shown),
    ...warningLines(allChanges, allRisks),
    ...securitySignals.map((s) => `Security signal (${s.field}): ${s.rules.join(', ')}`),
  ];
  return {
    data: {
      chain, chainId, safe, tx, decoded, names: found.names, tokens: found.tokens,
      safeChanges: allChanges, risks: allRisks,
      ...(securitySignals.length > 0 ? { securitySignals } : {}),
    },
    text,
  };
}

export const TX_DECODE: Command = {
  name: 'tx decode', writes: false, options: OPTIONS, run: txDecode,
  summary: 'Decode calldata or a Transaction Builder file and show structural warnings. Read only.',
};
