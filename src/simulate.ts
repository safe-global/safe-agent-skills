import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, getAddress, isAddress,
  maxUint256, parseAbi } from 'viem';
import type { Address, Hex } from 'viem';
import { chainIdOf } from './chains.ts';
import type { Command, Result, Values } from './cli.ts';
import { ACCESSORS, BATCH_CONTRACTS, isZksyncSingleton, readSingleton } from './deployments.ts';
import { CliError } from './errors.ts';
import type { Tx } from './guard.ts';
import { CONFIG_URL, cut, endpoint, publicRpc, quote, rpc } from './rpc.ts';
import type { RpcAnswer, RpcEndpoint } from './rpc.ts';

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

/** The first SimulateTxAccessor with code of the flavour of the Safe's singleton. */
async function findAccessor(ep: RpcEndpoint, input: Call,
  signal?: AbortSignal): Promise<Address> {
  const flavour = isZksyncSingleton(await readSingleton(ep, input.safe, { signal })) ?
    'zksync' : 'evm';
  for (const accessor of ACCESSORS[flavour]) {
    if (await codeAt(ep, accessor, signal) !== '0x') return accessor;
  }
  throw refused(`no SimulateTxAccessor for a Safe of the ${flavour} flavour on ${input.chain}: ` +
    `no code at ${ACCESSORS[flavour].join(', ')}`);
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
    const [arg] = args ?? [];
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

/** Simulates tx from the Safe on the chain of ep, which the caller checked. */
export async function simulateTx(ep: RpcEndpoint, safe: Address, tx: Tx,
  chain: string, signal?: AbortSignal): Promise<Simulation> {
  const call: Call = { ...tx, chain, safe };
  const version = await safeVersion(ep, call, signal);
  const accessor = await findAccessor(ep, call, signal);
  const targetHasCode = await codeAt(ep, tx.to, signal) !== '0x';
  const { estimate, success, returnData } = await run(ep, call, accessor, signal);
  const revert = success ? null : revertOf(returnData);
  return { version, accessor, targetHasCode, success, estimate, revert,
    revertText: revert === null ? null : revertText(revert, call) };
}

/** Runs the command; configUrl is a parameter for tests only. */
export async function simulate(values: Values, configUrl = CONFIG_URL): Promise<Result> {
  const input = readInput(values);
  const ep = await connect(input, configUrl);
  const { version, accessor, targetHasCode, success, estimate, revert, revertText: why } =
    await simulateTx(ep, input.safe, input, input.chain);
  const outcome = why === null ? 'would succeed' : `would revert: ${why}`;
  const warning = !targetHasCode && (input.data !== '0x' || input.operation === 1) ?
    [`WARNING the target ${input.to} has no code on ${input.chain}: the call does nothing.`] : [];
  return {
    data: { chain: input.chain, chainId: input.chainId, safe: input.safe, version,
      rpcHost: ep.host, accessor, targetHasCode, success, estimate, revert },
    text: [`Safe ${input.safe} ${version} on ${input.chain} (${input.chainId}), RPC ${ep.host}`,
      `Result: ${outcome}`, ...warning, `Estimate: ${estimate} gas for the inner call only, ` +
      'without the signature checks and the execTransaction overhead.',
      'Guards do not run in a simulation.'],
  };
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
    'rpc-url': { type: 'string', description: 'The JSON-RPC URL (default: the public RPC ' +
      'of the chain in the Safe Config Service).' },
  },
  run: (values) => simulate(values),
};
