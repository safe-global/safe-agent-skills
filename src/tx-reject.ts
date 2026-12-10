import type { Address, Hex } from 'viem';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { call, failure } from './http.ts';
import { safeTxHash } from './proposal.ts';
import { chainIdOf, given, HASH_RE } from './propose.ts';
import type { SafeInfo } from './propose.ts';
import { isObject } from './rpc.ts';
import { address, isHex } from './simulate.ts';

const DEADLINE_MS = 60_000;
const NONCE_RE = /^[0-9]{1,15}$/;

const OPTIONS = {
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  nonce: { type: 'string', required: true, description: 'The pending nonce to reject.' },
} satisfies Record<string, Option>;

function parseNonce(raw: string): number {
  if (!NONCE_RE.test(raw)) {
    throw new CliError('usage', '--nonce must be a whole number from 0 to 2^53 - 1');
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new CliError('usage', '--nonce must be a whole number from 0 to 2^53 - 1');
  }
  return n;
}

async function fetchPendingHashes(chain: string, safe: Address, chainId: number,
  nonce: number, signal: AbortSignal): Promise<{ hashes: Hex[]; warning: string | null }> {
  const path = `/queue/api/v1/safes/${safe}/multisig-transactions` +
    `?chainId=${chainId}&nonce=${nonce}&executed=false&limit=100`;
  try {
    const reply = await call(chain, 'GET', path, undefined, signal);
    if (reply.status < 200 || reply.status >= 300) {
      return { hashes: [], warning: `could not read pending queue (HTTP ${reply.status})` };
    }
    const results = isObject(reply.body) && Array.isArray(reply.body.results)
      ? reply.body.results : [];
    const hashes = results.flatMap((r): Hex[] =>
      (isObject(r) && isHex(r.safeTxHash, HASH_RE) ? [r.safeTxHash] : []));
    return { hashes, warning: hashes.length === 0
      ? `no pending transaction found at nonce ${nonce}` : null };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { hashes: [], warning: `could not read pending queue: ${msg}` };
  }
}

async function txReject(values: Values): Promise<Result> {
  const safe = address(values, 'safe');
  const nonce = parseNonce(given(values, 'nonce') ?? '');
  const chain = given(values, 'chain') ?? '';
  const chainId = await chainIdOf(chain);
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const infoReply = await call(chain, 'GET', `/api/v1/safes/${safe}/`, undefined, signal);
  const infoErr = failure(infoReply);
  if (infoErr !== null) throw infoErr;
  const info = infoReply.body as SafeInfo;
  const safeNonce = Number(info.nonce);
  if (nonce < safeNonce) {
    throw new CliError('refused',
      `nonce ${nonce} is already executed; Safe nonce on ${chain} is ${safeNonce}`);
  }
  const { hashes: replaces, warning } = await fetchPendingHashes(chain, safe, chainId,
    nonce, signal);
  const tx = { to: safe, value: 0n, data: '0x' as Hex, operation: 0 as const,
    nonce: BigInt(nonce) };
  const hash = safeTxHash(tx, safe, chainId, info.version);
  const hint = `safe tx propose --chain ${chain} --safe ${safe} --to ${safe} --value 0 ` +
    `--nonce ${nonce} --note "Reject nonce ${nonce}" --dry-run`;
  const text = [
    `Safe ${safe} on ${chain} (${chainId}), rejection for nonce ${nonce}:`,
    `safeTxHash: ${hash}`,
    `Safe transaction: to ${safe}, value 0 wei, operation 0 (call), data 0x`,
    ...(replaces.length > 0 ? [`Replaces pending: ${replaces.join(', ')}`] : []),
    ...(warning === null ? [] : [`WARNING ${warning}`]),
    `To propose: ${hint}`,
  ];
  return {
    data: { chain, chainId, safe, nonce, safeTxHash: hash, replaces, warning, tx },
    text,
  };
}

export const TX_REJECT: Command = {
  name: 'tx reject', writes: false, options: OPTIONS, run: txReject,
  summary: 'Build a 0-value self-call rejection transaction to cancel a pending nonce. Read only.',
};
