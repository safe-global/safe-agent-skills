import { encodeFunctionData, parseAbi, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { QUEUE_ROWS_MAX, queueOf } from './chains-propose.ts';
import type { Item, Queue } from './chains-propose.ts';
import { chainIdOf } from './chains.ts';
import type { Io, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { safeChanges } from './guard.ts';
import type { Trusted, Tx } from './guard.ts';
import { NOT_LISTED, rpcsOf, viemRpcs } from './lookup.ts';
import type { ChainState, Rpcs } from './lookup.ts';
import { ownerChange, readChange, readOwners } from './owner.ts';
import type { Built, OwnerChange, OwnerState } from './owner.ts';
import { linesOf, planChain } from './propose.ts';
import type { Draft, Plan } from './propose.ts';
import { configChains, fieldText, rpc } from './rpc.ts';
import type { ConfigChain, RpcEndpoint } from './rpc.ts';
import { QUANTITY_RE, resultOf } from './simulate.ts';

/** The owners, the threshold and the nonce of the Safe on one chain at one block, before and
 * after the change; method null: the Safe already has the owners and the threshold of the
 * change. */
export type OwnerRow = { method: string | null; block: string; safeNonce: string;
  prevOwner: Address | null; ownersBefore: Address[]; ownersAfter: Address[];
  thresholdBefore: number; thresholdAfter: number };
type Where = Pick<ChainState, 'chain' | 'chainId' | 'shortName'>;
type Read = OwnerState & { nonce: bigint };
/** built: null when the Safe already has the owners and the threshold of the change. */
type Changed = { c: Where; state: Read; built: Built | null };
type Refused = { c: Where; why: string };
/** proposer: the address of the delegate key that signs the proposals. */
type OwnerRun = { safe: Address; change: OwnerChange; proposer: Address };
/** limit: the name and the value of the deadline that signal ends. */
type Limit = { signal: AbortSignal; limit: string };

const OWNER_READ_DEADLINE_MS = 20_000;

// The owner options of tx propose, by the names of tx owner that readChange() reads.
const OWNER_OPTIONS = { 'swap-owner': 'swap', 'add-owner': 'add', 'remove-owner': 'remove',
  threshold: 'threshold' } as const;
const TX_OPTIONS = ['to', 'value', 'data', 'delegatecall'];
// Only the start of a message of readChange() names options; the value of the user follows ': '.
const TX_OWNER_NAME_RE = /--(swap|add|remove)\b/g;
const SETS_THRESHOLD = ['addOwnerWithThreshold', 'removeOwner'];
const NOTHING = 'Nothing was signed or sent.';
const NONCE_CALL = encodeFunctionData({ abi: parseAbi(['function nonce() view returns (uint256)']),
  functionName: 'nonce' });

const usage = (message: string) => new CliError('usage', message);
const refused = (message: string) => new CliError('refused', message);
const txOf = (safe: Address, data: Hex): Tx => ({ to: safe, value: 0n, data, operation: 0 });
/** A queued proposal for safeChanges(), which reads no value. The service gives null for the
 * zero address and for no data; an operation that is not 0 counts as a delegatecall. */
const queuedTx = (q: Record<string, unknown>): Tx => ({ to: fieldText(q.to, zeroAddress) as Address,
  value: 0n, data: fieldText(q.data, '0x') as Hex, operation: q.operation === 0 ? 0 : 1 });
const ownerSet = (owners: readonly string[]) =>
  owners.map((owner) => owner.toLowerCase()).toSorted().join(', ');

/** The owner change of --swap-owner, --add-owner, --remove-owner and --threshold, read as tx
 * owner reads its options; null for the transaction of --to. One of the two is required. */
export function ownerOptions(values: Values): OwnerChange | null {
  const owner = Object.keys(OWNER_OPTIONS).filter((name) => values[name] !== undefined);
  const other = TX_OPTIONS.find((name) => values[name] !== undefined);
  if (owner.length === 0 && values.to === undefined) {
    throw usage('give --to, --from-file, or one of --swap-owner, --add-owner, --remove-owner ' +
      'and --threshold');
  }
  if (owner.length === 0) return null;
  if (other !== undefined) {
    throw usage(`--${other} does not combine with --${owner.join(', --')}: an owner change ` +
      'is a call of the Safe to itself');
  }
  try {
    return readChange(Object.fromEntries(Object.entries(OWNER_OPTIONS)
      .map(([name, ownerName]) => [ownerName, values[name]])));
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const [head = '', ...rest] = error.message.split(': ');
    throw new CliError(error.code, [head.replace(TX_OWNER_NAME_RE, '--$1-owner'), ...rest]
      .join(': '));
  }
}

/** The owners and the threshold after the change; the state's own when there is no change. */
const afterOf = (state: Read, built: Built | null) => ({
  owners: built?.change.ownersAfter ?? state.owners,
  threshold: built?.change.thresholdAfter ?? state.threshold });

const rowOf = (state: Read, built: Built | null): OwnerRow => {
  const after = afterOf(state, built);
  return { method: built?.change.method ?? null, block: String(state.block),
    safeNonce: String(state.nonce), prevOwner: built?.prevOwner ?? null,
    ownersBefore: state.owners, ownersAfter: after.owners,
    thresholdBefore: state.threshold,
    thresholdAfter: after.threshold };
};

/** True when the Safe already has the owners and the threshold that the change wants. */
function isDone(state: OwnerState, change: OwnerChange): boolean {
  const has = (owner: Address) => state.owners.includes(owner);
  if ('swap' in change) return has(change.swap[1]) && !has(change.swap[0]);
  const kept = (change.threshold ?? state.threshold) === state.threshold;
  if ('add' in change) return kept && has(change.add);
  return kept && !('remove' in change && has(change.remove));
}

/** The chain list of the Safe Config Service by chain ID, or why it could not be read. */
export type ChainList = Map<number, ConfigChain> | string;
/** The chain list of a run, read on the first call only. */
export type ChainListRead = () => Promise<ChainList>;

const chainListOn = (deadlineMs: number): Promise<ChainList> =>
  configChains(AbortSignal.timeout(deadlineMs)).catch((error: unknown) => {
    if (!(error instanceof CliError)) throw error;
    return error.message;
  });

/** --chain: one read of the chain list for the whole run, within deadlineMs, made on the first
 * call. A read that fails or passes its deadline gives why, never an error. */
export function chainListOnce(deadlineMs: number): ChainListRead {
  let read: Promise<ChainList> | undefined;
  return () => (read ??= chainListOn(deadlineMs));
}

/** The RPCs of each chain in the order of lookup(): the public RPC of the chain list, then the
 * default RPC of viem. When the chain list could not be read, only the second is left. */
export function rpcsFrom(list: ChainList): (chainId: number) => Rpcs {
  const viem = viemRpcs();
  return (chainId) => rpcsOf(typeof list === 'string' ? list :
    list.get(chainId)?.rpc ?? NOT_LISTED, viem.get(chainId) ?? null);
}

/** rpcsFrom() of a chain list read within deadlineMs. */
export async function rpcsOn(deadlineMs: number): Promise<(chainId: number) => Rpcs> {
  return rpcsFrom(await chainListOn(deadlineMs));
}

/** The owners, the threshold and the nonce at one block of one RPC, after the chain-ID check of
 * readOwners(); else why not. */
async function readVia(ep: RpcEndpoint | string, chain: string, safe: Address,
  d: Limit): Promise<Read | CliError> {
  if (typeof ep === 'string') return new CliError('network_error', `no public RPC: ${ep}`);
  try {
    const state = await readOwners(ep, chain, safe, d.signal);
    const answer = await rpc(ep, 'eth_call', [{ to: safe, data: NONCE_CALL },
      `0x${state.block.toString(16)}`], d.signal);
    return { ...state, nonce: BigInt(resultOf(ep, 'eth_call nonce()', answer, QUANTITY_RE)) };
  } catch (error) {
    if (d.signal.aborted) return new CliError('network_error', `${ep.host}: ${d.limit} passed`);
    if (!(error instanceof CliError)) throw error;
    return error;
  }
}

/** The owners, the threshold and the nonce of the Safe at one block of the first RPC of rpcs
 * that answers, all within deadlineMs: OWNER_READ_DEADLINE_MS, a parameter for tests only. As
 * in lookup(), the first RPC gets half of it when there is a second. */
async function readState(chain: string, safe: Address, rpcs: Rpcs,
  deadlineMs: number): Promise<Read> {
  const all = { signal: AbortSignal.timeout(deadlineMs),
    limit: `OWNER_READ_DEADLINE_MS = ${deadlineMs} ms` };
  const first = await readVia(rpcs.config, chain, safe, rpcs.viem === null ? all :
    { signal: AbortSignal.timeout(Math.floor(deadlineMs / 2)), limit: `half of ${all.limit}` });
  if (!(first instanceof CliError)) return first;
  const second = rpcs.viem === null ? first : await readVia(rpcs.viem, chain, safe, all);
  if (!(second instanceof CliError)) return second;
  const errors = (second === first ? [first] : [first, second]).map((e) => linesOf(e).join(' '));
  throw new CliError(second.code, `${chain}: the owners could not be read: ${errors.join('; ')}`);
}

async function readOn(c: Where, safe: Address, rpcs: Rpcs,
  deadlineMs: number): Promise<Changed | Refused> {
  try {
    return { c, state: await readState(c.chain, safe, rpcs, deadlineMs), built: null };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return { c, why: error.message };
  }
}

/** The proposer key signs as a delegate only: an owner key would sign alone. */
function checkProposer(chain: string, ownersAfter: readonly Address[], proposer: Address): void {
  if (!ownersAfter.some((owner) => owner.toLowerCase() === proposer.toLowerCase())) return;
  throw refused(`the change makes the proposer key ${proposer} an owner of the Safe on ${chain}; ` +
    'use another address');
}

function changeOn(read: Changed, change: OwnerChange, proposer: Address): Changed | Refused {
  try {
    const built = isDone(read.state, change) ? null : ownerChange(read.state, change);
    checkProposer(read.c.chain, built?.change.ownersAfter ?? read.state.owners, proposer);
    return { ...read, built };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return { c: read.c, why: `${read.c.chain}: ${error.message}` };
  }
}

/** A warning when the owners or the threshold differ between the chains, then the owners of
 * each chain before and after the change. */
function writeOwners(io: Io, changes: Changed[]): void {
  const states = new Set(changes.map(({ state }) =>
    `${state.threshold} ${state.owners.toSorted().join()}`));
  if (states.size > 1) {
    io.err('safe: WARNING the owners or the threshold differ between the chains: each chain ' +
      'gets the change built from its own owners and threshold.\n');
  }
  for (const { c, state, built } of changes) {
    const done = built === null ? ': unchanged, nothing to propose' : '';
    io.err(`safe: owners of ${c.chain} at block ${state.block}${done}\n`);
    const lines = built?.summary ?? [`Owners (${state.owners.length}): ${
      state.owners.join(', ')}`, `Threshold: ${state.threshold}`];
    for (const line of lines) io.err(`  ${line}\n`);
  }
}

/** --chains: the owner change on each chain, built from its owners at one block, read as
 * readState() reads them. A chain that cannot be read, or whose owners refuse the change,
 * refuses the whole run; a chain that already has the change proposes nothing. deadlineMs: as
 * for readState(). */
export async function ownerItems(io: Io, deployed: Where[], o: OwnerRun,
  deadlineMs = OWNER_READ_DEADLINE_MS): Promise<Item[]> {
  const rpcsFor = await rpcsOn(deadlineMs);
  const changes: Changed[] = [];
  const refusals: string[] = [];
  // ponytail: one chain at a time; read in parallel, as lookup() does, if many chains are slow.
  for (const c of deployed) {
    const read = await readOn(c, o.safe, rpcsFor(c.chainId), deadlineMs);
    const got = 'why' in read ? read : changeOn(read, o.change, o.proposer);
    if ('why' in got) refusals.push(got.why);
    else changes.push(got);
  }
  if (refusals.length > 0) {
    throw refused(`the owner change cannot be proposed on each chain: ${refusals.join('; ')}. ` +
      `${NOTHING} To leave a chain out, name the other chains with --chains.`);
  }
  writeOwners(io, changes);
  return changes.map(({ c, state, built }) => ({ chain: c.chain, chainId: c.chainId,
    shortName: c.shortName, owner: rowOf(state, built),
    tx: built === null ? null : txOf(o.safe, built.data) }));
}

/** addOwnerWithThreshold and removeOwner set the threshold: a note for the chains where the
 * change keeps it, so that the owners check it before they execute. */
export function thresholdNote(rows: { chain: string; owner?: OwnerRow }[]): string[] {
  const chains = rows.filter(({ owner: o }) => o !== undefined &&
    SETS_THRESHOLD.includes(o.method ?? '') && o.thresholdAfter === o.thresholdBefore)
    .map((row) => row.chain);
  if (chains.length === 0) return [];
  return [`Check the threshold before you execute on ${chains.join(', ')}: ` +
    'addOwnerWithThreshold and removeOwner set it again to its value at the block of the plan, ' +
    'and undo a change of the threshold executed before them.'];
}

/** An owner change is built from the owners and the threshold before it: refuses a pending
 * proposal below its nonce that can change the Safe, as safeChanges() reads it. */
export function checkQueueBelow(queue: Queue, nonce: number, safe: Address,
  trusted: readonly Trusted[]): void {
  if (queue.more) {
    throw refused(`the queue holds more than QUEUE_ROWS_MAX = ${QUEUE_ROWS_MAX} proposals: ` +
      'an owner change cannot check that none of them changes the Safe first');
  }
  const first = queue.results.find((q) => Number(q.nonce) < nonce &&
    safeChanges(queuedTx(q), safe, trusted).length > 0);
  if (first === undefined) return;
  throw refused(`a pending proposal at nonce ${String(first.nonce)} (hash ${
    String(first.safeTxHash)}) can change the owners or the threshold first: execute or reject ` +
    'it, then run again');
}

/** The plan takes its nonce from the Transaction Service and the change from the RPC: both must
 * show the same Safe, else a stale RPC or index builds the change on an old state. */
export function checkSameState(chain: string, o: OwnerRow, info: Plan['info']): void {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-conversion -- unchecked JSON
  const pairs: [string, string, string][] = [['nonce', o.safeNonce, String(info.nonce)],
    ['threshold', String(o.thresholdBefore), String(info.threshold)],
    ['owners', ownerSet(o.ownersBefore), ownerSet(info.owners)]];
  const diffs = pairs.filter(([, atBlock, inService]) => atBlock !== inService)
    .map(([name, atBlock, inService]) =>
      `${name} ${atBlock} at block ${o.block}, ${inService} in the service`);
  if (diffs.length === 0) return;
  throw refused(`the RPC and the Transaction Service disagree on ${chain}: ${diffs.join('; ')}; ` +
    'run again in a minute');
}

/** Before the plan of an owner change is shown: the RPC and the service show the same Safe,
 * and no pending change of the Safe runs before it. */
export function checkOwnerPlan(chain: string, owner: OwnerRow, queue: Queue, plan: Plan): void {
  checkSameState(chain, owner, plan.info);
  checkQueueBelow(queue, plan.nonce, plan.t.safe, plan.trusted);
}

/** --chain: the plan of the owner change, built from the owners at one block, read as
 * readState() reads them, on the RPCs of the chain list of the run. Refuses what tx owner
 * refuses, a change that makes the proposer key an owner, and what checkOwnerPlan() refuses. */
export async function ownerPlan(io: Io, d: Omit<Draft, 'tx'>, change: OwnerChange,
  delegate: { address: Address }, list: ChainListRead): Promise<Plan> {
  const rpcs = rpcsFrom(await list())(chainIdOf(d.chain));
  const state = await readState(d.chain, d.safe, rpcs, OWNER_READ_DEADLINE_MS);
  const built = ownerChange(state, change);
  checkProposer(d.chain, built.change.ownersAfter, delegate.address);
  const owner = rowOf(state, built);
  const plan = await planChain({ ...d, tx: txOf(d.safe, built.data) }, delegate);
  checkOwnerPlan(d.chain, owner, await queueOf(io, plan.t, d.safe), plan);
  return { ...plan, summary: [`Owners of ${d.safe} on ${d.chain} at block ${state.block}`,
    ...built.summary, ...thresholdNote([{ chain: d.chain, owner }]), ...plan.summary] };
}
