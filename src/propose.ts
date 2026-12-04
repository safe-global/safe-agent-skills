import { getAddress, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { addressArg, loadKey } from '../scripts/lib.ts';
import {
  buildNote, delegateStatus, explainRefusal, nextNonce, rowsByOwners, rowsForChain, rowsForSafe,
  safeTxHash, serviceLines, summaryLines, wantedNonce,
} from '../scripts/propose.ts';
import type { DelegateRow, DelegateStatus, NonceKind, SafeTx } from '../scripts/propose.ts';
import type { Command, Context, Io, Option, Result, Values } from './cli.ts';
import { CliError, EXIT } from './errors.ts';
import type { ErrorCode } from './errors.ts';
import { call, failure } from './http.ts';
import type { Reply } from './http.ts';
import { APP, identity } from './identity.ts';

const MULTISIG = '/queue/api/v1/multisig-transactions';
const DELEGATE_ROWS_MAX = 100;
const UINT256_MAX = 2n ** 256n - 1n;
const WEI_RE = /^\d+$/;
const DATA_RE = /^0x([0-9a-fA-F]{2})*$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const QUESTION = 'Propose this transaction? [y/N] ';
const OWNER_KEY = 'this key is an owner of the Safe. safe tx propose signs only as a delegate; ' +
  'owners use Safe{Wallet}.';
/** A failed read-back keeps a rate limit (3) or a server error (5); anything else exits 5. */
export const READ_BACK_EXITS = new Set<number>([EXIT.rate_limited, EXIT.server_error]);
// The message of loadKey(): the error of privateKeyToAccount() shows a key out of range.
export const BAD_KEY = 'set SAFE_DELEGATE_PRIVATE_KEY or pass --key-file <path> (from ' +
  'sign-delegate.ts new-key)';

const OPTIONS = {
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  to: { type: 'string', required: true, description: 'The address that the Safe calls.' },
  value: { type: 'string', description: 'The value in whole wei (default 0).' },
  data: { type: 'string', description: 'The calldata, 0x-prefixed hex (default 0x).' },
  note: { type: 'string', required: true,
    description: 'The public one-line note: anyone who knows the Safe address can read it.' },
  nonce: { type: 'string', description: 'The nonce; a pending nonce proposes a replacement.' },
  'key-file': { type: 'string',
    description: 'A file with the delegate key, mode 0600 (default SAFE_DELEGATE_PRIVATE_KEY).' },
  delegatecall: { type: 'boolean',
    description: "Operation 1: the target runs with the Safe's storage and funds." },
  'dry-run': { type: 'boolean', description: 'Show the proposal; sign and send nothing.' },
  'expect-hash': { type: 'string', description: 'Send only when this is the safeTxHash.' },
} satisfies Record<string, Option>;

type Input = { chain: string; safe: Address; to: Address; value: bigint; data: Hex; note: string;
  nonce?: string; delegatecall: boolean; dryRun: boolean; expectHash?: string };
type SafeInfo = { nonce: string; threshold: number; owners: string[]; version: string | null };
type Target = { chain: string; chainId: number; safe: Address };
type Report = { rows: DelegateRow[]; summary: string[]; nonce: number; threshold: number };
type Stored = Record<string, unknown>;

const isRecord = (value: unknown): value is Stored =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const messageOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error));
/** The lines of a thrown value for a message: a CliError keeps its lines. */
export const linesOf = (error: unknown): readonly string[] =>
  (error instanceof CliError ? error.lines : [messageOf(error)]);

export function given(values: Values, name: string): string | undefined {
  const value = values[name];
  return typeof value === 'string' ? value : undefined;
}

/** Runs a check of the scripts, whose Error becomes a CliError with this code and message. */
export function guard<T>(code: ErrorCode, check: () => T, message?: string): T {
  try {
    return check();
  } catch (error) {
    throw new CliError(code, message ?? messageOf(error));
  }
}

function checkFormats(value: string, data: string, expectHash: string | undefined): void {
  if (!WEI_RE.test(value)) throw new CliError('usage', '--value is a whole number of wei');
  if (BigInt(value) > UINT256_MAX) throw new CliError('usage', '--value is over 2^256 - 1 wei');
  if (!DATA_RE.test(data)) throw new CliError('usage', '--data is 0x-prefixed hex bytes');
  if (expectHash !== undefined && !HASH_RE.test(expectHash)) {
    throw new CliError('usage', `--expect-hash: ${expectHash} is not a 32-byte hex safeTxHash`);
  }
}

/** The options that need no request, checked in the order of scripts/propose.ts. */
function input(values: Values): Input {
  const value = given(values, 'value') ?? '0';
  const data = given(values, 'data') ?? '0x';
  const expectHash = given(values, 'expect-hash');
  checkFormats(value, data, expectHash);
  return { chain: String(values.chain), value: BigInt(value), data: data as Hex, expectHash,
    safe: guard('usage', () => addressArg('safe', String(values.safe))),
    to: guard('usage', () => addressArg('to', String(values.to))),
    note: guard('usage', () => buildNote(String(values.note))), nonce: given(values, 'nonce'),
    delegatecall: values.delegatecall === true, dryRun: values['dry-run'] === true };
}

export async function read<T>(chain: string, path: string): Promise<T> {
  const reply = await call(chain, 'GET', path);
  const error = failure(reply);
  if (error !== null) throw error;
  return reply.body as T;
}

export async function chainIdOf(chain: string): Promise<number> {
  const id = (await read<{ chain_id?: unknown } | null>(chain, '/api/v1/about/ethereum-rpc/'))
    ?.chain_id;
  if (typeof id !== 'number') throw new CliError('server_error', 'the service gave no chain_id');
  return id;
}

/** The pending proposals of the Safe with this nonce. */
const atNonce = (t: Target, nonce: number) =>
  `/queue/api/v1/safes/${t.safe}/multisig-transactions?chainId=${t.chainId}&nonce=${nonce}` +
  '&executed=false';

async function pickNonce(t: Target, safeNonce: number, wanted?: string):
  Promise<{ nonce: number; kind: NonceKind }> {
  if (wanted !== undefined) {
    const nonce = guard('usage', () => wantedNonce(wanted, safeNonce));
    const pending = await read<{ count?: number; results?: unknown[] }>(t.chain, atNonce(t, nonce));
    const count = pending.count ?? pending.results?.length ?? 0;
    return { nonce, kind: count > 0 ? 'replaces' : 'given' };
  }
  // The queue holds only nonces from the Safe nonce up; nonceOrder must be camel case.
  const { results: [last] } = await read<{ results: { nonce: string }[] }>(t.chain,
    `${MULTISIG}/queue?safes=${t.safe}:${t.chainId}&nonceOrder=desc&limit=1`);
  return { nonce: nextNonce(safeNonce, last === undefined ? null : Number(last.nonce)),
    kind: 'next' };
}

/** The registrations of the delegate that apply to this Safe, chain and owners. */
async function registrations(t: Target, delegate: Address, owners: string[]) {
  const { results } = await read<{ results: DelegateRow[] }>(t.chain,
    `/queue/api/v1/delegates?delegate=${delegate}&limit=${DELEGATE_ROWS_MAX}`);
  return rowsByOwners(rowsForChain(rowsForSafe(results, t.safe), t.chainId), owners);
}

/** The proposal without its signature; the service computes the safeTxHash itself. */
function proposalBody(t: Target, tx: SafeTx, note: string) {
  const { originName, originUrl, declared } =
    identity(APP, process.env.SAFE_AGENT_SKILL_TEST === '1');
  return { chainId: t.chainId, safe: t.safe, to: tx.to, value: tx.value.toString(),
    data: tx.data === '0x' ? null : tx.data, operation: tx.operation, safeTxGas: 0, baseGas: 0,
    gasPrice: 0, gasToken: zeroAddress, refundReceiver: zeroAddress, nonce: Number(tx.nonce),
    notes: note, originName, originUrl, declared };
}

/** The delegatecall warning, if any, then the summary. */
function writeSummary(io: Io, o: Input, summary: string[]): void {
  if (o.delegatecall) {
    io.err(`safe: WARNING operation 1 (delegatecall): ${o.to} runs with the Safe's storage and ` +
      'funds. Owners must trust that contract.\n');
  }
  io.err('safe: summary\n');
  for (const line of summary) io.err(`  ${line}\n`);
}

/** Stops unless the transaction hashes to the safeTxHash that --expect-hash gives. */
function checkExpectedHash(expected: string | undefined, hash: Hex, nonce: number): void {
  if (expected === undefined || expected.toLowerCase() === hash.toLowerCase()) return;
  throw new CliError('refused', `the transaction is not the one of the dry run: --expect-hash ` +
    `is ${expected}, it now hashes to ${hash} (nonce ${nonce}). Nothing was signed or sent. Run ` +
    'the dry run again and check its summary.');
}

function dryRun(io: Io, body: Stored, hash: Hex, summary: string[], s: DelegateStatus) {
  const next = `to send, run again without --dry-run and with --expect-hash ${hash}`;
  io.err(`safe: ${next}\n`);
  io.err('safe: dry run only; nothing was signed or sent.\n');
  const data = { mode: 'dry-run', safeTxHash: hash, summary,
    delegate: { status: s.kind, message: s.message },
    request: { method: 'POST', path: MULTISIG, body }, next: { expectHash: hash } };
  return { data, text: [...summary, `Dry run only; nothing was signed or sent. To send, run ` +
    `again without --dry-run and with --expect-hash ${hash}.`] };
}

const checkLines = (chain: string, hash: Hex) => [`  safeTxHash: ${hash}`,
  `  Check: scripts/safe-api.sh ${chain} GET ${MULTISIG}/${hash}`];

function unknownOutcome(cause: CliError, chain: string, hash: Hex, nonce: number): CliError {
  return new CliError(cause.code, ['the outcome is unknown: the service may have stored the ' +
    'proposal.', ...checkLines(chain, hash), '  200: it is proposed. 404: it is not.',
    `  Run it again only with --nonce ${nonce} --expect-hash ${hash} in place of any --nonce ` +
    'or --expect-hash: a stored proposal then gives mode exists. A run without them can take ' +
    'the next nonce and propose a second transaction.', ...cause.lines]);
}

function readBackFailed(cause: unknown, chain: string, hash: Hex): CliError {
  const kept = cause instanceof CliError && READ_BACK_EXITS.has(cause.exit);
  return new CliError(kept ? cause.code : 'server_error', ['proposed: the service stored the ' +
    'proposal, but the read-back failed. Do not propose it again.', ...checkLines(chain, hash),
    ...linesOf(cause)]);
}

/** After a stored proposal every read-back failure exits 5, except a 429 (3). */
async function readBack(chain: string, hash: Hex): Promise<Stored> {
  const reply = await call(chain, 'GET', `${MULTISIG}/${hash}`)
    .catch((error: unknown) => { throw readBackFailed(error, chain, hash); });
  const error = failure(reply);
  if (error === null && isRecord(reply.body)) return reply.body;
  throw readBackFailed(error ?? 'the reply is not a JSON object', chain, hash);
}

/** The POST; when no response arrived, the outcome is unknown. */
function post(chain: string, hash: Hex, nonce: number, body: unknown): Promise<Reply> {
  return call(chain, 'POST', MULTISIG, body).catch((error: unknown) => {
    if (!(error instanceof CliError) || error.code === 'usage') throw error;
    throw unknownOutcome(error, chain, hash, nonce);
  });
}

/** The error of a POST reply that is not a 2xx; a 5xx leaves the outcome unknown. */
function postError(reply: Reply, rows: DelegateRow[], chain: string, hash: Hex, nonce: number) {
  const error = failure(reply);
  if (error === null || error.exit === EXIT.rate_limited) return error;
  if (error.code !== 'rejected') return unknownOutcome(error, chain, hash, nonce);
  return new CliError('rejected', `${error.message} ${explainRefusal(reply.body, rows).message}`);
}

/** Separate runs do not coordinate, so two proposals can share a nonce. */
async function warnSameNonce(io: Io, t: Target, nonce: number): Promise<void> {
  const body = await read<unknown>(t.chain, atNonce(t, nonce)).catch((error: unknown) => {
    const [first = '', ...rest] = linesOf(error);
    io.err(`safe: could not list the proposals with nonce ${nonce}: ${first}\n`);
    for (const line of rest) io.err(`${line}\n`);
  });
  const count = isRecord(body) && 'count' in body ? Number(body.count) : 0;
  if (count <= 1) return;
  io.err(`safe: WARNING ${count} proposals have nonce ${nonce}; only one can execute. Tell the ` +
    'owners which one to confirm in Safe{Wallet}.\n');
}

/** The result of a stored proposal: sent now, or already stored by an earlier run. */
function report(mode: 'sent' | 'exists', t: Stored, r: Report): Result {
  const { safeTxHash: h, nonce, proposer, proposedVia, proposedBy, originName, notes } = t;
  const confirmations = Array.isArray(t.confirmations) ? t.confirmations.length : 0;
  const data = { mode, safeTxHash: h, nonce, proposer, proposedVia, proposedBy, originName,
    notes, confirmations, confirmationsRequired: r.threshold, summary: r.summary };
  const done = mode === 'sent' ? 'Proposed' : 'Already proposed; nothing new was stored';
  return { data, text: [...r.summary, `${done}: safeTxHash ${String(h)}, ${confirmations} of ` +
    `${r.threshold} confirmations. Owners confirm and execute it in Safe{Wallet}.`] };
}

/** The checks after a stored proposal: the safeTxHash of the service and the same nonce. */
async function checkStored(io: Io, t: Target, returned: unknown, hash: Hex, nonce: number) {
  if (typeof returned !== 'string' || returned.toLowerCase() !== hash.toLowerCase()) {
    io.err(`safe: WARNING the service returned safeTxHash ${String(returned)}, not ${hash}. ` +
      'Check the proposal in Safe{Wallet} before anyone confirms it.\n');
  }
  await warnSameNonce(io, t, nonce);
}

async function send(io: Io, t: Target, hash: Hex, body: unknown, r: Report): Promise<Result> {
  const reply = await post(t.chain, hash, r.nonce, body);
  if (reply.status === 409) {
    // The service answers 409 only after every other check passed: the proposal is pending.
    const stored = await readBack(t.chain, hash);
    io.err('safe: already proposed; nothing new was stored.\n');
    await checkStored(io, t, stored.safeTxHash, hash, r.nonce);
    return report('exists', stored, r);
  }
  const error = postError(reply, r.rows, t.chain, hash, r.nonce);
  if (error !== null) throw error;
  const sent = isRecord(reply.body) && reply.body.safeTxHash ? reply.body
    : await readBack(t.chain, hash);
  io.err('safe: proposed. Owners confirm and execute it in Safe{Wallet}.\n');
  await checkStored(io, t, sent.safeTxHash, hash, r.nonce);
  return report('sent', sent, r);
}

async function propose(values: Values, ctx: Context): Promise<Result> {
  const o = input(values);
  const key = guard('usage', () => loadKey(given(values, 'key-file')));
  const delegate = guard('usage', () => privateKeyToAccount(key), BAD_KEY);
  const info = await read<SafeInfo>(o.chain, `/api/v1/safes/${o.safe}/`);
  if (info.owners.some((owner) => getAddress(owner) === delegate.address)) {
    throw new CliError('refused', OWNER_KEY);
  }
  const t: Target = { chain: o.chain, chainId: await chainIdOf(o.chain), safe: o.safe };
  const picked = await pickNonce(t, Number(info.nonce), o.nonce);
  const tx: SafeTx = { to: o.to, value: o.value, data: o.data, operation: o.delegatecall ? 1 : 0,
    nonce: BigInt(picked.nonce) };
  const hash = guard('refused', () => safeTxHash(tx, o.safe, t.chainId, info.version));
  const rows = await registrations(t, delegate.address, info.owners);
  const status = delegateStatus(rows);
  const summary = summaryLines({ chain: o.chain, chainId: t.chainId, safe: o.safe, tx,
    nonceKind: picked.kind, note: o.note, hash, delegate: status.message,
    services: serviceLines(process.env.SAFE_TX_SERVICE_URL, process.env.SAFE_QUEUE_SERVICE_URL) });
  const body = proposalBody(t, tx, o.note);
  writeSummary(ctx.io, o, summary);
  checkExpectedHash(o.expectHash, hash, picked.nonce);
  if (o.dryRun) return dryRun(ctx.io, body, hash, summary, status);
  if (status.kind === 'not-registered') throw new CliError('rejected', status.message);
  if (!ctx.yes && !(await ctx.io.confirm(QUESTION))) {
    throw new CliError('refused', 'not confirmed; nothing was signed or sent');
  }
  const signature = await delegate.sign({ hash });
  return send(ctx.io, t, hash, { ...body, signatures: [signature] },
    { rows, summary, nonce: picked.nonce, threshold: info.threshold });
}

export const TX_PROPOSE: Command = {
  name: 'tx propose', writes: true, preview: 'dry-run', options: OPTIONS, run: propose,
  summary: 'Propose a transaction as a registered delegate; owners confirm and execute it in ' +
    'Safe{Wallet}.',
};
