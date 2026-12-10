import { encodeFunctionData, parseAbi } from 'viem';
import type { Address, Hex } from 'viem';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { call, failure } from './http.ts';
import { chainIdOf, given, HASH_RE, MULTISIG } from './propose.ts';
import type { SafeInfo } from './propose.ts';
import { isObject } from './rpc.ts';
import { address, isHex } from './simulate.ts';

const DEADLINE_MS = 60_000;
const APPROVE_ABI = parseAbi(['function approveHash(bytes32 hashToApprove)']);

const OPTIONS = {
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  safe: { type: 'string', required: true,
    description: 'The child Safe address whose safeTxHash is being approved.' },
  'owner-safe': { type: 'string', required: true,
    description: 'The parent Safe address (an owner of --safe) that will call approveHash.' },
  hash: { type: 'string', required: true,
    description: 'The 32-byte safeTxHash of the child Safe transaction.' },
} satisfies Record<string, Option>;

type Preview = { found: boolean; nonce?: string; to?: string; value?: string; warning?: string };

async function readSafe(chain: string, safe: Address, signal: AbortSignal): Promise<SafeInfo> {
  const reply = await call(chain, 'GET', `/api/v1/safes/${safe}/`, undefined, signal);
  const err = failure(reply);
  if (err !== null) throw err;
  return reply.body as SafeInfo;
}

const strField = (v: unknown, fallback: string) =>
  (typeof v === 'string' || typeof v === 'number' ? String(v) : fallback);

function parsePreview(q: Record<string, unknown>, safe: Address, chain: string,
  chainId: number, hash: Hex): Preview {
  if (strField(q.safe, '').toLowerCase() !== safe.toLowerCase() ||
    strField(q.chainId, '') !== String(chainId)) {
    throw new CliError('refused',
      `the transaction ${hash} belongs to another Safe or chain, not ${safe} on ${chain}`);
  }
  return { found: true, nonce: strField(q.nonce, ''), to: strField(q.to, ''),
    value: strField(q.value, '0') };
}

function replyPreview(reply: { status: number; body: unknown }, safe: Address, chain: string,
  chainId: number, hash: Hex): Preview {
  if (reply.status === 404) {
    return { found: false, warning: `hash ${hash} is not yet in the Queue Service` };
  }
  if (reply.status >= 200 && reply.status < 300 && isObject(reply.body)) {
    return parsePreview(reply.body, safe, chain, chainId, hash);
  }
  return { found: false, warning: `could not inspect hash in queue (HTTP ${reply.status})` };
}

async function lookupHash(chain: string, safe: Address, chainId: number, hash: Hex,
  signal: AbortSignal): Promise<Preview> {
  try {
    const reply = await call(chain, 'GET', `${MULTISIG}/${hash}`, undefined, signal);
    return replyPreview(reply, safe, chain, chainId, hash);
  } catch (error) {
    if (error instanceof CliError && error.code === 'refused') throw error;
    return { found: false, warning: `could not inspect hash in queue: ${
      error instanceof Error ? error.message : String(error)}` };
  }
}

function previewLines(p: Preview): string[] {
  if (p.found) {
    return [`Child tx: nonce ${p.nonce ?? ''}, to ${p.to ?? ''}, value ${p.value ?? '0'} wei`];
  }
  return p.warning === undefined ? [] : [`WARNING ${p.warning}`];
}

async function txApproveHash(values: Values): Promise<Result> {
  const safe = address(values, 'safe');
  const ownerSafe = address(values, 'owner-safe');
  if (safe.toLowerCase() === ownerSafe.toLowerCase()) {
    throw new CliError('usage', '--owner-safe must be different from --safe');
  }
  const rawHash = given(values, 'hash') ?? '';
  if (!isHex(rawHash, HASH_RE)) {
    throw new CliError('usage', '--hash must be a 32-byte 0x-prefixed hex safeTxHash');
  }
  const chain = given(values, 'chain') ?? '';
  const chainId = await chainIdOf(chain);
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const childInfo = await readSafe(chain, safe, signal);
  if (!childInfo.owners.some((o) => o.toLowerCase() === ownerSafe.toLowerCase())) {
    throw new CliError('refused', `${ownerSafe} is not an owner of child Safe ${safe} on ${chain}`);
  }
  await readSafe(chain, ownerSafe, signal);
  const preview = await lookupHash(chain, safe, chainId, rawHash, signal);
  const data = encodeFunctionData({ abi: APPROVE_ABI, functionName: 'approveHash',
    args: [rawHash] });
  const tx = { to: safe, value: 0n, data, operation: 0 as const };
  const hint = `safe tx propose --chain ${chain} --safe ${ownerSafe} --to ${safe} ` +
    `--data ${data} --note "Approve child Safe tx ${rawHash.slice(0, 10)}" --dry-run`;
  return {
    data: { chain, chainId, safe, ownerSafe, hash: rawHash, preview, tx },
    text: [
      `Parent Safe ${ownerSafe} -> approveHash on child Safe ${safe} (${chain}, ${chainId}):`,
      `hashToApprove: ${rawHash}`,
      ...previewLines(preview),
      `Safe transaction: to ${safe}, value 0 wei, operation 0 (call)`,
      `Data: ${data}`,
      `To propose on parent Safe: ${hint}`,
    ],
  };
}

export const TX_APPROVE_HASH: Command = {
  name: 'tx approve-hash', writes: false, options: OPTIONS, run: txApproveHash,
  summary: 'Build an approveHash(bytes32) call for a parent owner Safe to approve a child Safe ' +
    'transaction. Read only.',
};
