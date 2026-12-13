import { hashTypedData, recoverAddress } from 'viem';
import type { Address, Hex } from 'viem';

const HOUR_S = 3600;
const SIGNED_HOURS_BACK_MAX = 48;

export type DelegateAction = 'add' | 'edit' | 'delete';

/** The Safe Queue Service typed data: the domain binds the chain and the Safe. */
export function delegateTypedData(
  delegate: Address, totp: number, chainId: number, safe: Address, action: DelegateAction = 'add',
) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'safe', type: 'address' },
      ],
      Delegate: [
        { name: 'delegateAddress', type: 'address' },
        { name: 'totp', type: 'uint256' },
        { name: 'action', type: 'string' },
      ],
    },
    primaryType: 'Delegate',
    domain: { name: 'Safe Queue Service', version: '1.0', chainId: BigInt(chainId), safe },
    message: { delegateAddress: delegate, totp: BigInt(totp), action },
  } as const;
}

export const totpAt = (seconds: number) => Math.floor(seconds / HOUR_S);
/** The service accepts the current and the previous hourly TOTP: valid until this second. */
export const deadlineOf = (totp: number) => (totp + 2) * HOUR_S;

type SignatureStatus = 'valid' | 'expired' | 'future' | 'mismatch';
export type SignatureCheck = { status: SignatureStatus; deadline?: number };
export type Scope = { chainId: number; safe: Address };

function statusAt(totp: number, current: number): SignatureStatus {
  if (totp > current) return 'future';
  return totp >= current - 1 ? 'valid' : 'expired';
}

/** Finds the hour the delegator signed in: the current or previous one is valid. */
export async function checkDelegateSignature(
  signature: Hex, delegate: Address, delegator: Address,
  scope: Scope & { action?: DelegateAction }, now: number,
): Promise<SignatureCheck> {
  const current = totpAt(now);
  const want = delegator.toLowerCase();
  const action = scope.action ?? 'add';
  for (let totp = current + 1; totp >= current - SIGNED_HOURS_BACK_MAX; totp--) {
    const hash = hashTypedData(
      delegateTypedData(delegate, totp, scope.chainId, scope.safe, action),
    );
    const signer = await recoverAddress({ hash, signature }).catch(() => null);
    if (signer?.toLowerCase() !== want) continue;
    return { status: statusAt(totp, current), deadline: deadlineOf(totp) };
  }
  return { status: 'mismatch' };
}

/** Wallets may return v as 0 or 1; the service reads only 27 or 28 as an owner signature. */
export function normaliseV(signature: Hex): Hex {
  const v = Number.parseInt(signature.slice(-2), 16);
  return v < 27 ? (`${signature.slice(0, -2)}${(v + 27).toString(16)}` as Hex) : signature;
}
