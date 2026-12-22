import {
  getMultiSendCallOnlyDeployments, getMultiSendDeployments, getSafeL2SingletonDeployments,
  getSafeSingletonDeployments, getSimulateTxAccessorDeployments,
} from '@safe-global/safe-deployments';
import type { SingletonDeploymentV2 } from '@safe-global/safe-deployments';
import { getAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { CliError } from './errors.ts';
import { rpc } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';

/** zksync: an EraVM build of safe-deployments; evm: any other. */
export type Flavour = 'evm' | 'zksync';
export type BatchContract = { name: 'MultiSend' | 'MultiSendCallOnly'; version: string };

/** Linked-list sentinel address used by Safe owners and modules storage. */
export const SENTINEL: Address = '0x0000000000000000000000000000000000000001';
// GUARD_STORAGE_SLOT of safe-smart-account: keccak256("guard_manager.guard.address").
export const GUARD_SLOT: Hex =
  '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8';

/** owners[SENTINEL] of OwnerManager, whose owners mapping is at slot 2: the first owner. */
export const FIRST_OWNER_SLOT: Hex =
  '0xe90b7bceb6e7df5418fb78d8ee546e97c83a08bbccc01a0644d599ccd2a7c2e0';

const SLOT_ADDRESS_RE = /^0x0{24}[0-9a-fA-F]{40}$/;
const SINGLETON_VERSIONS = ['1.3.0', '1.4.1', '1.5.0'] as const;
const ACCESSOR_VERSIONS = ['1.4.1', '1.3.0', '1.5.0'] as const;
const MULTISEND_VERSIONS = ['1.1.1', '1.3.0', '1.4.1', '1.5.0'] as const;
const MSCO_VERSIONS = ['1.3.0', '1.4.1', '1.5.0'] as const;

type DeploymentLoader = (filter: { version: string; network?: string }) =>
  SingletonDeploymentV2 | undefined;

function uniqueAddresses(raw: readonly (string | undefined)[]): Address[] {
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const item of raw) {
    if (item === undefined) continue;
    const addr = getAddress(item);
    const key = addr.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(addr);
    }
  }
  return out;
}

function addressesOf(d: SingletonDeploymentV2 | undefined, flavour: Flavour): Address[] {
  if (d === undefined) return [];
  if (flavour === 'zksync') return uniqueAddresses([d.deployments.zksync?.address]);
  return uniqueAddresses([d.deployments.canonical?.address, d.deployments.eip155?.address]);
}

function chainAddressesOf(
  d: SingletonDeploymentV2 | undefined, flavour: Flavour, chainId: number,
): Address[] {
  if (d === undefined) return [];
  const raw = d.networkAddresses[String(chainId)];
  if (raw === undefined) return [];
  const onChain = new Set((Array.isArray(raw) ? raw : [raw]).map((a) => a.toLowerCase()));
  return addressesOf(d, flavour).filter((addr) => onChain.has(addr.toLowerCase()));
}

function versionMap(
  versions: readonly string[], load: DeploymentLoader, flavour: Flavour,
): ReadonlyMap<string, readonly Address[]> {
  const entries: [string, readonly Address[]][] = [];
  for (const version of versions) {
    const addrs = addressesOf(load({ version }), flavour);
    if (addrs.length > 0) entries.push([version, addrs]);
  }
  return new Map(entries);
}

const singletonsOf = (flavour: Flavour): ReadonlySet<string> => new Set(
  SINGLETON_VERSIONS.flatMap((version) => [
    ...addressesOf(getSafeSingletonDeployments({ version }), flavour),
    ...addressesOf(getSafeL2SingletonDeployments({ version }), flavour),
  ]).map((a) => a.toLowerCase()),
);
const EVM_SINGLETONS = singletonsOf('evm');
const ZKSYNC_SINGLETONS = singletonsOf('zksync');

/** The SimulateTxAccessor deployments of each flavour, in the order of preference. */
export const ACCESSORS: Record<Flavour, readonly Address[]> = {
  evm: uniqueAddresses(ACCESSOR_VERSIONS.flatMap((version) =>
    addressesOf(getSimulateTxAccessorDeployments({ version }), 'evm'))),
  zksync: uniqueAddresses(ACCESSOR_VERSIONS.flatMap((version) =>
    addressesOf(getSimulateTxAccessorDeployments({ version }), 'zksync'))),
};

const MULTISEND: Record<Flavour, ReadonlyMap<string, readonly Address[]>> = {
  evm: versionMap(MULTISEND_VERSIONS, getMultiSendDeployments, 'evm'),
  zksync: versionMap(MULTISEND_VERSIONS, getMultiSendDeployments, 'zksync'),
};

export const MULTISEND_CALL_ONLY: Record<Flavour, ReadonlyMap<string, readonly Address[]>> = {
  evm: versionMap(MSCO_VERSIONS, getMultiSendCallOnlyDeployments, 'evm'),
  zksync: versionMap(MSCO_VERSIONS, getMultiSendCallOnlyDeployments, 'zksync'),
};

/** Each official MultiSend and MultiSendCallOnly of both flavours, by its lower-case address. */
export const BATCH_CONTRACTS: ReadonlyMap<string, BatchContract> = new Map(
  ([['MultiSend', MULTISEND], ['MultiSendCallOnly', MULTISEND_CALL_ONLY]] as const).flatMap(
    ([name, table]) => Object.values(table).flatMap((byVersion) => [...byVersion].flatMap(
      ([version, addresses]) =>
        addresses.map((a) => [a.toLowerCase(), { name, version }] as const)))));

/** Official SimulateTxAccessor addresses deployed on chainId for flavour, in preference order. */
export function accessorsFor(flavour: Flavour, chainId: number): readonly Address[] {
  return uniqueAddresses(ACCESSOR_VERSIONS.flatMap((version) =>
    chainAddressesOf(getSimulateTxAccessorDeployments({ version }), flavour, chainId)));
}

/** Official MultiSendCallOnly addresses deployed on chainId for flavour and Safe version. */
export function multiSendCallOnlyFor(
  flavour: Flavour, version: string, chainId: number,
): readonly Address[] {
  if (!(MSCO_VERSIONS as readonly string[]).includes(version)) return [];
  return chainAddressesOf(getMultiSendCallOnlyDeployments({ version }), flavour, chainId);
}

/** Returns the official MultiSend / MultiSendCallOnly metadata if deployed at address on chainId. */
export function batchContractAt(address: string, chainId: number): BatchContract | undefined {
  const lower = address.toLowerCase();
  const hit = BATCH_CONTRACTS.get(lower);
  if (hit === undefined) return undefined;
  const load = hit.name === 'MultiSend' ? getMultiSendDeployments : getMultiSendCallOnlyDeployments;
  const d = load({ version: hit.version });
  const raw = d?.networkAddresses[String(chainId)];
  if (raw === undefined) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  return list.some((a) => a.toLowerCase() === lower) ? hit : undefined;
}

/** An EraVM singleton: its Safe cannot delegatecall a contract of the evm flavour. */
export const isZksyncSingleton = (address: string) =>
  ZKSYNC_SINGLETONS.has(address.toLowerCase());

/** An official Safe or SafeL2, 1.3.0 or later. The address comes from the code (CREATE2), so it
 * names the same code on every chain. */
export const isOfficialSingleton = (address: string) =>
  EVM_SINGLETONS.has(address.toLowerCase()) || isZksyncSingleton(address);

/** Where a storage read runs: tag is a block tag (default latest); signal: as for rpc(). */
export type ReadAt = { signal?: AbortSignal; tag?: string };

/** The address in a storage slot of a contract. */
export async function slotAddress(ep: RpcEndpoint, at: Address, slot: Hex,
  read: ReadAt = {}): Promise<Address> {
  const answer = await rpc(ep, 'eth_getStorageAt', [at, slot, read.tag ?? 'latest'], read.signal);
  const value = 'result' in answer ? answer.result : undefined;
  if (typeof value !== 'string' || !SLOT_ADDRESS_RE.test(value)) {
    throw new CliError('server_error',
      `${ep.host} eth_getStorageAt: slot ${slot} is not an address`);
  }
  return getAddress(`0x${value.slice(-40)}`);
}

/** The singleton of a Safe proxy: the address in its storage slot 0. */
export const readSingleton = (ep: RpcEndpoint, safe: Address, read?: ReadAt) =>
  slotAddress(ep, safe, '0x0', read);
