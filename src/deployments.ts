import { getAddress } from 'viem';
import type { Address } from 'viem';
import { CliError } from './errors.ts';
import { rpc } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';

/** zksync: an EraVM build of safe-deployments; evm: any other. */
export type Flavour = 'evm' | 'zksync';

// The zksync Safe and SafeL2 singletons of safe-deployments: 1.3.0 and 1.4.1 (no other version).
const ZKSYNC_SINGLETONS = new Set(['0xB00ce5CCcdEf57e539ddcEd01DF43a13855d9910',
  '0x1727c2c531cf966f902E5927b98490fDFb3b2b70', '0xC35F063962328aC65cED5D4c3fC5dEf8dec68dFa',
  '0x610fcA2e0279Fa1F8C00c8c2F71dF522AD469380'].map((a) => a.toLowerCase()));
const SLOT_ADDRESS_RE = /^0x0{24}[0-9a-fA-F]{40}$/;

/** The SimulateTxAccessor deployments of each flavour, in the order of preference. */
export const ACCESSORS: Record<Flavour, readonly Address[]> = {
  evm: ['0x3d4BA2E0884aa488718476ca2FB8Efc291A46199', '0x59AD6735bCd8152B84860Cb256dD9e96b85F69Da',
    '0x727a77a074D1E6c4530e814F89E618a3298FC044'],
  zksync: ['0xdd35026932273768A3e31F4efF7313B5B7A7199d',
    '0x4191E2e12E8BC5002424CE0c51f9947b02675a44'],
};

/** An EraVM singleton: its Safe cannot delegatecall a contract of the evm flavour. */
export const isZksyncSingleton = (address: string) =>
  ZKSYNC_SINGLETONS.has(address.toLowerCase());

/** The singleton of a Safe proxy: the address in its storage slot 0. */
export async function readSingleton(ep: RpcEndpoint, safe: Address): Promise<Address> {
  const answer = await rpc(ep, 'eth_getStorageAt', [safe, '0x0', 'latest']);
  const slot = 'result' in answer ? answer.result : undefined;
  if (typeof slot !== 'string' || !SLOT_ADDRESS_RE.test(slot)) {
    throw new CliError('server_error', `${ep.host} eth_getStorageAt: slot 0 is not an address`);
  }
  return getAddress(`0x${slot.slice(-40)}`);
}
