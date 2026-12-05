import type { Address } from 'viem';
import { buildOn, findMultiSend, parseBatch, readSource, summary } from './build.ts';
import type { Batch, Built, Call, Msco } from './build.ts';
import { CHAIN_LIST_DEADLINE_MS, viaRpcsWithin } from './chains-propose.ts';
import type { Item } from './chains-propose.ts';
import { CHAINS } from './chains.ts';
import type { Io, Values } from './cli.ts';
import { CliError } from './errors.ts';
import type { Rpcs } from './lookup.ts';
import { rpcsFrom, rpcsOn } from './owner-propose.ts';
import type { ChainListRead } from './owner-propose.ts';
import { chainIdOf, planChain } from './propose.ts';
import type { Draft, Plan } from './propose.ts';

/** The calls of the batch file of a chain; multiSend: null for one call. */
export type BatchRow = { calls: Call[]; multiSend: Address | null };
type Where = { chain: string; chainId: number; shortName: string | null };
type At = { chain: string; chainId: number; safe: Address };

// At most one file for each chain.
const FILES_MAX = Object.keys(CHAINS).length;
// The other sources of the transaction of tx propose.
const OTHER_SOURCES = ['to', 'value', 'data', 'delegatecall', 'swap-owner', 'add-owner',
  'remove-owner', 'threshold'];
const NOTHING = 'Nothing was signed or sent.';
const SAFE_PREFIX_RE = /^safe: /;
// The MultiSendCallOnly search on one chain, as OWNER_READ_DEADLINE_MS for the owner reads.
const MULTISEND_DEADLINE_MS = 20_000;

const usage = (message: string) => new CliError('usage', message);

/** The slug and the ID of a chain, or only its ID when it has no slug. */
function chainName(chainId: string): string {
  const slug = Object.entries(CHAINS).find(([, id]) => String(id) === chainId)?.[0];
  return slug === undefined ? `chain ${chainId}` : `${slug} (${chainId})`;
}

async function readBatch(path: string): Promise<Batch> {
  const text = await readSource(path);
  try {
    return parseBatch(text);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw new CliError(error.code, `--from-file ${path}: ${error.message}`);
  }
}

/** The files of --from-file, read before any request; null without --from-file. Refuses another
 * source of the transaction, stdin twice, and two files for one chain. */
export async function readBatches(values: Values): Promise<Batch[] | null> {
  const given = values['from-file'];
  if (given === undefined) return null;
  const files = [given].flat().map(String);
  const other = OTHER_SOURCES.find((name) => values[name] !== undefined);
  if (other !== undefined) {
    throw usage(`--${other} does not combine with --from-file: the file gives the calls`);
  }
  if (files.length > FILES_MAX) {
    throw usage(`--from-file: more than FILES_MAX = ${FILES_MAX} files, one for each chain`);
  }
  if (files.filter((file) => file === '-').length > 1) {
    throw usage('--from-file - is given more than once: stdin is read once');
  }
  const batches: Batch[] = [];
  for (const file of files) batches.push(await readBatch(file));
  const ids = batches.map((b) => b.chainId);
  const twice = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  if (twice.length > 0) {
    throw usage(`two --from-file for ${twice.map(chainName).join(', ')}: give one file for ` +
      'each chain');
  }
  return batches;
}

/** The MultiSendCallOnly of the Safe, found as viaRpcsWithin() runs a read within deadlineMs,
 * each RPC after its chain ID check. Refuses with the error of each RPC. */
async function multiSendOn(rpcs: Rpcs, at: At, deadlineMs: number): Promise<Msco> {
  const got = await viaRpcsWithin(rpcs, { name: 'MULTISEND_DEADLINE_MS', ms: deadlineMs },
    (ep, signal) => findMultiSend(ep, at.chain, at.chainId, at.safe, signal));
  if ('result' in got) return got.result;
  throw new CliError('refused', `the MultiSendCallOnly of the Safe could not be found on ${
    at.chain}: ${got.errors.join('; ')}`);
}

/** --chain: the plan of the one file, which must be for the chain of the service; several calls
 * go through the MultiSendCallOnly found on the RPCs of the chain list of the run. */
export async function batchPlan(io: Io, d: Draft, batches: Batch[],
  delegate: { address: Address }, list: ChainListRead): Promise<Plan> {
  const [batch, ...more] = batches;
  if (batch === undefined || more.length > 0) {
    throw usage('--chain takes one --from-file; give --chains for one file on each chain');
  }
  const at = { chain: d.chain, chainId: await chainIdOf(d.chain), safe: d.safe };
  const find = async () => multiSendOn(rpcsFrom(await list())(at.chainId), at,
    MULTISEND_DEADLINE_MS);
  const built = await buildOn(batch, { ...at, find }, io);
  const plan = await planChain({ ...d, tx: built.safeTx }, delegate);
  return { ...plan, summary: [...summary(built).text, ...plan.summary] };
}

/** The file of each chain of the run; refuses a chain without a file and a file for a chain
 * outside the run, and names them. */
function filesOf(deployed: Where[], batches: Batch[]): [Where, Batch][] {
  const run = new Set(deployed.map((c) => String(c.chainId)));
  const outside = batches.filter((b) => !run.has(b.chainId)).map((b) => chainName(b.chainId));
  const missing: string[] = [];
  const pairs: [Where, Batch][] = [];
  for (const c of deployed) {
    const batch = batches.find((b) => b.chainId === String(c.chainId));
    if (batch === undefined) missing.push(c.chain);
    else pairs.push([c, batch]);
  }
  if (missing.length === 0 && outside.length === 0) return pairs;
  const why = [...(missing.length > 0 ? [`no --from-file for ${missing.join(', ')}`] : []),
    ...(outside.length > 0 ? [`a --from-file for ${outside.join(', ')}, which is not a chain ` +
      'of the run'] : [])];
  throw new CliError('refused', `${why.join('; ')}. ${NOTHING} Give one --from-file for each ` +
    `chain of the run (${deployed.map((c) => c.chain).join(', ')}), or name the chains with ` +
    '--chains.');
}

/** buildOn() on one chain of the run; its warnings and its refusals name the chain. */
async function builtOn(io: Io, at: At, rpcs: Rpcs, batch: Batch,
  deadlineMs: number): Promise<Built> {
  const named: Io = {
    ...io, err: (text) => { io.err(text.replace(SAFE_PREFIX_RE, `safe: ${at.chain}: `)); },
  };
  try {
    return await buildOn(batch, { ...at, find: () => multiSendOn(rpcs, at, deadlineMs) }, named);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw new CliError(error.code, [`${at.chain}: ${error.lines.join(' ')}`, NOTHING]);
  }
}

/** A warning when the calls differ between the chains, then the calls of each chain. */
function writeBatches(io: Io, built: Built[]): void {
  const calls = new Set(built.map((b) => b.calls.map((c) => `${c.to} ${c.value} ${c.data}`)
    .join()));
  if (calls.size > 1) {
    io.err('safe: WARNING the calls differ between the chains: check the calls of each ' +
      'chain.\n');
  }
  for (const b of built) {
    io.err(`safe: the file for ${b.chain}\n`);
    for (const line of summary(b).text) io.err(`  ${line}\n`);
  }
}

/** --chains: the transaction of each chain from its file; several calls go through the
 * MultiSendCallOnly of the Safe on that chain, as multiSendOn() finds it. deadlineMs:
 * MULTISEND_DEADLINE_MS, a parameter for tests only. */
export async function batchItems(io: Io, deployed: Where[], safe: Address,
  batches: Batch[], deadlineMs = MULTISEND_DEADLINE_MS): Promise<Item[]> {
  const pairs = filesOf(deployed, batches);
  const rpcsFor = await rpcsOn(CHAIN_LIST_DEADLINE_MS);
  const built: Built[] = [];
  const items: Item[] = [];
  for (const [c, batch] of pairs) {
    const at = { chain: c.chain, chainId: c.chainId, safe };
    const b = await builtOn(io, at, rpcsFor(c.chainId), batch, deadlineMs);
    built.push(b);
    items.push({ chain: c.chain, chainId: c.chainId, shortName: c.shortName, tx: b.safeTx,
      batch: { calls: b.calls, multiSend: b.msco?.address ?? null } });
  }
  writeBatches(io, built);
  return items;
}
