import { keccak256, stringToBytes, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { batchItems } from './batch-propose.ts';
import type { BatchRow } from './batch-propose.ts';
import type { Batch } from './build.ts';
import { CHAINS } from './chains.ts';
import type { Context, Io, Result, Values } from './cli.ts';
import { CliError, EXIT } from './errors.ts';
import type { Tx } from './guard.ts';
import { lookup, pool } from './lookup.ts';
import type { ChainState, Rpcs } from './lookup.ts';
import {
  checkOwnerPlan, checkQueueBelow, checkSameState, ownerItems, rpcsFrom, rpcsOn, thresholdNote,
} from './owner-propose.ts';
import type { ChainListRead, OwnerRow } from './owner-propose.ts';
import type { OwnerChange } from './owner.ts';
import {
  HASH_RE, MULTISIG, NEEDS_FLAG, ReadBackError, checkSafeChanges, given, infoOn, linesOf,
  linkOf, planChain, read, send, trustedOf, writeSummary,
} from './propose.ts';
import type { Plan } from './propose.ts';
import { CONFIG_URL, fieldText, isObject } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';
import { connect, simulateTx } from './simulate.ts';

const PROPOSE_DEADLINE_MS = 10 * 60_000;
export const QUEUE_ROWS_MAX = 100;
const HISTORY_ROWS_MAX = 20;
// The read of the executed transactions of one chain gives a warning only: it must not hold the
// run for the retries of the service.
const HISTORY_DEADLINE_MS = 20_000;
// The simulation of one chain, split between its RPCs as the other reads.
const SIMULATION_DEADLINE_MS = 20_000;
// The deadline to read the chain list of the Safe Config Service, for the RPCs of the chains.
export const CHAIN_LIST_DEADLINE_MS = 20_000;
const QUESTION = 'Propose on each chain of the plan? [y/N] ';
const NOTHING = 'Nothing was signed or sent.';
const DEPENDS = ' If this transaction depends on them, put the calls in one batch with ' +
  '--from-file, or propose it after they execute.';
const SELF_HOSTED = '--chains needs the hosted Safe API: a self-hosted Transaction Service ' +
  'serves one chain. Unset SAFE_TX_SERVICE_URL, or use --chain.';
const HEAD = ['chain', 'nonce', 'safeTxHash', 'simulation', 'delegate'];
/** A proposal of this CLI pays no gas refund: these fields are 0 or the zero address. */
const GAS_FIELDS = ['safeTxGas', 'baseGas', 'gasPrice'];
const REFUND_FIELDS = ['gasToken', 'refundReceiver'];

/** The pending proposals below the nonce of the plan, which run before it while the simulation
 * ran on the current state; pendingUnread: why they could not be read. */
type Pending = { pendingBelow: number[] } | { pendingBelow: null; pendingUnread: string };
/** pending: of a revert, which its refusal names. */
type Simulation = { status: 'success'; estimate: bigint } |
  { status: 'revert'; revert: string; pending?: Pending } |
  { status: 'not run'; why: string };
type Outcome = 'sent' | 'exists' | 'pending' | 'failed' | 'unknown' | 'not sent' | 'unchanged';
/** A transaction of the Safe that the owners executed: its nonce, block time and hash. */
export type Executed = { nonce: number; executionDate: string; transactionHash: string };
/** nonce and safeTxHash: null when unchanged; owner: the owner change on the chain; calls and
 * multiSend: of the batch file of the chain; executedBefore: an executed copy of its
 * transaction. */
type Row = { chain: string; chainId: number; nonce: number | null; safeTxHash: Hex | null;
  simulation: Simulation | null; delegate: string | null; safeChanges: string[]; risks: string[];
  outcome: Outcome; error?: string; link: string | null; owner?: OwnerRow;
  executedBefore?: Executed } & Partial<BatchRow>;
/** plan: null when the queue already holds the transaction; failure: why the row is not ok. */
type Entry = { row: Row; plan: Plan | null; failure: CliError | null };
type Sendable = Entry & { plan: Plan };
type Queued = Record<string, unknown>;
/** The pending proposals from the Safe nonce up; more: the queue holds more than these. */
export type Queue = { results: Queued[]; more: boolean };
/** One chain where the Safe is deployed: its transaction, null when the Safe already has the
 * owner change; owner: the owner change on the chain; batch: the batch file of the chain. */
export type Item = { chain: string; chainId: number; shortName: string | null; tx: Tx | null;
  owner?: OwnerRow; batch?: BatchRow };
type Proposed = Item & { tx: Tx };
/** deadlineMs: PROPOSE_DEADLINE_MS, historyDeadlineMs: HISTORY_DEADLINE_MS and
 * simulationDeadlineMs: SIMULATION_DEADLINE_MS, parameters for tests only. */
export type Options = { safe: Address; note: string; delegate: PrivateKeyAccount;
  dryRun: boolean; allowSafeChanges: boolean; expectPlan?: string; absent: string[];
  deadlineMs?: number; historyDeadlineMs?: number; simulationDeadlineMs?: number };
/** The name and the value of the deadline of a read on the RPCs of one chain. */
type Deadline = { name: string; ms: number };
/** The transaction of each chain: from the batch files, else from the owner change, else tx. */
type Sources = Pick<Options, 'safe' | 'delegate'> & { tx: Tx; change: OwnerChange | null;
  batches: Batch[] | null };

/** The service gives null for the zero address and for no data. */
const addressOf = (value: unknown) => fieldText(value, zeroAddress).toLowerCase();

/** The same call: to, value, data and operation. */
function sameCall(q: Queued, tx: Tx): boolean {
  return addressOf(q.to) === tx.to.toLowerCase() && String(q.value) === tx.value.toString() &&
    Number(q.operation) === tx.operation &&
    fieldText(q.data, '0x').toLowerCase() === tx.data.toLowerCase();
}

function sameTx(q: Queued, tx: Tx): boolean {
  const pairs: [unknown, unknown][] = [
    ...GAS_FIELDS.map((k): [unknown, unknown] => [fieldText(q[k], '0'), '0']),
    ...REFUND_FIELDS.map((k): [unknown, unknown] => [addressOf(q[k]), zeroAddress])];
  return typeof q.safeTxHash === 'string' && HASH_RE.test(q.safeTxHash) && sameCall(q, tx) &&
    pairs.every(([a, b]) => a === b);
}

/** The first QUEUE_ROWS_MAX pending proposals of the Safe, from its nonce up. */
export async function queueOf(io: Io, at: { chain: string; chainId: number },
  safe: Address): Promise<Queue> {
  const page = await read<{ results?: Queued[]; next?: unknown } | null>(at.chain,
    `${MULTISIG}/queue?safes=${safe}:${at.chainId}&nonceOrder=asc&limit=${QUEUE_ROWS_MAX}`);
  if (!Array.isArray(page?.results)) {
    throw new CliError('server_error', `the queue of ${at.chain} has no results list`);
  }
  if (page.next) {
    io.err(`safe: WARNING ${at.chain}: the queue holds more than QUEUE_ROWS_MAX = ` +
      `${QUEUE_ROWS_MAX} proposals; a copy of this transaction after them is not seen.\n`);
  }
  return { results: page.results, more: Boolean(page.next) };
}

/** The last HISTORY_ROWS_MAX executed transactions of the Safe, newest first, read within
 * deadlineMs; else why not. */
async function executedOf(chain: string, safe: Address,
  deadlineMs: number): Promise<Queued[] | string> {
  const signal = AbortSignal.timeout(deadlineMs);
  try {
    const page = await read<{ results?: unknown } | null>(chain, `/api/v1/safes/${safe}/` +
      `multisig-transactions/?executed=true&ordering=-nonce&limit=${HISTORY_ROWS_MAX}`, signal);
    return Array.isArray(page?.results) ? page.results.filter(isObject) : 'no results list';
  } catch (error) {
    if (signal.aborted) return `HISTORY_DEADLINE_MS = ${deadlineMs} ms passed`;
    if (!(error instanceof CliError)) throw error;
    return error.lines.join(' ');
  }
}

/** A rerun after the owners executed the transaction pays it again: the executed copy of tx,
 * after a WARNING. Identical transactions can be legitimate, so neither the copy nor a failed
 * read refuses; a failed read is one warning line. */
async function executedCopy(io: Io, at: Pick<Proposed, 'chain' | 'tx'>, safe: Address,
  deadlineMs = HISTORY_DEADLINE_MS): Promise<{ executedBefore?: Executed }> {
  const rows = await executedOf(at.chain, safe, deadlineMs);
  if (typeof rows === 'string') {
    io.err(`safe: WARNING ${at.chain}: the executed transactions of the Safe could not be read, ` +
      `so an executed copy of this transaction is not seen: ${rows}\n`);
    return {};
  }
  const copy = rows.find((q) => sameCall(q, at.tx));
  if (copy === undefined) return {};
  const executedBefore = { nonce: Number(copy.nonce), executionDate: String(copy.executionDate),
    transactionHash: String(copy.transactionHash) };
  io.err(`safe: WARNING ${at.chain}: an identical transaction was executed at nonce ${
    executedBefore.nonce} (${executedBefore.executionDate}, ${executedBefore.transactionHash}); ` +
    'check that it must run again\n');
  return { executedBefore };
}

/** The chain of a row, the owner change on it and its batch file. */
const rowHead = (item: Item) => ({ chain: item.chain, chainId: item.chainId,
  ...(item.owner === undefined ? {} : { owner: item.owner }), ...item.batch });

/** work on the RPCs of a chain in the order of the owner reads: the public RPC of the Safe Config
 * Service, then the default RPC of viem. The first result, else the error of each RPC. */
async function viaRpcs<T>(rpcs: Rpcs,
  work: (ep: RpcEndpoint) => Promise<T>): Promise<{ result: T } | { errors: string[] }> {
  const errors: string[] = [];
  for (const ep of [rpcs.config, ...(rpcs.viem === null ? [] : [rpcs.viem])]) {
    if (typeof ep === 'string') {
      errors.push(`no public RPC: ${ep}`);
      continue;
    }
    try {
      return { result: await work(ep) };
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      errors.push(error.lines.join(' '));
    }
  }
  return { errors };
}

/** viaRpcs() within one deadline: as in lookup(), the first RPC gets half of it when there is a
 * second. work gets the signal of its RPC; a timeout names the host and the limit, then the next
 * RPC is tried. */
export function viaRpcsWithin<T>(rpcs: Rpcs, d: Deadline,
  work: (ep: RpcEndpoint, signal: AbortSignal) => Promise<T>) {
  const all = { signal: AbortSignal.timeout(d.ms), limit: `${d.name} = ${d.ms} ms` };
  const first = rpcs.viem === null ? all :
    { signal: AbortSignal.timeout(Math.floor(d.ms / 2)), limit: `half of ${all.limit}` };
  return viaRpcs(rpcs, async (ep) => {
    const { signal, limit } = ep === rpcs.config ? first : all;
    try {
      return await work(ep, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      throw new CliError('network_error', `${ep.host}: ${limit} passed`);
    }
  });
}

/** The simulation on the first RPC of the chain that passes the chain ID check and answers,
 * within deadlineMs; one that cannot run or passes its deadline never refuses. */
async function simulation(item: Pick<Proposed, 'chain' | 'chainId' | 'tx'>, safe: Address,
  rpcs: Rpcs, deadlineMs = SIMULATION_DEADLINE_MS): Promise<Simulation> {
  const at = { chain: item.chain, chainId: item.chainId };
  const got = await viaRpcsWithin(rpcs, { name: 'SIMULATION_DEADLINE_MS', ms: deadlineMs },
    async (ep, signal) => simulateTx(await connect({ ...at, ep }, CONFIG_URL, signal), safe,
      item.tx, item.chain, signal));
  if ('errors' in got) return { status: 'not run', why: got.errors.join('; ') };
  const { revertText, estimate } = got.result;
  return revertText === null ? { status: 'success', estimate } :
    { status: 'revert', revert: revertText };
}

/** A revert with the nonces of the pending proposals below nonce, once each. */
function revertAfter(s: Simulation, queue: Queue, nonce: number): Simulation {
  if (s.status !== 'revert') return s;
  const below = new Set(queue.results.map((q) => Number(q.nonce)).filter((n) => n < nonce));
  return { ...s, pending: { pendingBelow: [...below] } };
}

/** --chain: a revert with the pending proposals below the nonce of the plan. A failed read of
 * the queue leaves them unread: the revert still refuses. */
async function pendingOn(io: Io, plan: Plan, s: Simulation): Promise<Simulation> {
  if (s.status !== 'revert') return s;
  try {
    return revertAfter(s, await queueOf(io, plan.t, plan.t.safe), plan.nonce);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return { ...s, pending: { pendingBelow: null, pendingUnread: error.lines.join(' ') } };
  }
}

/** The pending copy of an earlier run, else the plan. An owner change refuses an RPC state that
 * differs from the service, and a pending change of the Safe below its nonce. */
async function planItem(io: Io, item: Proposed, o: Options, rpcs: Rpcs): Promise<Entry> {
  const head = rowHead(item);
  const queue = await queueOf(io, item, o.safe);
  const copy = queue.results.find((q) => sameTx(q, item.tx));
  if (copy !== undefined) {
    if (item.owner !== undefined) {
      const info = await infoOn(item.chain, o.safe);
      checkSameState(item.chain, item.owner, info);
      checkQueueBelow(queue, Number(copy.nonce), o.safe, trustedOf(info));
    }
    const hash = copy.safeTxHash as Hex;
    return { plan: null, failure: null, row: { ...head, nonce: Number(copy.nonce),
      safeTxHash: hash, simulation: null, delegate: null, safeChanges: [], risks: [],
      outcome: 'pending', link: linkOf(item.shortName, o.safe, hash) } };
  }
  const plan = await planChain({ chain: item.chain, safe: o.safe, tx: item.tx, note: o.note },
    o.delegate);
  if (plan.t.chainId !== item.chainId) {
    throw new CliError('refused', `the Transaction Service serves chain ${plan.t.chainId}, ` +
      `not ${item.chain} (${item.chainId})`);
  }
  if (item.owner !== undefined) checkOwnerPlan(item.chain, item.owner, queue, plan);
  const [executed, sim] = await Promise.all([
    item.owner === undefined ? executedCopy(io, item, o.safe, o.historyDeadlineMs) : {},
    simulation(item, o.safe, rpcs, o.simulationDeadlineMs),
  ]);
  return { plan, failure: null, row: { ...head, nonce: plan.nonce, safeTxHash: plan.hash,
    simulation: revertAfter(sim, queue, plan.nonce),
    delegate: plan.status.kind, safeChanges: plan.changes, risks: plan.risks,
    outcome: 'not sent', link: linkOf(item.shortName, o.safe, plan.hash), ...executed } };
}

/** A chain that already has the owner change proposes nothing; its RPC state, which says so,
 * must be the state of the service too. */
async function unchangedEntry(item: Item, safe: Address): Promise<Entry> {
  if (item.owner !== undefined) {
    checkSameState(item.chain, item.owner, await infoOn(item.chain, safe));
  }
  return { plan: null, failure: null, row: { ...rowHead(item), nonce: null, safeTxHash: null,
    simulation: null, delegate: null, safeChanges: [], risks: [], outcome: 'unchanged',
    link: null } };
}

/** The entry of one chain; a refusal of its plan names the chain. */
async function planned(io: Io, item: Item, o: Options, rpcs: Rpcs): Promise<Entry> {
  const { tx } = item;
  try {
    return tx === null ? await unchangedEntry(item, o.safe) :
      await planItem(io, { ...item, tx }, o, rpcs);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const [first = '', ...rest] = error.lines;
    throw new CliError(error.code, [`${item.chain}: ${first}`, ...rest, NOTHING]);
  }
}

function simulationText(s: Simulation | null): string {
  if (s === null) return '-';
  if (s.status === 'success') return `success, ${s.estimate} gas`;
  return s.status === 'revert' ? `reverts: ${s.revert}` : `not run: ${s.why}`;
}

/** Each row on one line, each column as wide as its widest cell. */
function table(cells: string[][]): string[] {
  const widths = HEAD.map((_, i) => Math.max(...cells.map((cell) => cell[i]?.length ?? 0)));
  return cells.map((cell) => `  ${cell.map((text, i) => text.padEnd(widths[i] ?? 0)).join('  ')}`
    .trimEnd());
}

const simulationWarning = (s: Simulation | null) =>
  (s?.status === 'not run' ? `the simulation did not run: ${s.why}` : null);

function nonceCell(row: Row): string {
  if (row.nonce === null) return '- (unchanged: nothing to propose)';
  return row.outcome === 'pending' ? `${row.nonce} (pending: not proposed again)` :
    String(row.nonce);
}

/** The summary of each chain, a warning for each simulation that did not run, then one table. */
function writePlan(io: Io, entries: Entry[]): void {
  for (const { plan, row } of entries) {
    if (plan !== null) writeSummary(io, plan.tx, plan);
    const warning = simulationWarning(row.simulation);
    if (warning !== null) io.err(`safe: WARNING ${row.chain}: ${warning}\n`);
  }
  const lines = table([HEAD, ...entries.map(({ row }) => [row.chain, nonceCell(row),
    row.safeTxHash ?? '-', simulationText(row.simulation), row.delegate ?? '-'])]);
  for (const line of ['safe: plan', ...lines]) io.err(`${line}\n`);
}

/** keccak256 of the JSON of [[chainId, safeTxHash], …] of the chains that propose. */
function digestOf(entries: Entry[]): Hex {
  const pairs = entries.filter((e) => e.plan !== null)
    .map(({ row }) => [row.chainId, row.safeTxHash] as const).toSorted(([a], [b]) => a - b);
  return keccak256(stringToBytes(JSON.stringify(pairs)));
}

/** What the refusal of a revert on chain says of its pending proposals, or null for none. */
function pendingNote(chain: string, p: Pending): string | null {
  if (p.pendingBelow === null) {
    return `the pending proposals of ${chain} could not be read (${p.pendingUnread})`;
  }
  return p.pendingBelow.length === 0 ? null : 'pending proposals below the nonce of the plan ' +
    `run first: ${chain} at nonce(s) ${p.pendingBelow.join(', ')}`;
}

/** A revert refuses before any signature. The refusal names the pending proposals below the
 * nonce of the plan, which the simulation did not run; its data holds each revert with them. */
function checkReverts(rows: Pick<Row, 'chain' | 'simulation'>[]): void {
  const reverts = rows.flatMap(({ chain, simulation: s }) => (s?.status === 'revert' ?
    [{ chain, revert: s.revert, ...(s.pending ?? { pendingBelow: [] }) }] : []));
  if (reverts.length === 0) return;
  const notes = reverts.flatMap((r) => pendingNote(r.chain, r) ?? []);
  const before = notes.length === 0 ? '' :
    ` The simulation ran on the current state; ${notes.join('; ')}.${DEPENDS}`;
  throw new CliError('refused', `the transaction reverts in the simulation: ${reverts.map((r) =>
    `${r.chain}: ${r.revert}`).join('; ')}.${before} ${NOTHING}`, { data: { reverts } });
}

/** --chain: the executed copy, then the summary of the plan with its simulation on the RPCs of
 * the chain list of the run, as --chains shows them; a revert refuses before any signature and
 * names the pending proposals below the nonce of the plan. owner: an owner change, which reads
 * no executed transactions: its unchanged rule covers a rerun. */
export async function checkOne(io: Io, plan: Plan, owner: boolean,
  list: ChainListRead): Promise<Plan> {
  const { chain, chainId, safe } = plan.t;
  const at = { chain, chainId, tx: plan.tx };
  const [executed, rawSim] = await Promise.all([
    owner ? {} : executedCopy(io, at, safe),
    list().then((l) => simulation(at, safe, rpcsFrom(l)(chainId))),
  ]);
  const s = await pendingOn(io, plan, rawSim);
  const checked = { ...plan, ...executed,
    summary: [...plan.summary, `Simulation: ${simulationText(s)}`] };
  writeSummary(io, checked.tx, checked);
  const warning = simulationWarning(s);
  if (warning !== null) io.err(`safe: WARNING ${chain}: ${warning}\n`);
  checkReverts([{ chain, simulation: s }]);
  return checked;
}

function checkExpectedPlan(expected: string | undefined, digest: Hex): void {
  if (expected === undefined || expected.toLowerCase() === digest) return;
  throw new CliError('refused', `the plan is not the one of the dry run: --expect-plan is ${
    expected}, the plan is now ${digest}. ${NOTHING} Run the dry run again and check its summary.`);
}

/** --yes never covers a change of the Safe; the service refuses an unregistered delegate. */
function checkSends(entries: Entry[], allowed: boolean): void {
  checkSafeChanges(entries.flatMap(({ row }) => row.safeChanges.map((c) => `${row.chain}: ${c}`)),
    allowed);
  const unregistered = entries.filter((e) => e.plan?.status.kind === 'not-registered');
  const [first] = unregistered;
  if (first?.plan) {
    throw new CliError('rejected', `${unregistered.map((e) => e.row.chain).join(', ')}: ${
      first.plan.status.message}`);
  }
}

function rowLine(r: Row): string {
  const parts = [`${r.chain}: ${r.outcome}`];
  if (r.safeTxHash !== null) {
    parts.push(`nonce ${String(r.nonce)}`, `safeTxHash ${r.safeTxHash}`,
      `simulation ${simulationText(r.simulation)}`);
  }
  if (r.owner !== undefined) {
    parts.push(`block ${r.owner.block}`,
      `threshold ${r.owner.thresholdBefore} -> ${r.owner.thresholdAfter}`);
  }
  if (r.error !== undefined) parts.push(r.error);
  if (r.link !== null) parts.push(r.link);
  return parts.join(', ');
}

const resultLines = (entries: Entry[], o: Options, digest: Hex) => [
  ...entries.map(({ row }) => rowLine(row)), ...thresholdNote(entries.map((e) => e.row)),
  ...(o.absent.length > 0 ? [`Absent: ${o.absent.join(', ')}`] : []), `Plan digest: ${digest}`];

const resultData = (mode: string, entries: Entry[], o: Options, digest: Hex) =>
  ({ mode, safe: o.safe, rows: entries.map((e) => e.row), absent: o.absent, planDigest: digest });

function dryRun(io: Io, entries: Entry[], o: Options, digest: Hex): Result {
  if (entries.every((e) => e.plan === null)) {
    io.err('safe: nothing to propose; nothing was signed or sent.\n');
    return { data: resultData('dry-run', entries, o, digest),
      text: [...resultLines(entries, o, digest), 'Nothing to propose.'] };
  }
  const changes = entries.some(({ row }) => row.safeChanges.length > 0);
  const flag = changes && !o.allowSafeChanges ? NEEDS_FLAG : '';
  const next = `run again without --dry-run and with --expect-plan ${digest}${flag}`;
  io.err(`safe: to send, ${next}\n`);
  io.err('safe: dry run only; nothing was signed or sent.\n');
  return { data: { ...resultData('dry-run', entries, o, digest), next: { expectPlan: digest } },
    text: [...resultLines(entries, o, digest),
      `Dry run only; nothing was signed or sent. To send, ${next}.`] };
}

/** The outcome and the error of the row of a chain whose send failed. */
function failedRow(error: CliError): { outcome: Outcome; error: string } {
  const stored = error instanceof ReadBackError ? error.stored : null;
  return { outcome: stored?.mode ?? (error.exit === EXIT.server_error ? 'unknown' : 'failed'),
    error: stored ? `stored; the read-back failed: ${stored.why}` : linesOf(error).join(' ') };
}

/** Signs and sends one chain; returns the error that stops the run: a final rate limit. */
async function sendOne(io: Io, e: Sendable, delegate: PrivateKeyAccount) {
  const { t, nonce, hash, body } = e.plan;
  const rerun = `--chain ${t.chain} --nonce ${nonce} --expect-hash ${hash} in place of ` +
    '--chains and --expect-plan';
  try {
    const signature = await delegate.sign({ hash });
    const sent = await send(io, t, hash, { ...body, signatures: [signature] },
      { ...e.plan, rerun, link: e.row.link });
    e.row.outcome = sent.data.mode;
    return null;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    e.failure = error;
    const failed = failedRow(error);
    e.row.outcome = failed.outcome;
    e.row.error = failed.error;
    if (error.exit !== EXIT.rate_limited) return null;
    return new CliError(error.code, `the run stopped after a final rate limit on ${t.chain}`);
  }
}

/** Chain by chain in slug order; a final rate limit or PROPOSE_DEADLINE_MS stops the rest. */
async function sendAll(io: Io, entries: Sendable[], o: Options): Promise<void> {
  const [start, deadlineMs] = [Date.now(), o.deadlineMs ?? PROPOSE_DEADLINE_MS];
  let stop: CliError | null = null;
  for (const e of entries) {
    if (stop === null && Date.now() - start > deadlineMs) {
      stop = new CliError('network_error', `PROPOSE_DEADLINE_MS = ${deadlineMs} ms passed ` +
        'since the first send');
    }
    if (stop === null) {
      stop = await sendOne(io, e, o.delegate);
      continue;
    }
    e.failure = stop;
    e.row.error = `${stop.message}. Run the dry run again and send with its new plan digest: it ` +
      'proposes nothing new where this run left a pending proposal';
  }
}

/** Plans each chain, refuses before any signature, then sends chain by chain. Exit 0 when every
 * chain is sent, exists or pending; else the exit code of the first chain that is not. */
export async function proposeOnChains(items: Item[], o: Options, ctx: Context): Promise<Result> {
  const rpcsFor = await rpcsOn(CHAIN_LIST_DEADLINE_MS);
  const entries = await pool(items, (item) => planned(ctx.io, item, o, rpcsFor(item.chainId)));
  writePlan(ctx.io, entries);
  const digest = digestOf(entries);
  checkReverts(entries.map((e) => e.row));
  checkExpectedPlan(o.expectPlan, digest);
  if (o.dryRun) return dryRun(ctx.io, entries, o, digest);
  checkSends(entries, o.allowSafeChanges);
  const sending = entries.filter((e): e is Sendable => e.plan !== null);
  if (sending.length > 0 && !ctx.yes && !(await ctx.io.confirm(QUESTION))) {
    throw new CliError('refused', 'not confirmed; nothing was signed or sent');
  }
  await sendAll(ctx.io, sending, o);
  const lines = resultLines(entries, o, digest);
  const data = resultData('proposed', entries, o, digest);
  const failure = entries.find((e) => e.failure !== null)?.failure;
  if (failure) throw new CliError(failure.code, lines, { data });
  return { data, text: lines };
}

/** The chains to propose on. Refuses a failed lookup with --chains all (the Safe may exist
 * there), a named chain where the Safe is absent, and a Safe on no chain. */
function deployedOn(states: ChainState[], all: boolean) {
  const errors = states.flatMap((c) => (c.status === 'error' ? [`${c.chain}: ${c.error}`] : []));
  if (all && errors.length > 0) {
    const failed = states.filter((c) => c.status === 'error').map((c) => c.chain);
    throw new CliError('refused', `the lookup failed on ${failed.join(', ')}: ${
      errors.join('; ')}. ${NOTHING} Run again later, or name the chains with --chains.`);
  }
  const absent = states.filter((c) => c.status === 'absent').map((c) => c.chain);
  if (!all && absent.length > 0) {
    throw new CliError('refused', `the Safe is absent on ${absent.join(', ')}. ${NOTHING} Name ` +
      'only the chains where it is deployed: safe status lists them.');
  }
  const deployed = states.filter((c) => c.status !== 'absent');
  if (deployed.length === 0) {
    throw new CliError('refused', `the Safe is deployed on none of the chains. ${NOTHING}`);
  }
  return { deployed, absent };
}

/** The transaction of each chain: from its batch file, from the owner change, or tx. */
async function itemsOf(io: Io, deployed: ChainState[], o: Sources): Promise<Item[]> {
  if (o.batches !== null) return batchItems(io, deployed, o.safe, o.batches);
  if (o.change !== null) {
    return ownerItems(io, deployed, { safe: o.safe, change: o.change,
      proposer: o.delegate.address });
  }
  return deployed.map(({ chain, chainId, shortName }) =>
    ({ chain, chainId, shortName, tx: o.tx }));
}

/** tx propose --chains: one transaction on each chain where the Safe is deployed; change: an
 * owner change, built on each chain from its own owners, in place of tx; batches: the batch
 * files, one for each chain, in place of tx. */
export async function proposeChains(values: Values, ctx: Context,
  o: Omit<Options, 'expectPlan' | 'absent'> & Sources): Promise<Result> {
  if (process.env.SAFE_TX_SERVICE_URL) throw new CliError('usage', SELF_HOSTED);
  const expectPlan = given(values, 'expect-plan');
  if (expectPlan !== undefined && !HASH_RE.test(expectPlan)) {
    throw new CliError('usage', `--expect-plan: ${expectPlan} is not a 32-byte hex digest`);
  }
  const slugs = given(values, 'chains') ?? '';
  const all = slugs === 'all';
  const { deployed, absent } = deployedOn(await lookup(o.safe, all ? Object.keys(CHAINS) :
    [...new Set(slugs.split(',').map((slug) => slug.trim()))]), all);
  const items = await itemsOf(ctx.io, deployed, o);
  return proposeOnChains(items, { safe: o.safe, note: o.note, delegate: o.delegate,
    dryRun: o.dryRun, allowSafeChanges: o.allowSafeChanges, expectPlan, absent }, ctx);
}
