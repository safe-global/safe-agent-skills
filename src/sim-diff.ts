import {
  concatHex, decodeAbiParameters, decodeFunctionResult, encodeAbiParameters, encodeFunctionData,
  getAddress, isAddress, keccak256, pad, parseAbi, toHex, zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import { decodeBatch } from './guard.ts';
import type { Tx } from './guard.ts';
import { GUARD_SLOT, SENTINEL } from './deployments.ts';
import { CliError } from './errors.ts';
import { isObject } from './lib.ts';
import { rpc } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';

type AssetDelta = { asset: Address | 'native'; delta: string; transfers: number };
type NftTransfer = { asset: Address; from: Address; to: Address; tokenId: string };
type Erc1155Transfer = {
  asset: Address; from: Address; to: Address; tokenId: string; amount: string;
};
type SimulatedApproval = {
  asset: Address; spender: Address; amount: string; unlimited: boolean;
  via?: Address; expiration?: string;
};
type SafeStateField =
  | 'owners' | 'threshold' | 'nonce' | 'modules' | 'singleton'
  | 'guard' | 'moduleGuard' | 'fallbackHandler' | 'storage';
type GovernanceChange =
  | { kind: 'ChangedSingleton'; singleton: Address }
  | { kind: 'AddedOwner' | 'RemovedOwner'; owner: Address }
  | { kind: 'ChangedThreshold'; threshold: string }
  | { kind: 'ChangedNonce'; nonce: string }
  | { kind: 'EnabledModule' | 'DisabledModule'; module: Address }
  | { kind: 'ChangedGuard' | 'ChangedModuleGuard'; guard: Address }
  | { kind: 'ChangedFallbackHandler'; handler: Address }
  | { kind: 'ApprovedHash'; owner: Address; hash: Hex }
  | { kind: 'SignedMessage'; msgHash: Hex }
  | { kind: 'ChangedStorage'; slot: Hex; before: Hex; after: Hex }
  | { kind: 'StateUnreadable'; field: SafeStateField };

export type DecodedSimLogs =
  | {
    logCount: number; truncatedLogs: false; assetDeltas: AssetDelta[]; nftTransfers: NftTransfer[];
    erc1155Transfers: Erc1155Transfer[]; approvals: SimulatedApproval[];
  }
  | { logCount: number; truncatedLogs: true };

export type SimulationDiff =
  | {
    supported: true; status: 'success' | 'reverted'; complete: true; gasUsed: string;
    logCount: number; truncatedLogs: false; assetDeltas: AssetDelta[]; nftTransfers: NftTransfer[];
    erc1155Transfers: Erc1155Transfer[]; approvals: SimulatedApproval[];
    governanceChanges: GovernanceChange[]; stateVerified: boolean;
  }
  | {
    supported: true; status: 'truncated'; complete: false; gasUsed: string; logCount: number;
    truncatedLogs: true; reason: string; governanceChanges: GovernanceChange[];
    stateVerified: boolean;
  }
  | { supported: true; status: 'error'; reason: string }
  | { supported: false; reason: string };

export const MAX_SIM_LOGS = 500;
export const MAX_STORAGE_PROBES = 64;
const [MAX_BALANCE_PROBES, MODULE_PAGE_SIZE] = [32, 100n];
const STATIC_BAL_GAS: Hex = '0x493e0';
const LIST_CALL_GAS: Hex = '0x1e8480';
const SIM_MODULE = getAddress('0x0000000000000000000000000000000000005afe');
const STATIC_CALLER = getAddress('0x0000000000000000000000000000000000005af1');
// Calldata = 20-byte target + inner calldata; executes STATICCALL so probes cannot mutate state.
const STATIC_CALLER_CODE: Hex =
  '0x6014360380601460003760003560601c60006000836000845afa3d600060003e6027573d6000fd5b3d6000f3';
// Empty calldata -> SELFBALANCE; 32-byte calldata -> raw SLOAD(slot) bypassing post-tx singleton.
const SLOAD_READER_CODE: Hex = '0x36600d574760005260206000f35b6000355460005260206000f3';
const NATIVE_LOG_ADDRESSES = new Set([
  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '0xfffffffffffffffffffffffffffffffffffffffe',
]);
const ZERO_WORD: Hex = pad('0x0', { size: 32 });
const [SLOT_SINGLETON, SLOT_OWNER_COUNT, SLOT_THRESHOLD, SLOT_NONCE] = [
  0n, 3n, 4n, 5n,
].map((n) => pad(toHex(n), { size: 32 }).toLowerCase() as Hex) as [Hex, Hex, Hex, Hex];
const MODULE_GUARD_SLOT: Hex = '0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947';
const FALLBACK_HANDLER_SLOT: Hex =
  '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';
const CORE_SAFE_SLOTS: readonly Hex[] = [
  SLOT_SINGLETON, SLOT_THRESHOLD, SLOT_NONCE,
  GUARD_SLOT.toLowerCase() as Hex, MODULE_GUARD_SLOT, FALLBACK_HANDLER_SLOT,
];
const CORE_SLOT_SET = new Set<string>(CORE_SAFE_SLOTS);
const [MODULES_MAP_SLOT, OWNERS_MAP_SLOT, SIGNED_MSG_MAP_SLOT, APPROVED_HASH_MAP_SLOT] =
  [1n, 2n, 7n, 8n];
const [UNLIMITED_MIN, UNLIMITED_160, UNLIMITED_96] = [2n ** 255n, 1n << 159n, (1n << 96n) - 1n];
const [HEX_RE, TOPIC_RE, QUANTITY_RE, SLOT_ADDRESS_RE, JSON_RPC_ERR_RE] = [
  /^0x(?:[0-9a-fA-F]{2})*$/, /^0x[0-9a-fA-F]{64}$/, /^0x[0-9a-fA-F]{1,64}$/,
  /^0x0{24}[0-9a-fA-F]{40}$/, /-> JSON-RPC error (-?\d+): (.*)$/,
];
const UNSUPPORTED_SIM_RE =
  /method\b.*\b(not found|not supported|not available|does not exist|unsupported|disabled)|eth_simulatev1.*(not supported|unsupported|disabled|unknown)/i;
const TX_EXEC_ERROR_RE =
  /insufficient funds|execution reverted|revert|out of gas|intrinsic gas|gas required exceeds|max fee per gas|nonce too (low|high)|oversized data|tx fee cap/i;

const SAFE_STATE_ABI = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function getModulesPaginated(address start, uint256 pageSize) view returns (address[], address)',
  'function balanceOf(address account) view returns (uint256)',
  'function execTransactionFromModule(address to, uint256 value, bytes data, uint8 operation) returns (bool)',
  'function simulateAndRevert(address targetContract, bytes calldataPayload)',
]);

const [TOPIC_TRANSFER, TOPIC_APPROVAL, TOPIC_APPROVAL_ALL, TOPIC_PERMIT2_APPROVAL,
  TOPIC_PERMIT2_PERMIT, TOPIC_TRANSFER_SINGLE, TOPIC_TRANSFER_BATCH,
  TOPIC_APPROVE_HASH, TOPIC_SIGN_MSG] = [
  'Transfer(address,address,uint256)', 'Approval(address,address,uint256)',
  'ApprovalForAll(address,address,bool)', 'Approval(address,address,address,uint160,uint48)',
  'Permit(address,address,address,uint160,uint48,uint48)',
  'TransferSingle(address,address,address,uint256,uint256)',
  'TransferBatch(address,address,address,uint256[],uint256[])',
  'ApproveHash(bytes32,address)', 'SignMsg(bytes32)',
].map((sig) => keccak256(toHex(sig)).toLowerCase()) as [
  string, string, string, string, string, string, string, string, string,
];

const SAFE_LIST_CALL_DATA: readonly Hex[] = [
  encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'getOwners' }),
  encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'getModulesPaginated',
    args: [SENTINEL, MODULE_PAGE_SIZE] }),
];

type SimCall = Record<string, string>;
type StateOverrideMap = Record<string, { code?: Hex; stateDiff?: Record<string, Hex> }>;
type BlockStateCall = {
  blockOverrides?: Record<string, string>;
  stateOverrides?: StateOverrideMap;
  calls: SimCall[];
};
type ParsedLog = { address: Address; topics: Hex[]; data: Hex };
type Acc = {
  deltas: Map<Address | 'native', { net: bigint; transfers: number }>;
  nftTransfers: NftTransfer[]; erc1155Transfers: Erc1155Transfer[];
  approvals: SimulatedApproval[]; overflow: boolean;
};
type ModulePage = { list: Address[]; complete: boolean };
type SafeSnapshot = {
  owners: Address[] | null; threshold: bigint | null; nonce: bigint | null;
  modules: ModulePage | null; singleton: Address | null; guard: Address | null;
  moduleGuard: Address | null; fallbackHandler: Address | null;
};
type EventSlotInfo =
  | { kind: 'ApprovedHash'; owner: Address; hash: Hex }
  | { kind: 'SignedMessage'; msgHash: Hex };
type AccessListResult = { ok: boolean; safeSlots: Hex[]; contracts: Address[] };
type SimBlock = { calls: Record<string, unknown>[]; number?: string; timestamp?: string };

const mappingSlot = (addr: Address, baseSlot: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [addr, baseSlot]))
    .toLowerCase() as Hex;
const approvedHashSlot = (owner: Address, hash: Hex): Hex =>
  keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }],
    [hash, mappingSlot(owner, APPROVED_HASH_MAP_SLOT)])).toLowerCase() as Hex;
const signedMsgSlot = (msgHash: Hex): Hex =>
  keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }],
    [msgHash, SIGNED_MSG_MAP_SLOT])).toLowerCase() as Hex;
const simModuleSlot = (): Hex => mappingSlot(SIM_MODULE, MODULES_MAP_SLOT);
const topicAddress = (topic: Hex): Address => getAddress(`0x${topic.slice(-40)}`);
const dataWord = (data: Hex, index: number): bigint | null => {
  const start = 2 + index * 64;
  return data.length < start + 64 ? null : BigInt(`0x${data.slice(start, start + 64)}`);
};

function parseLog(raw: unknown): ParsedLog | null {
  if (!isObject(raw) || typeof raw.address !== 'string' || typeof raw.data !== 'string') return null;
  if (!isAddress(raw.address, { strict: false }) || !HEX_RE.test(raw.data)) return null;
  if (!Array.isArray(raw.topics)) return null;
  const topics: Hex[] = [];
  for (const t of raw.topics) {
    if (typeof t !== 'string' || !TOPIC_RE.test(t)) return null;
    topics.push(t.toLowerCase() as Hex);
  }
  return { address: getAddress(raw.address), topics, data: raw.data.toLowerCase() as Hex };
}

function addDelta(acc: Acc, asset: Address | 'native', diff: bigint): void {
  const cur = acc.deltas.get(asset) ?? { net: 0n, transfers: 0 };
  cur.net += diff;
  cur.transfers += 1;
  acc.deltas.set(asset, cur);
}

function recordTransfer(acc: Acc, safeLower: string, log: ParsedLog): void {
  const [, t1, t2, t3] = log.topics;
  if (t1 === undefined || t2 === undefined) return;
  const [from, to] = [topicAddress(t1), topicAddress(t2)];
  const [fromSafe, toSafe] = [from.toLowerCase() === safeLower, to.toLowerCase() === safeLower];
  if (!fromSafe && !toSafe) return;
  if (t3 !== undefined && log.topics.length === 4) {
    return void acc.nftTransfers.push({
      asset: log.address, from, to, tokenId: BigInt(t3).toString(),
    });
  }
  if (log.topics.length !== 3 || fromSafe === toSafe) return;
  const amount = dataWord(log.data, 0);
  if (amount === null || amount === 0n) return;
  const asset: Address | 'native' =
    NATIVE_LOG_ADDRESSES.has(log.address.toLowerCase()) ? 'native' : log.address;
  addDelta(acc, asset, toSafe ? amount : -amount);
}

function erc1155Endpoints(log: ParsedLog, safeLower: string): [Address, Address] | null {
  const [, , t2, t3] = log.topics;
  if (log.topics.length !== 4 || t2 === undefined || t3 === undefined) return null;
  const [from, to] = [topicAddress(t2), topicAddress(t3)];
  if (from === to || (from.toLowerCase() !== safeLower && to.toLowerCase() !== safeLower)) {
    return null;
  }
  return [from, to];
}

function recordErc1155Single(acc: Acc, safeLower: string, log: ParsedLog): void {
  const pair = erc1155Endpoints(log, safeLower);
  const [id, value] = pair === null ? [null, null] : [dataWord(log.data, 0), dataWord(log.data, 1)];
  if (pair === null || id === null || value === null || value === 0n) return;
  acc.erc1155Transfers.push({
    asset: log.address, from: pair[0], to: pair[1], tokenId: id.toString(), amount: value.toString(),
  });
}

function recordErc1155Batch(acc: Acc, safeLower: string, log: ParsedLog): void {
  const pair = erc1155Endpoints(log, safeLower);
  if (pair === null) return;
  let ids: readonly bigint[];
  let values: readonly bigint[];
  try {
    [ids, values] = decodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], log.data);
  } catch { return; }
  if (ids.length !== values.length) return;
  if (acc.erc1155Transfers.length + ids.length > MAX_SIM_LOGS) { acc.overflow = true; return; }
  for (let i = 0; i < ids.length; i++) {
    const [id, val] = [ids[i], values[i]];
    if (id !== undefined && val !== undefined && val > 0n) {
      acc.erc1155Transfers.push({ asset: log.address, from: pair[0], to: pair[1],
        tokenId: id.toString(), amount: val.toString() });
    }
  }
}

function recordPermit2Approval(acc: Acc, safeLower: string, log: ParsedLog): void {
  const [t0, t1, t2, t3] = log.topics;
  if (log.topics.length !== 4 || !t1 || !t2 || !t3) return;
  if (topicAddress(t1).toLowerCase() !== safeLower) return;
  const [amount, expiration] = [dataWord(log.data, 0), dataWord(log.data, 1)];
  if (amount === null || expiration === null) return;
  if (t0 === TOPIC_PERMIT2_PERMIT && dataWord(log.data, 2) === null) return;
  acc.approvals.push({
    asset: topicAddress(t2), spender: topicAddress(t3), amount: amount.toString(),
    unlimited: amount >= UNLIMITED_160, via: log.address, expiration: expiration.toString(),
  });
}

function recordApproval(acc: Acc, safeLower: string, log: ParsedLog): void {
  const [t0, t1, t2, t3] = log.topics;
  if (!t1 || !t2 || topicAddress(t1).toLowerCase() !== safeLower) return;
  const spender = topicAddress(t2);
  if (t0 === TOPIC_APPROVAL && log.topics.length === 4 && t3 !== undefined) {
    const id = `#${BigInt(t3).toString()}`;
    return void acc.approvals.push({
      asset: log.address, spender, amount: spender === zeroAddress ? `${id} (revoked)` : id,
      unlimited: false,
    });
  }
  const word = log.topics.length === 3 ? dataWord(log.data, 0) : null;
  if (word === null) return;
  if (t0 === TOPIC_APPROVAL) {
    return void acc.approvals.push({
      asset: log.address, spender, amount: word.toString(),
      unlimited: word >= UNLIMITED_MIN || word === UNLIMITED_96,
    });
  }
  const approved = word !== 0n;
  acc.approvals.push({
    asset: log.address, spender, amount: approved ? 'all' : 'revoked', unlimited: approved,
  });
}

const sortAssetDeltas = (deltas: Acc['deltas']): AssetDelta[] =>
  [...deltas.entries()]
    .sort(([a], [b]) => (a === 'native' ? -1 : b === 'native' ? 1 : a.localeCompare(b)))
    .map(([asset, { net, transfers }]) => ({ asset, delta: net.toString(), transfers }));

function processLog(acc: Acc, safeLower: string, raw: unknown): void {
  const log = parseLog(raw);
  const t0 = log?.topics[0];
  if (log === null || t0 === undefined) return;
  if (t0 === TOPIC_TRANSFER) recordTransfer(acc, safeLower, log);
  else if (t0 === TOPIC_TRANSFER_SINGLE) recordErc1155Single(acc, safeLower, log);
  else if (t0 === TOPIC_TRANSFER_BATCH) recordErc1155Batch(acc, safeLower, log);
  else if (t0 === TOPIC_APPROVAL || t0 === TOPIC_APPROVAL_ALL) recordApproval(acc, safeLower, log);
  else if (t0 === TOPIC_PERMIT2_APPROVAL || t0 === TOPIC_PERMIT2_PERMIT) {
    recordPermit2Approval(acc, safeLower, log);
  }
}

/** Decodes bounded eth_simulateV1 logs; fails closed when logs exceed MAX_SIM_LOGS. */
export function decodeSimLogs(safe: Address, rawLogs: readonly unknown[]): DecodedSimLogs {
  if (rawLogs.length > MAX_SIM_LOGS) return { logCount: rawLogs.length, truncatedLogs: true };
  const safeLower = safe.toLowerCase();
  const acc: Acc = {
    deltas: new Map(), nftTransfers: [], erc1155Transfers: [], approvals: [], overflow: false,
  };
  for (let i = 0; i < rawLogs.length; i++) {
    processLog(acc, safeLower, rawLogs[i]);
    if (acc.overflow) return { logCount: rawLogs.length, truncatedLogs: true };
  }
  return {
    logCount: rawLogs.length, truncatedLogs: false, assetDeltas: sortAssetDeltas(acc.deltas),
    nftTransfers: acc.nftTransfers, erc1155Transfers: acc.erc1155Transfers,
    approvals: acc.approvals,
  };
}

function targetCallSpec(safe: Address, tx: Tx): {
  call: SimCall; stateOverrides?: StateOverrideMap;
} {
  if (tx.operation === 0) {
    const call: SimCall = { from: safe, to: tx.to, data: tx.data };
    if (tx.value > 0n) call.value = toHex(tx.value);
    return { call };
  }
  const execData = encodeFunctionData({
    abi: SAFE_STATE_ABI, functionName: 'execTransactionFromModule',
    args: [tx.to, tx.value, tx.data, 1],
  });
  return {
    call: { from: SIM_MODULE, to: safe, data: execData },
    stateOverrides: { [safe]: { stateDiff: { [simModuleSlot()]: pad(SENTINEL, { size: 32 }) } } },
  };
}

const staticBalanceCalls = (safe: Address, targets: readonly Address[]): SimCall[] => {
  const inner = encodeFunctionData({
    abi: SAFE_STATE_ABI, functionName: 'balanceOf', args: [safe],
  });
  return targets.map((target) => ({
    to: STATIC_CALLER, gas: STATIC_BAL_GAS, data: concatHex([target, inner]),
  }));
};

function readerOverrides(safe: Address, useSload: boolean, useStatic: boolean): StateOverrideMap {
  const ov: StateOverrideMap = {};
  if (useSload) ov[safe] = { code: SLOAD_READER_CODE };
  if (useStatic) ov[STATIC_CALLER] = { code: STATIC_CALLER_CODE };
  return ov;
}

const simBlocks = (blocks: BlockStateCall[], traceTransfers: boolean): Record<string, unknown> => ({
  blockStateCalls: blocks, traceTransfers, validation: false,
});

/** Builds a 2-block eth_simulateV1 request: call executes first in block0 with zero pre-calls,
 * then block1 reads raw Safe storage/SELFBALANCE and STATICCALL balanceOf snapshots. */
export function buildSimulateRequest(
  safe: Address, tx: Tx, balanceTargets: readonly Address[] = [],
): Record<string, unknown> {
  const listCalls: SimCall[] = SAFE_LIST_CALL_DATA.map((data) => ({
    to: safe, gas: LIST_CALL_GAS, data,
  }));
  const { call, stateOverrides } = targetCallSpec(safe, tx);
  const block0: BlockStateCall = { calls: [call, ...listCalls] };
  if (stateOverrides !== undefined) block0.stateOverrides = stateOverrides;
  const block1: BlockStateCall = {
    stateOverrides: readerOverrides(safe, true, balanceTargets.length > 0),
    calls: [
      { to: safe, data: '0x' },
      ...CORE_SAFE_SLOTS.map((slot) => ({ to: safe, data: slot })),
      ...staticBalanceCalls(safe, balanceTargets),
    ],
  };
  return simBlocks([block0, block1], true);
}

function buildSnapshotRequest(
  safe: Address, balanceTargets: readonly Address[], blockTime: string | undefined,
): Record<string, unknown> {
  const block0: BlockStateCall = {
    calls: SAFE_LIST_CALL_DATA.map((data) => ({ to: safe, gas: LIST_CALL_GAS, data })),
  };
  if (blockTime !== undefined) block0.blockOverrides = { time: blockTime };
  const block1: BlockStateCall = {
    stateOverrides: readerOverrides(safe, true, balanceTargets.length > 0),
    calls: [
      { to: safe, data: '0x' },
      ...CORE_SAFE_SLOTS.map((slot) => ({ to: safe, data: slot })),
      ...staticBalanceCalls(safe, balanceTargets),
    ],
  };
  return simBlocks([block0, block1], false);
}

function buildExtraSnapshotRequest(
  safe: Address, extraSlots: readonly Hex[], extraBalances: readonly Address[],
  blockTime: string | undefined,
): Record<string, unknown> {
  const block0: BlockStateCall = {
    stateOverrides: readerOverrides(safe, extraSlots.length > 0, extraBalances.length > 0),
    calls: [
      ...extraSlots.map((slot) => ({ to: safe, data: slot })),
      ...staticBalanceCalls(safe, extraBalances),
    ],
  };
  if (blockTime !== undefined) block0.blockOverrides = { time: blockTime };
  return simBlocks([block0], false);
}

function buildPass2Request(
  safe: Address, tx: Tx, extraSlots: readonly Hex[], extraBalances: readonly Address[],
  blockTime: string | undefined,
): Record<string, unknown> {
  const { call, stateOverrides } = targetCallSpec(safe, tx);
  const block0: BlockStateCall = { calls: [call] };
  if (stateOverrides !== undefined) block0.stateOverrides = stateOverrides;
  if (blockTime !== undefined) block0.blockOverrides = { time: blockTime };
  const block1: BlockStateCall = {
    stateOverrides: readerOverrides(safe, extraSlots.length > 0, extraBalances.length > 0),
    calls: [
      ...extraSlots.map((slot) => ({ to: safe, data: slot })),
      ...staticBalanceCalls(safe, extraBalances),
    ],
  };
  return simBlocks([block0, block1], false);
}

const isCallOk = (c: Record<string, unknown>) => c.status === '0x1' || c.status === 1;
const callReturnHex = (c: Record<string, unknown>): Hex | null =>
  isCallOk(c) && typeof c.returnData === 'string' && HEX_RE.test(c.returnData) && c.returnData !== '0x'
    ? (c.returnData.toLowerCase() as Hex) : null;
const callReturnWord = (c: Record<string, unknown>): Hex | null => {
  const hex = callReturnHex(c);
  return hex !== null && hex.length === 66 ? hex : null;
};

function callSucceeded(c: Record<string, unknown>, operation: 0 | 1): boolean {
  if (!isCallOk(c)) return false;
  if (operation === 0) return true;
  const word = callReturnWord(c);
  return word !== null && BigInt(word) === 1n;
}

function decodeSafeCall<T>(callRes: Record<string, unknown>, fn: (data: Hex) => T): T | null {
  const hex = callReturnHex(callRes);
  if (hex === null) return null;
  try { return fn(hex); } catch { return null; }
}

const decodeAddressWord = (callRes: Record<string, unknown>): Address | null => {
  const word = callReturnWord(callRes);
  return word !== null && SLOT_ADDRESS_RE.test(word) ? getAddress(`0x${word.slice(-40)}`) : null;
};
const decodeUintWord = (callRes: Record<string, unknown>): bigint | null => {
  const word = callReturnWord(callRes);
  return word !== null ? BigInt(word) : null;
};

function parseSafeSnapshot(
  listCalls: readonly Record<string, unknown>[], slotCalls: readonly Record<string, unknown>[],
): SafeSnapshot {
  const [cOwners, cModules] = listCalls as [Record<string, unknown>, Record<string, unknown>];
  const [cSingleton, cThreshold, cNonce, cGuard, cModGuard, cFallback] = slotCalls as [
    Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
    Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
  ];
  return {
    owners: decodeSafeCall(cOwners, (d) =>
      [...decodeFunctionResult({ abi: SAFE_STATE_ABI, functionName: 'getOwners', data: d })]
        .map((a) => getAddress(a))),
    modules: decodeSafeCall(cModules, (d) => {
      const [list, next] = decodeFunctionResult({
        abi: SAFE_STATE_ABI, functionName: 'getModulesPaginated', data: d,
      });
      return { list: list.map((a) => getAddress(a)), complete: getAddress(next) === SENTINEL };
    }),
    singleton: decodeAddressWord(cSingleton),
    threshold: decodeUintWord(cThreshold),
    nonce: decodeUintWord(cNonce),
    guard: decodeAddressWord(cGuard),
    moduleGuard: decodeAddressWord(cModGuard),
    fallbackHandler: decodeAddressWord(cFallback),
  };
}

function diffAddressSet(
  before: readonly Address[], after: readonly Address[],
  add: (a: Address) => GovernanceChange, rem: (a: Address) => GovernanceChange,
): GovernanceChange[] {
  const bSet = new Set(before.map((a) => a.toLowerCase()));
  const aSet = new Set(after.map((a) => a.toLowerCase()));
  return [
    ...after.filter((a) => !bSet.has(a.toLowerCase())).map(add),
    ...before.filter((a) => !aSet.has(a.toLowerCase())).map(rem),
  ];
}

function diffSlotField(
  changes: GovernanceChange[], field: SafeStateField,
  before: Address | null, after: Address | null, make: (a: Address) => GovernanceChange,
): boolean {
  if (before !== null && after !== null) {
    if (before.toLowerCase() !== after.toLowerCase()) changes.push(make(after));
    return true;
  }
  if (before !== null) changes.push({ kind: 'StateUnreadable', field });
  return false;
}

function diffUintField(
  changes: GovernanceChange[], field: SafeStateField,
  before: bigint | null, after: bigint | null, make: (v: string) => GovernanceChange,
): boolean {
  if (before !== null && after !== null) {
    if (before !== after) changes.push(make(after.toString()));
    return true;
  }
  if (before !== null) changes.push({ kind: 'StateUnreadable', field });
  return false;
}

function diffSafeSnapshots(before: SafeSnapshot, after: SafeSnapshot): {
  governanceChanges: GovernanceChange[]; stateVerified: boolean;
} {
  const changes: GovernanceChange[] = [];
  let ok = diffSlotField(changes, 'singleton', before.singleton, after.singleton,
    (singleton) => ({ kind: 'ChangedSingleton', singleton }));
  if (before.owners && after.owners) {
    changes.push(...diffAddressSet(before.owners, after.owners,
      (owner) => ({ kind: 'AddedOwner', owner }), (owner) => ({ kind: 'RemovedOwner', owner })));
  } else { if (before.owners) changes.push({ kind: 'StateUnreadable', field: 'owners' }); ok = false; }
  ok = diffUintField(changes, 'threshold', before.threshold, after.threshold,
    (threshold) => ({ kind: 'ChangedThreshold', threshold })) && ok;
  ok = diffUintField(changes, 'nonce', before.nonce, after.nonce,
    (nonce) => ({ kind: 'ChangedNonce', nonce })) && ok;
  if (before.modules && after.modules && before.modules.complete && after.modules.complete) {
    changes.push(...diffAddressSet(before.modules.list, after.modules.list,
      (module) => ({ kind: 'EnabledModule', module }),
      (module) => ({ kind: 'DisabledModule', module })));
  } else { if (before.modules) changes.push({ kind: 'StateUnreadable', field: 'modules' }); ok = false; }
  ok = diffSlotField(changes, 'guard', before.guard, after.guard,
    (guard) => ({ kind: 'ChangedGuard', guard })) && ok;
  ok = diffSlotField(changes, 'moduleGuard', before.moduleGuard, after.moduleGuard,
    (guard) => ({ kind: 'ChangedModuleGuard', guard })) && ok;
  ok = diffSlotField(changes, 'fallbackHandler', before.fallbackHandler, after.fallbackHandler,
    (handler) => ({ kind: 'ChangedFallbackHandler', handler })) && ok;
  return { governanceChanges: changes, stateVerified: ok };
}

function knownAccountedSlots(
  before: SafeSnapshot, after: SafeSnapshot, changes: readonly GovernanceChange[],
): Set<string> {
  const accounted = new Set<string>(CORE_SLOT_SET);
  const singletonChanged = changes.some((c) => c.kind === 'ChangedSingleton');
  if (singletonChanged) return accounted;
  if (changes.some((c) => c.kind === 'AddedOwner' || c.kind === 'RemovedOwner') &&
    before.owners !== null && after.owners !== null) {
    accounted.add(SLOT_OWNER_COUNT);
    for (const addr of [SENTINEL, ...before.owners, ...after.owners]) {
      accounted.add(mappingSlot(addr, OWNERS_MAP_SLOT));
    }
  }
  if (changes.some((c) => c.kind === 'EnabledModule' || c.kind === 'DisabledModule') &&
    before.modules?.complete && after.modules?.complete) {
    for (const addr of [SENTINEL, ...before.modules.list, ...after.modules.list]) {
      accounted.add(mappingSlot(addr, MODULES_MAP_SLOT));
    }
  }
  return accounted;
}

function extractEventSlots(safe: Address, rawLogs: readonly unknown[]): Map<Hex, EventSlotInfo> {
  const safeLower = safe.toLowerCase();
  const out = new Map<Hex, EventSlotInfo>();
  for (let i = 0; i < rawLogs.length; i++) {
    const log = parseLog(rawLogs[i]);
    if (log === null || log.address.toLowerCase() !== safeLower) continue;
    const [t0, t1, t2] = log.topics;
    if (t0 === TOPIC_APPROVE_HASH && log.topics.length === 3 && t1 && t2) {
      const owner = topicAddress(t2);
      out.set(approvedHashSlot(owner, t1), { kind: 'ApprovedHash', owner, hash: t1 });
    } else if (t0 === TOPIC_SIGN_MSG && log.topics.length === 2 && t1) {
      out.set(signedMsgSlot(t1), { kind: 'SignedMessage', msgHash: t1 });
    }
  }
  return out;
}

function initialBalanceTargets(safe: Address, tx: Tx): Address[] {
  const seen = new Set<string>([safe.toLowerCase(), zeroAddress]);
  const out: Address[] = [];
  const push = (addr: Address) => {
    const low = addr.toLowerCase();
    if (!seen.has(low) && out.length < MAX_BALANCE_PROBES) {
      seen.add(low);
      out.push(getAddress(addr));
    }
  };
  push(tx.to);
  if (tx.operation === 1) {
    const batch = decodeBatch(tx.data);
    if (!('error' in batch)) for (const inner of batch.calls) push(inner.to);
  }
  return out;
}

function discoveredBalanceTargets(
  safe: Address, rawLogs: readonly unknown[], accessContracts: readonly Address[],
  already: readonly Address[], nftAssets: ReadonlySet<string>,
): Address[] {
  const seen = new Set<string>([
    safe.toLowerCase(), zeroAddress, ...NATIVE_LOG_ADDRESSES,
    ...already.map((a) => a.toLowerCase()), ...nftAssets,
  ]);
  const limit = MAX_BALANCE_PROBES - already.length;
  const out: Address[] = [];
  const push = (addr: Address) => {
    const low = addr.toLowerCase();
    if (!seen.has(low) && out.length < limit) { seen.add(low); out.push(addr); }
  };
  for (let i = 0; i < rawLogs.length && out.length < limit; i++) {
    const log = parseLog(rawLogs[i]);
    if (log !== null) push(log.address);
  }
  for (let i = 0; i < accessContracts.length && out.length < limit; i++) {
    const addr = accessContracts[i];
    if (addr !== undefined) push(addr);
  }
  return out;
}

function collectBalanceDeltas(
  targets: readonly Address[], beforeCalls: readonly Record<string, unknown>[],
  afterCalls: readonly Record<string, unknown>[], out: Map<Address, bigint>,
): void {
  for (let i = 0; i < targets.length; i++) {
    const [target, bCall, aCall] = [targets[i], beforeCalls[i], afterCalls[i]];
    if (target === undefined || bCall === undefined || aCall === undefined) continue;
    const [bWord, aWord] = [callReturnWord(bCall), callReturnWord(aCall)];
    if (bWord !== null && aWord !== null) out.set(target, BigInt(aWord) - BigInt(bWord));
  }
}

function reconcileAssetDeltas(
  logDeltas: readonly AssetDelta[], balanceDeltas: ReadonlyMap<Address, bigint>,
  nftAssets: ReadonlySet<string>, nativeDelta: bigint | null, pinned: boolean,
): AssetDelta[] {
  const merged = new Map<Address | 'native', { net: bigint; transfers: number }>();
  for (const d of logDeltas) merged.set(d.asset, { net: BigInt(d.delta), transfers: d.transfers });
  if (nativeDelta !== null) {
    if (nativeDelta === 0n && pinned) merged.delete('native');
    else if (nativeDelta !== 0n) {
      merged.set('native', { net: nativeDelta, transfers: merged.get('native')?.transfers ?? 0 });
    }
  }
  for (const [asset, net] of balanceDeltas) {
    if (nftAssets.has(asset.toLowerCase())) continue;
    if (net === 0n && pinned) merged.delete(asset);
    else if (net !== 0n) merged.set(asset, { net, transfers: merged.get(asset)?.transfers ?? 0 });
  }
  return sortAssetDeltas(merged);
}

function extractSimBlocks(result: unknown, expectedCounts: readonly number[]): SimBlock[] | null {
  if (!Array.isArray(result) || result.length !== expectedCounts.length) return null;
  const blocks: SimBlock[] = [];
  for (let i = 0; i < expectedCounts.length; i++) {
    const raw = result[i];
    if (!isObject(raw) || !Array.isArray(raw.calls) || raw.calls.length !== expectedCounts[i] ||
      !raw.calls.every(isObject)) return null;
    blocks.push({
      calls: raw.calls as Record<string, unknown>[],
      number: typeof raw.number === 'string' ? raw.number : undefined,
      timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : undefined,
    });
  }
  return blocks;
}

function classifyRpcError(code: number, message: string, fallback = message): SimulationDiff {
  if (code === -32601 || code === -32004 || UNSUPPORTED_SIM_RE.test(message)) {
    return { supported: false, reason: fallback };
  }
  if (code === 3 || (code <= -38000 && code >= -38099) || TX_EXEC_ERROR_RE.test(message)) {
    return { supported: true, status: 'error', reason: message };
  }
  return { supported: false, reason: fallback };
}

function classifyCliError(error: CliError): SimulationDiff {
  const match = JSON_RPC_ERR_RE.exec(error.message);
  return match === null
    ? { supported: false, reason: error.message }
    : classifyRpcError(Number(match[1]), match[2] ?? error.message, error.message);
}

const blockTagInfo = (blockNumber: string | undefined): { tag: string; pinned: boolean } =>
  blockNumber !== undefined && QUANTITY_RE.test(blockNumber) && BigInt(blockNumber) > 0n
    ? { tag: toHex(BigInt(blockNumber) - 1n), pinned: true }
    : { tag: 'latest', pinned: false };
const validTimestamp = (raw: string | undefined): string | undefined =>
  raw !== undefined && QUANTITY_RE.test(raw) ? raw : undefined;
const parseGasUsed = (raw: unknown): string =>
  typeof raw === 'string' && QUANTITY_RE.test(raw) ? BigInt(raw).toString() : '0';

function nonNativeLogSignatures(rawLogs: readonly unknown[]): string[] | null {
  const sigs: string[] = [];
  for (let i = 0; i < rawLogs.length; i++) {
    const log = parseLog(rawLogs[i]);
    if (log === null) return null;
    if (NATIVE_LOG_ADDRESSES.has(log.address.toLowerCase())) continue;
    sigs.push(`${log.address.toLowerCase()}|${log.topics.join(',')}|${log.data}`);
  }
  return sigs;
}

function logsMatch(pass1Raw: readonly unknown[], pass2Raw: unknown): boolean {
  if (!Array.isArray(pass2Raw)) return false;
  const a = nonNativeLogSignatures(pass1Raw);
  const b = nonNativeLogSignatures(pass2Raw);
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function simAndRevertSucceeded(err: unknown): boolean {
  if (typeof err !== 'string' || err.length === 0) return false;
  const match = /^execution reverted:\s*/i.exec(err);
  if (match === null) return false;
  const suffix = err.slice(match[0].length);
  if (suffix.startsWith('0x') && suffix.length >= 66 && TOPIC_RE.test(suffix.slice(0, 66))) {
    return BigInt(suffix.slice(0, 66)) === 1n;
  }
  if (suffix.length >= 32) {
    for (let i = 0; i < 31; i++) if (suffix.charCodeAt(i) !== 0) return false;
    return suffix.charCodeAt(31) === 1;
  }
  return false;
}

async function fetchAccessList(
  ep: RpcEndpoint, safe: Address, tx: Tx, blockTag: string, signal?: AbortSignal,
): Promise<AccessListResult> {
  const callObj: SimCall = tx.operation === 0
    ? { from: safe, to: tx.to, data: tx.data, ...(tx.value > 0n ? { value: toHex(tx.value) } : {}) }
    : {
      from: SIM_MODULE, to: safe,
      data: encodeFunctionData({
        abi: SAFE_STATE_ABI, functionName: 'simulateAndRevert', args: [tx.to, tx.data],
      }),
    };
  try {
    const ans = await rpc(ep, 'eth_createAccessList', [callObj, blockTag], signal);
    if ('error' in ans || !isObject(ans.result) || !Array.isArray(ans.result.accessList)) {
      return { ok: false, safeSlots: [], contracts: [] };
    }
    const hasErr = typeof ans.result.error === 'string' && ans.result.error.length > 0;
    if (tx.operation === 0 ? hasErr : !simAndRevertSucceeded(ans.result.error)) {
      return { ok: false, safeSlots: [], contracts: [] };
    }
    return parseAccessList(safe, tx.operation, ans.result.accessList);
  } catch (error) {
    if (signal?.aborted || !(error instanceof CliError)) throw error;
    return { ok: false, safeSlots: [], contracts: [] };
  }
}

function parseAccessList(safe: Address, operation: 0 | 1, entries: readonly unknown[]): AccessListResult {
  const safeLower = safe.toLowerCase();
  const excluded = new Set<string>(CORE_SLOT_SET);
  if (operation === 1) excluded.add(simModuleSlot());
  const slotSet = new Set<Hex>();
  const contractSet = new Set<string>();
  const contracts: Address[] = [];
  for (const item of entries) {
    if (!isObject(item) || typeof item.address !== 'string' ||
      !isAddress(item.address, { strict: false })) continue;
    const addr = getAddress(item.address);
    if (addr.toLowerCase() === safeLower) {
      if (!Array.isArray(item.storageKeys)) continue;
      for (const key of item.storageKeys) {
        if (typeof key !== 'string' || !TOPIC_RE.test(key)) continue;
        const low = key.toLowerCase() as Hex;
        if (!excluded.has(low)) slotSet.add(low);
      }
    } else if (!contractSet.has(addr.toLowerCase())) {
      contractSet.add(addr.toLowerCase());
      contracts.push(addr);
    }
  }
  return { ok: true, safeSlots: [...slotSet], contracts };
}

function planExtraSlots(
  before: SafeSnapshot, after: SafeSnapshot, changes: readonly GovernanceChange[],
  accessList: AccessListResult, eventSlots: ReadonlyMap<Hex, EventSlotInfo>,
): { slots: Hex[]; auditComplete: boolean } {
  const accounted = knownAccountedSlots(before, after, changes);
  const ordered = new Set<Hex>();
  for (const slot of eventSlots.keys()) {
    if (!accounted.has(slot)) ordered.add(slot);
  }
  for (const slot of accessList.safeSlots) {
    if (!accounted.has(slot)) ordered.add(slot);
  }
  const all = [...ordered];
  const auditComplete = accessList.ok && all.length <= MAX_STORAGE_PROBES;
  return { slots: all.slice(0, MAX_STORAGE_PROBES), auditComplete };
}

async function fetchPreSnapshot(
  ep: RpcEndpoint, safe: Address, initialTargets: readonly Address[],
  blockTag: string, blockTime: string | undefined, signal?: AbortSignal,
): Promise<{
  snapshot: SafeSnapshot; native: bigint | null; balCalls: Record<string, unknown>[];
} | null> {
  const coreCount = CORE_SAFE_SLOTS.length;
  try {
    const req = buildSnapshotRequest(safe, initialTargets, blockTime);
    const ans = await rpc(ep, 'eth_simulateV1', [req, blockTag], signal);
    if ('error' in ans) return null;
    const blocks = extractSimBlocks(ans.result, [2, 1 + coreCount + initialTargets.length]);
    if (blocks === null) return null;
    const [b0, b1] = blocks as [SimBlock, SimBlock];
    return {
      snapshot: parseSafeSnapshot(b0.calls, b1.calls.slice(1, 1 + coreCount)),
      native: decodeUintWord(b1.calls[0]!),
      balCalls: b1.calls.slice(1 + coreCount),
    };
  } catch (error) {
    if (signal?.aborted || !(error instanceof CliError)) throw error;
    return null;
  }
}

async function probeExtra(
  ep: RpcEndpoint, safe: Address, tx: Tx, slots: readonly Hex[], balTargets: readonly Address[],
  blockTag: string, blockTime: string | undefined, b1Time: string | undefined,
  pass1Logs: readonly unknown[], signal?: AbortSignal,
): Promise<{
  ok: boolean; beforeSlots: Record<string, unknown>[]; afterSlots: Record<string, unknown>[];
  beforeBals: Record<string, unknown>[]; afterBals: Record<string, unknown>[];
}> {
  const fail = { ok: false, beforeSlots: [], afterSlots: [], beforeBals: [], afterBals: [] };
  const extraCount = slots.length + balTargets.length;
  try {
    const preReq = buildExtraSnapshotRequest(safe, slots, balTargets, b1Time ?? blockTime);
    const p2Req = buildPass2Request(safe, tx, slots, balTargets, blockTime);
    const [preAns, p2Ans] = [
      await rpc(ep, 'eth_simulateV1', [preReq, blockTag], signal),
      await rpc(ep, 'eth_simulateV1', [p2Req, blockTag], signal),
    ];
    if ('error' in preAns || 'error' in p2Ans) return fail;
    const preBlocks = extractSimBlocks(preAns.result, [extraCount]);
    const p2Blocks = extractSimBlocks(p2Ans.result, [1, extraCount]);
    if (preBlocks === null || p2Blocks === null) return fail;
    const targetCall = p2Blocks[0]!.calls[0]!;
    if (!callSucceeded(targetCall, tx.operation) || !logsMatch(pass1Logs, targetCall.logs)) {
      return fail;
    }
    return {
      ok: true,
      beforeSlots: preBlocks[0]!.calls.slice(0, slots.length),
      afterSlots: p2Blocks[1]!.calls.slice(0, slots.length),
      beforeBals: preBlocks[0]!.calls.slice(slots.length),
      afterBals: p2Blocks[1]!.calls.slice(slots.length),
    };
  } catch (error) {
    if (signal?.aborted || !(error instanceof CliError)) throw error;
    return fail;
  }
}

function diffExtraSlots(
  slots: readonly Hex[], beforeCalls: readonly Record<string, unknown>[],
  afterCalls: readonly Record<string, unknown>[], eventSlots: ReadonlyMap<Hex, EventSlotInfo>,
  changes: GovernanceChange[],
): boolean {
  let ok = true;
  for (let i = 0; i < slots.length; i++) {
    const [slot, bCall, aCall] = [slots[i], beforeCalls[i], afterCalls[i]];
    if (slot === undefined || bCall === undefined || aCall === undefined) { ok = false; continue; }
    const [bWord, aWord] = [callReturnWord(bCall), callReturnWord(aCall)];
    if (bWord === null || aWord === null) { ok = false; continue; }
    if (bWord === aWord) continue;
    const info = eventSlots.get(slot);
    if (info?.kind === 'ApprovedHash' && aWord !== ZERO_WORD) {
      changes.push({ kind: 'ApprovedHash', owner: info.owner, hash: info.hash });
    } else if (info?.kind === 'SignedMessage' && aWord !== ZERO_WORD) {
      changes.push({ kind: 'SignedMessage', msgHash: info.msgHash });
    } else {
      changes.push({ kind: 'ChangedStorage', slot, before: bWord, after: aWord });
    }
  }
  return ok;
}

function emptySnapshot(): SafeSnapshot {
  return {
    owners: null, threshold: null, nonce: null, modules: null,
    singleton: null, guard: null, moduleGuard: null, fallbackHandler: null,
  };
}

function safeInfraAddresses(before: SafeSnapshot, after: SafeSnapshot): Set<string> {
  const set = new Set<string>();
  for (const snap of [before, after]) {
    for (const addr of [snap.singleton, snap.guard, snap.moduleGuard, snap.fallbackHandler]) {
      if (addr !== null && addr !== zeroAddress) set.add(addr.toLowerCase());
    }
  }
  return set;
}

async function auditSuccessExtras(
  ep: RpcEndpoint, safe: Address, tx: Tx, beforeSnap: SafeSnapshot, afterSnap: SafeSnapshot,
  rawLogs: readonly unknown[], truncatedLogs: boolean, nftAssets: ReadonlySet<string>,
  initialTargets: readonly Address[], parentTag: string, blockTime: string | undefined,
  b1Time: string | undefined, governanceChanges: GovernanceChange[],
  balanceDeltas: Map<Address, bigint>, signal?: AbortSignal,
): Promise<boolean> {
  const accessList = await fetchAccessList(ep, safe, tx, parentTag, signal);
  const eventSlots = truncatedLogs ? new Map<Hex, EventSlotInfo>() : extractEventSlots(safe, rawLogs);
  const planned = planExtraSlots(beforeSnap, afterSnap, governanceChanges, accessList, eventSlots);
  let storageOk = planned.auditComplete;
  const infra = safeInfraAddresses(beforeSnap, afterSnap);
  const candidateContracts = accessList.contracts.filter((a) => !infra.has(a.toLowerCase()));
  const extraBals = truncatedLogs
    ? [] : discoveredBalanceTargets(safe, rawLogs, candidateContracts, initialTargets, nftAssets);
  if (planned.slots.length > 0 || extraBals.length > 0) {
    const p2 = await probeExtra(
      ep, safe, tx, planned.slots, extraBals, parentTag, blockTime, b1Time, rawLogs, signal,
    );
    if (p2.ok) {
      if (extraBals.length > 0) {
        collectBalanceDeltas(extraBals, p2.beforeBals, p2.afterBals, balanceDeltas);
      }
      if (planned.slots.length > 0) {
        storageOk = diffExtraSlots(
          planned.slots, p2.beforeSlots, p2.afterSlots, eventSlots, governanceChanges,
        ) && storageOk;
      }
    } else if (planned.slots.length > 0) {
      storageOk = false;
    }
  }
  if (!storageOk) {
    governanceChanges.push({ kind: 'StateUnreadable', field: 'storage' });
    return false;
  }
  return true;
}

/** Runs 2-block eth_simulateV1 with zero pre-calls, raw SLOAD state diffs, STATICCALL balanceOf,
 * and eth_createAccessList storage auditing. */
export async function simulateDiff(
  ep: RpcEndpoint, safe: Address, tx: Tx, signal?: AbortSignal,
): Promise<SimulationDiff> {
  const initialTargets = initialBalanceTargets(safe, tx);
  const coreCount = CORE_SAFE_SLOTS.length;
  let answer: Awaited<ReturnType<typeof rpc>>;
  try {
    answer = await rpc(
      ep, 'eth_simulateV1', [buildSimulateRequest(safe, tx, initialTargets), 'latest'], signal,
    );
  } catch (error) {
    if (signal?.aborted || !(error instanceof CliError)) throw error;
    return classifyCliError(error);
  }
  if ('error' in answer) return classifyRpcError(answer.error.code, answer.error.message);
  const blocks = extractSimBlocks(answer.result, [3, 1 + coreCount + initialTargets.length]);
  if (blocks === null) return { supported: false, reason: 'unexpected eth_simulateV1 response' };
  const [b0, b1] = blocks as [SimBlock, SimBlock];
  const { tag: parentTag, pinned } = blockTagInfo(b0.number);
  const blockTime = validTimestamp(b0.timestamp);
  const b1Time = validTimestamp(b1.timestamp);
  const targetRes = b0.calls[0]!;
  const afterSnap = parseSafeSnapshot(b0.calls.slice(1, 3), b1.calls.slice(1, 1 + coreCount));
  const afterNative = decodeUintWord(b1.calls[0]!);
  const pre = await fetchPreSnapshot(ep, safe, initialTargets, parentTag, blockTime, signal);
  const beforeSnap = pre?.snapshot ?? emptySnapshot();
  const gov = diffSafeSnapshots(beforeSnap, afterSnap);
  const governanceChanges = gov.governanceChanges;
  let stateVerified = pre !== null && gov.stateVerified;
  const gasUsed = parseGasUsed(targetRes.gasUsed);
  const status = callSucceeded(targetRes, tx.operation) ? 'success' : 'reverted';
  const rawLogs = Array.isArray(targetRes.logs) ? targetRes.logs : [];
  const decoded = decodeSimLogs(safe, rawLogs);
  const nftAssets = decoded.truncatedLogs
    ? new Set<string>() : new Set(decoded.nftTransfers.map((n) => n.asset.toLowerCase()));
  const balanceDeltas = new Map<Address, bigint>();
  if (pre !== null) {
    collectBalanceDeltas(initialTargets, pre.balCalls, b1.calls.slice(1 + coreCount), balanceDeltas);
  }
  const nativeDelta = pre?.native !== null && pre?.native !== undefined && afterNative !== null
    ? afterNative - pre.native : null;
  if (status === 'success') {
    const extraOk = await auditSuccessExtras(ep, safe, tx, beforeSnap, afterSnap, rawLogs,
      decoded.truncatedLogs, nftAssets, initialTargets, parentTag, blockTime, b1Time,
      governanceChanges, balanceDeltas, signal);
    stateVerified = stateVerified && extraOk;
  }
  if (decoded.truncatedLogs) {
    return {
      supported: true, status: 'truncated', complete: false, gasUsed,
      logCount: decoded.logCount, truncatedLogs: true,
      reason: `${decoded.logCount} logs exceeded limit of ${MAX_SIM_LOGS}; log-based asset ` +
        'deltas and approvals omitted to avoid hiding effects after the limit',
      governanceChanges, stateVerified,
    };
  }
  return {
    supported: true, status, complete: true, gasUsed, logCount: decoded.logCount,
    truncatedLogs: false,
    assetDeltas: reconcileAssetDeltas(
      decoded.assetDeltas, balanceDeltas, nftAssets, nativeDelta, pinned && pre !== null,
    ),
    nftTransfers: decoded.nftTransfers, erc1155Transfers: decoded.erc1155Transfers,
    approvals: decoded.approvals, governanceChanges, stateVerified,
  };
}

function formatGovChange(c: GovernanceChange): string {
  if ('singleton' in c) return `${c.kind} ${c.singleton}`;
  if ('owner' in c && 'hash' in c) return `${c.kind} ${c.hash} by ${c.owner}`;
  if ('owner' in c) return `${c.kind} ${c.owner}`;
  if ('threshold' in c) return `${c.kind} ${c.threshold}`;
  if ('nonce' in c) return `${c.kind} ${c.nonce}`;
  if ('module' in c) return `${c.kind} ${c.module}`;
  if ('guard' in c) return `${c.kind} ${c.guard}`;
  if ('handler' in c) return `${c.kind} ${c.handler}`;
  if ('msgHash' in c) return `${c.kind} ${c.msgHash}`;
  if ('slot' in c) return `${c.kind} ${c.slot}: ${c.before} -> ${c.after}`;
  return `${c.kind} ${c.field}`;
}

const formatSignedDelta = (delta: string): string =>
  delta.startsWith('-') || delta === '0' ? delta : `+${delta}`;

/** Formats a SimulationDiff as concise human-readable lines for CLI output. */
export function formatSimulationDiff(diff: SimulationDiff): string[] {
  if (!diff.supported) return [`Simulated diff (eth_simulateV1): unavailable (${diff.reason})`];
  if (diff.status === 'error') return [`Simulated effects (eth_simulateV1) [FAILED]: ${diff.reason}`];
  const statePart = diff.stateVerified ? '' : ' (partial Safe state verification)';
  if (diff.status === 'truncated') {
    return [
      `Simulated effects (eth_simulateV1) [INCOMPLETE]: ${diff.reason}${statePart}`,
      ...diff.governanceChanges.map((c) => `  governance ${formatGovChange(c)}`),
    ];
  }
  const nftPart = diff.nftTransfers.length > 0 ? `, ${diff.nftTransfers.length} NFT transfer(s)` : '';
  const erc1155Part = diff.erc1155Transfers.length > 0
    ? `, ${diff.erc1155Transfers.length} ERC-1155 transfer(s)` : '';
  const revPart = diff.status === 'reverted' ? ' [REVERTED]' : '';
  const head = `Simulated effects (eth_simulateV1)${revPart}: ${diff.assetDeltas.length} ` +
    `asset delta(s), ${diff.approvals.length} approval(s), ` +
    `${diff.governanceChanges.length} governance change(s)${nftPart}${erc1155Part}${statePart}`;
  return [
    head,
    ...diff.assetDeltas.map((d) => `  asset ${d.asset}: ${formatSignedDelta(d.delta)} ` +
      (d.transfers > 0 ? `(${d.transfers} transfer(s))` : '(balance change)')),
    ...diff.nftTransfers.map((n) => `  nft ${n.asset} #${n.tokenId}: ${n.from} -> ${n.to}`),
    ...diff.erc1155Transfers.map((t) =>
      `  erc1155 ${t.asset} #${t.tokenId} x${t.amount}: ${t.from} -> ${t.to}`),
    ...diff.approvals.map((a) => `  approval ${a.asset} spender ${a.spender}: ${a.amount}` +
      (a.via ? ` via ${a.via}` : '') + (a.unlimited ? ' (UNLIMITED)' : '')),
    ...diff.governanceChanges.map((c) => `  governance ${formatGovChange(c)}`),
  ];
}
