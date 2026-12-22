import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, maxUint256, parseAbi,
  zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { chainIdOf } from './chains.ts';
import type { Command, Result, Values } from './cli.ts';
import { WEI_RE, addressOption, option, requiredOption, rpcOption } from './command-input.ts';
import { accessorsFor, batchContractAt, BATCH_CONTRACTS, FIRST_OWNER_SLOT, GUARD_SLOT,
  isZksyncSingleton, readSingleton, slotAddress } from './deployments.ts';
import type { ReadAt } from './deployments.ts';
import { CliError } from './errors.ts';
import { decodeBatch, encodeBatch } from './guard.ts';
import type { BatchCall, Tx } from './guard.ts';
import { cut, isHex, quote } from './lib.ts';
import { CONFIG_URL, rpc } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';
import { codeAt, connect, latestBlock, supportedVersion } from './safe-read.ts';
import { formatSimulationDiff, simulateDiff } from './sim-diff.ts';
import type { SimulationDiff } from './sim-diff.ts';

/** A transaction of the Safe; chain names its chain in messages. */
type Input = Tx & { chain: string; chainId: number; safe: Address; ep: RpcEndpoint | null };
type Simulated = { estimate: bigint; success: boolean; returnData: Hex };
type Revert = { reason: string } | { panic: string } | { raw: Hex };
/** success: the inner call alone, without guards and signatures; it does not say that
 * execTransaction would succeed. revertText: the revert on one line, null on success. */
type Simulation = { version: string; accessor: Address; targetHasCode: boolean;
  success: boolean; estimate: bigint; revert: Revert | null; revertText: string | null };

// MultiSend 1.1.1, 1.3.0 and 1.4.1 and MultiSendCallOnly 1.3.0 and 1.4.1 revert with no data;
// 1.5.0 returns the data.
const NO_REVERT_DATA = new Set([...BATCH_CONTRACTS]
  .filter(([, c]) => ['1.1.1', '1.3.0', '1.4.1'].includes(c.version)).map(([address]) => address));
const ABI = parseAbi([
  'function simulateAndRevert(address targetContract, bytes calldataPayload)',
  'function simulate(address, uint256, bytes, uint8) returns (uint256, bool, bytes)']);
const HEAD_HEX_CHARS = 128;
const MIN_PAYLOAD_BYTES = 128n;
const FROM_1_3_0 = 'simulateAndRevert exists from Safe 1.3.0';
const NO_REASON = 'the call reverted without a reason';
const CALL_ONLY_REVERT = 'MultiSendCallOnly rejects an inner delegatecall (operation 1)';
const BATCH_NOTE = 'a call in the batch reverted; MultiSend 1.1.1, 1.3.0 and 1.4.1 do not return ' +
  'its reason';

const usage = (message: string) => new CliError('usage', message);
const refused = (message: string) => new CliError('refused', message);
const unexpected = (why: string) =>
  new CliError('server_error', `unexpected answer from simulateAndRevert: ${why}`);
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

function readInput(values: Values): Input {
  const chain = requiredOption(values, 'chain');
  return { chain, chainId: chainIdOf(chain), safe: addressOption(values, 'safe'),
    to: addressOption(values, 'to'), value: wei(values), data: calldata(values),
    operation: values.delegatecall === true ? 1 : 0, ep: rpcOption(values) };
}

/** The first SimulateTxAccessor officially deployed on the chain for the singleton flavour. */
async function findAccessor(ep: RpcEndpoint, safe: Address, chain: string,
  signal?: AbortSignal): Promise<Address> {
  const flavour = isZksyncSingleton(await readSingleton(ep, safe, { signal })) ? 'zksync' : 'evm';
  const chainId = chainIdOf(chain);
  const candidates = accessorsFor(flavour, chainId);
  for (const accessor of candidates) {
    if (await codeAt(ep, accessor, { signal }) !== '0x') return accessor;
  }
  const why = candidates.length === 0
    ? `none deployed on chain ${chainId}` : `no code at ${candidates.join(', ')}`;
  throw refused(`no SimulateTxAccessor for a Safe of the ${flavour} flavour on ${chain}: ` +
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

async function run(ep: RpcEndpoint, tx: Tx, { safe, accessor }: SafeSimContext,
  { tag = 'latest', signal }: ReadAt = {}): Promise<Simulated> {
  const payload = encodeFunctionData({ abi: ABI, functionName: 'simulate',
    args: [tx.to, tx.value, tx.data, tx.operation] });
  const data = encodeFunctionData({ abi: ABI, functionName: 'simulateAndRevert',
    args: [accessor, payload] });
  const answer = await rpc(ep, 'eth_call', [{ to: safe, data }, tag], signal);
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

/** The revert on one line; noData is the text for a revert without data. */
function revertText(revert: Revert, noData: string): string {
  if ('reason' in revert) return quote(revert.reason);
  if ('panic' in revert) return `panic ${revert.panic}`;
  return revert.raw === '0x' ? noData : `revert data ${cut(revert.raw)}`;
}

function innerRevertText(revert: Revert, tx: Tx): string {
  const batch = tx.operation === 1 && NO_REVERT_DATA.has(tx.to.toLowerCase());
  return revertText(revert, `${NO_REASON}${batch ? `; ${BATCH_NOTE}` : ''}`);
}

const callRevertText = (returnData: Hex) => revertText(revertOf(returnData), NO_REASON);

type SafeSimContext = { safe: Address; chain: string; version: string; accessor: Address };

/** Resolves a Safe's version and SimulateTxAccessor once for reuse across multiple simulations. */
export async function resolveSafeSimContext(
  ep: RpcEndpoint, safe: Address, chain: string, signal?: AbortSignal,
): Promise<SafeSimContext> {
  const version = await supportedVersion(ep, { safe, chain }, FROM_1_3_0, { signal });
  const accessor = await findAccessor(ep, safe, chain, signal);
  return { safe, chain, version, accessor };
}

/** Simulates tx using a pre-resolved SafeSimContext (avoids repeated VERSION/accessor RPCs). */
export async function simulateWithContext(
  ep: RpcEndpoint, tx: Tx, simCtx: SafeSimContext, signal?: AbortSignal,
): Promise<Simulation> {
  const targetHasCode = await codeAt(ep, tx.to, { signal }) !== '0x';
  const sim = await run(ep, tx, simCtx, { signal });
  const revert = sim.success ? null : revertOf(sim.returnData);
  return {
    version: simCtx.version, accessor: simCtx.accessor, targetHasCode,
    success: sim.success, estimate: sim.estimate, revert,
    revertText: revert === null ? null : innerRevertText(revert, tx),
  };
}

/** The answer of checkTransaction to an owner (executor) with empty signatures. allowed is null
 * when it reverts: with real signatures or another owner it may pass. Only a guard without code
 * stops each transaction. checkAfterExecution does not run. */
type GuardCheck = { guard: null; allowed: true; executor: null; revertText: null }
  | { guard: Address; allowed: true; executor: Address; revertText: null }
  | { guard: Address; allowed: null; executor: Address; revertText: string }
  | { guard: Address; allowed: false; executor: null; revertText: string };
/** An extra that the user asked for and that did not run. */
type Skipped = { status: 'skipped'; reason: string };
/** The first call (index, from 1) that reverts after the calls before it ran, at one block.
 * revertText: null when the MultiSend does not return the reason; then alone is the result of
 * this call without the ones before it. */
type BatchPinpoint = { status: 'found'; callCount: number; block: string; index: number;
  to: Address; revertText: string | null; alone: { success: boolean; revertText: string | null } |
    null };
type PinpointResult = Skipped | BatchPinpoint;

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

/** Calls checkTransaction of the installed transaction guard, if any, as execTransaction does when
 * the first owner sends it, but with empty signatures. */
export async function checkGuard(ep: RpcEndpoint, safe: Address, tx: Tx,
  signal?: AbortSignal): Promise<GuardCheck> {
  const guard = await slotAddress(ep, safe, GUARD_SLOT, { signal });
  if (guard === zeroAddress) {
    return { guard: null, allowed: true, executor: null, revertText: null };
  }
  if (await codeAt(ep, guard, { signal }) === '0x') {
    return { guard, allowed: false, executor: null,
      revertText: `guard ${guard} has no contract code` };
  }
  const executor = await slotAddress(ep, safe, FIRST_OWNER_SLOT, { signal });
  const data = encodeFunctionData({
    abi: GUARD_CHECK_ABI, functionName: 'checkTransaction',
    args: [tx.to, tx.value, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress,
      zeroAddress, '0x', executor],
  });
  const answer = await rpc(ep, 'eth_call', [{ from: safe, to: guard, data }, 'latest'], signal);
  if (!('error' in answer)) return { guard, allowed: true, executor, revertText: null };
  const revert = revertOf(isHex(answer.error.data) ? answer.error.data : '0x');
  return { guard, allowed: null, executor,
    revertText: revertText(revert, quote(answer.error.message)) };
}

const innerTarget = (to: Address, safe: Address, replaceZero: boolean): Address =>
  (replaceZero && to === zeroAddress ? safe : to);

const skipped = (reason: string): Skipped => ({ status: 'skipped', reason });

/** The first call that fails and the result of the batch that ends with it, or null when all calls
 * succeed. A batch stops at its first failing call, so its first n calls succeed for each n below
 * that call only: that allows a binary search. */
export async function firstFailure<T extends { success: boolean }>(callCount: number,
  runFirst: (count: number) => Promise<T>): Promise<{ index: number; failed: T } | null> {
  let failed = await runFirst(callCount);
  if (failed.success) return null;
  let [passing, index] = [0, callCount];
  while (index - passing > 1) {
    const middle = Math.floor((passing + index) / 2);
    const result = await runFirst(middle);
    if (result.success) passing = middle;
    else [index, failed] = [middle, result];
  }
  return { index, failed };
}

/** The calls of a batch and its contract, or why the transaction is no official batch. */
function readBatch(tx: Tx, chain: string) {
  if (tx.operation !== 1) return skipped('the transaction is not a delegatecall to a MultiSend');
  const contract = batchContractAt(tx.to, chainIdOf(chain));
  if (contract === undefined) return skipped(`${tx.to} is not an official MultiSend on ${chain}`);
  const decoded = decodeBatch(tx.data);
  if ('error' in decoded) return skipped(`the batch does not decode: ${decoded.error}`);
  return { contract, calls: decoded.calls };
}

/** Why a call of a batch reverts: the data that the batch returned, else the call alone. */
async function reasonInBatch(contract: { name: string }, call: BatchCall, returnData: Hex,
  runAlone: () => Promise<Simulated>): Promise<Pick<BatchPinpoint, 'revertText' | 'alone'>> {
  if (returnData !== '0x') return { revertText: callRevertText(returnData), alone: null };
  if (contract.name === 'MultiSendCallOnly' && call.operation === 1) {
    return { revertText: CALL_ONLY_REVERT, alone: null };
  }
  const { success, returnData: aloneData } = await runAlone();
  return { revertText: null,
    alone: { success, revertText: success ? null : callRevertText(aloneData) } };
}

/** Finds the call of an official MultiSend batch that makes it revert. All simulations read the
 * same block, so a state that changes meanwhile cannot give a wrong call. */
export async function pinpointBatch(ep: RpcEndpoint, tx: Tx, simCtx: SafeSimContext,
  signal?: AbortSignal): Promise<PinpointResult> {
  const batch = readBatch(tx, simCtx.chain);
  if ('status' in batch) return batch;
  const { contract, calls } = batch;
  const { block, tag } = await latestBlock(ep, signal);
  const at = { tag, signal };
  const found = await firstFailure(calls.length, (count) =>
    run(ep, { ...tx, data: encodeBatch(calls.slice(0, count)) }, simCtx, at));
  if (found === null) return skipped(`the batch succeeds at block ${block}`);
  const call = calls[found.index - 1];
  if (call === undefined) return skipped('the batch has no calls');
  const to = innerTarget(call.to, simCtx.safe, contract.version === '1.5.0');
  const reason = await reasonInBatch(contract, call, found.failed.returnData, () =>
    run(ep, { ...call, to, operation: call.operation === 1 ? 1 : 0 }, simCtx, at));
  return { status: 'found', callCount: calls.length, block: String(block), index: found.index,
    to, ...reason };
}

/** The Safe calls the guard before the inner call, so a denial decides the result. */
function resultLines(sim: Simulation, guardCheck: GuardCheck | undefined): string[] {
  if (guardCheck?.allowed === false) {
    return [`Result: would revert at the guard: ${guardCheck.revertText}`,
      `Inner call without the guard: ${
        sim.revertText === null ? 'succeeds' : `reverts: ${sim.revertText}`}`];
  }
  if (sim.revertText !== null) return [`Result: would revert: ${sim.revertText}`];
  return [guardCheck?.allowed === null
    ? 'Result: unknown: the inner call would succeed, but the guard reverted in this check.'
    : 'Result: would succeed'];
}

/** Whether owners can execute the transaction, or null when this simulation cannot tell. With a
 * guard it never is true, as checkAfterExecution of the guard did not run. */
function executableOf(success: boolean, guardCheck: GuardCheck | undefined): boolean | null {
  if (!success || guardCheck?.allowed === false) return false;
  return guardCheck?.guard === null ? true : null;
}

function guardLine(g: GuardCheck | undefined): string {
  if (g === undefined) return 'Guards do not run in a simulation.';
  if (g.guard === null) return 'Guard: none installed.';
  if (g.allowed === false) return `Guard ${g.guard}: each transaction reverts.`;
  const check = `Guard ${g.guard}: checkTransaction for the owner ${g.executor} with empty ` +
    'signatures';
  return g.allowed ? `${check} allows it; checkAfterExecution did not run.`
    : `${check} REVERTED (${g.revertText}); with real signatures or another owner it may pass.`;
}

function pinpointLines(pinpoint: PinpointResult | undefined): string[] {
  if (pinpoint === undefined) return [];
  if (pinpoint.status === 'skipped') return [`Batch call breakdown: skipped: ${pinpoint.reason}.`];
  const { index, alone } = pinpoint;
  const found = `Batch call breakdown: call ${index} of ${pinpoint.callCount} (${pinpoint.to}) ` +
    `is the first that reverts when the calls run in order, at block ${pinpoint.block}`;
  if (alone === null) return [`${found}: ${pinpoint.revertText}`];
  return [`${found}; the MultiSend does not return the reason.`,
    `  Alone at that block, call ${index} ${alone.success
      ? 'succeeds: the calls before it make it revert.' : `reverts: ${alone.revertText}`}`];
}

function diffLines(diff: SimulationDiff | Skipped | undefined): string[] {
  if (diff === undefined) return [];
  return 'status' in diff && diff.status === 'skipped'
    ? [`Simulated effects (eth_simulateV1): skipped: ${diff.reason}.`] : formatSimulationDiff(diff);
}

function noCodeWarning(input: Input, targetHasCode: boolean): string[] {
  if (targetHasCode || (input.data === '0x' && input.operation === 0)) return [];
  const sends = input.operation === 0 && input.value > 0n;
  return [`WARNING the target ${input.to} has no code on ${input.chain}: the call ${
    sends ? `runs no code and only sends ${input.value} wei` : 'does nothing'}.`];
}

/** An extra is undefined only when the user did not ask for it. */
type SimulateExtras = {
  guardCheck?: GuardCheck;
  batchPinpoint?: PinpointResult;
  diff?: SimulationDiff | Skipped;
};

function formatSimulateResult(
  input: Input, ep: RpcEndpoint, sim: Simulation, extras: SimulateExtras,
): Result {
  const { guardCheck, batchPinpoint, diff } = extras;
  const executable = executableOf(sim.success, guardCheck);
  return {
    data: { chain: input.chain, chainId: input.chainId, safe: input.safe, version: sim.version,
      rpcHost: ep.host, accessor: sim.accessor, targetHasCode: sim.targetHasCode,
      executable, success: sim.success, estimate: sim.estimate, revert: sim.revert,
      ...(guardCheck === undefined ? {} : { guardCheck }),
      ...(batchPinpoint === undefined ? {} : { batchPinpoint }),
      ...(diff === undefined ? {} : { diff }) },
    text: [`Safe ${input.safe} ${sim.version} on ${input.chain} (${input.chainId}), RPC ${ep.host}`,
      ...resultLines(sim, guardCheck), ...noCodeWarning(input, sim.targetHasCode),
      `Estimate: ${sim.estimate} gas for the inner call only, ` +
      'without the signature checks and the execTransaction overhead.',
      ...pinpointLines(batchPinpoint), guardLine(guardCheck), ...diffLines(diff)],
  };
}

const pinpointFailure = async (ep: RpcEndpoint, input: Input, sim: Simulation,
  simCtx: SafeSimContext): Promise<PinpointResult> => (sim.success
  ? skipped('the inner call succeeds, so there is no failing call to find')
  : pinpointBatch(ep, input, simCtx));

const diffSuccess = async (ep: RpcEndpoint, input: Input,
  sim: Simulation): Promise<SimulationDiff | Skipped> => (sim.success
  ? simulateDiff(ep, input.safe, input)
  : skipped('the inner call reverts, so it has no effects'));

/** Runs the command; configUrl is a parameter for tests only. */
export async function simulate(values: Values, configUrl = CONFIG_URL): Promise<Result> {
  const input = readInput(values);
  const ep = await connect(input.ep, input, configUrl);
  const simCtx = await resolveSafeSimContext(ep, input.safe, input.chain);
  const sim = await simulateWithContext(ep, input, simCtx);
  const guardCheck = values['check-guard'] === true
    ? await checkGuard(ep, input.safe, input) : undefined;
  const batchPinpoint = values['pinpoint-batch'] === true
    ? await pinpointFailure(ep, input, sim, simCtx) : undefined;
  const diff = values.diff === true ? await diffSuccess(ep, input, sim) : undefined;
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
      description: 'When a MultiSend batch reverts, find its first call that fails, with the ' +
        'calls before it.' },
    diff: { type: 'boolean',
      description: 'When the call succeeds, also run eth_simulateV1 to decode asset deltas, ' +
        'approvals, and Safe governance events (falls back gracefully when unsupported).' },
    'rpc-url': { type: 'string', description: 'The JSON-RPC URL (default: the public RPC ' +
      'of the chain in the Safe Config Service).' },
  },
  run: (values) => simulate(values),
};
