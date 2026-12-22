import { decodeFunctionResult, encodeFunctionData, parseAbi } from 'viem';
import type { Address, Hex } from 'viem';
import { isZksyncSingleton, readSingleton } from './deployments.ts';
import type { Flavour, ReadAt } from './deployments.ts';
import { chainIdOf } from './chains.ts';
import { CliError } from './errors.ts';
import { QUANTITY_RE, isHex, quote } from './lib.ts';
import { JsonRpcError, publicRpc, rpc } from './rpc.ts';
import type { RpcAnswer, RpcEndpoint } from './rpc.ts';

/** A chain by its slug, which messages show, and its ID. */
type Chain = { chain: string; chainId: number };
/** A Safe on the chain of an endpoint; chain names the chain in messages. */
type SafeRef = { safe: Address; chain: string };

const ABI = parseAbi(['function VERSION() view returns (string)']);
export const VERSION_CALL = encodeFunctionData({ abi: ABI, functionName: 'VERSION' });
const VERSION_RE = /^(\d{1,6})\.(\d{1,6})\.\d{1,6}$/;
// The EIP-7702 delegation designator: the code of an account whose own key can still sign.
const DELEGATION = '0xef0100';
// A node answers an EVM error, such as an invalid opcode, with this code instead of a revert.
const EVM_ERROR_CODE = -32003;

const refused = (message: string) => new CliError('refused', message);

/** An account that runs the code of a contract by EIP-7702. Its key can act alone, so it is no
 * Safe, also when that code is a Safe singleton and its storage holds owners. */
export const isDelegatedAccount = (code: Hex): boolean =>
  code.toLowerCase().startsWith(DELEGATION);

export function resultOf(ep: RpcEndpoint, method: string, answer: RpcAnswer, re?: RegExp): Hex {
  const result = 'result' in answer ? answer.result : undefined;
  if (!isHex(result, re)) throw new CliError('server_error', `${ep.host} ${method}: not hex`);
  return result;
}

export async function codeAt(ep: RpcEndpoint, address: Address, read: ReadAt = {}): Promise<Hex> {
  return resultOf(ep, 'eth_getCode',
    await rpc(ep, 'eth_getCode', [address, read.tag ?? 'latest'], read.signal));
}

/** Refuses an RPC of another chain. */
export async function checkChainId(ep: RpcEndpoint, { chain, chainId }: Chain,
  signal?: AbortSignal): Promise<void> {
  const id = BigInt(resultOf(ep, 'eth_chainId', await rpc(ep, 'eth_chainId', [], signal),
    QUANTITY_RE));
  if (id === BigInt(chainId)) return;
  throw refused(`the RPC ${ep.host} serves chain ${id}, not ${chain} (${chainId})`);
}

/** The number of the latest block, and the tag to read at that block. */
export async function latestBlock(ep: RpcEndpoint,
  signal?: AbortSignal): Promise<{ block: bigint; tag: Hex }> {
  const block = BigInt(resultOf(ep, 'eth_blockNumber',
    await rpc(ep, 'eth_blockNumber', [], signal), QUANTITY_RE));
  return { block, tag: `0x${block.toString(16)}` };
}

/** The endpoint, or the public RPC of the chain, after a check of its chain ID. */
export async function connect(ep: RpcEndpoint | null, on: Chain, configUrl: string,
  signal?: AbortSignal): Promise<RpcEndpoint> {
  const found = ep ?? await publicRpc(on.chainId, configUrl, signal);
  await checkChainId(found, on, signal);
  return found;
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

/** The major and the minor number of a version of the contract, or null for another form. */
export function versionParts(version: string): [number, number] | null {
  const match = VERSION_RE.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2])];
}

function isFrom130(version: string): boolean {
  const [major, minor] = versionParts(version) ?? [0, 0];
  return major > 1 || (major === 1 && minor >= 3);
}

/** An eth_call of a view function of the Safe. A revert or an EVM error means that the address
 * holds no set-up Safe: refused. Other errors keep their code. */
export async function callSafe(ep: RpcEndpoint, { safe, chain }: SafeRef,
  call: { name: string; data: Hex }, read: ReadAt = {}): Promise<RpcAnswer> {
  const notSafe = (code: number, message: string) => refused(`${safe} on ${chain} is not a ` +
    `set-up Safe: ${call.name} failed (JSON-RPC error ${code}: ${quote(message)})`);
  const answer = await rpc(ep, 'eth_call', [{ to: safe, data: call.data }, read.tag ?? 'latest'],
    read.signal).catch((error: unknown) => {
    const evm = error instanceof JsonRpcError && error.rpcCode === EVM_ERROR_CODE;
    throw evm ? notSafe(error.rpcCode, error.rpcMessage) : error;
  });
  if ('error' in answer) throw notSafe(answer.error.code, answer.error.message);
  return answer;
}

/** VERSION() of a Safe of 1.3.0 or later. Refuses an address with no contract, an account with
 * an EIP-7702 delegation, and an unreadable or older version; floor says why 1.3.0 is needed. */
export async function supportedVersion(ep: RpcEndpoint, at: SafeRef, floor: string,
  read: ReadAt = {}): Promise<string> {
  const code = await codeAt(ep, at.safe, read);
  if (code === '0x') throw refused(`no contract at ${at.safe} on ${at.chain}`);
  if (isDelegatedAccount(code)) {
    throw refused(`${at.safe} on ${at.chain} is an account with an EIP-7702 delegation, not a ` +
      'Safe proxy: its key can act alone');
  }
  const version = versionOf(
    await callSafe(ep, at, { name: 'VERSION()', data: VERSION_CALL }, read));
  if (version !== null && isFrom130(version)) return version;
  const shown = version === null ? 'no readable VERSION()' : `Safe version ${quote(version)}`;
  throw refused(`${at.safe} on ${at.chain} has ${shown}: ${floor}`);
}

/** The first official deployment with code on the chain, for the singleton flavour of the Safe.
 * what: the contract and the kind of Safe that needs it, for the refusal. */
export async function findDeployment(ep: RpcEndpoint, { safe, chain }: SafeRef, what: string,
  addressesFor: (flavour: Flavour, chainId: number) => readonly Address[],
  signal?: AbortSignal): Promise<{ address: Address; flavour: Flavour }> {
  const flavour = isZksyncSingleton(await readSingleton(ep, safe, { signal })) ? 'zksync' : 'evm';
  const chainId = chainIdOf(chain);
  const candidates = addressesFor(flavour, chainId);
  for (const address of candidates) {
    if (await codeAt(ep, address, { signal }) !== '0x') return { address, flavour };
  }
  const why = candidates.length === 0
    ? `none deployed on chain ${chainId}` : `no code at ${candidates.join(', ')}`;
  throw refused(`no ${what} of the ${flavour} flavour on ${chain}: ${why}`);
}
