import { getAddress, hashMessage, hashTypedData, isAddress } from 'viem';
import type { Address, Hex } from 'viem';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { call, failure } from './http.ts';
import { chainIdOf, given, HASH_RE } from './propose.ts';
import type { SafeInfo } from './propose.ts';
import { cut, isObject, quote } from './rpc.ts';
import { address, isHex, VERSION_RE } from './simulate.ts';

type MessageEntry = {
  messageHash: Hex;
  hashMatches: boolean | null;
  status: 'confirmed' | 'pending';
  confirmations: Address[];
  notOwners: Address[];
  threshold: number;
  proposedBy: Address | null;
  created: string | null;
  message: unknown;
  warning: string | null;
};

const DEADLINE_MS = 60_000;
const LIMIT_DEFAULT = 20;
const LIMIT_MAX = 100;
const INT_RE = /^[0-9]{1,5}$/;
const SAFE_MESSAGE_TYPES = { SafeMessage: [{ name: 'message', type: 'bytes' }] } as const;

const OPTIONS = {
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  hash: { type: 'string', description: 'Show only this 32-byte messageHash.' },
  limit: { type: 'string', description: 'Maximum messages to fetch (1 to 100, default 20).' },
} satisfies Record<string, Option>;

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return LIMIT_DEFAULT;
  if (!INT_RE.test(raw)) {
    throw new CliError('usage', `--limit must be a whole number from 1 to ${LIMIT_MAX}`);
  }
  const n = Number(raw);
  if (n < 1 || n > LIMIT_MAX) {
    throw new CliError('usage', `--limit must be a whole number from 1 to ${LIMIT_MAX}`);
  }
  return n;
}

function innerMessageHash(message: unknown): Hex | null {
  if (typeof message === 'string') return hashMessage(message);
  if (!isObject(message)) return null;
  const { domain, types, primaryType, message: payload } = message;
  if (!isObject(domain) || !isObject(types) || typeof primaryType !== 'string' ||
    !isObject(payload)) return null;
  try {
    return hashTypedData({
      domain,
      types: types as Record<string, readonly { name: string; type: string }[]>,
      primaryType,
      message: payload,
    });
  } catch {
    return null;
  }
}

/** Independently computes the EIP-1271 SafeMessage hash, or null if payload is unrecognized. */
export function safeMessageHash(message: unknown, safe: Address, chainId: number,
  version: string | null): Hex | null {
  const inner = innerMessageHash(message);
  if (inner === null) return null;
  const m = VERSION_RE.exec(version ?? '');
  if (m === null) return null;
  const withChainId = Number(m[1]) > 1 || (Number(m[1]) === 1 && Number(m[2]) >= 3);
  const domain = withChainId ? { chainId, verifyingContract: safe } : { verifyingContract: safe };
  return hashTypedData({ domain, types: SAFE_MESSAGE_TYPES, primaryType: 'SafeMessage',
    message: { message: inner } });
}

function parseOwners(raw: unknown): Address[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((c): Address[] => {
    const owner = isObject(c) ? c.owner : null;
    return typeof owner === 'string' && isAddress(owner, { strict: false })
      ? [getAddress(owner)] : [];
  });
}

function hashWarning(computed: Hex | null, expected: Hex): {
  hashMatches: boolean | null; warning: string | null;
} {
  if (computed === null) {
    return { hashMatches: null, warning: 'message payload could not be hashed locally' };
  }
  const match = computed.toLowerCase() === expected.toLowerCase();
  return { hashMatches: match, warning: match ? null
    : `computed SafeMessage hash ${computed} does not match ${expected}` };
}

function parseMessageEntry(raw: unknown, safe: Address, chainId: number,
  info: SafeInfo): MessageEntry {
  if (!isObject(raw) || !isHex(raw.messageHash, HASH_RE)) {
    throw new CliError('server_error', 'the service gave a bad Safe message entry');
  }
  const signers = parseOwners(raw.confirmations);
  const isOwner = (a: Address) => info.owners.some((o) => o.toLowerCase() === a.toLowerCase());
  const confirmations = signers.filter(isOwner);
  const notOwners = signers.filter((a) => !isOwner(a));
  const { hashMatches, warning } = hashWarning(
    safeMessageHash(raw.message, safe, chainId, info.version), raw.messageHash);
  const proposedBy = typeof raw.proposedBy === 'string' &&
    isAddress(raw.proposedBy, { strict: false }) ? getAddress(raw.proposedBy) : null;
  return {
    messageHash: raw.messageHash, hashMatches,
    status: confirmations.length >= info.threshold ? 'confirmed' : 'pending',
    confirmations, notOwners, threshold: info.threshold, proposedBy,
    created: typeof raw.created === 'string' ? raw.created : null,
    message: raw.message, warning,
  };
}

function messageLines(m: MessageEntry): string[] {
  const preview = typeof m.message === 'string' ? quote(cut(m.message))
    : cut(JSON.stringify(m.message));
  return [
    ...(m.warning === null ? [] : [`WARNING ${m.warning}`]),
    `messageHash: ${m.messageHash} (hash verified: ${String(m.hashMatches ?? 'unchecked')})`,
    `Status: ${m.status} (${m.confirmations.length} of ${m.threshold} confirmations)`,
    ...(m.created === null ? [] : [`Created: ${m.created}`]),
    ...(m.proposedBy === null ? [] : [`Proposed by: ${m.proposedBy}`]),
    `Message (untrusted): ${preview}`,
  ];
}

async function fetchMessages(chain: string, safe: Address, hash: Hex | null, limit: number,
  signal: AbortSignal): Promise<unknown[]> {
  const path = hash === null ? `/api/v1/safes/${safe}/messages/?limit=${limit}`
    : `/api/v1/messages/${hash}/`;
  const reply = await call(chain, 'GET', path, undefined, signal);
  const err = failure(reply);
  if (err !== null) throw err;
  if (hash !== null) return [reply.body];
  const results: unknown = isObject(reply.body) ? reply.body.results : null;
  if (!Array.isArray(results)) {
    throw new CliError('server_error', 'the service gave a bad messages page');
  }
  return results as unknown[];
}

async function messages(values: Values): Promise<Result> {
  const safe = address(values, 'safe');
  const limit = parseLimit(given(values, 'limit'));
  const rawHash = given(values, 'hash');
  if (rawHash !== undefined && !isHex(rawHash, HASH_RE)) {
    throw new CliError('usage', '--hash must be a 32-byte 0x-prefixed hex messageHash');
  }
  const hash: Hex | null = rawHash ?? null;
  const chain = given(values, 'chain') ?? '';
  const chainId = await chainIdOf(chain);
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const infoReply = await call(chain, 'GET', `/api/v1/safes/${safe}/`, undefined, signal);
  const infoErr = failure(infoReply);
  if (infoErr !== null) throw infoErr;
  const info = infoReply.body as SafeInfo;
  const rawList = await fetchMessages(chain, safe, hash, limit, signal);
  const entries = rawList.map((item) => parseMessageEntry(item, safe, chainId, info));
  const head = `Safe ${safe} on ${chain} (${chainId}): ${entries.length} EIP-1271 message(s).`;
  return {
    data: { safe, chain, chainId, messages: entries },
    text: entries.length === 0 ? [head, 'No Safe messages found.']
      : [head, ...entries.flatMap((e) => ['', ...messageLines(e)])],
  };
}

export const MESSAGES: Command = {
  name: 'messages', writes: false, options: OPTIONS, run: messages,
  summary: 'List or inspect EIP-1271 off-chain Safe messages and independently verify their ' +
    'messageHash. Read only.',
};
