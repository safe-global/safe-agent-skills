import { getAddress, isAddress, maxUint256, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { CHAIN_LIST_DEADLINE_MS, QUEUE_ROWS_MAX } from './chains-propose.ts';
import { CHAINS } from './chains.ts';
import type { Command, Context, Io, Option, Result, Values } from './cli.ts';
import { MISMATCH, decodeTx, nameText, newFound, newRun, treeLines } from './decode.ts';
import type { Found, Node, Reader, Run, Shown } from './decode.ts';
import { CliError } from './errors.ts';
import { risks, safeChanges } from './guard.ts';
import { call, failure } from './http.ts';
import { lookup, pool } from './lookup.ts';
import {
  HASH_RE, MULTISIG, chainIdOf, given, linkOf, messageOf, shortNameOf, trustedOf,
} from './propose.ts';
import type { SafeInfo } from './propose.ts';
import { chainListOnce } from './owner-propose.ts';
import { dataLine, safeTxHash, valueLine } from './proposal.ts';
import type { Refund, SafeTx } from './proposal.ts';
import { CONFIG_URL, fieldText, isObject, quote } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';
import { formatSimulationDiff, simulateDiff } from './sim-diff.ts';
import type { SimulationDiff } from './sim-diff.ts';
import {
  address, connect, isHex, resolveSafeSimContext, rpcOption, simulateWithContext,
} from './simulate.ts';
import type { SafeSimContext } from './simulate.ts';
import { collectSecuritySignals } from './trust.ts';
import type { SecuritySignal } from './trust.ts';

const CHAIN_DEADLINE_MS = 120_000;
const SIM_DEADLINE_MS = 20_000;
const WHOLE_RE = /^[0-9]{1,78}$/;
const SELF_HOSTED = '--chains needs the hosted Safe API: unset SAFE_TX_SERVICE_URL or use --chain.';
const OPTIONS = {
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  chain: { type: 'string', description: 'The chain slug, for example sep. Or use --chains.' },
  chains: { type: 'string', description: 'The chain slugs separated by commas, or all.' },
  hash: { type: 'string', description: 'With --chain: only this safeTxHash, pending or not.' },
  simulate: { type: 'boolean',
    description: 'Simulate each pending transaction on the current chain state.' },
  diff: { type: 'boolean',
    description: 'With --simulate: also run eth_simulateV1 for asset deltas, approvals, and ' +
      'Safe governance events.' },
  'rpc-url': { type: 'string',
    description: 'With --chain and --simulate: the JSON-RPC URL to simulate on.' },
} satisfies Record<string, Option>;

type Target = { chain: string; chainId: number; shortName: string | null };
type Queued = Record<string, unknown>;
type Fields = { tx: SafeTx; refund: Refund; hash: Hex; txHash: Hex | null; created: string };
type Parsed = { q: Queued; f: Fields };
type Chain = Reader & Target & { info: SafeInfo; nonce: bigint };
type State = 'pending' | 'executed' | 'outdated';
/** The facts of a transaction that need no decoding. state outdated: not executed, and its nonce
 * is below the Safe nonce; sameNonce: the safeTxHash of each other one with its nonce;
 * confirmations: of the owners now; notOwners: the other confirmations, not counted. */
type Head = { chain: string; chainId: number; nonce: string; safeTxHash: Hex; state: State;
  txHash: Hex | null; sameNonce: Hex[]; confirmations: Address[]; notOwners: Address[];
  threshold: number; proposer: Address | null; note: string | null; to: Address; value: string;
  operation: 0 | 1; data: Hex; safeTxGas: string; baseGas: string; gasPrice: string;
  gasToken: Address; refundReceiver: Address; link: string | null };
type RowSim = { success: boolean; estimate: string; revertText: string | null;
  targetHasCode: boolean; diff?: SimulationDiff } | { error: string };
/** One transaction. decoded, safeChanges and risks: null when its fields do not hash to its
 * safeTxHash; tokens and names: by address, from the service. */
export type Row = Head & { hashMatches: boolean; decoded: Node | null; tokens: Shown['tokens'];
  names: Shown['names']; safeChanges: string[] | null; risks: string[] | null;
  securitySignals?: SecuritySignal[]; warnings: string[]; simulation?: RowSim };
type Read = { target: Target; rows: Row[] };

const STATE_TEXT: Record<State, (r: Row) => string> = {
  pending: () => 'State: pending',
  executed: (r) => `State: executed in transaction ${String(r.txHash)}`,
  outdated: () => 'State: not executed; its nonce is below the Safe nonce: it never executes',
};
const invalid = (what: string) => new CliError('server_error', `the service gave a bad ${what}`);

function whole(value: unknown, what: string): bigint {
  const text = String(value);
  if (!WHOLE_RE.test(text) || BigInt(text) > maxUint256) throw invalid(what);
  return BigInt(text);
}

function addressOf(value: unknown, what: string): Address {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) throw invalid(what);
  return getAddress(value);
}

function hashOf(value: unknown, what: string): Hex | null {
  const hash = value ?? null;
  if (hash !== null && !isHex(hash, HASH_RE)) throw invalid(what);
  return hash;
}

/** A field that the service gives as null for the zero address. */
const zeroOr = (q: Queued, field: string) => addressOf(q[field] ?? zeroAddress, field);

/** The fields of a transaction; the service gives null for the zero address and for no data. */
function fieldsOf(q: Queued): Fields {
  const data = q.data ?? '0x';
  const { operation } = q;
  if (!isHex(data)) throw invalid('data');
  if (operation !== 0 && operation !== 1) throw invalid('operation');
  const hash = hashOf(q.safeTxHash, 'safeTxHash');
  if (hash === null) throw invalid('safeTxHash');
  return { hash, txHash: hashOf(q.txHash, 'txHash'), created: fieldText(q.created, ''),
    tx: { to: zeroOr(q, 'to'), value: whole(q.value, 'value'), data, operation,
      nonce: whole(q.nonce, 'nonce') },
    refund: { safeTxGas: whole(q.safeTxGas, 'safeTxGas'), baseGas: whole(q.baseGas, 'baseGas'),
      gasPrice: whole(q.gasPrice, 'gasPrice'), gasToken: zeroOr(q, 'gasToken'),
      refundReceiver: zeroOr(q, 'refundReceiver') } };
}

const parsed = (q: Queued): Parsed => ({ q, f: fieldsOf(q) });

/** null when the fields hash to the safeTxHash, else why not. */
function hashCheck(c: Chain, f: Fields): string | null {
  try {
    const computed = safeTxHash(f.tx, c.safe, c.chainId, c.info.version, f.refund);
    if (computed.toLowerCase() === f.hash.toLowerCase()) return null;
    return `its fields hash to ${computed}, not to its safeTxHash`;
  } catch (error) {
    return `its safeTxHash cannot be checked: ${messageOf(error)}`;
  }
}

function headOf(c: Chain, { q, f }: Parsed, others: Parsed[]): Head {
  const state: State = f.txHash !== null ? 'executed' : f.tx.nonce < c.nonce ? 'outdated' :
    'pending';
  const list: unknown[] = Array.isArray(q.confirmations) ? q.confirmations : [];
  const signers = list.map((x) => addressOf(isObject(x) ? x.owner : null, 'owner'));
  const owner = (a: Address) => c.info.owners.some((o) => o.toLowerCase() === a.toLowerCase());
  const { refund: g } = f;
  return { chain: c.chain, chainId: c.chainId, nonce: f.tx.nonce.toString(), safeTxHash: f.hash,
    state, txHash: f.txHash, sameNonce: others.filter((o) => o.f.tx.nonce === f.tx.nonce &&
      o.f.hash.toLowerCase() !== f.hash.toLowerCase()).map((o) => o.f.hash),
    confirmations: signers.filter(owner), notOwners: signers.filter((a) => !owner(a)),
    threshold: c.info.threshold,
    proposer: (q.proposer ?? null) === null ? null : addressOf(q.proposer, 'proposer'),
    note: typeof q.notes === 'string' ? q.notes : null, to: f.tx.to,
    value: f.tx.value.toString(), operation: f.tx.operation, data: f.tx.data,
    safeTxGas: g.safeTxGas.toString(), baseGas: g.baseGas.toString(),
    gasPrice: g.gasPrice.toString(), gasToken: g.gasToken, refundReceiver: g.refundReceiver,
    link: linkOf(c.shortName, c.safe, f.hash) };
}

/** A gas refund pays the executor or a receiver from the Safe: it can move funds. */
function refundWarning(g: Refund): string[] {
  const set = g.gasPrice > 0n || g.gasToken !== zeroAddress || g.refundReceiver !== zeroAddress;
  return set ? [`a gas refund is set (gasPrice ${g.gasPrice}, gasToken ${g.gasToken}, ` +
    `refundReceiver ${g.refundReceiver}): with a gasPrice above 0, the Safe pays (gas used + ` +
    'baseGas) * gasPrice in the gas token to the refund receiver, or to the executor when the ' +
    'receiver is the zero address. A refund can move funds.'] : [];
}

const decodeWarnings = (found: Found) => [
  ...(found.failed === 0 ? [] :
    [`${found.failed} call(s) are not fully decoded; each says why and shows its data`]),
  ...(found.unchecked === 0 ? [] : [`${found.unchecked} call(s) are decoded by the service ` +
    'and not checked against their data; each says so']),
  ...(found.mismatch ? [MISMATCH] : [])];

function nodeOwnEntries(
  node: Node, entries: [string, string | null | undefined][],
): void {
  const external = node.paramNames !== 'local ABI';
  if (external && node.method !== null) entries.push(['decoded.method', node.method]);
  for (const p of node.parameters) {
    if (external) entries.push(['decoded.param', p.name]);
    if (typeof p.value === 'string') entries.push([`decoded.arg:${p.name}`, p.value]);
  }
}

function decodeTextEntries(
  node: Node | null, entries: [string, string | null | undefined][], depth = 0,
): void {
  if (node === null || depth > 8) return;
  nodeOwnEntries(node, entries);
  for (const child of node.calls ?? []) decodeTextEntries(child, entries, depth + 1);
  if (node.nested !== null) decodeTextEntries(node.nested.call, entries, depth + 1);
}

function rowSecuritySignals(
  note: string | null, names: Shown['names'], tokens: Shown['tokens'], decoded: Node | null,
  sim?: RowSim,
): SecuritySignal[] {
  const entries: [string, string | null | undefined][] = [['note', note]];
  for (const [addr, name] of Object.entries(names)) entries.push([`name:${addr}`, name]);
  for (const [addr, tok] of Object.entries(tokens)) {
    entries.push([`token.symbol:${addr}`, tok.symbol]);
  }
  decodeTextEntries(decoded, entries);
  if (sim !== undefined) {
    if ('error' in sim) entries.push(['simulation.error', sim.error]);
    else entries.push(['simulation.revertText', sim.revertText]);
  }
  return collectSecuritySignals(entries);
}

const signalWarnings = (signals: SecuritySignal[]) => signals.map(
  (s) => `Possible prompt-injection in external ${s.field} (${s.rules.join(', ')})`,
);

async function rowOf(c: Chain, p: Parsed, others: Parsed[]): Promise<Row> {
  const head = headOf(c, p, others);
  const mismatch = hashCheck(c, p.f);
  const refund = refundWarning(p.f.refund);
  if (mismatch !== null) {
    const signals = rowSecuritySignals(head.note, {}, {}, null);
    return { ...head, hashMatches: false, decoded: null, tokens: {}, names: {},
      safeChanges: null, risks: null, securitySignals: signals, warnings: [
        `${mismatch}. It is not decoded: do not confirm it before you know why.`, ...refund,
        ...signalWarnings(signals)] };
  }
  const found = newFound();
  const decoded = await decodeTx(c, p.f.tx, found);
  const signals = rowSecuritySignals(head.note, found.names, found.tokens, decoded);
  return { ...head, hashMatches: true, decoded, tokens: found.tokens, names: found.names,
    safeChanges: [...safeChanges(p.f.tx, c.safe, c.trusted), ...found.safeChanges],
    risks: [...risks(p.f.tx), ...found.risks], securitySignals: signals,
    warnings: [...refund, ...decodeWarnings(found), ...signalWarnings(signals)] };
}

async function get<T>(c: { chain: string; signal: AbortSignal }, path: string): Promise<T> {
  const reply = await call(c.chain, 'GET', path, undefined, c.signal);
  const error = failure(reply);
  if (error !== null) throw error;
  return reply.body as T;
}

/** The rows of one page of the Queue Service; a page that leaves rows out refuses. */
function pageRows(page: unknown, what: string): Parsed[] {
  const p = isObject(page) ? page : {};
  const results: unknown[] = Array.isArray(p.results) ? p.results : [null];
  if (!results.every(isObject)) throw invalid(what);
  if (!Number.isSafeInteger(p.count)) throw invalid(`${what}: it gives no row count`);
  if (p.next || p.count !== results.length) {
    throw new CliError('refused', `the service gave ${results.length} of the ${String(p.count)} ` +
      `rows of the ${what}; a read takes QUEUE_ROWS_MAX = ${QUEUE_ROWS_MAX} rows`);
  }
  return results.map(parsed);
}

async function pendingOf(c: Chain): Promise<Parsed[]> {
  const page = await get<unknown>(c,
    `${MULTISIG}/queue?safes=${c.safe}:${c.chainId}&nonceOrder=asc&limit=${QUEUE_ROWS_MAX}`);
  return pageRows(page, 'queue').filter(({ f }) => f.txHash === null && f.tx.nonce >= c.nonce)
    .toSorted(({ f: a }, { f: b }) => (a.tx.nonce === b.tx.nonce ?
      a.created.localeCompare(b.created) : Number(a.tx.nonce > b.tx.nonce) * 2 - 1));
}

async function byHash(c: Chain, hash: Hex): Promise<Parsed> {
  const reply = await call(c.chain, 'GET', `${MULTISIG}/${hash}`, undefined, c.signal);
  if (reply.status === 404) {
    throw new CliError('rejected', `the Queue Service has no transaction with safeTxHash ${hash}`);
  }
  const error = failure(reply);
  if (error !== null) throw error;
  const q = isObject(reply.body) ? reply.body : {};
  if (String(q.safe).toLowerCase() !== c.safe.toLowerCase() || q.chainId !== String(c.chainId)) {
    throw new CliError('refused', `the transaction ${hash} is of another Safe or chain`);
  }
  const p = parsed(q);
  if (p.f.hash.toLowerCase() !== hash.toLowerCase()) {
    throw new CliError('refused', `the service answered ${hash} with the transaction ${p.f.hash}`);
  }
  return p;
}

async function sameNonceOf(c: Chain, nonce: bigint): Promise<Parsed[]> {
  return pageRows(await get<unknown>(c, `/queue/api/v1/safes/${c.safe}/multisig-transactions` +
    `?chainId=${c.chainId}&nonce=${nonce}&executed=false&limit=${QUEUE_ROWS_MAX}`), 'nonce list');
}

/** The error of a chain: its first line starts with the chain. */
function onChain(chain: string, error: CliError): CliError {
  const [first = '', ...rest] = error.lines;
  return new CliError(error.code, [`${chain}: ${first}`, ...rest]);
}

/** The rows of one chain; its reads and its decoding share CHAIN_DEADLINE_MS. */
async function readChain(t: Target, safe: Address, hash: Hex | undefined, run: Run) {
  const signal = AbortSignal.timeout(CHAIN_DEADLINE_MS);
  try {
    const info = await get<SafeInfo>({ chain: t.chain, signal }, `/api/v1/safes/${safe}/`);
    const c: Chain = { ...t, safe, info, nonce: whole(info.nonce, 'Safe nonce'),
      trusted: trustedOf(info), signal, run,
      deadline: `not read: CHAIN_DEADLINE_MS = ${CHAIN_DEADLINE_MS} ms passed on ${t.chain}` };
    const items = hash === undefined ? await pendingOf(c) : [await byHash(c, hash)];
    const [one] = items;
    const others = hash === undefined || one?.f.txHash !== null ? items :
      await sameNonceOf(c, one.f.tx.nonce);
    const rows: Row[] = [];
    for (const p of items) rows.push(await rowOf(c, p, others));
    return rows;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw onChain(t.chain, error);
  }
}

/** With --chains, a failed lookup refuses: the Safe may have a queue there. */
async function targetsOf(io: Io, values: Values, safe: Address) {
  const chain = given(values, 'chain');
  if (chain !== undefined) {
    const chainId = await chainIdOf(chain);
    const list = await chainListOnce(CHAIN_LIST_DEADLINE_MS)();
    return { targets: [{ chain, chainId, shortName: shortNameOf(io, chainId, list) }],
      absent: [] };
  }
  if (process.env.SAFE_TX_SERVICE_URL) throw new CliError('usage', SELF_HOSTED);
  const slugs = given(values, 'chains') ?? '';
  const states = await lookup(safe, slugs === 'all' ? Object.keys(CHAINS) :
    [...new Set(slugs.split(',').map((slug) => slug.trim()))]);
  const errors = states.flatMap((s) => (s.status === 'error' ? [`${s.chain}: ${s.error}`] : []));
  if (errors.length > 0) {
    throw new CliError('network_error', ['the lookup failed; the Safe may have a queue there:',
      ...errors]);
  }
  return { targets: states.filter((s) => s.status === 'deployed'),
    absent: states.filter((s) => s.status === 'absent').map((s) => s.chain) };
}

function checkLines(r: Row): string[] {
  if (r.safeChanges === null || r.risks === null) return [];
  const all = [...r.safeChanges, ...r.risks];
  return [`Structural warnings (not a verdict):${all.length === 0 ? ' none' : ''}`,
    ...all.map((w) => `  - ${w}`)];
}

function headLines(r: Row): string[] {
  const n = r.confirmations.length;
  return [`Chain: ${r.chain} (${r.chainId})`, `Nonce: ${r.nonce}${r.sameNonce.length === 0 ? ''
    : ` (same nonce as ${r.sameNonce.join(', ')}: only one of them can execute)`}`,
  `safeTxHash: ${r.safeTxHash}`, STATE_TEXT[r.state](r),
  `Confirmations: ${n} of ${r.threshold}${n === 0 ? '' : `: ${r.confirmations.join(', ')}`}`,
  ...(r.notOwners.length === 0 ? [] : ['Confirmations of addresses that are not owners now, ' +
    `not counted: ${r.notOwners.join(', ')}`]),
  `Proposer: ${r.proposer ?? 'unknown'}`,
  `Note (untrusted): ${r.note === null ? 'none' : quote(r.note)}`];
}

function simLine(sim: RowSim | undefined): string[] {
  if (sim === undefined) return [];
  if ('error' in sim) return [`Simulation: unavailable (${sim.error})`];
  const base = sim.success ? `Simulation: would succeed (${sim.estimate} gas)`
    : `Simulation: WOULD REVERT: ${sim.revertText ?? 'no reason'}`;
  return [base, ...(sim.diff === undefined ? [] : formatSimulationDiff(sim.diff))];
}

function rowLines(r: Row): string[] {
  const shown = { names: r.names, tokens: r.tokens };
  return [...r.warnings.map((w) => `WARNING ${w}`), ...headLines(r),
    `To: ${r.to}${nameText(shown, r.to)}`, valueLine(BigInt(r.value)),
    `Operation: ${r.operation} (${r.operation === 1 ? 'delegatecall' : 'call'})`,
    dataLine(r.data), `Gas: safeTxGas ${r.safeTxGas}, baseGas ${r.baseGas}, gasPrice ${
      r.gasPrice}, gasToken ${r.gasToken}, refundReceiver ${r.refundReceiver}`,
    ...(r.decoded === null ? ['Not decoded.'] : treeLines(r.decoded, shown)),
    ...simLine(r.simulation), ...checkLines(r),
    ...(r.link === null ? [] : [`Safe{Wallet}: ${r.link}`])];
}

function resultOf(safe: Address, hash: Hex | undefined, reads: Read[], absent: string[]) {
  const rows = reads.flatMap((r) => r.rows);
  const emptyOn = reads.filter((r) => r.rows.length === 0).map((r) => r.target.chain);
  const on = `${reads.length} chain(s): ${reads.map((r) => r.target.chain).join(', ')}`;
  const head = hash === undefined ? `Safe ${safe}: ${rows.length} pending transaction(s) on ${on}.`
    : `Safe ${safe}: the transaction ${hash} on ${on}.`;
  const footer = [...(emptyOn.length > 0 ? [`Empty queue on: ${emptyOn.join(', ')}`] : []),
    ...(absent.length > 0 ? [`Absent on: ${absent.join(', ')}`] : [])];
  const securitySignals = rows.flatMap((r) => r.securitySignals ?? []);
  return { data: { safe, rows, emptyOn, absent, securitySignals },
    text: [head, ...rows.flatMap((r) => ['', ...rowLines(r)]),
      ...(footer.length > 0 ? ['', ...footer] : [])] };
}

async function simulateOneRow(
  ep: RpcEndpoint, simCtx: SafeSimContext, r: Row, doDiff: boolean,
): Promise<RowSim> {
  const tx = { to: r.to, value: BigInt(r.value), data: r.data, operation: r.operation };
  try {
    const s = await simulateWithContext(ep, tx, simCtx, AbortSignal.timeout(SIM_DEADLINE_MS));
    const diff = doDiff && s.success
      ? await simulateDiff(ep, simCtx.safe, tx, AbortSignal.timeout(SIM_DEADLINE_MS)) : undefined;
    return {
      success: s.success, estimate: s.estimate.toString(), revertText: s.revertText,
      targetHasCode: s.targetHasCode, ...(diff === undefined ? {} : { diff }),
    };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

async function simulateRows(
  target: Target, safe: Address, rows: Row[], opts: { epOpt: RpcEndpoint | null; doDiff: boolean },
): Promise<void> {
  const pending = rows.filter((r) => r.state === 'pending' && r.hashMatches);
  if (pending.length === 0) return;
  let ep: RpcEndpoint;
  let simCtx: SafeSimContext;
  try {
    ep = await connect({ chain: target.chain, chainId: target.chainId, ep: opts.epOpt },
      CONFIG_URL, AbortSignal.timeout(SIM_DEADLINE_MS));
    simCtx = await resolveSafeSimContext(ep, safe, target.chain,
      AbortSignal.timeout(SIM_DEADLINE_MS));
  } catch (error) {
    for (const r of pending) r.simulation = { error: messageOf(error) };
    return;
  }
  for (const r of pending) {
    r.simulation = await simulateOneRow(ep, simCtx, r, opts.doDiff);
    const simSigs = rowSecuritySignals(null, {}, {}, null, r.simulation);
    if (simSigs.length > 0) {
      r.securitySignals = [...(r.securitySignals ?? []), ...simSigs];
      r.warnings = [...r.warnings, ...signalWarnings(simSigs)];
    }
  }
}

function checkSimFlags(values: Values): { doSim: boolean; doDiff: boolean } {
  const doSim = values.simulate === true;
  const doDiff = values.diff === true;
  if (doDiff && !doSim) throw new CliError('usage', '--diff requires --simulate');
  if (values['rpc-url'] !== undefined && (!doSim || values.chains !== undefined)) {
    throw new CliError('usage', '--rpc-url requires --chain and --simulate');
  }
  return { doSim, doDiff };
}

function checkQueueOptions(values: Values): {
  hash: Hex | undefined; doSim: boolean; doDiff: boolean; epOpt: RpcEndpoint | null;
} {
  if ((values.chain === undefined) === (values.chains === undefined)) {
    throw new CliError('usage', 'give either --chain <slug> or --chains <slugs|all>');
  }
  const hash = given(values, 'hash');
  if (hash !== undefined && (values.chains !== undefined || !isHex(hash, HASH_RE))) {
    throw new CliError('usage', '--hash takes a 32-byte hex safeTxHash and needs --chain');
  }
  return { hash, ...checkSimFlags(values), epOpt: rpcOption(values) };
}

async function queue(values: Values, ctx: Context): Promise<Result> {
  const { hash, doSim, doDiff, epOpt } = checkQueueOptions(values);
  const safe = address(values, 'safe');
  const { targets, absent } = await targetsOf(ctx.io, values, safe);
  const run = newRun();
  const reads = await pool(targets, async (target): Promise<Read> => {
    const rows = await readChain(target, safe, hash, run);
    if (doSim) await simulateRows(target, safe, rows, { epOpt, doDiff });
    return { target, rows };
  });
  return resultOf(safe, hash, reads, absent);
}

export const QUEUE: Command = {
  name: 'queue', writes: false, options: OPTIONS, run: queue,
  summary: 'Show the pending queue of a Safe, or one transaction, decoded: calls, batches, ' +
    'nested Safes and token amounts. Read only.',
};
