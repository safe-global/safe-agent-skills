import { decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { chainIdOf } from './chains.ts';
import type { Command, Result, Values } from './cli.ts';
import { SENTINEL } from './deployments.ts';
import { CliError } from './errors.ts';
import { quote } from './lib.ts';
import { CONFIG_URL, publicRpc, rpc } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';
import { address, codeAt, option, QUANTITY_RE, resultOf, rpcOption, VERSION_CALL, VERSION_RE,
  versionOf } from './simulate.ts';

/** A Safe on one chain at one block: its owners in the order of getOwners() and its threshold. */
export type OwnerState = { safe: Address; block: bigint; version: string; owners: Address[];
  threshold: number };
/** One owner change; without a threshold, add and remove keep the current one. */
export type OwnerChange = { swap: [Address, Address] } | { add: Address; threshold?: number } |
  { remove: Address; threshold?: number } | { threshold: number };
type Args = Record<string, Address | number>;
type Plan = { data: Hex; method: string; args: Args; prevOwner: Address | null;
  owners: Address[]; threshold: number; notes: string[] };
export type Built = { data: Hex; summary: string[]; prevOwner: Address | null;
  change: { method: string; args: Args; ownersAfter: Address[]; thresholdAfter: number } };
type At = { safe: Address; chain: string; tag: Hex; deadline?: AbortSignal };

const ABI = parseAbi(['function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function swapOwner(address prevOwner, address oldOwner, address newOwner)',
  'function addOwnerWithThreshold(address owner, uint256 _threshold)',
  'function removeOwner(address prevOwner, address owner, uint256 _threshold)',
  'function changeThreshold(uint256 _threshold)']);
const KINDS = ['swap', 'add', 'remove'] as const;
const THRESHOLD_RE = /^[0-9]{1,9}$/;
const FROM_1_3_0 = 'tx owner supports Safe 1.3.0 and later';
// The EIP-7702 delegation designator: the code of an account whose own key can still sign.
const DELEGATION = '0xef0100';
// rpc() throws an EVM error (an invalid opcode) of an eth_call as this JSON-RPC error.
const EVM_ERROR_RE = / -> (JSON-RPC error -32003: .+)$/;

const usage = (message: string) => new CliError('usage', message);
const refused = (message: string) => new CliError('refused', message);
const unexpected = (ep: RpcEndpoint, why: string) =>
  new CliError('server_error', `${ep.host} eth_call: unexpected answer: ${why}`);
const prevLine = (prevOwner: Address, owner: Address) => `prevOwner: ${prevOwner} (${
  prevOwner === SENTINEL ? `the sentinel: ${owner} is the first owner` : `the owner before ${owner}`
})`;

function isFrom130(version: string): boolean {
  const match = VERSION_RE.exec(version);
  if (match === null) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 1 || (major === 1 && minor >= 3);
}

function checkVersion(version: string | null, where: string): string {
  if (version !== null && isFrom130(version)) return version;
  const shown = version === null ? 'no readable VERSION()' : `Safe version ${quote(version)}`;
  throw refused(`${where} has ${shown}: ${FROM_1_3_0}`);
}

/** An eth_call to the Safe at the block of at. A revert or an EVM error means that the address
 * holds no set-up Safe: refused. Other errors keep their code. */
async function callSafe(ep: RpcEndpoint, at: At, name: string, data: Hex) {
  const notSafe = (why: string) =>
    refused(`${at.safe} on ${at.chain} is not a set-up Safe: ${name} failed (${why})`);
  const answer = await rpc(ep, 'eth_call', [{ to: at.safe, data }, at.tag], at.deadline).catch(
    (error: unknown) => {
      const evm = error instanceof CliError && error.code === 'rejected' ?
        EVM_ERROR_RE.exec(error.message)?.[1] : undefined;
      throw evm === undefined ? error : notSafe(evm);
    });
  if ('error' in answer) {
    throw notSafe(`JSON-RPC error ${answer.error.code}: ${quote(answer.error.message)}`);
  }
  return answer;
}

async function view(ep: RpcEndpoint, at: At, name: 'getOwners' | 'getThreshold') {
  const data = encodeFunctionData({ abi: ABI, functionName: name });
  return resultOf(ep, `eth_call ${name}()`, await callSafe(ep, at, `${name}()`, data));
}

function decode(ep: RpcEndpoint, owners: Hex, threshold: Hex) {
  try {
    return { owners: decodeFunctionResult({ abi: ABI, functionName: 'getOwners', data: owners }),
      threshold: decodeFunctionResult({ abi: ABI, functionName: 'getThreshold',
        data: threshold }) };
  } catch {
    throw unexpected(ep, 'getOwners() or getThreshold() is not an ABI address[] or uint256');
  }
}

/** The rule of OwnerManager that the owners and the threshold of a Safe break, or null. */
export function brokenOwnerRule(
  owners: readonly Address[], threshold: bigint, safe?: Address,
): string | null {
  const lower = owners.map((owner) => owner.toLowerCase());
  const safeLower = safe?.toLowerCase();
  const distinct = new Set(lower).size === owners.length;
  const valid = lower.every(
    (owner) => owner !== zeroAddress && owner !== SENTINEL && owner !== safeLower,
  );
  if (owners.length === 0 || !distinct || !valid) {
    return 'getOwners() is not a list of distinct owners';
  }
  if (threshold < 1n || threshold > BigInt(owners.length)) {
    return `getThreshold() ${threshold} is not from 1 to the ${owners.length} owner(s)`;
  }
  return null;
}

/** The threshold as a number, after the rules of OwnerManager are checked on the state. */
function checkState(
  ep: RpcEndpoint, owners: readonly Address[], threshold: bigint, safe: Address,
): number {
  const rule = brokenOwnerRule(owners, threshold, safe);
  if (rule !== null) throw unexpected(ep, rule);
  return Number(threshold);
}

/** The owners and the threshold of a Safe, after a check of the chain ID of the RPC, of the
 * code at the Safe and of its VERSION() (1.3.0 or later). VERSION(), getOwners() and
 * getThreshold() read the same block: the latest one when the read starts. A revert or an EVM
 * error of these calls, and an account with an EIP-7702 delegation, are refused. */
export async function readOwners(ep: RpcEndpoint, chain: string, safe: Address,
  deadline?: AbortSignal): Promise<OwnerState> {
  const chainId = chainIdOf(chain);
  const id = BigInt(resultOf(ep, 'eth_chainId', await rpc(ep, 'eth_chainId', [], deadline),
    QUANTITY_RE));
  if (id !== BigInt(chainId)) {
    throw refused(`the RPC ${ep.host} serves chain ${id}, not ${chain} (${chainId}). ` +
      'Nothing was built.');
  }
  const code = await codeAt(ep, safe, deadline);
  if (code === '0x') throw refused(`no contract at ${safe} on ${chain}`);
  if (code.toLowerCase().startsWith(DELEGATION)) {
    throw refused(`${safe} on ${chain} is an account with an EIP-7702 delegation, not a Safe ` +
      'proxy: its key can act alone');
  }
  const block = BigInt(resultOf(ep, 'eth_blockNumber',
    await rpc(ep, 'eth_blockNumber', [], deadline), QUANTITY_RE));
  const at: At = { safe, chain, tag: `0x${block.toString(16)}`, deadline };
  const version = checkVersion(versionOf(await callSafe(ep, at, 'VERSION()', VERSION_CALL)),
    `${safe} on ${chain}`);
  const owners = await view(ep, at, 'getOwners');
  const got = decode(ep, owners, await view(ep, at, 'getThreshold'));
  const threshold = checkState(ep, got.owners, got.threshold, safe);
  return { safe, block, version, owners: [...got.owners], threshold };
}

/** The index of an owner, and prevOwner: the owner before it, or SENTINEL for the first. */
function locate(state: OwnerState, owner: Address): { i: number; prevOwner: Address } {
  const i = state.owners.indexOf(owner);
  const prevOwner = i < 0 ? undefined : [SENTINEL, ...state.owners][i];
  if (prevOwner === undefined) throw refused(`${owner} is not an owner of ${state.safe}`);
  return { i, prevOwner };
}

function checkNew(state: OwnerState, owner: Address): void {
  const reasons: [boolean, string][] = [[state.owners.includes(owner), 'is already an owner'],
    [owner === zeroAddress, 'is the zero address'],
    [owner === SENTINEL, 'is the sentinel of the owner list'],
    [owner === state.safe, 'is the Safe itself']];
  const reason = reasons.find(([hit]) => hit)?.[1];
  if (reason !== undefined) throw refused(`the new owner ${owner} ${reason}`);
}

function checkThreshold(threshold: number, count: number): void {
  if (threshold < 1) throw refused('a threshold of 0: a Safe needs a threshold of at least 1');
  if (threshold > count) {
    throw refused(`a threshold of ${threshold} is above the ${count} owner(s) after the change`);
  }
}

function swapPlan(state: OwnerState, [oldOwner, newOwner]: [Address, Address]): Plan {
  const { i, prevOwner } = locate(state, oldOwner);
  checkNew(state, newOwner);
  const data = encodeFunctionData({ abi: ABI, functionName: 'swapOwner',
    args: [prevOwner, oldOwner, newOwner] });
  return { data, method: 'swapOwner', args: { prevOwner, oldOwner, newOwner }, prevOwner,
    owners: state.owners.with(i, newOwner), threshold: state.threshold,
    notes: [prevLine(prevOwner, oldOwner)] };
}

function addPlan(state: OwnerState, owner: Address, threshold = state.threshold): Plan {
  checkNew(state, owner);
  const owners = [owner, ...state.owners];
  checkThreshold(threshold, owners.length);
  const data = encodeFunctionData({ abi: ABI, functionName: 'addOwnerWithThreshold',
    args: [owner, BigInt(threshold)] });
  return { data, method: 'addOwnerWithThreshold', args: { owner, _threshold: threshold },
    prevOwner: null, owners, threshold, notes: [] };
}

function removePlan(state: OwnerState, owner: Address, wanted?: number): Plan {
  const { i, prevOwner } = locate(state, owner);
  if (state.owners.length === 1) {
    throw refused(`${owner} is the last owner: a Safe needs at least one owner`);
  }
  const owners = state.owners.toSpliced(i, 1);
  const threshold = wanted ?? Math.min(state.threshold, owners.length);
  checkThreshold(threshold, owners.length);
  const lowered = threshold < state.threshold && wanted === undefined ?
    [`The threshold goes down from ${state.threshold} to ${threshold}: it cannot be above the ` +
      `${owners.length} owner(s) left.`] : [];
  const data = encodeFunctionData({ abi: ABI, functionName: 'removeOwner',
    args: [prevOwner, owner, BigInt(threshold)] });
  return { data, method: 'removeOwner', args: { prevOwner, owner, _threshold: threshold },
    prevOwner, owners, threshold, notes: [prevLine(prevOwner, owner), ...lowered] };
}

function thresholdPlan(state: OwnerState, threshold: number): Plan {
  checkThreshold(threshold, state.owners.length);
  if (threshold === state.threshold) {
    throw refused(`the threshold is already ${threshold}: nothing to change`);
  }
  const data = encodeFunctionData({ abi: ABI, functionName: 'changeThreshold',
    args: [BigInt(threshold)] });
  return { data, method: 'changeThreshold', args: { _threshold: threshold }, prevOwner: null,
    owners: state.owners, threshold, notes: [] };
}

function planOf(state: OwnerState, change: OwnerChange): Plan {
  if ('swap' in change) {
    return swapPlan(state, [getAddress(change.swap[0]), getAddress(change.swap[1])]);
  }
  if ('add' in change) return addPlan(state, getAddress(change.add), change.threshold);
  if ('remove' in change) return removePlan(state, getAddress(change.remove), change.threshold);
  return thresholdPlan(state, change.threshold);
}

/** The calldata of one owner change of a Safe in the given state, with a summary. Refuses a
 * change that the Safe would revert. Compares the addresses checksummed, so their case does
 * not matter. Pure: it reads no chain and changes no input. */
export function ownerChange(state: OwnerState, change: OwnerChange): Built {
  const current = { ...state, safe: getAddress(state.safe),
    owners: state.owners.map((owner) => getAddress(owner)) };
  const plan = planOf(current, change);
  const args = Object.entries(plan.args).map(([name, value]) => `${name} ${value}`).join(', ');
  return {
    data: plan.data, prevOwner: plan.prevOwner,
    change: { method: plan.method, args: plan.args, ownersAfter: plan.owners,
      thresholdAfter: plan.threshold },
    summary: [`Change: ${plan.method}(${args})`,
      `Owners before (${current.owners.length}): ${current.owners.join(', ')}`,
      `Owners after (${plan.owners.length}): ${plan.owners.join(', ')}`,
      `Threshold: ${current.threshold} -> ${plan.threshold}`, ...plan.notes],
  };
}

function thresholdOption(values: Values): number | undefined {
  const value = option(values, 'threshold');
  if (value === undefined) return undefined;
  if (!THRESHOLD_RE.test(value)) throw usage('--threshold must be a whole number of 1 to 9 digits');
  return Number(value);
}

function swapPair(values: Values): [Address, Address] {
  const parts = (option(values, 'swap') ?? '').split(':');
  if (parts.length !== 2) throw usage('--swap must be <old owner>:<new owner>');
  return [address({ swap: parts[0] }, 'swap'), address({ swap: parts[1] }, 'swap')];
}

export function readChange(values: Values): OwnerChange {
  const threshold = thresholdOption(values);
  const kinds = KINDS.filter((kind) => values[kind] !== undefined);
  if (kinds.length > 1) throw usage('give only one of --swap, --add and --remove');
  if (kinds[0] === 'swap' && threshold !== undefined) {
    throw usage('--threshold combines with --add or --remove, not with --swap');
  }
  if (kinds[0] === 'swap') return { swap: swapPair(values) };
  if (kinds[0] === 'add') return { add: address(values, 'add'), threshold };
  if (kinds[0] === 'remove') return { remove: address(values, 'remove'), threshold };
  if (threshold === undefined) throw usage('give one of --swap, --add, --remove or --threshold');
  return { threshold };
}

/** Runs the command; configUrl is a parameter for tests only. */
export async function ownerTx(values: Values, configUrl = CONFIG_URL): Promise<Result> {
  const chain = option(values, 'chain') ?? '';
  const chainId = chainIdOf(chain);
  const safe = address(values, 'safe');
  const change = readChange(values);
  const ep = rpcOption(values) ?? await publicRpc(chainId, configUrl);
  const state = await readOwners(ep, chain, safe);
  const built = ownerChange(state, change);
  const safeTx = { to: safe, value: '0', data: built.data, operation: 0 };
  return {
    data: { chain, chainId, safe, block: String(state.block), version: state.version,
      owners: state.owners, threshold: state.threshold, change: built.change,
      prevOwner: built.prevOwner, safeTx },
    text: [`Safe ${safe} ${state.version} on ${chain} (${chainId}) at block ${state.block}, ` +
      `RPC ${ep.host}`,
    ...built.summary, `Safe transaction: to ${safe}, value 0 wei, operation 0 (call)`,
    `Data: ${built.data}`],
  };
}

export const OWNER: Command = {
  name: 'tx owner', writes: false,
  summary: 'Build a Safe transaction that changes the owners or the threshold, from the state ' +
    'of the Safe on the chain.',
  options: {
    chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
    safe: { type: 'string', required: true, description: 'The Safe address (1.3.0 or later).' },
    swap: { type: 'string', description: 'Replace an owner: <old owner>:<new owner>.' },
    add: { type: 'string', description: 'Add an owner; it becomes the first in the list.' },
    remove: { type: 'string', description: 'Remove an owner.' },
    threshold: { type: 'string', description: 'The new threshold, alone or with --add or ' +
      '--remove (default: keep it, lowered to the owner count after a removal).' },
    'rpc-url': { type: 'string', description: 'The JSON-RPC URL (default: the public RPC ' +
      'of the chain in the Safe Config Service).' },
  },
  run: (values) => ownerTx(values),
};
