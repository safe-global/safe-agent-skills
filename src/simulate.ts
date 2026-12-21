import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, getAddress, isAddress,
  maxUint256, parseAbi, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { chainIdOf } from './chains.ts';
import type { Command, Result, Values } from './cli.ts';
import { accessorsFor, batchContractAt, BATCH_CONTRACTS, GUARD_SLOT, isZksyncSingleton,
  readSingleton, slotAddress } from './deployments.ts';
import { CliError } from './errors.ts';
import { decodeBatch } from './guard.ts';
import type { Tx } from './guard.ts';
import { cut, quote } from './lib.ts';
import { CONFIG_URL, endpoint, publicRpc, rpc } from './rpc.ts';
import type { RpcAnswer, RpcEndpoint } from './rpc.ts';
import { formatSimulationDiff, simulateDiff } from './sim-diff.ts';
import type { SimulationDiff } from './sim-diff.ts';

/** A transaction of the Safe; chain names its chain in messages. */
type Call = Tx & { chain: string; safe: Address };
type Input = Call & { chainId: number; ep: RpcEndpoint | null };
type Simulated = { estimate: bigint; success: boolean; returnData: Hex };
type Revert = { reason: string } | { panic: string } | { raw: Hex };
/** revertText: the revert on one line, null when the call succeeds. */
export type Simulation = { version: string; accessor: Address; targetHasCode: boolean;
  success: boolean; estimate: bigint; revert: Revert | null; revertText: string | null };

// MultiSend 1.1.1, 1.3.0 and 1.4.1 and MultiSendCallOnly 1.3.0 and 1.4.1 revert with no data;
// 1.5.0 returns the data.
const NO_REVERT_DATA = new Set([...BATCH_CONTRACTS]
  .filter(([, c]) => ['1.1.1', '1.3.0', '1.4.1'].includes(c.version)).map(([address]) => address));
const ABI = parseAbi(['function VERSION() view returns (string)',
  'function simulateAndRevert(address targetContract, bytes calldataPayload)',
  'function simulate(address, uint256, bytes, uint8) returns (uint256, bool, bytes)']);
export const VERSION_CALL = encodeFunctionData({ abi: ABI, functionName: 'VERSION' });
const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
export const QUANTITY_RE = /^0x[0-9a-fA-F]{1,64}$/;
export const WEI_RE = /^[0-9]{1,78}$/;
export const VERSION_RE = /^(\d{1,6})\.(\d{1,6})\.\d{1,6}$/;
const HEAD_HEX_CHARS = 128;
const MIN_PAYLOAD_BYTES = 128n;
const FROM_1_3_0 = 'simulateAndRevert exists from Safe 1.3.0';
const BATCH_NOTE = 'a call in the batch reverted; MultiSend 1.1.1, 1.3.0 and 1.4.1 do not return ' +
  'its reason';

const usage = (message: string) => new CliError('usage', message);
const refused = (message: string) => new CliError('refused', message);
const unexpected = (why: string) =>
  new CliError('server_error', `unexpected answer from simulateAndRevert: ${why}`);
export const isHex = (value: unknown, re = HEX_RE): value is Hex => typeof value === 'string' &&
  re.test(value);
export const option = (values: Values, name: string) => {
  const value = values[name];
  return typeof value === 'string' ? value : undefined;
};

export function address(values: Values, name: string): Address {
  const value = option(values, name) ?? '';
  if (!isAddress(value)) throw usage(`--${name} is not an address with a valid checksum: ${value}`);
  return getAddress(value);
}

function wei(values: Values): bigint {
  const value = option(values, 'value') ?? '0';
  if (WEI_RE.test(value) && BigInt(value) <= maxUint256) return BigInt(value);
  throw usage('--value must be a whole number of wei, from 0 to 2^256 - 1');
}

function calldata(values: Values): Hex {
  const data = option(values, 'data') ?? '0x';
  if (!isHex(data)) throw usage('--data must be 0x and an even number of hex digits');
  return data;
}

export function rpcOption(values: Values): RpcEndpoint | null {
  const value = option(values, 'rpc-url');
  const ep = value === undefined ? null : endpoint(value);
  if (ep !== null || value === undefined) return ep;
  throw usage('--rpc-url must be an http(s):// URL with a host and no user name or password');
}

function readInput(values: Values): Input {
  const chain = option(values, 'chain') ?? '';
  return { chain, chainId: chainIdOf(chain), safe: address(values, 'safe'),
    to: address(values, 'to'), value: wei(values), data: calldata(values),
    operation: values.delegatecall === true ? 1 : 0, ep: rpcOption(values) };
}

export function resultOf(ep: RpcEndpoint, method: string, answer: RpcAnswer, re = HEX_RE): Hex {
  const result = 'result' in answer ? answer.result : undefined;
  if (!isHex(result, re)) throw new CliError('server_error', `${ep.host} ${method}: not hex`);
  return result;
}

export async function codeAt(ep: RpcEndpoint, address: Address,
  deadline?: AbortSignal): Promise<Hex> {
  return resultOf(ep, 'eth_getCode', await rpc(ep, 'eth_getCode', [address, 'latest'], deadline));
}

/** The endpoint, or the public RPC of the chain, after a check of its chain ID. */
export async function connect(input: Pick<Input, 'chain' | 'chainId' | 'ep'>,
  configUrl: string, signal?: AbortSignal): Promise<RpcEndpoint> {
  const ep = input.ep ?? await publicRpc(input.chainId, configUrl);
  const id = BigInt(resultOf(ep, 'eth_chainId', await rpc(ep, 'eth_chainId', [], signal),
    QUANTITY_RE));
  if (id !== BigInt(input.chainId)) {
    throw refused(`the RPC ${ep.host} serves chain ${id}, not ${input.chain} (${input.chainId}). ` +
      'Nothing was simulated.');
  }
  return ep;
}

/** VERSION() of the contract, or null when it has none or it is not an ABI string. */
export function versionOf(answer: RpcAnswer): string | null {
  if (!('result' in answer) || !isHex(answer.result) || answer.result === '0x') return null;
  try {
    return decodeFunctionResult({ abi: ABI, functionName: 'VERSION', data: answer.result });
  } catch {
    return null; // Not an ABI string: the caller refuses an unreadable version.
  }
}

async function safeVersion(ep: RpcEndpoint, input: Call, signal?: AbortSignal): Promise<string> {
  const code = await codeAt(ep, input.safe, signal);
  if (code === '0x') throw refused(`no contract at ${input.safe} on ${input.chain}`);
  const version = versionOf(await rpc(ep, 'eth_call',
    [{ to: input.safe, data: VERSION_CALL }, 'latest'], signal));
  if (version === null) {
    throw refused(`${input.safe} on ${input.chain} has no readable VERSION(): ${FROM_1_3_0}`);
  }
  const match = VERSION_RE.exec(version);
  if (match === null) throw refused(`Safe version ${quote(version)}: ${FROM_1_3_0}`);
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major < 1 || (major === 1 && minor < 3)) {
    throw refused(`Safe version ${version} is below 1.3.0: ${FROM_1_3_0}`);
  }
  return version;
}

/** The first SimulateTxAccessor officially deployed on the chain for the singleton flavour. */
async function findAccessor(ep: RpcEndpoint, input: Call,
  signal?: AbortSignal): Promise<Address> {
  const flavour = isZksyncSingleton(await readSingleton(ep, input.safe, { signal })) ?
    'zksync' : 'evm';
  const chainId = chainIdOf(input.chain);
  const candidates = accessorsFor(flavour, chainId);
  for (const accessor of candidates) {
    if (await codeAt(ep, accessor, signal) !== '0x') return accessor;
  }
  const why = candidates.length === 0
    ? `none deployed on chain ${chainId}` : `no code at ${candidates.join(', ')}`;
  throw refused(`no SimulateTxAccessor for a Safe of the ${flavour} flavour on ${input.chain}: ` +
    why);
}

/** [success word][length word][abi.encode(estimate, success, returnData)], all checked. */
function decodeSimulation(raw: Hex): Simulated {
  const hex = raw.slice(2);
  if (hex.length < HEAD_HEX_CHARS) throw unexpected('the revert data is shorter than 64 bytes');
  if (BigInt(`0x${hex.slice(0, 64)}`) !== 1n) {
    throw unexpected('the delegatecall to the accessor failed');
  }
  const length = BigInt(`0x${hex.slice(64, HEAD_HEX_CHARS)}`);
  const rest = (hex.length - HEAD_HEX_CHARS) / 2;
  if (length < MIN_PAYLOAD_BYTES || length !== BigInt(rest)) {
    throw unexpected(`the length word ${length} is below 128 or does not match the ${rest} ` +
      'bytes after it');
  }
  try {
    const [estimate, success, returnData] = decodeFunctionResult({ abi: ABI,
      functionName: 'simulate', data: `0x${hex.slice(HEAD_HEX_CHARS)}` });
    return { estimate, success, returnData };
  } catch {
    throw unexpected('the payload is not (uint256, bool, bytes)');
  }
}

async function run(ep: RpcEndpoint, input: Call, accessor: Address,
  signal?: AbortSignal): Promise<Simulated> {
  const payload = encodeFunctionData({ abi: ABI, functionName: 'simulate',
    args: [input.to, input.value, input.data, input.operation] });
  const data = encodeFunctionData({ abi: ABI, functionName: 'simulateAndRevert',
    args: [accessor, payload] });
  const answer = await rpc(ep, 'eth_call', [{ to: input.safe, data }, 'latest'], signal);
  if (!('error' in answer)) throw unexpected('the call did not revert');
  if (!isHex(answer.error.data)) throw unexpected('no hex revert data in error.data');
  return decodeSimulation(answer.error.data);
}

function revertOf(data: Hex): Revert {
  if (data === '0x') return { raw: data };
  try {
    const { errorName, args } = decodeErrorResult({ abi: [], data });
    const [arg] = args;
    if (errorName === 'Error' && typeof arg === 'string') return { reason: arg };
    if (errorName === 'Panic' && typeof arg === 'bigint') return { panic: `0x${arg.toString(16)}` };
  } catch {
    // Neither Error(string) nor Panic(uint256): the raw bytes are the answer.
  }
  return { raw: data };
}

function revertText(revert: Revert, input: Call): string {
  if ('reason' in revert) return quote(revert.reason);
  if ('panic' in revert) return `panic ${revert.panic}`;
  if (revert.raw !== '0x') return `revert data ${cut(revert.raw)}`;
  const batch = input.operation === 1 && NO_REVERT_DATA.has(input.to.toLowerCase());
  return `the call reverted without a reason${batch ? `; ${BATCH_NOTE}` : ''}`;
}

export type SafeSimContext = { safe: Address; chain: string; version: string; accessor: Address };

/** Resolves a Safe's version and SimulateTxAccessor once for reuse across multiple simulations. */
export async function resolveSafeSimContext(
  ep: RpcEndpoint, safe: Address, chain: string, signal?: AbortSignal,
): Promise<SafeSimContext> {
  const stub: Call = { to: safe, value: 0n, data: '0x', operation: 0, chain, safe };
  const version = await safeVersion(ep, stub, signal);
  const accessor = await findAccessor(ep, stub, signal);
  return { safe, chain, version, accessor };
}

/** Simulates tx using a pre-resolved SafeSimContext (avoids repeated VERSION/accessor RPCs). */
export async function simulateWithContext(
  ep: RpcEndpoint, tx: Tx, simCtx: SafeSimContext, signal?: AbortSignal,
): Promise<Simulation> {
  const call: Call = { ...tx, chain: simCtx.chain, safe: simCtx.safe };
  const targetHasCode = await codeAt(ep, tx.to, signal) !== '0x';
  const sim = await run(ep, call, simCtx.accessor, signal);
  const revert = sim.success ? null : revertOf(sim.returnData);
  return {
    version: simCtx.version, accessor: simCtx.accessor, targetHasCode,
    success: sim.success, estimate: sim.estimate, revert,
    revertText: revert === null ? null : revertText(revert, call),
  };
}

/** Simulates tx from the Safe on the chain of ep, which the caller checked. */
export async function simulateTx(ep: RpcEndpoint, safe: Address, tx: Tx,
  chain: string, signal?: AbortSignal): Promise<Simulation> {
  const simCtx = await resolveSafeSimContext(ep, safe, chain, signal);
  return simulateWithContext(ep, tx, simCtx, signal);
}

export type GuardCheck = { guard: Address | null; allowed: boolean; revertText: string | null };
export type BatchPinpoint = { index: number; to: Address; success: boolean;
  estimate: bigint; revertText: string | null };

const PINPOINT_MAX = 25;
const GUARD_CHECK_ABI = [{
  type: 'function', name: 'checkTransaction', stateMutability: 'nonpayable', outputs: [],
  inputs: [
    { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' }, { name: 'baseGas', type: 'uint256' },
    { name: 'gasPrice', type: 'uint256' }, { name: 'gasToken', type: 'address' },
    { name: 'refundReceiver', type: 'address' }, { name: 'signatures', type: 'bytes' },
    { name: 'msgSender', type: 'address' },
  ],
}] as const;

/** Checks whether an installed Safe transaction guard allows tx via guard.checkTransaction(...). */
export async function checkGuard(ep: RpcEndpoint, safe: Address, tx: Tx,
  signal?: AbortSignal): Promise<GuardCheck> {
  const guard = await slotAddress(ep, safe, GUARD_SLOT, { signal });
  if (guard === zeroAddress) return { guard: null, allowed: true, revertText: null };
  if (await codeAt(ep, guard, signal) === '0x') {
    return { guard, allowed: false, revertText: `guard ${guard} has no contract code` };
  }
  const data = encodeFunctionData({
    abi: GUARD_CHECK_ABI, functionName: 'checkTransaction',
    args: [tx.to, tx.value, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress,
      zeroAddress, '0x', safe],
  });
  const answer = await rpc(ep, 'eth_call', [{ from: safe, to: guard, data }, 'latest'], signal);
  if (!('error' in answer)) return { guard, allowed: true, revertText: null };
  const raw = isHex(answer.error.data) ? answer.error.data : '0x';
  const rev = revertOf(raw);
  const text = 'reason' in rev ? quote(rev.reason) : 'panic' in rev ? `panic ${rev.panic}`
    : rev.raw !== '0x' ? `revert data ${cut(rev.raw)}` : quote(answer.error.message);
  return { guard, allowed: false, revertText: text };
}

const innerTarget = (to: Address, safe: Address, replaceZero: boolean): Address =>
  (replaceZero && to === zeroAddress ? safe : to);

type BatchInner = { to: Address; value: bigint; data: Hex; operation: number };

async function pinpointCall(
  ep: RpcEndpoint, index: number, inner: BatchInner,
  meta: { simCtx: SafeSimContext; callOnly: boolean; replaceZero: boolean },
  signal?: AbortSignal,
): Promise<BatchPinpoint> {
  const to = innerTarget(inner.to, meta.simCtx.safe, meta.replaceZero);
  if (meta.callOnly && inner.operation === 1) {
    return { index, to, success: false, estimate: 0n,
      revertText: 'MultiSendCallOnly rejects inner delegatecall (operation 1)' };
  }
  const innerTx: Tx = { to, value: inner.value, data: inner.data,
    operation: inner.operation === 1 ? 1 : 0 };
  const sim = await simulateWithContext(ep, innerTx, meta.simCtx, signal);
  return { index, to, success: sim.success, estimate: sim.estimate, revertText: sim.revertText };
}

/** Simulates each decoded inner call of a MultiSend batch to pinpoint which call reverts. */
export async function pinpointBatch(ep: RpcEndpoint, safe: Address, tx: Tx, chain: string,
  options: { signal?: AbortSignal; simCtx?: SafeSimContext } = {}): Promise<BatchPinpoint[]> {
  const contract = batchContractAt(tx.to, chainIdOf(chain));
  if (tx.operation !== 1 || contract === undefined) return [];
  const decoded = decodeBatch(tx.data);
  if ('error' in decoded) return [];
  const simCtx = options.simCtx ?? await resolveSafeSimContext(ep, safe, chain, options.signal);
  const meta = { simCtx, callOnly: contract.name === 'MultiSendCallOnly',
    replaceZero: contract.version === '1.5.0' };
  const steps: BatchPinpoint[] = [];
  for (const [i, inner] of decoded.calls.slice(0, PINPOINT_MAX).entries()) {
    steps.push(await pinpointCall(ep, i + 1, inner, meta, options.signal));
  }
  return steps;
}

function guardLine(g: GuardCheck | undefined): string[] {
  if (g === undefined) return ['Guards do not run in a simulation.'];
  if (g.guard === null) return ['Guard: none installed.'];
  return [g.allowed ? `Guard ${g.guard}: allowed.`
    : `Guard ${g.guard}: REVERTED (${g.revertText ?? 'no reason'}).`];
}

function pinpointLines(pinpoint: BatchPinpoint[] | undefined): string[] {
  if (pinpoint === undefined || pinpoint.length === 0) return [];
  return ['Batch call breakdown:', ...pinpoint.map((s) => {
    const res = s.success ? `ok (${s.estimate} gas)` : `REVERT: ${s.revertText ?? 'no reason'}`;
    return `  call ${s.index} (${s.to}): ${res}`;
  })];
}

function noCodeWarning(input: Input, targetHasCode: boolean): string[] {
  const warns = !targetHasCode && (input.data !== '0x' || input.operation === 1);
  return warns
    ? [`WARNING the target ${input.to} has no code on ${input.chain}: the call does nothing.`] : [];
}

type SimulateExtras = {
  guardCheck?: GuardCheck;
  batchPinpoint?: BatchPinpoint[];
  diff?: SimulationDiff;
};

function formatSimulateResult(
  input: Input, ep: RpcEndpoint, sim: Simulation, extras: SimulateExtras,
): Result {
  const outcome = sim.revertText === null ? 'would succeed' : `would revert: ${sim.revertText}`;
  const { guardCheck, batchPinpoint, diff } = extras;
  return {
    data: { chain: input.chain, chainId: input.chainId, safe: input.safe, version: sim.version,
      rpcHost: ep.host, accessor: sim.accessor, targetHasCode: sim.targetHasCode,
      success: sim.success, estimate: sim.estimate, revert: sim.revert,
      ...(guardCheck === undefined ? {} : { guardCheck }),
      ...(batchPinpoint === undefined ? {} : { batchPinpoint }),
      ...(diff === undefined ? {} : { diff }) },
    text: [`Safe ${input.safe} ${sim.version} on ${input.chain} (${input.chainId}), RPC ${ep.host}`,
      `Result: ${outcome}`, ...noCodeWarning(input, sim.targetHasCode),
      `Estimate: ${sim.estimate} gas for the inner call only, ` +
      'without the signature checks and the execTransaction overhead.',
      ...pinpointLines(batchPinpoint), ...guardLine(guardCheck),
      ...(diff === undefined ? [] : formatSimulationDiff(diff))],
  };
}

/** Runs the command; configUrl is a parameter for tests only. */
export async function simulate(values: Values, configUrl = CONFIG_URL): Promise<Result> {
  const input = readInput(values);
  const ep = await connect(input, configUrl);
  const simCtx = await resolveSafeSimContext(ep, input.safe, input.chain);
  const sim = await simulateWithContext(ep, input, simCtx);
  const guardCheck = values['check-guard'] === true
    ? await checkGuard(ep, input.safe, input) : undefined;
  const batchPinpoint = !sim.success && values['pinpoint-batch'] === true
    ? await pinpointBatch(ep, input.safe, input, input.chain, { simCtx }) : undefined;
  const diff = sim.success && values.diff === true
    ? await simulateDiff(ep, input.safe, input) : undefined;
  return formatSimulateResult(input, ep, sim, { guardCheck, batchPinpoint, diff });
}

export const SIMULATE: Command = {
  name: 'tx simulate', writes: false,
  summary: 'Simulate a Safe transaction on the current chain state; no signature needed.',
  options: {
    chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
    safe: { type: 'string', required: true, description: 'The Safe address (1.3.0 or later).' },
    to: { type: 'string', required: true, description: 'The target of the transaction.' },
    value: { type: 'string', description: 'The value in wei, a whole number (default 0).' },
    data: { type: 'string', description: 'The calldata as hex (default 0x).' },
    delegatecall: { type: 'boolean', description: 'Run the transaction as a delegatecall.' },
    'check-guard': { type: 'boolean',
      description: 'Also call guard.checkTransaction(...) if a transaction guard is installed.' },
    'pinpoint-batch': { type: 'boolean',
      description: 'When a MultiSend batch reverts, simulate each inner call to locate it.' },
    diff: { type: 'boolean',
      description: 'Also run eth_simulateV1 to decode asset deltas, approvals, and Safe ' +
        'governance events (falls back gracefully when unsupported).' },
    'rpc-url': { type: 'string', description: 'The JSON-RPC URL (default: the public RPC ' +
      'of the chain in the Safe Config Service).' },
  },
  run: (values) => simulate(values),
};
