import { keccak256, stringToBytes, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { CHAINS } from './chains.ts';
import type { Context, Io, Result, Values } from './cli.ts';
import { CliError, EXIT } from './errors.ts';
import type { Tx } from './guard.ts';
import { lookup } from './lookup.ts';
import type { ChainState } from './lookup.ts';
import {
  checkOwnerPlan, checkQueueBelow, checkSameState, ownerItems, thresholdNote,
} from './owner-propose.ts';
import type { OwnerRow } from './owner-propose.ts';
import type { OwnerChange } from './owner.ts';
import {
  HASH_RE, MULTISIG, NEEDS_FLAG, ReadBackError, checkSafeChanges, given, infoOn, linesOf,
  linkOf, planChain, read, send, trustedOf, writeSummary,
} from './propose.ts';
import type { Plan } from './propose.ts';
import { CONFIG_URL } from './rpc.ts';
import { connect, simulateTx } from './simulate.ts';

const PROPOSE_DEADLINE_MS = 10 * 60_000;
export const QUEUE_ROWS_MAX = 100;
const QUESTION = 'Propose on each chain of the plan? [y/N] ';
const NOTHING = 'Nothing was signed or sent.';
const SELF_HOSTED = '--chains needs the hosted Safe API: a self-hosted Transaction Service ' +
  'serves one chain. Unset SAFE_TX_SERVICE_URL, or use --chain.';
const HEAD = ['chain', 'nonce', 'safeTxHash', 'simulation', 'delegate'];
/** A proposal of this CLI pays no gas refund: these fields are 0 or the zero address. */
const GAS_FIELDS = ['safeTxGas', 'baseGas', 'gasPrice'];
const REFUND_FIELDS = ['gasToken', 'refundReceiver'];

type Simulation = { status: 'success'; estimate: bigint } | { status: 'revert'; revert: string } |
  { status: 'not run'; why: string };
type Outcome = 'sent' | 'exists' | 'pending' | 'failed' | 'unknown' | 'not sent' | 'unchanged';
/** nonce and safeTxHash: null when unchanged; owner: the owner change on the chain. */
type Row = { chain: string; chainId: number; nonce: number | null; safeTxHash: Hex | null;
  simulation: Simulation | null; delegate: string | null; safeChanges: string[]; risks: string[];
  outcome: Outcome; error?: string; link: string | null; owner?: OwnerRow };
/** plan: null when the queue already holds the transaction; failure: why the row is not ok. */
type Entry = { row: Row; plan: Plan | null; failure: CliError | null };
type Sendable = Entry & { plan: Plan };
type Queued = Record<string, unknown>;
/** The pending proposals from the Safe nonce up; more: the queue holds more than these. */
export type Queue = { results: Queued[]; more: boolean };
/** One chain where the Safe is deployed: its transaction, null when the Safe already has the
 * owner change; owner: the owner change on the chain. */
export type Item = { chain: string; chainId: number; shortName: string | null; tx: Tx | null;
  owner?: OwnerRow };
type Proposed = Item & { tx: Tx };
/** deadlineMs: PROPOSE_DEADLINE_MS, a parameter for tests only. */
export type Options = { safe: Address; note: string; delegate: PrivateKeyAccount;
  dryRun: boolean; allowSafeChanges: boolean; expectPlan?: string; absent: string[];
  deadlineMs?: number };

/** The service gives null for the zero address and for no data. */
const addressOf = (value: unknown) => String(value ?? zeroAddress).toLowerCase();

function sameTx(q: Queued, tx: Tx): boolean {
  const pairs: [unknown, unknown][] = [[addressOf(q.to), tx.to.toLowerCase()],
    [String(q.value), tx.value.toString()], [Number(q.operation), tx.operation],
    [String(q.data ?? '0x').toLowerCase(), tx.data.toLowerCase()],
    ...GAS_FIELDS.map((k): [unknown, unknown] => [String(q[k] ?? 0), '0']),
    ...REFUND_FIELDS.map((k): [unknown, unknown] => [addressOf(q[k]), zeroAddress])];
  return typeof q.safeTxHash === 'string' && HASH_RE.test(q.safeTxHash) &&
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

/** The chain of a row, and the owner change on it. */
const rowHead = (item: Item) => ({ chain: item.chain, chainId: item.chainId,
  ...(item.owner === undefined ? {} : { owner: item.owner }) });

/** The simulation on the public RPC of the chain; one that cannot run never refuses. */
async function simulation(item: Proposed, safe: Address): Promise<Simulation> {
  try {
    const ep = await connect({ chain: item.chain, chainId: item.chainId, ep: null }, CONFIG_URL);
    const s = await simulateTx(ep, safe, item.tx, item.chain);
    if (s.revertText === null) return { status: 'success', estimate: s.estimate };
    return { status: 'revert', revert: s.revertText };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return { status: 'not run', why: linesOf(error).join(' ') };
  }
}

/** The pending copy of an earlier run, else the plan. An owner change refuses an RPC state that
 * differs from the service, and a pending change of the Safe below its nonce. */
async function planItem(io: Io, item: Proposed, o: Options): Promise<Entry> {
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
  return { plan, failure: null, row: { ...head, nonce: plan.nonce, safeTxHash: plan.hash,
    simulation: await simulation(item, o.safe), delegate: plan.status.kind,
    safeChanges: plan.changes, risks: plan.risks, outcome: 'not sent',
    link: linkOf(item.shortName, o.safe, plan.hash) } };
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
async function planned(io: Io, item: Item, o: Options): Promise<Entry> {
  const { tx } = item;
  try {
    return tx === null ? await unchangedEntry(item, o.safe) :
      await planItem(io, { ...item, tx }, o);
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

function nonceCell(row: Row): string {
  if (row.nonce === null) return '- (unchanged: nothing to propose)';
  return row.outcome === 'pending' ? `${row.nonce} (pending: not proposed again)` :
    String(row.nonce);
}

/** The summary of each chain, a warning for each simulation that did not run, then one table. */
function writePlan(io: Io, entries: Entry[]): void {
  for (const { plan, row } of entries) {
    if (plan !== null) writeSummary(io, plan.tx, plan);
    if (row.simulation?.status === 'not run') {
      io.err(`safe: WARNING ${row.chain}: the simulation did not run: ${row.simulation.why}\n`);
    }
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

function checkReverts(entries: Entry[]): void {
  const reverts = entries.flatMap(({ row }) => (row.simulation?.status === 'revert' ?
    [`${row.chain}: ${row.simulation.revert}`] : []));
  if (reverts.length === 0) return;
  throw new CliError('refused', `the transaction reverts in the simulation: ${
    reverts.join('; ')}. ${NOTHING}`);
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
    parts.push(`nonce ${r.nonce}`, `safeTxHash ${r.safeTxHash}`,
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
  const flag = entries.some(({ row }) => row.safeChanges.length > 0) ? NEEDS_FLAG : '';
  const next = `run again without --dry-run and with --expect-plan ${digest}${flag}`;
  io.err(`safe: to send, ${next}\n`);
  io.err('safe: dry run only; nothing was signed or sent.\n');
  return { data: { ...resultData('dry-run', entries, o, digest), next: { expectPlan: digest } },
    text: [...resultLines(entries, o, digest),
      `Dry run only; nothing was signed or sent. To send, ${next}.`] };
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
    const stored = error instanceof ReadBackError ? error.stored : null;
    e.row.outcome = stored?.mode ?? (error.exit === EXIT.server_error ? 'unknown' : 'failed');
    e.row.error = stored ? `stored; the read-back failed: ${stored.why}` : linesOf(error).join(' ');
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
  const entries: Entry[] = [];
  for (const item of items) entries.push(await planned(ctx.io, item, o));
  writePlan(ctx.io, entries);
  const digest = digestOf(entries);
  checkReverts(entries);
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

/** tx propose --chains: one transaction on each chain where the Safe is deployed; change: an
 * owner change, built on each chain from its own owners, in place of tx. */
export async function proposeChains(values: Values, ctx: Context,
  o: Omit<Options, 'expectPlan' | 'absent'> & { tx: Tx; change: OwnerChange | null }):
  Promise<Result> {
  if (process.env.SAFE_TX_SERVICE_URL) throw new CliError('usage', SELF_HOSTED);
  const expectPlan = given(values, 'expect-plan');
  if (expectPlan !== undefined && !HASH_RE.test(expectPlan)) {
    throw new CliError('usage', `--expect-plan: ${expectPlan} is not a 32-byte hex digest`);
  }
  const slugs = given(values, 'chains') ?? '';
  const all = slugs === 'all';
  const { deployed, absent } = deployedOn(await lookup(o.safe, all ? Object.keys(CHAINS) :
    [...new Set(slugs.split(',').map((slug) => slug.trim()))]), all);
  const items = o.change === null ? deployed.map(({ chain, chainId, shortName }) =>
    ({ chain, chainId, shortName, tx: o.tx })) :
    await ownerItems(ctx.io, deployed, { safe: o.safe, change: o.change,
      proposer: o.delegate.address });
  return proposeOnChains(items, { safe: o.safe, note: o.note, delegate: o.delegate,
    dryRun: o.dryRun, allowSafeChanges: o.allowSafeChanges, expectPlan, absent }, ctx);
}
