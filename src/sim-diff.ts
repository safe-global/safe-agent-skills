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
const REVERT_PREFIX_RE = /^execution reverted:\s*/i;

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
type PreSnapshot = {
  snapshot: SafeSnapshot; native: bigint | null; balCalls: Record<string, unknown>[];
};
type ProbeExtraResult = {
  ok: boolean; beforeSlots: Record<string, unknown>[]; afterSlots: Record<string, unknown>[];
  beforeBals: Record<string, unknown>[]; afterBals: Record<string, unknown>[];
};
type ProbeExtraOpts = {
  ep: RpcEndpoint; safe: Address; tx: Tx; slots: readonly Hex[]; balTargets: readonly Address[];
  blockTag: string; blockTime: string | undefined; b1Time: string | undefined;
  pass1Logs: readonly unknown[]; signal?: AbortSignal;
};
type PreSnapshotOpts = {
  ep: RpcEndpoint; safe: Address; initialTargets: readonly Address[];
  blockTag: string; blockTime: string | undefined; signal?: AbortSignal;
};
type AuditExtrasOpts = {
  ep: RpcEndpoint; safe: Address; tx: Tx; beforeSnap: SafeSnapshot; afterSnap: SafeSnapshot;
  rawLogs: readonly unknown[]; truncatedLogs: boolean; nftAssets: ReadonlySet<string>;
  initialTargets: readonly Address[]; parentTag: string; blockTime: string | undefined;
  b1Time: string | undefined; governanceChanges: GovernanceChange[];
  balanceDeltas: Map<Address, bigint>; signal?: AbortSignal;
};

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

function parseTopics(raw: unknown): Hex[] | null {
  if (!Array.isArray(raw)) return null;
  const topics: Hex[] = [];
  for (const t of raw) {
    if (typeof t !== 'string' || !TOPIC_RE.test(t)) return null;
    topics.push(t.toLowerCase() as Hex);
  }
  return topics;
}

function isValidLogFields(raw: unknown): raw is { address: string; data: string; topics: unknown } {
  if (!isObject(raw)) return false;
  return typeof raw.address === 'string' && typeof raw.data === 'string'
    && isAddress(raw.address, { strict: false }) && HEX_RE.test(raw.data);
}

function parseLog(raw: unknown): ParsedLog | null {
  if (!isValidLogFields(raw)) return null;
  const topics = parseTopics(raw.topics);
  if (topics === null) return null;
  return { address: getAddress(raw.address), topics, data: raw.data.toLowerCase() as Hex };
}

function addDelta(acc: Acc, asset: Address | 'native', diff: bigint): void {
  const cur = acc.deltas.get(asset) ?? { net: 0n, transfers: 0 };
  cur.net += diff;
  cur.transfers += 1;
  acc.deltas.set(asset, cur);
}

function recordFungibleTransfer(
  acc: Acc, log: ParsedLog, fromSafe: boolean, toSafe: boolean,
): void {
  if (log.topics.length !== 3 || fromSafe === toSafe) return;
  const amount = dataWord(log.data, 0);
  if (amount === null || amount === 0n) return;
  const asset: Address | 'native' =
    NATIVE_LOG_ADDRESSES.has(log.address.toLowerCase()) ? 'native' : log.address;
  addDelta(acc, asset, toSafe ? amount : -amount);
}

function recordTransfer(acc: Acc, safeLower: string, log: ParsedLog): void {
  const [, t1, t2, t3] = log.topics;
  if (t1 === undefined || t2 === undefined) return;
  const [from, to] = [topicAddress(t1), topicAddress(t2)];
  const [fromSafe, toSafe] = [from.toLowerCase() === safeLower, to.toLowerCase() === safeLower];
  if (!fromSafe && !toSafe) return;
  if (t3 !== undefined && log.topics.length === 4) {
    acc.nftTransfers.push({ asset: log.address, from, to, tokenId: BigInt(t3).toString() });
    return;
  }
  recordFungibleTransfer(acc, log, fromSafe, toSafe);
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

function decodeBatchParams(data: Hex): [readonly bigint[], readonly bigint[]] | null {
  try {
    const [ids, values] = decodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], data);
    return ids.length === values.length ? [ids, values] : null;
  } catch { return null; }
}

function pushErc1155BatchItem(
  acc: Acc, asset: Address, pair: [Address, Address], id: bigint | undefined, val: bigint | undefined,
): void {
  if (id !== undefined && val !== undefined && val > 0n) {
    acc.erc1155Transfers.push({
      asset, from: pair[0], to: pair[1], tokenId: id.toString(), amount: val.toString(),
    });
  }
}

function recordErc1155Batch(acc: Acc, safeLower: string, log: ParsedLog): void {
  const pair = erc1155Endpoints(log, safeLower);
  const decoded = pair === null ? null : decodeBatchParams(log.data);
  if (pair === null || decoded === null) return;
  const [ids, values] = decoded;
  if (acc.erc1155Transfers.length + ids.length > MAX_SIM_LOGS) { acc.overflow = true; return; }
  for (let i = 0; i < ids.length; i++) {
    pushErc1155BatchItem(acc, log.address, pair, ids[i], values[i]);
  }
}

function validPermit2Payload(log: ParsedLog): [bigint, bigint] | null {
  const [amount, expiration] = [dataWord(log.data, 0), dataWord(log.data, 1)];
  if (amount === null || expiration === null) return null;
  if (log.topics[0] === TOPIC_PERMIT2_PERMIT && dataWord(log.data, 2) === null) return null;
  return [amount, expiration];
}

function recordPermit2Approval(acc: Acc, safeLower: string, log: ParsedLog): void {
  const [, t1, t2, t3] = log.topics;
  if (log.topics.length !== 4 || !t1 || !t2 || !t3) return;
  if (topicAddress(t1).toLowerCase() !== safeLower) return;
  const payload = validPermit2Payload(log);
  if (payload === null) return;
  const [amount, expiration] = payload;
  acc.approvals.push({
    asset: topicAddress(t2), spender: topicAddress(t3), amount: amount.toString(),
    unlimited: amount >= UNLIMITED_160, via: log.address, expiration: expiration.toString(),
  });
}

function recordStandardApproval(acc: Acc, log: ParsedLog, spender: Address): void {
  const word = log.topics.length === 3 ? dataWord(log.data, 0) : null;
  if (word === null) return;
  if (log.topics[0] === TOPIC_APPROVAL) {
    acc.approvals.push({
      asset: log.address, spender, amount: word.toString(),
      unlimited: word >= UNLIMITED_MIN || word === UNLIMITED_96,
    });
    return;
  }
  const approved = word !== 0n;
  acc.approvals.push({
    asset: log.address, spender, amount: approved ? 'all' : 'revoked', unlimited: approved,
  });
}

function recordApproval(acc: Acc, safeLower: string, log: ParsedLog): void {
  const [t0, t1, t2, t3] = log.topics;
  if (!t1 || !t2 || topicAddress(t1).toLowerCase() !== safeLower) return;
  const spender = topicAddress(t2);
  if (t0 === TOPIC_APPROVAL && log.topics.length === 4 && t3 !== undefined) {
    const id = `#${BigInt(t3).toString()}`;
    acc.approvals.push({
      asset: log.address, spender, amount: spender === zeroAddress ? `${id} (revoked)` : id,
      unlimited: false,
    });
    return;
  }
  recordStandardApproval(acc, log, spender);
}

const LOG_HANDLERS = new Map<string, (acc: Acc, safeLower: string, log: ParsedLog) => void>([
  [TOPIC_TRANSFER, recordTransfer],
  [TOPIC_TRANSFER_SINGLE, recordErc1155Single],
  [TOPIC_TRANSFER_BATCH, recordErc1155Batch],
  [TOPIC_APPROVAL, recordApproval],
  [TOPIC_APPROVAL_ALL, recordApproval],
  [TOPIC_PERMIT2_APPROVAL, recordPermit2Approval],
  [TOPIC_PERMIT2_PERMIT, recordPermit2Approval],
]);

const sortAssetDeltas = (deltas: Acc['deltas']): AssetDelta[] =>
  [...deltas.entries()]
    .sort(([a], [b]) => (a === 'native' ? -1 : b === 'native' ? 1 : a.localeCompare(b)))
    .map(([asset, { net, transfers }]) => ({ asset, delta: net.toString(), transfers }));

function processLog(acc: Acc, safeLower: string, raw: unknown): void {
  const log = parseLog(raw);
  const t0 = log?.topics[0];
  if (log === null || t0 === undefined) return;
  LOG_HANDLERS.get(t0)?.(acc, safeLower, log);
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
    singleton: decodeAddressWord(cSingleton), threshold: decodeUintWord(cThreshold),
    nonce: decodeUintWord(cNonce), guard: decodeAddressWord(cGuard),
    moduleGuard: decodeAddressWord(cModGuard), fallbackHandler: decodeAddressWord(cFallback),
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

function diffOwners(
  changes: GovernanceChange[], before: Address[] | null, after: Address[] | null,
): boolean {
  if (before !== null && after !== null) {
    changes.push(...diffAddressSet(before, after,
      (owner) => ({ kind: 'AddedOwner', owner }), (owner) => ({ kind: 'RemovedOwner', owner })));
    return true;
  }
  if (before !== null) changes.push({ kind: 'StateUnreadable', field: 'owners' });
  return false;
}

function diffModules(
  changes: GovernanceChange[], before: ModulePage | null, after: ModulePage | null,
): boolean {
  if (before !== null && after !== null && before.complete && after.complete) {
    changes.push(...diffAddressSet(before.list, after.list,
      (module) => ({ kind: 'EnabledModule', module }),
      (module) => ({ kind: 'DisabledModule', module })));
    return true;
  }
  if (before !== null) changes.push({ kind: 'StateUnreadable', field: 'modules' });
  return false;
}

function diffSafeSnapshots(before: SafeSnapshot, after: SafeSnapshot): {
  governanceChanges: GovernanceChange[]; stateVerified: boolean;
} {
  const changes: GovernanceChange[] = [];
  let ok = diffSlotField(changes, 'singleton', before.singleton, after.singleton,
    (singleton) => ({ kind: 'ChangedSingleton', singleton }));
  ok = diffOwners(changes, before.owners, after.owners) && ok;
  ok = diffUintField(changes, 'threshold', before.threshold, after.threshold,
    (threshold) => ({ kind: 'ChangedThreshold', threshold })) && ok;
  ok = diffUintField(changes, 'nonce', before.nonce, after.nonce,
    (nonce) => ({ kind: 'ChangedNonce', nonce })) && ok;
  ok = diffModules(changes, before.modules, after.modules) && ok;
  ok = diffSlotField(changes, 'guard', before.guard, after.guard,
    (guard) => ({ kind: 'ChangedGuard', guard })) && ok;
  ok = diffSlotField(changes, 'moduleGuard', before.moduleGuard, after.moduleGuard,
    (guard) => ({ kind: 'ChangedModuleGuard', guard })) && ok;
  ok = diffSlotField(changes, 'fallbackHandler', before.fallbackHandler, after.fallbackHandler,
    (handler) => ({ kind: 'ChangedFallbackHandler', handler })) && ok;
  return { governanceChanges: changes, stateVerified: ok };
}

function addMappingSlots(out: Set<string>, addrs: readonly Address[], baseSlot: bigint): void {
  for (const addr of [SENTINEL, ...addrs]) out.add(mappingSlot(addr, baseSlot));
}

const hasKind = (changes: readonly GovernanceChange[], kind: GovernanceChange['kind']) =>
  changes.some((c) => c.kind === kind);

function addOwnerAccountedSlots(
  accounted: Set<string>, before: SafeSnapshot, after: SafeSnapshot,
  changes: readonly GovernanceChange[],
): void {
  const changed = hasKind(changes, 'AddedOwner') || hasKind(changes, 'RemovedOwner');
  if (!changed || before.owners === null || after.owners === null) return;
  accounted.add(SLOT_OWNER_COUNT);
  addMappingSlots(accounted, [...before.owners, ...after.owners], OWNERS_MAP_SLOT);
}

function addModuleAccountedSlots(
  accounted: Set<string>, before: SafeSnapshot, after: SafeSnapshot,
  changes: readonly GovernanceChange[],
): void {
  const changed = hasKind(changes, 'EnabledModule') || hasKind(changes, 'DisabledModule');
  if (!changed || !before.modules?.complete || !after.modules?.complete) return;
  addMappingSlots(accounted, [...before.modules.list, ...after.modules.list], MODULES_MAP_SLOT);
}

function knownAccountedSlots(
  before: SafeSnapshot, after: SafeSnapshot, changes: readonly GovernanceChange[],
): Set<string> {
  const accounted = new Set<string>(CORE_SLOT_SET);
  if (hasKind(changes, 'ChangedSingleton')) return accounted;
  addOwnerAccountedSlots(accounted, before, after, changes);
  addModuleAccountedSlots(accounted, before, after, changes);
  return accounted;
}

function recordEventSlot(out: Map<Hex, EventSlotInfo>, log: ParsedLog): void {
  const [t0, t1, t2] = log.topics;
  if (t0 === TOPIC_APPROVE_HASH && log.topics.length === 3 && t1 && t2) {
    const owner = topicAddress(t2);
    out.set(approvedHashSlot(owner, t1), { kind: 'ApprovedHash', owner, hash: t1 });
  } else if (t0 === TOPIC_SIGN_MSG && log.topics.length === 2 && t1) {
    out.set(signedMsgSlot(t1), { kind: 'SignedMessage', msgHash: t1 });
  }
}

function extractEventSlots(safe: Address, rawLogs: readonly unknown[]): Map<Hex, EventSlotInfo> {
  const safeLower = safe.toLowerCase();
  const out = new Map<Hex, EventSlotInfo>();
  for (let i = 0; i < rawLogs.length; i++) {
    const log = parseLog(rawLogs[i]);
    if (log !== null && log.address.toLowerCase() === safeLower) recordEventSlot(out, log);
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

function applySingleDelta(
  merged: Map<Address | 'native', { net: bigint; transfers: number }>,
  asset: Address | 'native', net: bigint, pinned: boolean,
): void {
  if (net === 0n && pinned) { merged.delete(asset); return; }
  if (net !== 0n) merged.set(asset, { net, transfers: merged.get(asset)?.transfers ?? 0 });
}

function reconcileAssetDeltas(
  logDeltas: readonly AssetDelta[], balanceDeltas: ReadonlyMap<Address, bigint>,
  nftAssets: ReadonlySet<string>, nativeDelta: bigint | null, pinned: boolean,
): AssetDelta[] {
  const merged = new Map<Address | 'native', { net: bigint; transfers: number }>();
  for (const d of logDeltas) merged.set(d.asset, { net: BigInt(d.delta), transfers: d.transfers });
  if (nativeDelta !== null) applySingleDelta(merged, 'native', nativeDelta, pinned);
  for (const [asset, net] of balanceDeltas) {
    if (!nftAssets.has(asset.toLowerCase())) applySingleDelta(merged, asset, net, pinned);
  }
  return sortAssetDeltas(merged);
}

function parseSimBlock(raw: unknown, expectedCalls: number): SimBlock | null {
  if (!isObject(raw) || !Array.isArray(raw.calls) || raw.calls.length !== expectedCalls) return null;
  if (!raw.calls.every(isObject)) return null;
  return {
    calls: raw.calls as Record<string, unknown>[],
    number: typeof raw.number === 'string' ? raw.number : undefined,
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : undefined,
  };
}

function extractSimBlocks(result: unknown, expectedCounts: readonly number[]): SimBlock[] | null {
  if (!Array.isArray(result) || result.length !== expectedCounts.length) return null;
  const blocks: SimBlock[] = [];
  for (let i = 0; i < expectedCounts.length; i++) {
    const count = expectedCounts[i];
    const parsed = count === undefined ? null : parseSimBlock(result[i], count);
    if (parsed === null) return null;
    blocks.push(parsed);
  }
  return blocks;
}

const isUnsupportedSimError = (code: number, message: string): boolean =>
  code === -32601 || code === -32004 || UNSUPPORTED_SIM_RE.test(message);

const isTxExecError = (code: number, message: string): boolean =>
  code === 3 || (code <= -38000 && code >= -38099) || TX_EXEC_ERROR_RE.test(message);

function classifyRpcError(code: number, message: string, fallback = message): SimulationDiff {
  if (isUnsupportedSimError(code, message)) return { supported: false, reason: fallback };
  if (isTxExecError(code, message)) return { supported: true, status: 'error', reason: message };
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

function isOneWordAscii(suffix: string): boolean {
  if (suffix.length < 32) return false;
  for (let i = 0; i < 31; i++) if (suffix.charCodeAt(i) !== 0) return false;
  return suffix.charCodeAt(31) === 1;
}

function simAndRevertSucceeded(err: unknown): boolean {
  if (typeof err !== 'string' || err.length === 0) return false;
  const match = REVERT_PREFIX_RE.exec(err);
  if (match === null) return false;
  const suffix = err.slice(match[0].length);
  if (suffix.startsWith('0x') && suffix.length >= 66 && TOPIC_RE.test(suffix.slice(0, 66))) {
    return BigInt(suffix.slice(0, 66)) === 1n;
  }
  return isOneWordAscii(suffix);
}

const emptyAccessList = (): AccessListResult => ({ ok: false, safeSlots: [], contracts: [] });

function accessListCallObject(safe: Address, tx: Tx): SimCall {
  if (tx.operation === 0) {
    const call: SimCall = { from: safe, to: tx.to, data: tx.data };
    if (tx.value > 0n) call.value = toHex(tx.value);
    return call;
  }
  return {
    from: SIM_MODULE, to: safe,
    data: encodeFunctionData({
      abi: SAFE_STATE_ABI, functionName: 'simulateAndRevert', args: [tx.to, tx.data],
    }),
  };
}

function isValidAccessListResult(operation: 0 | 1, result: Record<string, unknown>): boolean {
  const hasErr = typeof result.error === 'string' && result.error.length > 0;
  return operation === 0 ? !hasErr : simAndRevertSucceeded(result.error);
}

function parseAccessListResponse(
  safe: Address, operation: 0 | 1, ans: Awaited<ReturnType<typeof rpc>>,
): AccessListResult {
  if ('error' in ans || !isObject(ans.result) || !Array.isArray(ans.result.accessList)) {
    return emptyAccessList();
  }
  if (!isValidAccessListResult(operation, ans.result)) return emptyAccessList();
  return parseAccessList(safe, operation, ans.result.accessList);
}

async function fetchAccessList(
  ep: RpcEndpoint, safe: Address, tx: Tx, blockTag: string, signal?: AbortSignal,
): Promise<AccessListResult> {
  try {
    const callObj = accessListCallObject(safe, tx);
    const ans = await rpc(ep, 'eth_createAccessList', [callObj, blockTag], signal);
    return parseAccessListResponse(safe, tx.operation, ans);
  } catch (error) {
    if (signal?.aborted || !(error instanceof CliError)) throw error;
    return emptyAccessList();
  }
}

function collectSafeKeys(rawKeys: unknown, excluded: ReadonlySet<string>, out: Set<Hex>): void {
  if (!Array.isArray(rawKeys)) return;
  for (const key of rawKeys) {
    if (typeof key !== 'string' || !TOPIC_RE.test(key)) continue;
    const low = key.toLowerCase() as Hex;
    if (!excluded.has(low)) out.add(low);
  }
}

function parseAccessList(
  safe: Address, operation: 0 | 1, entries: readonly unknown[],
): AccessListResult {
  const safeLower = safe.toLowerCase();
  const excluded = new Set<string>(CORE_SLOT_SET);
  if (operation === 1) excluded.add(simModuleSlot());
  const slotSet = new Set<Hex>();
  const contractSet = new Set<string>();
  const contracts: Address[] = [];
  for (const item of entries) {
    if (!isObject(item) || typeof item.address !== 'string') continue;
    if (!isAddress(item.address, { strict: false })) continue;
    const addr = getAddress(item.address);
    const low = addr.toLowerCase();
    if (low === safeLower) collectSafeKeys(item.storageKeys, excluded, slotSet);
    else if (!contractSet.has(low)) { contractSet.add(low); contracts.push(addr); }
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

function parsePreSnapshotResponse(
  ans: Awaited<ReturnType<typeof rpc>>, targetCount: number,
): PreSnapshot | null {
  if ('error' in ans) return null;
  const coreCount = CORE_SAFE_SLOTS.length;
  const [b0, b1] = extractSimBlocks(ans.result, [2, 1 + coreCount + targetCount]) ?? [];
  const nativeCall = b1?.calls[0];
  if (b0 === undefined || b1 === undefined || nativeCall === undefined) return null;
  return {
    snapshot: parseSafeSnapshot(b0.calls, b1.calls.slice(1, 1 + coreCount)),
    native: decodeUintWord(nativeCall),
    balCalls: b1.calls.slice(1 + coreCount),
  };
}

async function fetchPreSnapshot(opts: PreSnapshotOpts): Promise<PreSnapshot | null> {
  try {
    const req = buildSnapshotRequest(opts.safe, opts.initialTargets, opts.blockTime);
    const ans = await rpc(opts.ep, 'eth_simulateV1', [req, opts.blockTag], opts.signal);
    return parsePreSnapshotResponse(ans, opts.initialTargets.length);
  } catch (error) {
    if (opts.signal?.aborted || !(error instanceof CliError)) throw error;
    return null;
  }
}

const failedProbeExtra = (): ProbeExtraResult => ({
  ok: false, beforeSlots: [], afterSlots: [], beforeBals: [], afterBals: [],
});

function isPass2Consistent(
  pre0: SimBlock | undefined, p2b0: SimBlock | undefined, p2b1: SimBlock | undefined,
  opts: ProbeExtraOpts,
): pre0 is SimBlock {
  const targetCall = p2b0?.calls[0];
  if (pre0 === undefined || p2b1 === undefined || targetCall === undefined) return false;
  return callSucceeded(targetCall, opts.tx.operation) && logsMatch(opts.pass1Logs, targetCall.logs);
}

function parseProbeExtraResponse(
  preAns: Awaited<ReturnType<typeof rpc>>, p2Ans: Awaited<ReturnType<typeof rpc>>,
  opts: ProbeExtraOpts,
): ProbeExtraResult {
  if ('error' in preAns || 'error' in p2Ans) return failedProbeExtra();
  const extraCount = opts.slots.length + opts.balTargets.length;
  const [pre0] = extractSimBlocks(preAns.result, [extraCount]) ?? [];
  const [p2b0, p2b1] = extractSimBlocks(p2Ans.result, [1, extraCount]) ?? [];
  if (!isPass2Consistent(pre0, p2b0, p2b1, opts) || p2b1 === undefined) return failedProbeExtra();
  return {
    ok: true,
    beforeSlots: pre0.calls.slice(0, opts.slots.length),
    afterSlots: p2b1.calls.slice(0, opts.slots.length),
    beforeBals: pre0.calls.slice(opts.slots.length),
    afterBals: p2b1.calls.slice(opts.slots.length),
  };
}

async function probeExtra(opts: ProbeExtraOpts): Promise<ProbeExtraResult> {
  try {
    const preReq = buildExtraSnapshotRequest(
      opts.safe, opts.slots, opts.balTargets, opts.b1Time ?? opts.blockTime,
    );
    const p2Req = buildPass2Request(
      opts.safe, opts.tx, opts.slots, opts.balTargets, opts.blockTime,
    );
    const preAns = await rpc(opts.ep, 'eth_simulateV1', [preReq, opts.blockTag], opts.signal);
    const p2Ans = await rpc(opts.ep, 'eth_simulateV1', [p2Req, opts.blockTag], opts.signal);
    return parseProbeExtraResponse(preAns, p2Ans, opts);
  } catch (error) {
    if (opts.signal?.aborted || !(error instanceof CliError)) throw error;
    return failedProbeExtra();
  }
}

function recordSlotChange(
  slot: Hex, bWord: Hex, aWord: Hex,
  info: EventSlotInfo | undefined, changes: GovernanceChange[],
): void {
  if (info?.kind === 'ApprovedHash' && aWord !== ZERO_WORD) {
    changes.push({ kind: 'ApprovedHash', owner: info.owner, hash: info.hash });
  } else if (info?.kind === 'SignedMessage' && aWord !== ZERO_WORD) {
    changes.push({ kind: 'SignedMessage', msgHash: info.msgHash });
  } else {
    changes.push({ kind: 'ChangedStorage', slot, before: bWord, after: aWord });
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
    const [bWord, aWord] = [
      bCall === undefined ? null : callReturnWord(bCall),
      aCall === undefined ? null : callReturnWord(aCall),
    ];
    if (slot === undefined || bWord === null || aWord === null) { ok = false; continue; }
    if (bWord !== aWord) recordSlotChange(slot, bWord, aWord, eventSlots.get(slot), changes);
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

function applyExtraProbe(
  p2: ProbeExtraResult, slots: readonly Hex[], extraBals: readonly Address[],
  eventSlots: ReadonlyMap<Hex, EventSlotInfo>, opts: AuditExtrasOpts,
): boolean {
  if (!p2.ok) return slots.length === 0;
  if (extraBals.length > 0) {
    collectBalanceDeltas(extraBals, p2.beforeBals, p2.afterBals, opts.balanceDeltas);
  }
  if (slots.length === 0) return true;
  return diffExtraSlots(slots, p2.beforeSlots, p2.afterSlots, eventSlots, opts.governanceChanges);
}

async function auditSuccessExtras(opts: AuditExtrasOpts): Promise<boolean> {
  const accessList = await fetchAccessList(opts.ep, opts.safe, opts.tx, opts.parentTag, opts.signal);
  const eventSlots = opts.truncatedLogs
    ? new Map<Hex, EventSlotInfo>() : extractEventSlots(opts.safe, opts.rawLogs);
  const planned = planExtraSlots(
    opts.beforeSnap, opts.afterSnap, opts.governanceChanges, accessList, eventSlots,
  );
  let storageOk = planned.auditComplete;
  const infra = safeInfraAddresses(opts.beforeSnap, opts.afterSnap);
  const candidateContracts = accessList.contracts.filter((a) => !infra.has(a.toLowerCase()));
  const extraBals = opts.truncatedLogs ? [] : discoveredBalanceTargets(
    opts.safe, opts.rawLogs, candidateContracts, opts.initialTargets, opts.nftAssets,
  );
  if (planned.slots.length > 0 || extraBals.length > 0) {
    const p2 = await probeExtra({
      ep: opts.ep, safe: opts.safe, tx: opts.tx, slots: planned.slots, balTargets: extraBals,
      blockTag: opts.parentTag, blockTime: opts.blockTime, b1Time: opts.b1Time,
      pass1Logs: opts.rawLogs, signal: opts.signal,
    });
    storageOk = applyExtraProbe(p2, planned.slots, extraBals, eventSlots, opts) && storageOk;
  }
  if (!storageOk) {
    opts.governanceChanges.push({ kind: 'StateUnreadable', field: 'storage' });
    return false;
  }
  return true;
}

function parsePass1Blocks(
  answer: Awaited<ReturnType<typeof rpc>>, targetCount: number,
): { b0: SimBlock; b1: SimBlock } | SimulationDiff {
  if ('error' in answer) return classifyRpcError(answer.error.code, answer.error.message);
  const counts = [3, 1 + CORE_SAFE_SLOTS.length + targetCount];
  const [b0, b1] = extractSimBlocks(answer.result, counts) ?? [];
  if (b0 === undefined || b1 === undefined) {
    return { supported: false, reason: 'unexpected eth_simulateV1 response' };
  }
  return { b0, b1 };
}

async function runPass1(
  ep: RpcEndpoint, safe: Address, tx: Tx, initialTargets: readonly Address[], signal?: AbortSignal,
): Promise<{ b0: SimBlock; b1: SimBlock } | SimulationDiff> {
  try {
    const req = buildSimulateRequest(safe, tx, initialTargets);
    const answer = await rpc(ep, 'eth_simulateV1', [req, 'latest'], signal);
    return parsePass1Blocks(answer, initialTargets.length);
  } catch (error) {
    if (signal?.aborted || !(error instanceof CliError)) throw error;
    return classifyCliError(error);
  }
}

function truncatedDiff(
  gasUsed: string, logCount: number, governanceChanges: GovernanceChange[], stateVerified: boolean,
): SimulationDiff {
  return {
    supported: true, status: 'truncated', complete: false, gasUsed, logCount, truncatedLogs: true,
    reason: `${logCount} logs exceeded limit of ${MAX_SIM_LOGS}; log-based asset ` +
      'deltas and approvals omitted to avoid hiding effects after the limit',
    governanceChanges, stateVerified,
  };
}

function nftAssetSet(decoded: DecodedSimLogs): Set<string> {
  if (decoded.truncatedLogs) return new Set<string>();
  return new Set(decoded.nftTransfers.map((n) => n.asset.toLowerCase()));
}

function computeNativeDelta(pre: PreSnapshot | null, nativeRes: Record<string, unknown>): bigint | null {
  const afterNative = decodeUintWord(nativeRes);
  if (pre === null || pre.native === null || afterNative === null) return null;
  return afterNative - pre.native;
}

type FinalizeOpts = {
  targetRes: Record<string, unknown>; decoded: DecodedSimLogs; status: 'success' | 'reverted';
  assetDeltas: AssetDelta[]; governanceChanges: GovernanceChange[]; stateVerified: boolean;
};

function finalizeSimDiff(opts: FinalizeOpts): SimulationDiff {
  const gasUsed = parseGasUsed(opts.targetRes.gasUsed);
  if (opts.decoded.truncatedLogs) {
    return truncatedDiff(gasUsed, opts.decoded.logCount, opts.governanceChanges, opts.stateVerified);
  }
  return {
    supported: true, status: opts.status, complete: true, gasUsed, logCount: opts.decoded.logCount,
    truncatedLogs: false, assetDeltas: opts.assetDeltas, nftTransfers: opts.decoded.nftTransfers,
    erc1155Transfers: opts.decoded.erc1155Transfers, approvals: opts.decoded.approvals,
    governanceChanges: opts.governanceChanges, stateVerified: opts.stateVerified,
  };
}

function seedBalanceDeltas(
  pre: PreSnapshot | null, targets: readonly Address[], afterCalls: readonly Record<string, unknown>[],
): Map<Address, bigint> {
  const out = new Map<Address, bigint>();
  if (pre !== null) collectBalanceDeltas(targets, pre.balCalls, afterCalls, out);
  return out;
}

function buildAssetDeltas(
  decoded: DecodedSimLogs, balanceDeltas: ReadonlyMap<Address, bigint>,
  nftAssets: ReadonlySet<string>, nativeDelta: bigint | null, pinnedPre: boolean,
): AssetDelta[] {
  if (decoded.truncatedLogs) return [];
  return reconcileAssetDeltas(decoded.assetDeltas, balanceDeltas, nftAssets, nativeDelta, pinnedPre);
}

function unpackPass1(b0: SimBlock, b1: SimBlock) {
  const [targetRes, nativeRes] = [b0.calls[0], b1.calls[0]];
  if (targetRes === undefined || nativeRes === undefined) return null;
  const coreCount = CORE_SAFE_SLOTS.length;
  const { tag: parentTag, pinned } = blockTagInfo(b0.number);
  return {
    targetRes, nativeRes, parentTag, pinned,
    blockTime: validTimestamp(b0.timestamp), b1Time: validTimestamp(b1.timestamp),
    afterSnap: parseSafeSnapshot(b0.calls.slice(1, 3), b1.calls.slice(1, 1 + coreCount)),
    afterBalCalls: b1.calls.slice(1 + coreCount),
    rawLogs: Array.isArray(targetRes.logs) ? targetRes.logs : [],
  };
}

async function maybeAuditExtras(
  status: 'success' | 'reverted', opts: AuditExtrasOpts,
): Promise<boolean> {
  if (status !== 'success') return true;
  return auditSuccessExtras(opts);
}

const callStatus = (targetRes: Record<string, unknown>, operation: 0 | 1): 'success' | 'reverted' =>
  callSucceeded(targetRes, operation) ? 'success' : 'reverted';
const allVerified = (pre: PreSnapshot | null, govOk: boolean, extraOk: boolean): boolean =>
  pre !== null && govOk && extraOk;

/** Runs 2-block eth_simulateV1 with zero pre-calls, raw SLOAD state diffs, STATICCALL balanceOf,
 * and eth_createAccessList storage auditing. */
export async function simulateDiff(
  ep: RpcEndpoint, safe: Address, tx: Tx, signal?: AbortSignal,
): Promise<SimulationDiff> {
  const initialTargets = initialBalanceTargets(safe, tx);
  const pass1 = await runPass1(ep, safe, tx, initialTargets, signal);
  if ('supported' in pass1) return pass1;
  const p1 = unpackPass1(pass1.b0, pass1.b1);
  if (p1 === null) return { supported: false, reason: 'unexpected eth_simulateV1 response' };
  const pre = await fetchPreSnapshot({
    ep, safe, initialTargets, blockTag: p1.parentTag, blockTime: p1.blockTime, signal,
  });
  const beforeSnap = pre?.snapshot ?? emptySnapshot();
  const gov = diffSafeSnapshots(beforeSnap, p1.afterSnap);
  const status = callStatus(p1.targetRes, tx.operation);
  const decoded = decodeSimLogs(safe, p1.rawLogs);
  const nftAssets = nftAssetSet(decoded);
  const balanceDeltas = seedBalanceDeltas(pre, initialTargets, p1.afterBalCalls);
  const extraOk = await maybeAuditExtras(status, {
    ep, safe, tx, beforeSnap, afterSnap: p1.afterSnap, rawLogs: p1.rawLogs,
    truncatedLogs: decoded.truncatedLogs, nftAssets, initialTargets,
    parentTag: p1.parentTag, blockTime: p1.blockTime, b1Time: p1.b1Time,
    governanceChanges: gov.governanceChanges, balanceDeltas, signal,
  });
  const assetDeltas = buildAssetDeltas(
    decoded, balanceDeltas, nftAssets, computeNativeDelta(pre, p1.nativeRes), p1.pinned && pre !== null,
  );
  return finalizeSimDiff({
    targetRes: p1.targetRes, decoded, status, assetDeltas,
    governanceChanges: gov.governanceChanges, stateVerified: allVerified(pre, gov.stateVerified, extraOk),
  });
}

const GOV_FORMATTERS: Record<GovernanceChange['kind'], (c: never) => string> = {
  ChangedSingleton: (c: { kind: string; singleton: Address }) => `${c.kind} ${c.singleton}`,
  AddedOwner: (c: { kind: string; owner: Address }) => `${c.kind} ${c.owner}`,
  RemovedOwner: (c: { kind: string; owner: Address }) => `${c.kind} ${c.owner}`,
  ChangedThreshold: (c: { kind: string; threshold: string }) => `${c.kind} ${c.threshold}`,
  ChangedNonce: (c: { kind: string; nonce: string }) => `${c.kind} ${c.nonce}`,
  EnabledModule: (c: { kind: string; module: Address }) => `${c.kind} ${c.module}`,
  DisabledModule: (c: { kind: string; module: Address }) => `${c.kind} ${c.module}`,
  ChangedGuard: (c: { kind: string; guard: Address }) => `${c.kind} ${c.guard}`,
  ChangedModuleGuard: (c: { kind: string; guard: Address }) => `${c.kind} ${c.guard}`,
  ChangedFallbackHandler: (c: { kind: string; handler: Address }) => `${c.kind} ${c.handler}`,
  ApprovedHash: (c: { kind: string; owner: Address; hash: Hex }) => `${c.kind} ${c.hash} by ${c.owner}`,
  SignedMessage: (c: { kind: string; msgHash: Hex }) => `${c.kind} ${c.msgHash}`,
  ChangedStorage: (c: { kind: string; slot: Hex; before: Hex; after: Hex }) =>
    `${c.kind} ${c.slot}: ${c.before} -> ${c.after}`,
  StateUnreadable: (c: { kind: string; field: SafeStateField }) => `${c.kind} ${c.field}`,
};

const formatGovChange = (c: GovernanceChange): string => GOV_FORMATTERS[c.kind](c as never);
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
