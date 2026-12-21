import { decodeFunctionResult, encodeFunctionData, getAddress, isAddress, maxUint256, parseAbi,
  zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { CHAINS, chainIdOf } from './chains.ts';
import { GUARD_SLOT, SENTINEL, isZksyncSingleton } from './deployments.ts';
import type { Flavour } from './deployments.ts';
import { CliError } from './errors.ts';
import { apiKey, call, failure } from './http.ts';
import { brokenOwnerRule } from './owner.ts';
import { isObject, quote } from './lib.ts';
import { configChains, rpc, rpcBatch } from './rpc.ts';
import type { RpcAnswer, RpcEndpoint } from './rpc.ts';
import { QUANTITY_RE, VERSION_RE, isHex, resultOf } from './simulate.ts';

export { GUARD_SLOT, SENTINEL } from './deployments.ts';

type Where = { chain: string; chainId: number; shortName: string | null };
export type State = { status: 'deployed'; block: bigint | null; version: string; flavour: Flavour;
  owners: readonly Address[]; threshold: bigint; nonce: bigint; guard: Address | null;
  modules: readonly Address[]; moreModules: boolean } | { status: 'absent' } |
  { status: 'error'; error: string };
/** The state of a Safe on one chain. block: the block of every read of the RPC, null from the
 * API; owners keep the order of the contract (its linked list); moreModules: the Safe has more
 * modules than the first page of MODULE_PAGE_SIZE; source: an RPC, or the hosted Transaction
 * Service after the RPCs failed (never for absent); rpcHost: the RPC that gave a deployed or
 * absent state, else null; shortName: from the Safe Config Service. */
export type ChainState = Where & { source: 'rpc' | 'api'; rpcHost: string | null } & State;
/** A state and the RPC that gave it, for more reads at its block; null when no RPC gave it. */
export type ChainRead = { state: ChainState; ep: RpcEndpoint | null };
/** chainDeadlineMs, lookupDeadlineMs: for tests only. api: false never reads the hosted API. */
type LookupOptions = { chainDeadlineMs?: number; lookupDeadlineMs?: number; api?: boolean };
/** tag (the block of every read after eth_chainId): set by readChain(). */
export type Reader = { ep: RpcEndpoint; safe: Address; signal: AbortSignal; tag: string };
/** api: the hosted Transaction Service can replace failed RPCs. */
type Run = { lookup: AbortSignal; lookupMs: number; chainMs: number; api: boolean };
/** ep: the RPC that gave the state. */
type Tried = { state: State; ep: RpcEndpoint | null };
type Deadline = { signal: AbortSignal; ms: number };

export const MAX_PARALLEL_CHAINS = 8;
const CHAIN_DEADLINE_MS = 20_000;
const LOOKUP_DEADLINE_MS = 90_000;
const MODULE_PAGE_SIZE = 10n;
const SINGLETON_SLOT: Hex = '0x0';
const SLOT_ADDRESS_RE = /^0x0{24}[0-9a-fA-F]{40}$/;
export const NOT_LISTED = 'the chain is not in the chain list of the Safe Config Service';
const WHOLE_RE = /^[0-9]{1,78}$/;
const BUILD_RE = /\+.*$/s;
const REVERTED_RE = /execution reverted/i;
export const ABI = parseAbi(['function VERSION() view returns (string)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)', 'function nonce() view returns (uint256)',
  'function getModulesPaginated(address, uint256) view returns (address[], address)',
  'function getModules() view returns (address[])']);
const CALLS = {
  VERSION: encodeFunctionData({ abi: ABI, functionName: 'VERSION' }),
  getOwners: encodeFunctionData({ abi: ABI, functionName: 'getOwners' }),
  getThreshold: encodeFunctionData({ abi: ABI, functionName: 'getThreshold' }),
  nonce: encodeFunctionData({ abi: ABI, functionName: 'nonce' }),
  getModulesPaginated: encodeFunctionData({ abi: ABI, functionName: 'getModulesPaginated',
    args: [SENTINEL, MODULE_PAGE_SIZE] }),
  getModules: encodeFunctionData({ abi: ABI, functionName: 'getModules' }),
};
type Name = keyof typeof CALLS;

/** The data of an eth_call answer; null when it holds no hex data or only 0x. */
function callData(answer: RpcAnswer): Hex | null {
  const data = 'result' in answer ? answer.result : undefined;
  return isHex(data) && data !== '0x' ? data : null;
}

/** The decoded answer of a view function of the Safe; null when the call reverts (code 3 or
 * "execution reverted") or is no ABI answer, else an error answer throws. call: the calldata. */
export async function view<T>(r: Reader, name: Name, decode: (data: Hex) => T,
  call: Hex = CALLS[name]): Promise<T | null> {
  const answer = await rpc(r.ep, 'eth_call', [{ to: r.safe, data: call }, r.tag], r.signal);
  if ('error' in answer && answer.error.code !== 3 && !REVERTED_RE.test(answer.error.message)) {
    throw new CliError('server_error', `${r.ep.host} ${name}(): JSON-RPC error ${
      answer.error.code}: ${quote(answer.error.message)}`);
  }
  const data = callData(answer);
  if (data === null) return null;
  try {
    return decode(data);
  } catch {
    return null; // Not an ABI answer: the caller names the function.
  }
}

async function must<T>(r: Reader, name: Name, decode: (data: Hex) => T, call?: Hex): Promise<T> {
  const value = await view(r, name, decode, call);
  if (value !== null) return value;
  throw new CliError('server_error', `${r.ep.host} ${name}(): no readable answer`);
}

/** Safe 1.1.0 added getModulesPaginated(); a version that does not parse counts as 1.1. */
function paginated(version: string): boolean {
  const match = VERSION_RE.exec(version);
  const [major, minor] = [Number(match?.[1] ?? 1), Number(match?.[2] ?? 1)];
  return major > 1 || (major === 1 && minor >= 1);
}

/** Before Safe 1.1.0, getModules() gives every module. start: the module before the page; the
 * sentinel for the first page. */
export function readModules(r: Reader, version: string, start: Address = SENTINEL) {
  if (paginated(version)) {
    const call = start === SENTINEL ? undefined : encodeFunctionData({ abi: ABI,
      functionName: 'getModulesPaginated', args: [start, MODULE_PAGE_SIZE] });
    return must(r, 'getModulesPaginated', (data) =>
      decodeFunctionResult({ abi: ABI, functionName: 'getModulesPaginated', data }), call);
  }
  return must(r, 'getModules', (data) =>
    [decodeFunctionResult({ abi: ABI, functionName: 'getModules', data }), SENTINEL] as const);
}

function decodeViewAnswer<T>(
  host: string, name: Name, answer: RpcAnswer, decode: (data: Hex) => T,
): T {
  if ('error' in answer && answer.error.code !== 3 && !REVERTED_RE.test(answer.error.message)) {
    throw new CliError('server_error', `${host} ${name}(): JSON-RPC error ${
      answer.error.code}: ${quote(answer.error.message)}`);
  }
  const data = callData(answer);
  if (data !== null) {
    try {
      return decode(data);
    } catch { /* fall through */ }
  }
  throw new CliError('server_error', `${host} ${name}(): no readable answer`);
}

function decodeSlotAnswer(ep: RpcEndpoint, answer: RpcAnswer): Address {
  const word = resultOf(ep, 'eth_getStorageAt', answer, SLOT_ADDRESS_RE);
  return getAddress(`0x${word.slice(-40)}`);
}

async function readState(r: Reader, version: string) {
  const usePaginated = paginated(version);
  const modCall = usePaginated ? CALLS.getModulesPaginated : CALLS.getModules;
  const answers = await rpcBatch(r.ep, [
    { method: 'eth_call', params: [{ to: r.safe, data: CALLS.getOwners }, r.tag] },
    { method: 'eth_call', params: [{ to: r.safe, data: CALLS.getThreshold }, r.tag] },
    { method: 'eth_call', params: [{ to: r.safe, data: CALLS.nonce }, r.tag] },
    { method: 'eth_getStorageAt', params: [r.safe, SINGLETON_SLOT, r.tag] },
    { method: 'eth_getStorageAt', params: [r.safe, GUARD_SLOT, r.tag] },
    { method: 'eth_call', params: [{ to: r.safe, data: modCall }, r.tag] },
  ], r.signal);
  if (answers.length !== 6) {
    throw new CliError('server_error', `${r.ep.host} rpcBatch: expected 6 answers, got ` +
      `${answers.length}`);
  }
  const [ownersAns, threshAns, nonceAns, singAns, guardAns, modAns] = answers as [
    RpcAnswer, RpcAnswer, RpcAnswer, RpcAnswer, RpcAnswer, RpcAnswer,
  ];
  const owners = decodeViewAnswer(r.ep.host, 'getOwners', ownersAns,
    (data) => decodeFunctionResult({ abi: ABI, functionName: 'getOwners', data }));
  const threshold = decodeViewAnswer(r.ep.host, 'getThreshold', threshAns,
    (data) => decodeFunctionResult({ abi: ABI, functionName: 'getThreshold', data }));
  const nonce = decodeViewAnswer(r.ep.host, 'nonce', nonceAns,
    (data) => decodeFunctionResult({ abi: ABI, functionName: 'nonce', data }));
  const singleton = decodeSlotAnswer(r.ep, singAns);
  const guard = decodeSlotAnswer(r.ep, guardAns);
  const [modules, next] = usePaginated
    ? decodeViewAnswer(r.ep.host, 'getModulesPaginated', modAns,
      (data) => decodeFunctionResult({ abi: ABI, functionName: 'getModulesPaginated', data }))
    : [decodeViewAnswer(r.ep.host, 'getModules', modAns,
      (data) => decodeFunctionResult({ abi: ABI, functionName: 'getModules', data })),
    SENTINEL] as const;
  const flavour: Flavour = isZksyncSingleton(singleton) ? 'zksync' : 'evm';
  return { flavour, owners, threshold, nonce, guard: guard === zeroAddress ? null : guard,
    modules, moreModules: next !== SENTINEL && next !== zeroAddress };
}

/** The state, after a check of the rules of OwnerManager on its owners and threshold. */
function checked(state: Extract<State, { status: 'deployed' }>, safe: Address): State {
  const rule = brokenOwnerRule(state.owners, state.threshold, safe);
  if (rule !== null) throw new CliError('server_error', `impossible Safe state: ${rule}`);
  return state;
}

/** The state at one block: the latest block after the chain-ID check, for every later read. */
async function readChain(r: Reader, where: Where): Promise<State> {
  const chainId = await rpc(r.ep, 'eth_chainId', [], r.signal);
  const id = BigInt(resultOf(r.ep, 'eth_chainId', chainId, QUANTITY_RE));
  if (id !== BigInt(where.chainId)) {
    throw new CliError('refused', `the RPC ${r.ep.host} serves chain ${id}, not ${where.chain} ` +
      `(${where.chainId})`);
  }
  const block = BigInt(resultOf(r.ep, 'eth_blockNumber',
    await rpc(r.ep, 'eth_blockNumber', [], r.signal), QUANTITY_RE));
  r.tag = `0x${block.toString(16)}`;
  const code = await rpc(r.ep, 'eth_getCode', [r.safe, r.tag], r.signal);
  if (resultOf(r.ep, 'eth_getCode', code) === '0x') return { status: 'absent' };
  const version = await view(r, 'VERSION', (data) =>
    decodeFunctionResult({ abi: ABI, functionName: 'VERSION', data }));
  if (version === null) throw new CliError('server_error', 'not a Safe: no readable VERSION()');
  return checked({ status: 'deployed', block, version, ...await readState(r, version) }, r.safe);
}

/** A deadline ms from now, within the lookup deadline. */
const deadlineOf = (run: Run, ms: number): Deadline =>
  ({ signal: AbortSignal.any([run.lookup, AbortSignal.timeout(ms)]), ms });

/** The deadline that ended a read, or null. */
function late(run: Run, deadline: Deadline): string | null {
  if (run.lookup.aborted) return `timeout: the lookup took over ${run.lookupMs / 1000} s`;
  return deadline.signal.aborted ? `timeout after ${deadline.ms / 1000} s` : null;
}

const failed = (error: string): Tried => ({ state: { status: 'error', error }, ep: null });

/** The state from one RPC. A wrong chain ID is a failure of the RPC like any other. */
async function viaRpc(safe: Address, where: Where, ep: RpcEndpoint | string,
  run: Run): Promise<Tried> {
  if (typeof ep === 'string') return failed(`no public RPC: ${ep}`);
  const deadline = deadlineOf(run, run.chainMs);
  const r: Reader = { ep, safe, signal: deadline.signal, tag: 'latest' };
  try {
    return { state: await readChain(r, where), ep };
  } catch (error) {
    const timeout = late(run, deadline);
    if (timeout !== null) return failed(timeout);
    if (!(error instanceof CliError)) throw error;
    return failed(error.message);
  }
}

const invalid = (name: string) => new CliError('server_error', `no valid ${name} in the answer`);

function addressOf(value: unknown, name: string): Address {
  if (typeof value === 'string' && isAddress(value)) return getAddress(value);
  throw invalid(name);
}

function addressesOf(value: unknown, name: string): Address[] {
  if (!Array.isArray(value)) throw invalid(name);
  return value.map((item: unknown) => addressOf(item, name));
}

function wholeOf(value: unknown, name: string): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && WHOLE_RE.test(value) && BigInt(value) <= maxUint256) {
    return BigInt(value);
  }
  throw invalid(name);
}

/** The deployed state in the body of GET /api/v1/safes/<safe>/, every field checked. The
 * version loses its build suffix (1.3.0+L2), as VERSION() of the contract gives it. */
function apiSafe(body: unknown, safe: Address): State {
  const b: Record<string, unknown> = isObject(body) ? body : {};
  if (addressOf(b.address, 'address') !== safe) throw invalid('address');
  if (b.version === null) {
    throw new CliError('server_error',
      'Safe has no readable version in the API answer (custom singleton)');
  }
  if (typeof b.version !== 'string') throw invalid('version');
  const guard = addressOf(b.guard, 'guard');
  return checked({ status: 'deployed', block: null, version: b.version.replace(BUILD_RE, ''),
    flavour: isZksyncSingleton(addressOf(b.masterCopy, 'masterCopy')) ? 'zksync' : 'evm',
    owners: addressesOf(b.owners, 'owners'), threshold: wholeOf(b.threshold, 'threshold'),
    nonce: wholeOf(b.nonce, 'nonce'), guard: guard === zeroAddress ? null : guard,
    modules: addressesOf(b.modules, 'modules'), moreModules: false }, safe);
}

/** Why the service answered 404 for the Safe: it does not serve the chain, or it does not index
 * the Safe there. The service looks for its own records only, not for code on the chain. */
async function unindexed(chain: string, deadline: AbortSignal): Promise<string> {
  const about = await call(chain, 'GET', '/api/v1/about/', undefined, deadline);
  if (about.status === 404) return `the hosted API does not serve ${chain}`;
  return failure(about)?.message ?? 'the Safe is not indexed there';
}

/** The state of the Safe from the hosted Transaction Service; never absent. */
export async function viaApi(safe: Address, chain: string,
  deadline: AbortSignal): Promise<State> {
  try {
    const reply = await call(chain, 'GET', `/api/v1/safes/${safe}/`, undefined, deadline);
    if (reply.status === 404) return { status: 'error', error: await unindexed(chain, deadline) };
    if (reply.status === 422 && isObject(reply.body) && reply.body.code === 50) {
      return {
        status: 'error',
        error: 'the service could not read Safe info from the blockchain (HTTP 422 code 50)',
      };
    }
    const failed = failure(reply);
    if (failed !== null) throw failed;
    return apiSafe(reply.body, safe);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return { status: 'error', error: error.message };
  }
}

/** The state from the public RPC, else from the hosted Transaction Service. */
async function inspectChain(safe: Address, where: Where, rpcEntry: RpcEndpoint | string,
  run: Run): Promise<ChainRead> {
  const { state, ep } = await viaRpc(safe, where, rpcEntry, run);
  if (state.status !== 'error' || run.lookup.aborted || !run.api) {
    return { state: { ...where, source: 'rpc', rpcHost: ep?.host ?? null, ...state }, ep };
  }
  const deadline = deadlineOf(run, run.chainMs);
  const api = await viaApi(safe, where.chain, deadline.signal);
  if (api.status !== 'error') {
    return { state: { ...where, source: 'api', rpcHost: null, ...api }, ep: null };
  }
  const error = `${state.error}; API: ${late(run, deadline) ?? api.error}`;
  return { state: { ...where, source: 'api', rpcHost: null, status: 'error', error }, ep: null };
}

/** work on each item, MAX_PARALLEL_CHAINS items at a time; the results keep the item order. */
export async function pool<T, R>(items: readonly T[],
  work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  const queue = items.entries();
  const worker = async () => {
    for (const [i, item] of queue) results[i] = await work(item);
  };
  await Promise.all(Array.from({ length: MAX_PARALLEL_CHAINS }, worker));
  return results;
}

/**
 * The state of a Safe on each chain, in the order of the slugs. MAX_PARALLEL_CHAINS chains run
 * at a time, all within LOOKUP_DEADLINE_MS. The public RPC of each chain from the Safe Config
 * Service gets CHAIN_DEADLINE_MS. When it fails, the hosted Transaction Service gets
 * CHAIN_DEADLINE_MS more if an API key is set (SAFE_API_KEY or the config) and
 * SAFE_TX_SERVICE_URL is not; a config that is not valid is refused here, before any request.
 * A chain that still fails is a result with status 'error'. Throws CliError 'usage' for an
 * unknown slug or an address with a bad checksum before any request, and 'network_error' when
 * the Safe Config Service gives no chain list.
 */
export async function lookup(address: Address, chains: readonly string[] = Object.keys(CHAINS),
  opts: LookupOptions = {}): Promise<ChainState[]> {
  return (await lookupAt(address, chains, opts)).map((read) => read.state);
}

/** As lookup(), with the RPC that gave each state. */
export async function lookupAt(address: Address, chains: readonly string[] = Object.keys(CHAINS),
  opts: LookupOptions = {}): Promise<ChainRead[]> {
  if (!isAddress(address)) {
    throw new CliError('usage', `not an address with a valid checksum: ${quote(address)}`);
  }
  const safe = getAddress(address);
  const slugs = chains.map((chain) => ({ chain, chainId: chainIdOf(chain) }));
  const lookupMs = opts.lookupDeadlineMs ?? LOOKUP_DEADLINE_MS;
  const run = { lookup: AbortSignal.timeout(lookupMs), lookupMs,
    chainMs: opts.chainDeadlineMs ?? CHAIN_DEADLINE_MS,
    api: opts.api !== false && !process.env.SAFE_TX_SERVICE_URL && Boolean(apiKey()) };
  const config = await configChains(run.lookup);
  return pool(slugs, ({ chain, chainId }) => {
    const entry = config.get(chainId);
    const where = { chain, chainId, shortName: entry?.shortName ?? null };
    return inspectChain(safe, where, entry?.rpc ?? NOT_LISTED, run);
  });
}
