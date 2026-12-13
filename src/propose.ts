import { getAddress, isAddress, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { PrivateKeyAccount } from 'viem/accounts';
import { batchPlan, readBatches } from './batch-propose.ts';
import type { Batch } from './build.ts';
import { CHAINS } from './chains.ts';
import { CHAIN_LIST_DEADLINE_MS, checkOne, proposeChains } from './chains-propose.ts';
import type { Executed } from './chains-propose.ts';
import type { Command, Context, Io, Option, Result, Values } from './cli.ts';
import { CliError, EXIT } from './errors.ts';
import type { ErrorCode } from './errors.ts';
import { batchNote, risks, safeChanges } from './guard.ts';
import type { Trusted, Tx } from './guard.ts';
import { call, failure } from './http.ts';
import type { Reply } from './http.ts';
import { APP, identity } from './identity.ts';
import { KEY_SOURCE_OPTIONS, resolveProposerKey } from './key-vault.ts';
import { addressArg } from './lib.ts';
import { lookup } from './lookup.ts';
import type { ChainState } from './lookup.ts';
import { chainListOnce, ownerOptions, ownerPlan } from './owner-propose.ts';
import type { ChainList, ChainListRead } from './owner-propose.ts';
import type { OwnerChange } from './owner.ts';
import {
  buildNote, delegateStatus, explainRefusal, nextNonce, rowsByOwners, rowsForChain, rowsForSafe,
  safeTxHash, serviceLines, summaryLines, wantedNonce,
} from './proposal.ts';
import type { DelegateRow, DelegateStatus, NonceKind, SafeTx } from './proposal.ts';

export const MULTISIG = '/queue/api/v1/multisig-transactions';
const DELEGATE_ROWS_MAX = 100;
const UINT256_MAX = 2n ** 256n - 1n;
const WEI_RE = /^\d+$/;
const DATA_RE = /^0x([0-9a-fA-F]{2})*$/;
export const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const QUESTION = 'Propose this transaction? [y/N] ';
const OWNER_KEY = 'this key is an owner of the Safe. safe tx propose signs only as a delegate; ' +
  'owners use Safe{Wallet}.';
export const NEEDS_FLAG = ' and --allow-safe-changes, which a change of the Safe needs';
/** A failed read-back keeps a rate limit (3) or a server error (5); anything else exits 5. */
export const READ_BACK_EXITS = new Set<number>([EXIT.rate_limited, EXIT.server_error]);
// The message of loadKey(): the error of privateKeyToAccount() shows a key out of range.
export const BAD_KEY = 'set SAFE_DELEGATE_PRIVATE_KEY or pass --key-file <path> (from ' +
  'safe proposer new-key)';
const NO_CHAIN = 'missing --chain or --chains. There is no default chain: a Safe can have the ' +
  'same address on several chains.';
const CHOOSE = 'Choose one chain with --chain <slug>, or several with --chains <slug,slug> or ' +
  '--chains all.';

const OPTIONS = {
  chain: { type: 'string', description: 'The chain slug, for example sep. Or use --chains.' },
  chains: { type: 'string', description: 'The chain slugs separated by commas, or all: ' +
    'propose on each chain where the Safe is deployed, each with its own nonce.' },
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  to: { type: 'string', description: 'The address that the Safe calls. Or give an owner change, ' +
    'or --from-file.' },
  value: { type: 'string', description: 'The value in whole wei (default 0).' },
  data: { type: 'string', description: 'The calldata, 0x-prefixed hex (default 0x).' },
  'swap-owner': { type: 'string', description: 'In place of --to: replace an owner, ' +
    '<old owner>:<new owner>. Each chain gets the change built from its own owners.' },
  'add-owner': { type: 'string', description: 'In place of --to: add an owner.' },
  'remove-owner': { type: 'string', description: 'In place of --to: remove an owner.' },
  threshold: { type: 'string', description: 'In place of --to: the new threshold, alone or ' +
    'with --add-owner or --remove-owner (default: keep it, lowered to the owner count after a ' +
    'removal).' },
  'from-file': { type: 'string', multiple: true, description: 'In place of --to: a Transaction ' +
    'Builder JSON file; - reads stdin. Several calls become a MultiSendCallOnly batch. With ' +
    '--chains, give one file for each chain: its chainId names the chain.' },
  note: { type: 'string', required: true,
    description: 'The public one-line note: anyone who knows the Safe address can read it.' },
  nonce: { type: 'string', description: 'The nonce; a pending nonce proposes a replacement.' },
  ...KEY_SOURCE_OPTIONS,
  delegatecall: { type: 'boolean',
    description: "Operation 1: the target runs with the Safe's storage and funds." },
  'allow-safe-changes': { type: 'boolean', description: 'Allow a transaction that can change ' +
    'the Safe: its owners, threshold, modules, guard or singleton. --yes does not cover it.' },
  'dry-run': { type: 'boolean', description: 'Show the proposal; sign and send nothing.' },
  'expect-hash': { type: 'string', description: 'Send only when this is the safeTxHash.' },
  'expect-plan': { type: 'string',
    description: 'With --chains: send only when this is the plan digest of the dry run.' },
} satisfies Record<string, Option>;

type Input = { chain: string; safe: Address; to: Address; value: bigint; data: Hex; note: string;
  nonce?: string; delegatecall: boolean; allowSafeChanges: boolean; dryRun: boolean;
  expectHash?: string };
export type SafeInfo = { nonce: string; threshold: number; owners: string[];
  version: string | null; modules?: unknown; guard?: unknown; fallbackHandler?: unknown;
  moduleGuard?: unknown };
type Target = { chain: string; chainId: number; safe: Address };
/** executedBefore: an executed copy of the transaction. */
type Shown = { summary: string[]; changes: string[]; risks: string[];
  executedBefore?: Executed };
type Report = Shown & { rows: DelegateRow[]; nonce: number; threshold: number };
/** One chain to propose on; nonce: --nonce, else the next free nonce. */
export type Draft = { chain: string; safe: Address; tx: Tx; note: string; nonce?: string };
/** Everything that one chain proposes, before the signature; info: the Safe in the service. */
export type Plan = Report & { t: Target; tx: SafeTx; hash: Hex; status: DelegateStatus;
  body: Stored; trusted: Trusted[]; info: SafeInfo };
/** rerun: the options of a safe rerun after an unknown outcome. */
type Sending = Report & { rerun: string; link: string | null };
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

/** Runs a check whose Error becomes a CliError with this code and message. */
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

/** The options that need no request. */
function input(values: Values): Input {
  const value = given(values, 'value') ?? '0';
  const data = given(values, 'data') ?? '0x';
  const expectHash = given(values, 'expect-hash');
  checkFormats(value, data, expectHash);
  return { chain: String(values.chain), value: BigInt(value), data: data as Hex, expectHash,
    safe: guard('usage', () => addressArg('safe', String(values.safe))),
    // An owner change has no --to: the Safe calls itself.
    to: guard('usage', () => addressArg('to', String(values.to ?? values.safe))),
    note: guard('usage', () => buildNote(String(values.note))), nonce: given(values, 'nonce'),
    delegatecall: values.delegatecall === true, dryRun: values['dry-run'] === true,
    allowSafeChanges: values['allow-safe-changes'] === true };
}

/** A GET of the service; signal: as for call(). */
export async function read<T>(chain: string, path: string, signal?: AbortSignal): Promise<T> {
  const reply = await call(chain, 'GET', path, undefined, signal);
  const error = failure(reply);
  if (error !== null) throw error;
  return reply.body as T;
}

export async function chainIdOf(chain: string): Promise<number> {
  const id = (await read<{ chain_id?: unknown } | null>(chain, '/api/v1/about/ethereum-rpc/'))
    ?.chain_id;
  if (typeof id !== 'number') throw new CliError('server_error', 'the service gave no chain_id');
  if (!process.env.SAFE_TX_SERVICE_URL && Object.hasOwn(CHAINS, chain) && CHAINS[chain] !== id) {
    throw new CliError('refused',
      `the Transaction Service serves chain ${id}, not ${chain} (${String(CHAINS[chain])})`);
  }
  return id;
}

/** The non-zero address of this role; null means none; a value that is not an address stops. */
function trustedAddress(role: string, value: unknown): Address | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) {
    throw new CliError('server_error', `the service gave a ${role} that is not an address`);
  }
  return value.toLowerCase() === zeroAddress ? null : getAddress(value);
}

/** Safe 1.5.0 added the module guard; a version that does not parse counts as 1.5.0 or later. */
function hasModuleGuard(version: string | null): boolean {
  const match = /^(\d+)\.(\d+)\./.exec(version ?? '');
  if (match === null) return true;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 1 || (major === 1 && minor >= 5);
}

/** The modules, guards and fallback handler of the Safe: a call to one can change the Safe. */
export function trustedOf(info: SafeInfo): Trusted[] {
  const required: (keyof SafeInfo)[] = ['modules', 'guard', 'fallbackHandler',
    ...(hasModuleGuard(info.version) ? ['moduleGuard' as const] : [])];
  const absent = required.find((field) => info[field] === undefined);
  if (absent !== undefined) throw new CliError('server_error', `the service gave no ${absent}`);
  const modules: unknown[] = Array.isArray(info.modules) ? info.modules : [info.modules];
  if (modules.includes(null)) throw new CliError('server_error', 'the service gave no modules');
  const listed: [string, unknown][] = [...modules.map((m): [string, unknown] => ['module', m]),
    ['guard', info.guard], ['fallback handler', info.fallbackHandler],
    ['module guard', info.moduleGuard ?? null]];
  return listed.flatMap(([role, value]) => {
    const address = trustedAddress(role, value);
    return address === null ? [] : [{ role, address }];
  });
}

/** The Safe in the Transaction Service. */
export const infoOn = (chain: string, safe: Address) =>
  read<SafeInfo>(chain, `/api/v1/safes/${safe}/`);

/** The pending proposals of the Safe with this nonce. */
const atNonce = (t: Target, nonce: number) =>
  `/queue/api/v1/safes/${t.safe}/multisig-transactions?chainId=${t.chainId}&nonce=${nonce}` +
  '&executed=false';

async function pickNonce(
  t: Target, safeNonce: number, wanted?: string,
): Promise<{ nonce: number; kind: NonceKind }> {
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

/** The batch of the transaction, a warning for each change of the Safe and risk, the summary. */
export function writeSummary(io: Io, tx: SafeTx, shown: Shown): void {
  const batch = shown.changes.length === 0 ? batchNote(tx) : null;
  const notes = [...shown.changes, ...shown.risks].map((warning) => `WARNING ${warning}`);
  for (const note of [...(batch === null ? [] : [batch]), ...notes, 'summary']) {
    io.err(`safe: ${note}\n`);
  }
  for (const line of shown.summary) io.err(`  ${line}\n`);
}

/** Stops unless the transaction hashes to the safeTxHash that --expect-hash gives. */
function checkExpectedHash(expected: string | undefined, hash: Hex, nonce: number): void {
  if (expected === undefined || expected.toLowerCase() === hash.toLowerCase()) return;
  throw new CliError('refused', 'the transaction is not the one of the dry run: --expect-hash ' +
    `is ${expected}, it now hashes to ${hash} (nonce ${nonce}). Nothing was signed or sent. Run ` +
    'the dry run again and check its summary.');
}

/** --yes never covers a change of the Safe. */
export function checkSafeChanges(changes: string[], allowed: boolean): void {
  if (changes.length === 0 || allowed) return;
  throw new CliError('refused', `this transaction can change the Safe: ${changes.join('; ')}. ` +
    'Nothing was signed or sent. If the owners want this change, run again with ' +
    '--allow-safe-changes.');
}

function dryRun(io: Io, p: Plan, allowed: boolean) {
  const { body, hash, status: s } = p;
  const flag = p.changes.length > 0 && !allowed ? NEEDS_FLAG : '';
  const next = `run again without --dry-run and with --expect-hash ${hash}${flag}`;
  io.err(`safe: to send, ${next}\n`);
  io.err('safe: dry run only; nothing was signed or sent.\n');
  const data = { mode: 'dry-run', safeTxHash: hash, summary: p.summary,
    safeChanges: p.changes, risks: p.risks,
    ...(p.executedBefore && { executedBefore: p.executedBefore }),
    delegate: { status: s.kind, message: s.message },
    request: { method: 'POST', path: MULTISIG, body }, next: { expectHash: hash } };
  return { data, text: [...p.summary,
    `Dry run only; nothing was signed or sent. To send, ${next}.`] };
}

/** What every install can use to check a proposal: its Safe{Wallet} page and its API path. */
const checkLines = (hash: Hex, link: string | null) => [`  safeTxHash: ${hash}`,
  ...(link === null ? [] : [`  Safe{Wallet}: ${link}`]), `  Check: GET ${MULTISIG}/${hash}`];

function unknownOutcome(cause: CliError, check: string[], rerun: string): CliError {
  return new CliError(cause.code, [
    'the outcome is unknown: the service may have stored the proposal.', ...check,
    '  200: it is proposed. 404: it is not.',
    `  Run it again only with ${rerun}: a stored proposal then gives mode exists. A run ` +
      'without them can take the next nonce and propose a second transaction.', ...cause.lines,
  ]);
}

/** A read-back that failed after the service stored the proposal; mode: by this run or before. */
export class ReadBackError extends CliError {
  readonly stored: { mode: 'sent' | 'exists'; why: string };

  constructor(code: ErrorCode, lines: string[], stored: ReadBackError['stored']) {
    super(code, lines);
    this.stored = stored;
  }
}

function readBackFailed(cause: unknown, check: string[], mode: 'sent' | 'exists') {
  const kept = cause instanceof CliError && READ_BACK_EXITS.has(cause.exit);
  return new ReadBackError(kept ? cause.code : 'server_error', [
    'proposed: the service stored the proposal, but the read-back failed. Do not propose it ' +
      'again.', ...check, ...linesOf(cause),
  ], { mode, why: linesOf(cause).join(' ') });
}

/** After a stored proposal every read-back failure exits 5, except a 429 (3). */
async function readBack(
  chain: string, hash: Hex, mode: 'sent' | 'exists', check: string[],
): Promise<Stored> {
  const reply = await call(chain, 'GET', `${MULTISIG}/${hash}`)
    .catch((error: unknown) => { throw readBackFailed(error, check, mode); });
  const error = failure(reply);
  if (error === null && isRecord(reply.body)) return reply.body;
  throw readBackFailed(error ?? 'the reply is not a JSON object', check, mode);
}

/** The POST; when no response arrived, the outcome is unknown. */
function post(chain: string, check: string[], rerun: string, body: unknown): Promise<Reply> {
  return call(chain, 'POST', MULTISIG, body).catch((error: unknown) => {
    if (!(error instanceof CliError) || error.code === 'usage') throw error;
    throw unknownOutcome(error, check, rerun);
  });
}

/** The error of a POST reply that is not a 2xx; a 5xx leaves the outcome unknown. */
function postError(reply: Reply, rows: DelegateRow[], check: string[], rerun: string) {
  const error = failure(reply);
  if (error === null || error.exit === EXIT.rate_limited) return error;
  if (error.code !== 'rejected') return unknownOutcome(error, check, rerun);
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
function report(mode: 'sent' | 'exists', t: Stored, r: Sending) {
  const { safeTxHash: h, nonce, proposer, proposedVia, proposedBy, originName, notes } = t;
  const confirmations = Array.isArray(t.confirmations) ? t.confirmations.length : 0;
  const data = { mode, safeTxHash: h, nonce, proposer, proposedVia, proposedBy, originName,
    notes, confirmations, confirmationsRequired: r.threshold, summary: r.summary, risks: r.risks,
    ...(r.executedBefore && { executedBefore: r.executedBefore }), link: r.link };
  const done = mode === 'sent' ? 'Proposed' : 'Already proposed; nothing new was stored';
  return { data, text: [...r.summary, `${done}: safeTxHash ${String(h)}, ${confirmations} of ` +
    `${r.threshold} confirmations. Owners confirm and execute it in Safe{Wallet}.`,
  ...(r.link === null ? [] : [`Safe{Wallet}: ${r.link}`])] };
}

/** The checks after a stored proposal: the safeTxHash of the service and the same nonce. */
async function checkStored(io: Io, t: Target, returned: unknown, hash: Hex, nonce: number) {
  if (typeof returned !== 'string' || returned.toLowerCase() !== hash.toLowerCase()) {
    io.err(`safe: WARNING the service returned safeTxHash ${String(returned)}, not ${hash}. ` +
      'Check the proposal in Safe{Wallet} before anyone confirms it.\n');
  }
  await warnSameNonce(io, t, nonce);
}

export async function send(io: Io, t: Target, hash: Hex, body: unknown, r: Sending) {
  const check = checkLines(hash, r.link);
  const reply = await post(t.chain, check, r.rerun, body);
  if (reply.status === 409) {
    // The service answers 409 only after every other check passed: the proposal is pending.
    const stored = await readBack(t.chain, hash, 'exists', check);
    io.err('safe: already proposed; nothing new was stored.\n');
    await checkStored(io, t, stored.safeTxHash, hash, r.nonce);
    return report('exists', stored, r);
  }
  const error = postError(reply, r.rows, check, r.rerun);
  if (error !== null) throw error;
  const sent = isRecord(reply.body) && reply.body.safeTxHash ? reply.body
    : await readBack(t.chain, hash, 'sent', check);
  io.err('safe: proposed. Owners confirm and execute it in Safe{Wallet}.\n');
  await checkStored(io, t, sent.safeTxHash, hash, r.nonce);
  return report('sent', sent, r);
}

/** The Safe{Wallet} page of a proposal; null without the shortName of the chain. */
export const linkOf = (shortName: string | null, safe: Address, hash: Hex) =>
  (shortName === null ? null : 'https://app.safe.global/transactions/tx?safe=' +
    `${shortName}:${safe}&id=multisig_${safe}_${hash}`);

/** The shortName of the chain in the chain list of the run, else null. */
export function shortNameOf(io: Io, chainId: number, list: ChainList): string | null {
  const shortName = typeof list === 'string' ? null : list.get(chainId)?.shortName ?? null;
  if (shortName !== null) return shortName;
  const why = typeof list === 'string' ? list :
    `the Safe Config Service has no shortName for chain ${chainId}`;
  io.err(`safe: no Safe{Wallet} link: ${why}\n`);
  return null;
}

/** The plan of one chain: Safe, chain ID, nonce, safeTxHash, registrations, summary, body. */
export async function planChain(o: Draft, delegate: { address: Address }): Promise<Plan> {
  const info = await infoOn(o.chain, o.safe);
  if (info.owners.some((owner) => getAddress(owner) === delegate.address)) {
    throw new CliError('refused', OWNER_KEY);
  }
  const t: Target = { chain: o.chain, chainId: await chainIdOf(o.chain), safe: o.safe };
  const trusted = trustedOf(info);
  const picked = await pickNonce(t, Number(info.nonce), o.nonce);
  const tx: SafeTx = { ...o.tx, nonce: BigInt(picked.nonce) };
  const hash = guard('refused', () => safeTxHash(tx, o.safe, t.chainId, info.version));
  const rows = await registrations(t, delegate.address, info.owners);
  const status = delegateStatus(rows);
  const summary = summaryLines({ chain: o.chain, chainId: t.chainId, safe: o.safe, tx,
    nonceKind: picked.kind, note: o.note, hash, delegate: status.message,
    services: serviceLines(process.env.SAFE_TX_SERVICE_URL, process.env.SAFE_QUEUE_SERVICE_URL) });
  const body = proposalBody(t, tx, o.note);
  const warned = risks(tx);
  return { t, tx, hash, body, status, rows, nonce: picked.nonce, threshold: info.threshold,
    summary: [...summary, ...warned.map((risk) => `Risk: ${risk}`)],
    changes: safeChanges(tx, o.safe, trusted), risks: warned, trusted, info };
}

/** The chains where the Safe is deployed, as far as the lookup knows. */
function deployedLine(safe: Address, states: ChainState[]): string {
  const deployed = states.filter((c) => c.status === 'deployed').map((c) => c.chain);
  const failed = states.filter((c) => c.status === 'error').length;
  const where = deployed.length > 0 ? `on ${deployed.join(', ')}` : 'on no chain that answered';
  return `${safe} is deployed ${where}${failed > 0 ? ` (${failed} chain(s) did not answer)` : ''}.`;
}

/** Refuses a run with no chain; the message lists the chains where the Safe is deployed. */
async function missingChain(values: Values): Promise<never> {
  const safe = guard('usage', () => addressArg('safe', String(values.safe)));
  let found: string;
  try {
    found = deployedLine(safe, await lookup(safe));
  } catch (error) {
    found = `The chains of ${safe} could not be read: ${messageOf(error)}`;
  }
  throw new CliError('usage', [NO_CHAIN, found, CHOOSE]);
}

/** --chain or --chains, each with the options that it takes. */
async function checkMode(values: Values): Promise<void> {
  const many = values.chains !== undefined;
  if (!many && values.chain === undefined) await missingChain(values);
  if (many === (values.chain !== undefined)) {
    throw new CliError('usage', 'give either --chain <slug> or --chains <slugs|all>');
  }
  const wrong = (many ? ['nonce', 'expect-hash'] : ['expect-plan'])
    .find((name) => values[name] !== undefined);
  if (wrong === undefined) return;
  throw new CliError('usage', many ? `--chains takes no --${wrong}: each chain has its own ` +
    'nonce and safeTxHash' : `--${wrong} needs --chains`);
}

/** The plan of --chain: of the batch file, of the owner change, or of --to. */
function onePlan(io: Io, d: Draft, s: { change: OwnerChange | null; batches: Batch[] | null;
  list: ChainListRead }, delegate: { address: Address }): Promise<Plan> {
  if (s.batches !== null) return batchPlan(io, d, s.batches, delegate, s.list);
  return s.change === null ? planChain(d, delegate) :
    ownerPlan(io, d, s.change, delegate, s.list);
}

export type DelegateAccount = {
  address: Address;
  sign: (arg: { hash: Hex }) => Promise<Hex>;
};

export async function loadDelegate(values: Values, ctx: Context): Promise<PrivateKeyAccount> {
  let key: Hex;
  try {
    key = await resolveProposerKey(values, ctx);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('usage', messageOf(error));
  }
  return guard('usage', () => privateKeyToAccount(key), BAD_KEY);
}

export type PreparedSingle = {
  plan: Plan;
  o: Input;
  delegate: DelegateAccount;
  list: ChainListRead;
};

/** Plans and validates a single-chain proposal (including confirmation) before signing/sending. */
export async function prepareSingleProposal(
  values: Values, ctx: Context, preloaded?: DelegateAccount,
): Promise<PreparedSingle> {
  const o = input(values);
  const delegate = preloaded ?? await loadDelegate(values, ctx);
  const tx: Tx = { to: o.to, value: o.value, data: o.data, operation: o.delegatecall ? 1 : 0 };
  const list = chainListOnce(CHAIN_LIST_DEADLINE_MS);
  const plan = await checkOne(ctx.io, await planChain({ ...o, tx }, delegate), false, list);
  checkExpectedHash(o.expectHash, plan.hash, plan.nonce);
  if (!o.dryRun) {
    checkSafeChanges(plan.changes, o.allowSafeChanges);
    if (plan.status.kind === 'not-registered') {
      throw new CliError('rejected', plan.status.message);
    }
    if (!ctx.yes && !(await ctx.io.confirm(QUESTION))) {
      throw new CliError('refused', 'not confirmed; nothing was signed or sent');
    }
  }
  return { plan, o, delegate, list };
}

/** Completes a prepared single-chain proposal (returns dry-run result or signs & posts). */
export async function completeSingleProposal(
  prep: PreparedSingle, ctx: Context,
): Promise<Result> {
  const { plan, o, delegate, list } = prep;
  if (o.dryRun) return dryRun(ctx.io, plan, o.allowSafeChanges);
  const { t, hash, body } = plan;
  const link = linkOf(shortNameOf(ctx.io, t.chainId, await list()), o.safe, hash);
  const rerun = `--nonce ${plan.nonce} --expect-hash ${hash} in place of any --nonce or ` +
    '--expect-hash';
  const signature = await delegate.sign({ hash });
  return send(ctx.io, t, hash, { ...body, signatures: [signature] }, { ...plan, rerun, link });
}

async function finalizeProposal(p: {
  ctx: Context; plan: Plan; o: Input;
  delegate: { address: Address; sign: (arg: { hash: Hex }) => Promise<Hex> };
  list: ChainListRead;
}): Promise<Result> {
  const { ctx, plan, o, delegate, list } = p;
  checkExpectedHash(o.expectHash, plan.hash, plan.nonce);
  if (o.dryRun) return dryRun(ctx.io, plan, o.allowSafeChanges);
  checkSafeChanges(plan.changes, o.allowSafeChanges);
  if (plan.status.kind === 'not-registered') throw new CliError('rejected', plan.status.message);
  if (!ctx.yes && !(await ctx.io.confirm(QUESTION))) {
    throw new CliError('refused', 'not confirmed; nothing was signed or sent');
  }
  return completeSingleProposal({ plan, o, delegate, list }, ctx);
}

async function propose(values: Values, ctx: Context): Promise<Result> {
  await checkMode(values);
  const batches = await readBatches(values);
  const change = batches === null ? ownerOptions(values) : null;
  const o = input(values);
  const delegate = await loadDelegate(values, ctx);
  const tx: Tx = { to: o.to, value: o.value, data: o.data, operation: o.delegatecall ? 1 : 0 };
  if (values.chains !== undefined) {
    return proposeChains(values, ctx, { ...o, tx, change, batches, delegate });
  }
  const list = chainListOnce(CHAIN_LIST_DEADLINE_MS);
  const plan = await checkOne(ctx.io, await onePlan(ctx.io, { ...o, tx },
    { change, batches, list }, delegate), change !== null, list);
  return finalizeProposal({ ctx, plan, o, delegate, list });
}

export const TX_PROPOSE: Command = {
  name: 'tx propose', writes: true, preview: 'dry-run', options: OPTIONS, run: propose,
  summary: 'Propose a transaction as a registered delegate; owners confirm and execute it in ' +
    'Safe{Wallet}.',
};
