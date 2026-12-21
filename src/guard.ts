import { concat, decodeFunctionData, encodeFunctionData, getAddress, parseAbi, size,
  toFunctionSelector, toHex, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { BATCH_CONTRACTS } from './deployments.ts';

export type Tx = { to: Address; value: bigint; data: Hex; operation: 0 | 1 };
export type BatchCall = { operation: number; to: Address; value: bigint; data: Hex };
/** A contract that the Safe trusts: an enabled module, its guard or its fallback handler. */
export type Trusted = { role: string; address: Address };
type Failed = { error: string };
type Step = { call: BatchCall; end: number } | Failed;
/** bytes: the calldata size that the function needs; text: the risk, or null for none. */
type Risk = { bytes: number; text: (to: Address, hex: string) => string | null };

const BATCH_CALLS_MAX = 1000;
/** operation 1 byte | to 20 bytes | value 32 bytes | data length 32 bytes */
const CALL_HEAD_BYTES = 85;
/** Batches are encoded by tx build and decoded here with this one ABI. */
export const MULTISEND_ABI = parseAbi(['function multiSend(bytes transactions) payable']);
const SELECTOR = toFunctionSelector(MULTISEND_ABI[0]);
const NOT_EXACT = 'the calldata is not the exact ABI encoding of multiSend(bytes)';
/** Half the range or more counts as unlimited: 2^255 of uint256, 2^159 of uint160 (Permit2). */
const UNLIMITED_MIN = 2n ** 255n;
const PERMIT2_UNLIMITED_MIN = 2n ** 159n;
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const SELF = 'calls the Safe itself: it can change the owners, the threshold, the modules, the ' +
  'guard, the fallback handler or the singleton';

const field = (hex: string, at: number, bytes: number) => hex.slice(2 * at, 2 * (at + bytes));
/** Argument i of calldata hex without 0x: the 32-byte word after the 4-byte selector. */
const word = (hex: string, i: number) => BigInt(`0x${field(hex, 4 + 32 * i, 32)}`);
const wordAddress = (hex: string, i: number) => getAddress(`0x${field(hex, 16 + 32 * i, 20)}`);
const selector = (signature: string) => toFunctionSelector(signature).slice(2);
/** A call with no data runs only the receive() of the Safe. */
const isPlain = (c: { data: Hex; operation: number }) => c.operation === 0 && c.data === '0x';

/** Approvals with no limit, by selector without 0x; "the transaction" or "call i" comes first. */
const RISKS: Record<string, Risk> = {
  [selector('function approve(address spender, uint256 amount)')]: { bytes: 68,
    text: (token, hex) => (word(hex, 1) < UNLIMITED_MIN ? null
      : `approves ${wordAddress(hex, 0)} for an unlimited amount of ${token}`) },
  [selector('function increaseAllowance(address spender, uint256 addedValue)')]: { bytes: 68,
    text: (token, hex) => (word(hex, 1) < UNLIMITED_MIN ? null
      : `raises the allowance of ${wordAddress(hex, 0)} by an unlimited amount of ${token}`) },
  [selector('function setApprovalForAll(address operator, bool approved)')]: { bytes: 68,
    text: (token, hex) => (word(hex, 1) === 0n ? null
      : `approves ${wordAddress(hex, 0)} for all tokens of ${token}`) },
  [selector('function approve(address, address, uint160, uint48)')]: { bytes: 132,
    text: (to, hex) => {
      const unlimited = to.toLowerCase() === PERMIT2 && word(hex, 2) >= PERMIT2_UNLIMITED_MIN;
      return unlimited ? `approves ${wordAddress(hex, 1)} through Permit2 for an unlimited ` +
        `amount of ${wordAddress(hex, 0)}` : null;
    } },
};

/** The packed calls without 0x; a non-canonical encoding could hide bytes from a reader. */
function packedCalls(data: Hex): { packed: string } | Failed {
  const lower = data.toLowerCase() as Hex;
  if (lower.slice(0, 10) !== SELECTOR) {
    return { error: `the calldata starts with ${data.slice(0, 10)}, not the multiSend(bytes) ` +
      `selector ${SELECTOR}` };
  }
  try {
    const [packed] = decodeFunctionData({ abi: MULTISEND_ABI, data: lower }).args;
    const again = encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend',
      args: [packed] });
    if (again === lower) return { packed: packed.slice(2) };
  } catch {
    // viem cannot decode the argument: NOT_EXACT says so.
  }
  return { error: NOT_EXACT };
}

/** Call number index, which starts at byte offset at of the packed calls. */
function readCall(hex: string, at: number, index: number): Step {
  const left = hex.length / 2 - at;
  if (left < CALL_HEAD_BYTES) {
    return { error: `call ${index} is cut short: ${left} of the ${CALL_HEAD_BYTES} bytes of ` +
      'operation, to, value and data length' };
  }
  const operation = Number.parseInt(field(hex, at, 1), 16);
  if (operation > 1) return { error: `call ${index} has operation ${operation}, not 0 or 1` };
  const size = BigInt(`0x${field(hex, at + 53, 32)}`);
  if (size > BigInt(left - CALL_HEAD_BYTES)) {
    return { error: `call ${index} has a data length of ${size} bytes, past the end of the batch` };
  }
  const start = at + CALL_HEAD_BYTES;
  const end = start + Number(size);
  return { end, call: { operation, to: getAddress(`0x${field(hex, at + 1, 20)}`),
    value: BigInt(`0x${field(hex, at + 21, 32)}`), data: `0x${hex.slice(2 * start, 2 * end)}` } };
}

/** The calls of multiSend(bytes) calldata, or why it does not decode exactly. */
export function decodeBatch(data: Hex): { calls: BatchCall[] } | Failed {
  const arg = packedCalls(data);
  if ('error' in arg) return arg;
  const calls: BatchCall[] = [];
  for (let at = 0; at < arg.packed.length / 2;) {
    if (calls.length === BATCH_CALLS_MAX) {
      return { error: `more than BATCH_CALLS_MAX = ${BATCH_CALLS_MAX} calls` };
    }
    const step = readCall(arg.packed, at, calls.length + 1);
    if ('error' in step) return step;
    calls.push(step.call);
    at = step.end;
  }
  return { calls };
}

/** The multiSend(bytes) calldata from which decodeBatch() gives these calls. */
export function encodeBatch(calls: readonly BatchCall[]): Hex {
  const packed = calls.map((call) => concat([toHex(call.operation, { size: 1 }), call.to,
    toHex(call.value, { size: 32 }), toHex(size(call.data), { size: 32 }), call.data]));
  // Without '0x', concat() gives bytes and not hex for no calls.
  return encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend',
    args: [concat(['0x', ...packed])] }).toLowerCase() as Hex;
}

/** "<role> <address> of the Safe" when the Safe trusts this address, else null. */
function trustedRole(to: Address, trusted: readonly Trusted[]): string | null {
  const found = trusted.find((t) => t.address.toLowerCase() === to.toLowerCase());
  return found === undefined ? null : `${found.role} ${found.address} of the Safe`;
}

/** MultiSend 1.5.0 sends a call to the zero address to the Safe itself. */
function callChanges(call: BatchCall, index: number, safe: Address, trusted: readonly Trusted[]) {
  const at = `call ${index} of the batch`;
  const self = call.to.toLowerCase() === safe.toLowerCase() || call.to === zeroAddress;
  const role = trustedRole(call.to, trusted);
  return [...(self && !isPlain(call) ? [`${at} calls the Safe itself`] : []),
    ...(role === null ? [] : [`${at} calls ${role}`]),
    ...(call.operation === 1 ? [`${at} is a delegatecall to ${call.to}`] : [])];
}

/** One reason for each way the transaction can change the Safe; none for a plain call. */
export function safeChanges(tx: Tx, safe: Address, trusted: readonly Trusted[]): string[] {
  const role = trustedRole(tx.to, trusted);
  const reasons = [...(tx.to.toLowerCase() === safe.toLowerCase() && !isPlain(tx) ? [SELF] : []),
    ...(role === null ? [] : [`calls ${role}`])];
  if (tx.operation === 0) return reasons;
  if (!BATCH_CONTRACTS.has(tx.to.toLowerCase())) {
    return [...reasons, `delegatecall to ${tx.to}, which is not an official MultiSend: that ` +
      'code runs as the Safe and can change it'];
  }
  const decoded = decodeBatch(tx.data);
  if ('error' in decoded) return [...reasons, `the batch does not decode: ${decoded.error}`];
  return [...reasons,
    ...decoded.calls.flatMap((call, i) => callChanges(call, i + 1, safe, trusted))];
}

/** The batch that a delegatecall to an official MultiSend runs, or null. */
export function batchNote(tx: Tx): string | null {
  const contract = tx.operation === 1 ? BATCH_CONTRACTS.get(tx.to.toLowerCase()) : undefined;
  if (contract === undefined) return null;
  const decoded = decodeBatch(tx.data);
  if ('error' in decoded) return null;
  const n = decoded.calls.length;
  return `batch of ${n} call${n === 1 ? '' : 's'} through ${contract.name} ${contract.version}`;
}

/** The approval with no limit that this call gives, or null. */
function riskOf(to: Address, data: Hex): string | null {
  const hex = data.slice(2).toLowerCase();
  const risk = RISKS[hex.slice(0, 8)];
  if (risk === undefined || hex.length < 2 * risk.bytes) return null;
  return risk.text(to, hex);
}

/** Warnings that never refuse: each approval with no limit, also in an official batch. */
export function risks(tx: Tx): string[] {
  if (tx.operation === 0) {
    const risk = riskOf(tx.to, tx.data);
    return risk === null ? [] : [`the transaction ${risk}`];
  }
  const decoded = BATCH_CONTRACTS.has(tx.to.toLowerCase()) ? decodeBatch(tx.data) : null;
  if (decoded === null || 'error' in decoded) return [];
  return decoded.calls.flatMap((call, i) => {
    const risk = call.operation === 0 ? riskOf(call.to, call.data) : null;
    return risk === null ? [] : [`call ${i + 1} ${risk}`];
  });
}

const wordHex = (hex: string, i: number) => `0x${field(hex, 4 + 32 * i, 32)}`;

const ADMIN_RISKS: Record<string, Risk> = {
  [selector('function upgradeTo(address newImplementation)')]: { bytes: 36,
    text: (to, hex) => `upgrades proxy ${to} to implementation ${wordAddress(hex, 0)}` },
  [selector('function upgradeToAndCall(address newImplementation, bytes data)')]: { bytes: 68,
    text: (to, hex) => `upgrades proxy ${to} to implementation ${wordAddress(hex, 0)} ` +
      'and executes init calldata' },
  [selector('function transferOwnership(address newOwner)')]: { bytes: 36,
    text: (to, hex) => `transfers ownership of ${to} to ${wordAddress(hex, 0)}` },
  [selector('function renounceOwnership()')]: { bytes: 4,
    text: (to) => `renounces ownership of ${to}` },
  [selector('function grantRole(bytes32 role, address account)')]: { bytes: 68,
    text: (to, hex) => `grants role ${wordHex(hex, 0)} on ${to} to ${wordAddress(hex, 1)}` },
  [selector('function revokeRole(bytes32 role, address account)')]: { bytes: 68,
    text: (to, hex) => `revokes role ${wordHex(hex, 0)} on ${to} from ${wordAddress(hex, 1)}` },
};

function adminRiskOf(to: Address, data: Hex): string | null {
  const hex = data.slice(2).toLowerCase();
  const risk = ADMIN_RISKS[hex.slice(0, 8)];
  if (risk === undefined || hex.length < 2 * risk.bytes) return null;
  return risk.text(to, hex);
}

/** High-privilege admin/upgrade warnings (proxy upgrades, ownership transfers, role grants). */
export function adminRisks(tx: Tx): string[] {
  if (tx.operation === 0) {
    const risk = adminRiskOf(tx.to, tx.data);
    return risk === null ? [] : [`the transaction ${risk}`];
  }
  const decoded = BATCH_CONTRACTS.has(tx.to.toLowerCase()) ? decodeBatch(tx.data) : null;
  if (decoded === null || 'error' in decoded) return [];
  return decoded.calls.flatMap((call, i) => {
    const risk = call.operation === 0 ? adminRiskOf(call.to, call.data) : null;
    return risk === null ? [] : [`call ${i + 1} ${risk}`];
  });
}

export type Movement =
  | {
    kind: 'native' | 'erc20-transfer';
    asset: Address | 'native';
    to: Address;
    amount: string;
  }
  | {
    kind: 'token-transferFrom' | 'token-approve';
    asset: Address;
    to: Address;
    from?: Address;
    amountOrTokenId: string;
  };

const SEL_TRANSFER = selector('function transfer(address to, uint256 value)');
const SEL_TRANSFER_FROM = selector(
  'function transferFrom(address from, address to, uint256 value)');
const SEL_APPROVE = selector('function approve(address spender, uint256 value)');

/**
 * Decodes static token call selectors. transfer(address,uint256) is ERC-20 only, whereas
 * transferFrom(address,address,uint256) and approve(address,uint256) share identical 4-byte
 * selectors across ERC-20 (amount) and ERC-721 (tokenId), so they report amountOrTokenId.
 */
function tokenMovement(to: Address, data: Hex): Movement | null {
  const hex = data.slice(2).toLowerCase();
  const sel = hex.slice(0, 8);
  if (sel === SEL_TRANSFER && hex.length >= 136) {
    return { kind: 'erc20-transfer', asset: to, to: wordAddress(hex, 0),
      amount: word(hex, 1).toString() };
  }
  if (sel === SEL_TRANSFER_FROM && hex.length >= 200) {
    return { kind: 'token-transferFrom', asset: to, from: wordAddress(hex, 0),
      to: wordAddress(hex, 1), amountOrTokenId: word(hex, 2).toString() };
  }
  if (sel === SEL_APPROVE && hex.length >= 136) {
    return { kind: 'token-approve', asset: to, to: wordAddress(hex, 0),
      amountOrTokenId: word(hex, 1).toString() };
  }
  return null;
}

function callMovements(
  c: { to: Address; value: bigint; data: Hex; operation: number },
): Movement[] {
  if (c.operation !== 0) return [];
  const out: Movement[] = c.value > 0n
    ? [{ kind: 'native', asset: 'native', to: c.to, amount: c.value.toString() }] : [];
  const tok = tokenMovement(c.to, c.data);
  return tok === null ? out : [...out, tok];
}

/** Static asset movement summary across top-level call or decoded official MultiSend batch. */
export function extractMovements(tx: Tx): Movement[] {
  if (tx.operation === 0) return callMovements(tx);
  const decoded = BATCH_CONTRACTS.has(tx.to.toLowerCase()) ? decodeBatch(tx.data) : null;
  if (decoded === null || 'error' in decoded) return [];
  return decoded.calls.flatMap(callMovements);
}
