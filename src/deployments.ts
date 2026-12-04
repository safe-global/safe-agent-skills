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

// MultiSendCallOnly in safe-deployments v1.3.0, v1.4.1 and v1.5.0 multi_send_call_only.json, by
// the Safe version: evm is canonical, then eip155; zksync is the EraVM build (none in v1.5.0).
export const MULTISEND_CALL_ONLY: Record<Flavour, ReadonlyMap<string, readonly Address[]>> = {
  evm: new Map<string, readonly Address[]>([
    ['1.3.0', ['0x40A2aCCbd92BCA938b02010E17A5b8929b49130D',
      '0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B']],
    ['1.4.1', ['0x9641d764fc13c8B624c04430C7356C1C7C8102e2']],
    ['1.5.0', ['0xA83c336B20401Af773B6219BA5027174338D1836']]]),
  zksync: new Map<string, readonly Address[]>([
    ['1.3.0', ['0xf220D3b4DFb23C4ade8C88E526C1353AbAcbC38F']],
    ['1.4.1', ['0x0408EF011960d02349d50286D20531229BCef773']]]),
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
