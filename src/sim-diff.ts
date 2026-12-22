import {
  concatHex, decodeAbiParameters, decodeFunctionResult, encodeAbiParameters, encodeFunctionData,
  getAddress, isAddress, keccak256, pad, parseAbi, toHex, zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import { decodeBatch } from './guard.ts';
import type { Tx } from './guard.ts';
import { BATCH_CONTRACTS, GUARD_SLOT, SENTINEL, isOfficialSingleton } from './deployments.ts';
import { CliError } from './errors.ts';
import { QUANTITY_RE, cut, isHex, isObject } from './lib.ts';
import { JsonRpcError, rpc } from './rpc.ts';
import type { RpcAnswer, RpcEndpoint } from './rpc.ts';

type Asset = Address | 'native';
type AssetDelta = { asset: Asset; delta: string; transfers: number };
type NftTransfer = { asset: Address; from: Address; to: Address; tokenId: string };
type Erc1155Transfer = NftTransfer & { amount: string };
type SimulatedApproval = {
  asset: Address; spender: Address; amount: string; unlimited: boolean;
  via?: Address; expiration?: string;
};
/** The state of a Safe that one storage slot holds. */
type CoreField = 'singleton' | 'threshold' | 'nonce' | 'guard' | 'moduleGuard' | 'fallbackHandler';
type SafeStateField = CoreField | 'owners' | 'modules' | 'storage' | 'balances';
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

type LogEffects = {
  logCount: number; truncatedLogs: false; assetDeltas: AssetDelta[]; nftTransfers: NftTransfer[];
  erc1155Transfers: Erc1155Transfer[]; approvals: SimulatedApproval[];
};
type DecodedSimLogs = LogEffects | { logCount: number; truncatedLogs: true };
/** notes: what a verified result can still miss. */
type StateEffects = {
  gasUsed: string; governanceChanges: GovernanceChange[]; stateVerified: boolean; notes: string[];
};
type Failure = { supported: true; status: 'error'; reason: string } |
  { supported: false; reason: string };

export type SimulationDiff =
  | { supported: true; status: 'success' | 'reverted'; complete: true } & LogEffects & StateEffects
  | { supported: true; status: 'truncated'; complete: false; logCount: number; truncatedLogs: true;
    reason: string } & StateEffects
  | Failure;

export const MAX_SIM_LOGS = 500;
export const MAX_STORAGE_PROBES = 64;
const MAX_BALANCE_PROBES = 32;
const MODULE_PAGE_SIZE = 100n;
const STATIC_BAL_GAS: Hex = '0x493e0';
const LIST_CALL_GAS: Hex = '0x1e8480';
const SIM_MODULE = getAddress('0x0000000000000000000000000000000000005afe');
const STATIC_CALLER = getAddress('0x0000000000000000000000000000000000005af1');
// Calldata = 20-byte target + inner calldata; executes STATICCALL so probes cannot mutate state.
const STATIC_CALLER_CODE: Hex =
  '0x6014360380601460003760003560601c60006000836000845afa3d600060003e6027573d6000fd5b3d6000f3';
// Empty calldata -> SELFBALANCE; 32-byte calldata -> raw SLOAD(slot) bypassing post-tx singleton.
const SLOAD_READER_CODE: Hex = '0x36600d574760005260206000f35b6000355460005260206000f3';
const READ_NATIVE: Hex = '0x';
/** The addresses that nodes give as the token of a native transfer. */
const NATIVE_LOG_ADDRESSES = [
  getAddress('0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'),
  getAddress('0xfffffffffffffffffffffffffffffffffffffffe'),
];

const NO_ACCESS_LIST_NOTE = 'the RPC gives no access list, so this does not show a balance ' +
  'change in a token that emits no event and that the transaction does not call directly';

const slotWord = (slot: bigint): Hex => pad(toHex(slot), { size: 32 });
const ZERO_WORD = slotWord(0n);
const SLOT_OWNER_COUNT = slotWord(3n);
const [MODULES_MAP_SLOT, OWNERS_MAP_SLOT] = [1n, 2n];
const [SIGNED_MSG_MAP_SLOT, APPROVED_HASH_MAP_SLOT] = [7n, 8n];
const UNLIMITED_MIN = 2n ** 255n;
const UNLIMITED_160 = 2n ** 159n;
const UNLIMITED_96 = 2n ** 96n - 1n;
const WORD_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_WORD_RE = /^0x0{24}[0-9a-fA-F]{40}$/;
const UNSUPPORTED_SIM_RE =
  /method\b.*\b(not found|not supported|not available|does not exist|unsupported|disabled)|eth_simulatev1.*(not supported|unsupported|disabled|unknown)/i;
const TX_EXEC_ERROR_RE =
  /insufficient funds|execution reverted|revert|out of gas|intrinsic gas|gas required exceeds|max fee per gas|nonce too (low|high)|oversized data|tx fee cap/i;

const SAFE_STATE_ABI = parseAbi([
  'function getOwners() view returns (address[])',
  'function getModulesPaginated(address start, uint256 pageSize) view returns (address[], address)',
  'function balanceOf(address account) view returns (uint256)',
  'function execTransactionFromModule(address to, uint256 value, bytes data, uint8 operation) returns (bool)',
]);

const topicOf = (signature: string): Hex => keccak256(toHex(signature));
const TOPIC = {
  transfer: topicOf('Transfer(address,address,uint256)'),
  approval: topicOf('Approval(address,address,uint256)'),
  approvalForAll: topicOf('ApprovalForAll(address,address,bool)'),
  permit2Approval: topicOf('Approval(address,address,address,uint160,uint48)'),
  permit2Permit: topicOf('Permit(address,address,address,uint160,uint48,uint48)'),
  transferSingle: topicOf('TransferSingle(address,address,address,uint256,uint256)'),
  transferBatch: topicOf('TransferBatch(address,address,address,uint256[],uint256[])'),
  approveHash: topicOf('ApproveHash(bytes32,address)'),
  signMsg: topicOf('SignMsg(bytes32)'),
};
/** A Safe logs one of these for each transaction that it runs, also inside another one. */
const EXECUTION_TOPICS: readonly (Hex | undefined)[] = [
  topicOf('ExecutionSuccess(bytes32,uint256)'), topicOf('ExecutionFailure(bytes32,uint256)'),
  topicOf('ExecutionFromModuleSuccess(address)'), topicOf('ExecutionFromModuleFailure(address)'),
];

type SimCall = Record<string, string>;
type BlockStateCall = {
  blockOverrides?: { time: string };
  stateOverrides?: Record<string, { code?: Hex; stateDiff?: Record<string, Hex> }>;
  calls: SimCall[];
};
type SimRequest = {
  blockStateCalls: BlockStateCall[]; traceTransfers: boolean; validation: false;
};
type CallResult = Record<string, unknown>;
type SimBlock = { calls: CallResult[]; number: unknown; timestamp: unknown };
/** The 32-byte word that a call returned, or null when it failed or returned something else. */
type Word = Hex | null;
/** topics are lower case and the address is checksummed. */
type ParsedLog = { address: Address; topics: Hex[]; data: Hex };
type Deltas = Map<Asset, { net: bigint; transfers: number }>;
type Acc = {
  safe: Address; deltas: Deltas; nftTransfers: NftTransfer[]; erc1155Transfers: Erc1155Transfer[];
  approvals: SimulatedApproval[]; erc1155Items: number;
};
/** owners and modules are null when unreadable, also when there are more modules than a page. */
type SafeSnapshot = {
  owners: Address[] | null; modules: Address[] | null; core: ReadonlyMap<CoreField, Hex>;
};
/** The state of the Safe, its native balance, then its balance of each probed token. */
type Reading = { snapshot: SafeSnapshot; balances: Word[] };
type EventSlots = ReadonlyMap<Hex, GovernanceChange>;
type AccessList = { ok: boolean; slots: Hex[]; contracts: Address[] };
type Targets = { targets: Address[]; capped: boolean };
type Run = { ep: RpcEndpoint; safe: Address; tx: Tx; signal?: AbortSignal };
/** The first run. parentTag: the block before the simulated ones; pinned: that block is known, so
 * a read before the call and a read after it differ by the call alone. */
type Pass1 = {
  target: CallResult; logs: (ParsedLog | null)[]; after: Reading; parentTag: string;
  pinned: boolean; callTime: string | undefined; readTime: string | undefined;
};
/** What the first run and the reads before it show; tokens: the balances that they cover. */
type Found = {
  p1: Pass1; before: SafeSnapshot; changes: GovernanceChange[]; decoded: DecodedSimLogs;
  tokens: Address[]; deltas: Map<Asset, bigint>; balancesOk: boolean;
};
/** What to compare next. storageOk and balancesOk are false when something is left out. */
type AuditPlan = {
  events: EventSlots; slots: Hex[]; tokens: Address[]; storageOk: boolean; balancesOk: boolean;
  notes: string[];
};
type Audit = { changes: GovernanceChange[]; deltas: Map<Asset, bigint>; notes: string[] };

const topicAddress = (topic: Hex): Address => getAddress(`0x${topic.slice(-40)}`);
/** The first count words of the data; none when it is shorter. */
const dataWords = (data: Hex, count: number): bigint[] =>
  (data.length < 2 + count * 64 ? [] : Array.from({ length: count }, (_, i) =>
    BigInt(`0x${data.slice(2 + i * 64, 66 + i * 64)}`)));
const mappingSlot = (key: Address, baseSlot: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [key, baseSlot]));
const hashSlot = (hash: Hex, base: Hex): Hex => keccak256(concatHex([hash, base]));

function parseLog(raw: unknown): ParsedLog | null {
  if (!isObject(raw) || !isHex(raw.data) || !Array.isArray(raw.topics)) return null;
  if (typeof raw.address !== 'string' || !isAddress(raw.address, { strict: false })) return null;
  if (!raw.topics.every((topic) => isHex(topic, WORD_RE))) return null;
  return { address: getAddress(raw.address), data: raw.data.toLowerCase() as Hex,
    topics: raw.topics.map((topic) => topic.toLowerCase() as Hex) };
}

const parseLogs = (raw: unknown): (ParsedLog | null)[] =>
  (Array.isArray(raw) ? raw.map(parseLog) : []);

function recordFungibleTransfer(acc: Acc, log: ParsedLog, received: boolean): void {
  const [amount = 0n] = dataWords(log.data, 1);
  if (amount === 0n) return;
  const asset = NATIVE_LOG_ADDRESSES.includes(log.address) ? 'native' : log.address;
  const { net, transfers } = acc.deltas.get(asset) ?? { net: 0n, transfers: 0 };
  acc.deltas.set(asset, { net: received ? net + amount : net - amount, transfers: transfers + 1 });
}

function recordTransfer(acc: Acc, log: ParsedLog): void {
  if (log.topics.length < 3) return;
  const [from, to] = log.topics.slice(1, 3).map(topicAddress);
  if (from !== acc.safe && to !== acc.safe) return;
  if (log.topics.length === 4) {
    acc.nftTransfers.push({ asset: log.address, from, to,
      tokenId: BigInt(log.topics[3]).toString() });
  } else if (from !== to) {
    recordFungibleTransfer(acc, log, to === acc.safe);
  }
}

/** The token ids and amounts of a TransferSingle or a TransferBatch; none when malformed. */
function erc1155Items(log: ParsedLog): [bigint, bigint][] {
  try {
    if (log.topics[0] === TOPIC.transferSingle) {
      const [id, amount] = decodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], log.data);
      return [[id, amount]];
    }
    const [ids, amounts] =
      decodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], log.data);
    return ids.length === amounts.length ? ids.map((id, i) => [id, amounts[i] ?? 0n]) : [];
  } catch {
    return []; // Not the data of the event: there is no transfer to show.
  }
}

function recordErc1155(acc: Acc, log: ParsedLog): void {
  if (log.topics.length !== 4) return;
  const [from, to] = log.topics.slice(2).map(topicAddress);
  if (from === to || (from !== acc.safe && to !== acc.safe)) return;
  const items = erc1155Items(log);
  acc.erc1155Items += items.length;
  for (const [id, amount] of items) {
    if (amount === 0n) continue;
    acc.erc1155Transfers.push({ asset: log.address, from, to, tokenId: id.toString(),
      amount: amount.toString() });
  }
}

function recordPermit2Approval(acc: Acc, log: ParsedLog): void {
  if (log.topics.length !== 4) return;
  const [owner, asset, spender] = log.topics.slice(1).map(topicAddress);
  const words = dataWords(log.data, log.topics[0] === TOPIC.permit2Permit ? 3 : 2);
  if (owner !== acc.safe || words.length === 0) return;
  const [amount, expiration] = words;
  acc.approvals.push({ asset, spender, amount: amount.toString(),
    unlimited: amount >= UNLIMITED_160, via: log.address, expiration: expiration.toString() });
}

/** The amount of an approval of one token id, of an ERC-20 amount, or of all tokens. */
function approvedAmount(log: ParsedLog, spender: Address): [string, boolean] | null {
  const forAll = log.topics[0] === TOPIC.approvalForAll;
  if (log.topics.length === 4) {
    const id = `#${BigInt(log.topics[3])}`;
    return forAll ? null : [spender === zeroAddress ? `${id} (revoked)` : id, false];
  }
  const [word] = dataWords(log.data, 1);
  if (word === undefined) return null;
  if (forAll) return [word === 0n ? 'revoked' : 'all', word !== 0n];
  return [word.toString(), word >= UNLIMITED_MIN || word === UNLIMITED_96];
}

function recordApproval(acc: Acc, log: ParsedLog): void {
  if (log.topics.length < 3) return;
  const [owner, spender] = log.topics.slice(1, 3).map(topicAddress);
  if (owner !== acc.safe) return;
  const approved = approvedAmount(log, spender);
  if (approved === null) return;
  const [amount, unlimited] = approved;
  acc.approvals.push({ asset: log.address, spender, amount, unlimited });
}

const LOG_HANDLERS = new Map<Hex | undefined, (acc: Acc, log: ParsedLog) => void>([
  [TOPIC.transfer, recordTransfer],
  [TOPIC.transferSingle, recordErc1155],
  [TOPIC.transferBatch, recordErc1155],
  [TOPIC.approval, recordApproval],
  [TOPIC.approvalForAll, recordApproval],
  [TOPIC.permit2Approval, recordPermit2Approval],
  [TOPIC.permit2Permit, recordPermit2Approval],
]);

const sortedDeltas = (deltas: Deltas): AssetDelta[] =>
  [...deltas]
    .sort(([a], [b]) => (a === 'native' ? -1 : b === 'native' ? 1 : a.localeCompare(b)))
    .map(([asset, { net, transfers }]) => ({ asset, delta: net.toString(), transfers }));

/** Decodes bounded eth_simulateV1 logs; fails closed when the logs, or the items of ERC-1155
 * transfers, exceed MAX_SIM_LOGS. */
export function decodeSimLogs(safe: Address, rawLogs: readonly unknown[]): DecodedSimLogs {
  const logCount = rawLogs.length;
  if (logCount > MAX_SIM_LOGS) return { logCount, truncatedLogs: true };
  const acc: Acc = { safe, deltas: new Map(), nftTransfers: [], erc1155Transfers: [],
    approvals: [], erc1155Items: 0 };
  for (const log of parseLogs(rawLogs)) {
    if (log !== null) LOG_HANDLERS.get(log.topics[0])?.(acc, log);
    if (acc.erc1155Items > MAX_SIM_LOGS) return { logCount, truncatedLogs: true };
  }
  return { logCount, truncatedLogs: false, assetDeltas: sortedDeltas(acc.deltas),
    nftTransfers: acc.nftTransfers, erc1155Transfers: acc.erc1155Transfers,
    approvals: acc.approvals };
}

/** The transaction as the Safe runs it. A delegatecall goes through a module that only the
 * storage override of the block enables. */
function targetBlock(safe: Address, tx: Tx): BlockStateCall & { calls: [SimCall] } {
  if (tx.operation === 0) {
    const value: SimCall = tx.value > 0n ? { value: toHex(tx.value) } : {};
    return { calls: [{ from: safe, to: tx.to, data: tx.data, ...value }] };
  }
  const data = encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'execTransactionFromModule',
    args: [tx.to, tx.value, tx.data, 1] });
  const enabled = { [mappingSlot(SIM_MODULE, MODULES_MAP_SLOT)]: pad(SENTINEL, { size: 32 }) };
  return { stateOverrides: { [safe]: { stateDiff: enabled } },
    calls: [{ from: SIM_MODULE, to: safe, data }] };
}

/** The calls of getOwners() and of the first page of the modules. */
const listCalls = (safe: Address): SimCall[] => [
  encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'getOwners' }),
  encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'getModulesPaginated',
    args: [SENTINEL, MODULE_PAGE_SIZE] }),
].map((data) => ({ to: safe, gas: LIST_CALL_GAS, data }));

/** Reads storage slots of the Safe (or READ_NATIVE), then its balance of each token. */
function readBlock(
  safe: Address, reads: readonly Hex[], tokens: readonly Address[],
): BlockStateCall {
  const balanceOf = encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'balanceOf',
    args: [safe] });
  return {
    stateOverrides: {
      ...(reads.length > 0 ? { [safe]: { code: SLOAD_READER_CODE } } : {}),
      ...(tokens.length > 0 ? { [STATIC_CALLER]: { code: STATIC_CALLER_CODE } } : {}),
    },
    calls: [
      ...reads.map((data) => ({ to: safe, data })),
      ...tokens.map((token) => ({ to: STATIC_CALLER, gas: STATIC_BAL_GAS,
        data: concatHex([token, balanceOf]) })),
    ],
  };
}

const atTime = (block: BlockStateCall, time: string | undefined): BlockStateCall =>
  (time === undefined ? block : { ...block, blockOverrides: { time } });

const simRequest = (blockStateCalls: BlockStateCall[], traceTransfers = false): SimRequest =>
  ({ blockStateCalls, traceTransfers, validation: false });

const isCallOk = (c: CallResult) => c.status === '0x1' || c.status === 1;
const returnedHex = (c: CallResult | undefined): Hex | null =>
  (c !== undefined && isCallOk(c) && isHex(c.returnData) && c.returnData !== '0x'
    ? c.returnData.toLowerCase() as Hex : null);
const returnedWord = (c: CallResult | undefined): Word => {
  const hex = returnedHex(c);
  return hex?.length === 66 ? hex : null;
};

/** The Safe returns false, and does not revert, when the call of a module fails. */
const callSucceeded = (c: CallResult, operation: 0 | 1): boolean =>
  isCallOk(c) && (operation === 0 || BigInt(returnedWord(c) ?? 0) === 1n);

const addressIn = (word: Word | undefined): Address | null =>
  (word && ADDRESS_WORD_RE.test(word) ? topicAddress(word) : null);

const ofAddress = (make: (value: Address) => GovernanceChange) =>
  (word: Hex): GovernanceChange | null => {
    const address = addressIn(word);
    return address === null ? null : make(address);
  };

/** The slot of each core field, and the change to a new word; null when the word is not valid. */
const CORE_STATE: Record<CoreField, { slot: Hex; change: (w: Hex) => GovernanceChange | null }> = {
  singleton: { slot: slotWord(0n),
    change: ofAddress((singleton) => ({ kind: 'ChangedSingleton', singleton })) },
  threshold: { slot: slotWord(4n),
    change: (word) => ({ kind: 'ChangedThreshold', threshold: BigInt(word).toString() }) },
  nonce: { slot: slotWord(5n),
    change: (word) => ({ kind: 'ChangedNonce', nonce: BigInt(word).toString() }) },
  guard: { slot: GUARD_SLOT, change: ofAddress((guard) => ({ kind: 'ChangedGuard', guard })) },
  moduleGuard: { slot: '0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947',
    change: ofAddress((guard) => ({ kind: 'ChangedModuleGuard', guard })) },
  fallbackHandler: { slot: '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5',
    change: ofAddress((handler) => ({ kind: 'ChangedFallbackHandler', handler })) },
};
const CORE_FIELDS = Object.keys(CORE_STATE) as CoreField[];
const CORE_SLOTS = CORE_FIELDS.map((field) => CORE_STATE[field].slot);
const CORE_READS = [READ_NATIVE, ...CORE_SLOTS];

/** Builds a 2-block eth_simulateV1 request: call executes first in block0 with zero pre-calls,
 * then block1 reads raw Safe storage/SELFBALANCE and STATICCALL balanceOf snapshots. */
export function buildSimulateRequest(
  safe: Address, tx: Tx, tokens: readonly Address[] = [],
): SimRequest {
  const block = targetBlock(safe, tx);
  return simRequest([{ ...block, calls: [...block.calls, ...listCalls(safe)] },
    readBlock(safe, CORE_READS, tokens)], true);
}

function decodeList<T>(result: CallResult | undefined, decode: (data: Hex) => T): T | null {
  const data = returnedHex(result);
  if (data === null) return null;
  try {
    return decode(data);
  } catch {
    return null; // Not an ABI answer: the field counts as unreadable.
  }
}

const ownersIn = (result: CallResult | undefined) => decodeList(result, (data) =>
  [...decodeFunctionResult({ abi: SAFE_STATE_ABI, functionName: 'getOwners', data })]);
const modulesIn = (result: CallResult | undefined) => decodeList(result, (data) => {
  const [modules, next] = decodeFunctionResult({ abi: SAFE_STATE_ABI,
    functionName: 'getModulesPaginated', data });
  return next === SENTINEL ? [...modules] : null;
});

/** The answers to listCalls, and to a readBlock of CORE_READS and the tokens. */
function readingOf(lists: readonly CallResult[], reads: readonly CallResult[]): Reading {
  const words = reads.map(returnedWord);
  const core = new Map<CoreField, Hex>();
  for (const [i, field] of CORE_FIELDS.entries()) {
    const word = words[i + 1];
    if (word) core.set(field, word);
  }
  return { snapshot: { owners: ownersIn(lists[0]), modules: modulesIn(lists[1]), core },
    balances: words.filter((_, i) => i === 0 || i > CORE_FIELDS.length) };
}

const unreadable = (field: SafeStateField): GovernanceChange => ({ kind: 'StateUnreadable', field });
/** The state that this diff could not compare; a change there would not show. */
const unreadableFields = (changes: readonly GovernanceChange[]): SafeStateField[] =>
  changes.flatMap((c) => (c.kind === 'StateUnreadable' ? [c.field] : []));

function diffCore(
  field: CoreField, before: SafeSnapshot, after: SafeSnapshot,
): GovernanceChange[] {
  const { change } = CORE_STATE[field];
  const [was, now] = [before.core.get(field), after.core.get(field)];
  const changed = was === undefined || now === undefined || change(was) === null ? null : change(now);
  if (changed === null) return [unreadable(field)];
  return was === now ? [] : [changed];
}

function diffList(
  field: 'owners' | 'modules', before: SafeSnapshot, after: SafeSnapshot,
  make: (address: Address, added: boolean) => GovernanceChange,
): GovernanceChange[] {
  const [was, now] = [before[field], after[field]];
  if (was === null || now === null) return [unreadable(field)];
  return [...now.filter((a) => !was.includes(a)).map((a) => make(a, true)),
    ...was.filter((a) => !now.includes(a)).map((a) => make(a, false))];
}

/** The state changes of a Safe, with a StateUnreadable entry for each state not compared.
 * Addresses are checksummed, so equal ones are the same text. */
function diffSafeSnapshots(before: SafeSnapshot, after: SafeSnapshot): GovernanceChange[] {
  const core = (field: CoreField) => diffCore(field, before, after);
  return [
    ...core('singleton'),
    ...diffList('owners', before, after,
      (owner, added) => ({ kind: added ? 'AddedOwner' : 'RemovedOwner', owner })),
    ...core('threshold'), ...core('nonce'),
    ...diffList('modules', before, after,
      (module, added) => ({ kind: added ? 'EnabledModule' : 'DisabledModule', module })),
    ...core('guard'), ...core('moduleGuard'), ...core('fallbackHandler'),
  ];
}

/** The slots whose change the diff of the snapshots shows already. A changed list accounts for
 * the slots of its entries; with a new singleton, nobody knows what those slots mean. */
function accountedSlots(
  before: SafeSnapshot, after: SafeSnapshot, changes: readonly GovernanceChange[],
): Set<Hex> {
  const accounted = new Set<Hex>(CORE_SLOTS);
  const kinds = new Set(changes.map((c) => c.kind));
  if (kinds.has('ChangedSingleton')) return accounted;
  const addEntries = (field: 'owners' | 'modules', baseSlot: bigint) => {
    for (const entry of [SENTINEL, ...before[field] ?? [], ...after[field] ?? []]) {
      accounted.add(mappingSlot(entry, baseSlot));
    }
  };
  if (kinds.has('AddedOwner') || kinds.has('RemovedOwner')) {
    accounted.add(SLOT_OWNER_COUNT);
    addEntries('owners', OWNERS_MAP_SLOT);
  }
  if (kinds.has('EnabledModule') || kinds.has('DisabledModule')) {
    addEntries('modules', MODULES_MAP_SLOT);
  }
  return accounted;
}

/** The slot that an ApproveHash or a SignMsg event of the Safe says it wrote. */
function eventSlot(log: ParsedLog): [Hex, GovernanceChange] | null {
  const [t0, hash, t2] = log.topics;
  if (t0 === TOPIC.approveHash && hash && t2) {
    const owner = topicAddress(t2);
    return [hashSlot(hash, mappingSlot(owner, APPROVED_HASH_MAP_SLOT)),
      { kind: 'ApprovedHash', owner, hash }];
  }
  if (t0 === TOPIC.signMsg && hash) {
    return [hashSlot(hash, slotWord(SIGNED_MSG_MAP_SLOT)), { kind: 'SignedMessage', msgHash: hash }];
  }
  return null;
}

const eventSlots = (safe: Address, logs: Pass1['logs']): EventSlots =>
  new Map(logs.flatMap((log) => {
    const slot = log?.address === safe ? eventSlot(log) : null;
    return slot === null ? [] : [slot];
  }));

/** The distinct candidates up to limit; capped tells that at least one more was left out. */
function pickTargets(
  candidates: readonly Address[], skip: readonly Address[], limit: number,
): Targets {
  const all = [...new Set(candidates)].filter((a) => !skip.includes(a));
  return { targets: all.slice(0, limit), capped: all.length > limit };
}

function initialTargets(safe: Address, tx: Tx): Targets {
  const batch = tx.operation === 1 ? decodeBatch(tx.data) : { calls: [] };
  const inner = 'error' in batch ? [] : batch.calls.map((call) => call.to);
  return pickTargets([getAddress(tx.to), ...inner], [safe, zeroAddress], MAX_BALANCE_PROBES);
}

/** The balance change of each asset. ok is false when a balance reads on one side only: a
 * contract that is no token fails on both sides, and that is no gap. */
function balanceChanges(
  assets: readonly Asset[], before: readonly Word[], after: readonly Word[],
): { deltas: Map<Asset, bigint>; ok: boolean } {
  const deltas = new Map<Asset, bigint>();
  let ok = true;
  for (const [i, asset] of assets.entries()) {
    const [was, now] = [before[i], after[i]];
    if (was && now) deltas.set(asset, BigInt(now) - BigInt(was));
    else if (was !== null || now !== null) ok = false;
  }
  return { deltas, ok };
}

/** The transfers of the logs, corrected by the measured balance changes. A balance that did not
 * change removes a transfer only when both reads are of known blocks. */
function reconcileAssetDeltas(
  fromLogs: readonly AssetDelta[], measured: ReadonlyMap<Asset, bigint>, pinned: boolean,
): AssetDelta[] {
  const merged: Deltas = new Map(fromLogs.map((d) =>
    [d.asset, { net: BigInt(d.delta), transfers: d.transfers }]));
  for (const [asset, net] of measured) {
    if (net !== 0n) merged.set(asset, { net, transfers: merged.get(asset)?.transfers ?? 0 });
    else if (pinned) merged.delete(asset);
  }
  return sortedDeltas(merged);
}

const isExecutionError = (code: number, message: string): boolean =>
  code === 3 || (code <= -38000 && code >= -38099) || TX_EXEC_ERROR_RE.test(message);

/** A node without eth_simulateV1, as opposed to a transaction that cannot run. */
function failureOf(code: number, message: string, unsupported = message): Failure {
  const isUnsupported = code === -32601 || code === -32004 || UNSUPPORTED_SIM_RE.test(message);
  return !isUnsupported && isExecutionError(code, message)
    ? { supported: true, status: 'error', reason: message }
    : { supported: false, reason: unsupported };
}

/** The answer of the node, or why there is none; only an abort or a bug throws. */
async function ask({ ep, signal }: Run, method: string,
  params: unknown[]): Promise<RpcAnswer | CliError> {
  try {
    return await rpc(ep, method, params, signal);
  } catch (error) {
    if (signal?.aborted || !(error instanceof CliError)) throw error;
    return error;
  }
}

/** The blocks of a simulation, each with one result for each call of the request. */
function parseBlocks(result: unknown, request: SimRequest): SimBlock[] | null {
  const expected = request.blockStateCalls;
  if (!Array.isArray(result) || result.length !== expected.length) return null;
  const blocks = result.flatMap((raw: unknown, i): SimBlock[] => {
    if (!isObject(raw) || !Array.isArray(raw.calls) || !raw.calls.every(isObject)) return [];
    if (raw.calls.length !== expected[i]?.calls.length) return [];
    return [{ calls: raw.calls, number: raw.number, timestamp: raw.timestamp }];
  });
  return blocks.length === expected.length ? blocks : null;
}

async function runSimulation(
  run: Run, request: SimRequest, tag: string,
): Promise<SimBlock[] | Failure> {
  const answer = await ask(run, 'eth_simulateV1', [request, tag]);
  if (answer instanceof JsonRpcError) {
    return failureOf(answer.rpcCode, cut(answer.rpcMessage), answer.message);
  }
  if (answer instanceof CliError) return { supported: false, reason: answer.message };
  if ('error' in answer) return failureOf(answer.error.code, answer.error.message);
  return parseBlocks(answer.result, request) ??
    { supported: false, reason: 'unexpected eth_simulateV1 response' };
}

const quantity = (raw: unknown): string | undefined =>
  (typeof raw === 'string' && QUANTITY_RE.test(raw) ? raw : undefined);

async function runPass1(run: Run, tokens: readonly Address[]): Promise<Pass1 | Failure> {
  const blocks = await runSimulation(
    run, buildSimulateRequest(run.safe, run.tx, tokens), 'latest');
  if (!Array.isArray(blocks)) return blocks;
  const [called, read] = blocks as [SimBlock, SimBlock];
  const [target, ...lists] = called.calls as [CallResult, ...CallResult[]];
  const block = BigInt(quantity(called.number) ?? 0);
  return {
    target, logs: parseLogs(target.logs), after: readingOf(lists, read.calls),
    pinned: block > 0n, parentTag: block > 0n ? toHex(block - 1n) : 'latest',
    callTime: quantity(called.timestamp), readTime: quantity(read.timestamp),
  };
}

/** The state before the call; without it, every field shows as unreadable. */
async function readBefore(run: Run, p1: Pass1, tokens: readonly Address[]): Promise<Reading> {
  const request = simRequest([atTime({ calls: listCalls(run.safe) }, p1.callTime),
    readBlock(run.safe, CORE_READS, tokens)]);
  const blocks = await runSimulation(run, request, p1.parentTag);
  if (!Array.isArray(blocks)) return readingOf([], []);
  const [lists, read] = blocks as [SimBlock, SimBlock];
  return readingOf(lists.calls, read.calls);
}

/** The storage and the contracts that the simulated call touches. It has to be the same call with
 * the same storage override: a target can tell another call apart and write a slot only in the
 * simulated one. A node that refuses the override gives no list: see onlySafeCodeWrites. */
async function fetchAccessList(run: Run, tag: string): Promise<AccessList> {
  const { calls: [call], stateOverrides } = targetBlock(run.safe, run.tx);
  const params = [call, tag, ...(stateOverrides === undefined ? [] : [stateOverrides])];
  const answer = await ask(run, 'eth_createAccessList', params);
  const result = !(answer instanceof CliError) && 'result' in answer ? answer.result : null;
  if (!isObject(result) || !Array.isArray(result.accessList) || result.error) {
    return { ok: false, slots: [], contracts: [] };
  }
  const entries = result.accessList.flatMap((raw: unknown) =>
    (isObject(raw) && typeof raw.address === 'string' && isAddress(raw.address, { strict: false })
      ? [{ address: getAddress(raw.address), keys: raw.storageKeys }] : []));
  const keys: unknown[] = entries.filter((entry) => entry.address === run.safe)
    .flatMap((entry) => entry.keys);
  return { ok: true, contracts: entries.map((entry) => entry.address),
    slots: keys.flatMap((key) => (isHex(key, WORD_RE) ? [key.toLowerCase() as Hex] : [])) };
}

/** The reads before the call. They see the storage override of the call, so the slot that it
 * injects is no change, but a write of the target to that slot still is one. */
function extraReadsBefore(
  { safe, tx }: Run, slots: readonly Hex[], tokens: readonly Address[],
): BlockStateCall {
  const block = readBlock(safe, slots, tokens);
  const injected = targetBlock(safe, tx).stateOverrides?.[safe];
  if (injected === undefined) return block;
  return { ...block, stateOverrides: { ...block.stateOverrides,
    [safe]: { ...injected, ...block.stateOverrides?.[safe] } } };
}

/** True when two runs gave the same logs. Only the first run traces native transfers, so they do
 * not count; a log that does not parse matches nothing. */
function sameLogs(first: Pass1['logs'], second: Pass1['logs']): boolean {
  if (first.includes(null) || second.includes(null)) return false;
  const [a, b] = [first, second].map((logs) => JSON.stringify(
    logs.filter((log) => log !== null && !NATIVE_LOG_ADDRESSES.includes(log.address))));
  return a === b;
}

/** Each slot, then each balance, before the call and after a second run of it. Empty when a run
 * fails or the second one behaves in another way than the first: nothing is then compared. */
async function probeExtra(
  run: Run, p1: Pass1, slots: readonly Hex[], tokens: readonly Address[],
): Promise<{ before: Word[]; after: Word[] }> {
  const none = { before: [], after: [] };
  if (slots.length + tokens.length === 0) return none;
  const before = await runSimulation(run,
    simRequest([atTime(extraReadsBefore(run, slots, tokens), p1.readTime ?? p1.callTime)]),
    p1.parentTag);
  if (!Array.isArray(before)) return none;
  const after = await runSimulation(run,
    simRequest([atTime(targetBlock(run.safe, run.tx), p1.callTime),
      readBlock(run.safe, slots, tokens)]), p1.parentTag);
  if (!Array.isArray(after)) return none;
  const [[was], [called, now]] = [before, after] as [[SimBlock], [SimBlock, SimBlock]];
  const [target] = called.calls as [CallResult];
  if (!callSucceeded(target, run.tx.operation) || !Array.isArray(target.logs)) return none;
  if (!sameLogs(p1.logs, parseLogs(target.logs))) return none;
  return { before: was.calls.map(returnedWord), after: now.calls.map(returnedWord) };
}

/** The change of each slot, named by its event when it has one. ok is false when a slot does not
 * read. */
function slotChanges(
  slots: readonly Hex[], before: readonly Word[], after: readonly Word[], events: EventSlots,
): { changes: GovernanceChange[]; ok: boolean } {
  const changes: GovernanceChange[] = [];
  let ok = true;
  for (const [i, slot] of slots.entries()) {
    const [was, now] = [before[i], after[i]];
    if (!was || !now) ok = false;
    else if (was !== now) {
      const named = now === ZERO_WORD ? undefined : events.get(slot);
      changes.push(named ?? { kind: 'ChangedStorage', slot, before: was, after: now });
    }
  }
  return { changes, ok };
}

/** The contracts of the Safe itself; they are called in each transaction and are no tokens. */
const infrastructure = (snapshots: readonly SafeSnapshot[]): (Address | null)[] =>
  snapshots.flatMap(({ core }) => (['singleton', 'guard', 'moduleGuard', 'fallbackHandler'] as const)
    .map((field) => addressIn(core.get(field))));

const nftAssets = (decoded: DecodedSimLogs): Address[] =>
  (decoded.truncatedLogs ? [] : decoded.nftTransfers.map((transfer) => transfer.asset));

const isNestedExecution = (safe: Address, log: ParsedLog): boolean => {
  const [event, module] = log.topics;
  return log.address === safe && EXECUTION_TOPICS.includes(event) &&
    !(module && topicAddress(module) === SIM_MODULE);
};

/** True when the Safe has the same official singleton before and after the call. */
function keepsOfficialSingleton(before: SafeSnapshot, after: SafeSnapshot): boolean {
  const word = before.core.get('singleton');
  const singleton = addressIn(word);
  return singleton !== null && isOfficialSingleton(singleton) &&
    word === after.core.get('singleton');
}

/** True when no code but that of an official Safe could write to the storage of the Safe. That
 * code writes the state that the snapshots compare, and hashes that it logs, so the diff shows each
 * change without an access list. A Safe transaction or a module that runs inside the call can
 * delegatecall any contract, but the Safe logs that it ran. */
function onlySafeCodeWrites({ safe, tx }: Run, { p1, before, decoded }: Found): boolean {
  if (!keepsOfficialSingleton(before, p1.after.snapshot)) return false;
  const batch = BATCH_CONTRACTS.get(tx.to.toLowerCase());
  if (tx.operation === 1 && batch?.name !== 'MultiSendCallOnly') return false;
  // Without all the logs, an execution or a hash could be missing.
  if (!Array.isArray(p1.target.logs) || decoded.truncatedLogs) return false;
  return p1.logs.every((log) => log !== null && !isNestedExecution(safe, log));
}

/** The slots and the tokens that only the finished call reveals: from its logs, unless they are
 * truncated, and from its access list. */
async function planAudit(run: Run, found: Found): Promise<AuditPlan> {
  const { p1, before, changes, decoded, tokens } = found;
  const after = p1.after.snapshot;
  const access = await fetchAccessList(run, p1.parentTag);
  const events: EventSlots = decoded.truncatedLogs ? new Map() : eventSlots(run.safe, p1.logs);
  const accounted = accountedSlots(before, after, changes);
  const touched = [...new Set([...events.keys(), ...access.slots])]
    .filter((slot) => !accounted.has(slot));
  const slots = touched.slice(0, MAX_STORAGE_PROBES);
  const infra = infrastructure([before, after]);
  const candidates = decoded.truncatedLogs ? [] : [...p1.logs.flatMap((log) => log?.address ?? []),
    ...access.contracts.filter((contract) => !infra.includes(contract))];
  const { targets, capped } = pickTargets(candidates,
    [run.safe, zeroAddress, ...NATIVE_LOG_ADDRESSES, ...tokens, ...nftAssets(decoded)],
    MAX_BALANCE_PROBES - tokens.length);
  const allKnown = access.ok || onlySafeCodeWrites(run, found);
  return { events, slots, tokens: targets, storageOk: allKnown && slots.length === touched.length,
    balancesOk: !capped, notes: access.ok || decoded.truncatedLogs ? [] : [NO_ACCESS_LIST_NOTE] };
}

/** Compares the slots and the balances of the plan, and names what stays unverified. */
async function audit(run: Run, found: Found): Promise<Audit> {
  const plan = await planAudit(run, found);
  const { slots, tokens } = plan;
  const probe = await probeExtra(run, found.p1, slots, tokens);
  const storage = slotChanges(slots, probe.before, probe.after, plan.events);
  const balances = balanceChanges(tokens, probe.before.slice(slots.length),
    probe.after.slice(slots.length));
  const changes = storage.changes;
  if (!plan.storageOk || !storage.ok) changes.push(unreadable('storage'));
  const balancesOk = found.balancesOk && plan.balancesOk && balances.ok;
  // A result with truncated logs shows no balances, and says that it is incomplete.
  if (!balancesOk && !found.decoded.truncatedLogs) changes.push(unreadable('balances'));
  return { changes: [...found.changes, ...changes], notes: plan.notes,
    deltas: new Map([...found.deltas, ...balances.deltas]) };
}

function resultOf({ p1, decoded }: Found, status: 'success' | 'reverted',
  { changes: governanceChanges, deltas: measured, notes }: Audit): SimulationDiff {
  const state: StateEffects = { gasUsed: BigInt(quantity(p1.target.gasUsed) ?? 0).toString(),
    governanceChanges, stateVerified: unreadableFields(governanceChanges).length === 0, notes };
  if (decoded.truncatedLogs) {
    return { supported: true, status: 'truncated', complete: false, ...decoded, ...state,
      reason: `${decoded.logCount} logs exceeded limit of ${MAX_SIM_LOGS}; log-based asset ` +
        'deltas and approvals omitted to avoid hiding effects after the limit' };
  }
  for (const asset of nftAssets(decoded)) measured.delete(asset);
  return { supported: true, status, complete: true, ...decoded, ...state,
    assetDeltas: reconcileAssetDeltas(decoded.assetDeltas, measured, p1.pinned) };
}

/** Runs 2-block eth_simulateV1 with zero pre-calls, raw SLOAD state diffs, STATICCALL balanceOf,
 * and eth_createAccessList storage auditing. The result describes the simulation: a target can
 * tell it from the real transaction, for example by its caller, and act in another way there. So
 * a clean diff does not make a delegatecall to an unknown contract safe. */
export async function simulateDiff(
  ep: RpcEndpoint, safe: Address, tx: Tx, signal?: AbortSignal,
): Promise<SimulationDiff> {
  const run: Run = { ep, safe, tx, signal };
  const { targets: tokens, capped } = initialTargets(safe, tx);
  const p1 = await runPass1(run, tokens);
  if ('supported' in p1) return p1;
  const { snapshot: before, balances } = await readBefore(run, p1, tokens);
  const changes = diffSafeSnapshots(before, p1.after.snapshot);
  const decoded = decodeSimLogs(safe, Array.isArray(p1.target.logs) ? p1.target.logs : []);
  const { deltas, ok } = balanceChanges(['native', ...tokens], balances, p1.after.balances);
  const found: Found = { p1, before, changes, decoded, tokens, deltas,
    balancesOk: ok && !capped && deltas.has('native') };
  // A reverted call changes nothing, so there is nothing more to look for.
  if (!callSucceeded(p1.target, tx.operation)) {
    return resultOf(found, 'reverted', { changes, deltas, notes: [] });
  }
  return resultOf(found, 'success', await audit(run, found));
}

function changeLine(change: GovernanceChange): string {
  if (change.kind === 'ApprovedHash') return `ApprovedHash ${change.hash} by ${change.owner}`;
  if (change.kind === 'ChangedStorage') {
    return `ChangedStorage ${change.slot}: ${change.before} -> ${change.after}`;
  }
  const { kind, ...value } = change;
  return `${kind} ${Object.values(value).join(' ')}`; // Each other kind has one value.
}

const counted = (items: readonly unknown[], name: string): string =>
  (items.length > 0 ? `, ${items.length} ${name}(s)` : '');

function effectLines(diff: LogEffects): string[] {
  return [
    ...diff.assetDeltas.map((d) => `  asset ${d.asset}: ${BigInt(d.delta) > 0n ? '+' : ''}${
      d.delta} ${d.transfers > 0 ? `(${d.transfers} transfer(s))` : '(balance change)'}`),
    ...diff.nftTransfers.map((n) => `  nft ${n.asset} #${n.tokenId}: ${n.from} -> ${n.to}`),
    ...diff.erc1155Transfers.map((t) =>
      `  erc1155 ${t.asset} #${t.tokenId} x${t.amount}: ${t.from} -> ${t.to}`),
    ...diff.approvals.map((a) => `  approval ${a.asset} spender ${a.spender}: ${a.amount}${
      a.via ? ` via ${a.via}` : ''}${a.unlimited ? ' (UNLIMITED)' : ''}`),
  ];
}

/** Formats a SimulationDiff as concise human-readable lines for CLI output. */
export function formatSimulationDiff(diff: SimulationDiff): string[] {
  if (!diff.supported) return [`Simulated diff (eth_simulateV1): unavailable (${diff.reason})`];
  const title = 'Simulated effects (eth_simulateV1)';
  if (diff.status === 'error') return [`${title} [FAILED]: ${diff.reason}`];
  const missing = unreadableFields(diff.governanceChanges);
  const partial = diff.stateVerified ? ''
    : ` (partial Safe state verification; NOT VERIFIED: ${missing.join(', ')})`;
  const changes = diff.governanceChanges.map((change) => `  governance ${changeLine(change)}`);
  const notes = diff.notes.map((note) => `  note: ${note}`);
  if (diff.status === 'truncated') {
    return [`${title} [INCOMPLETE]: ${diff.reason}${partial}`, ...changes, ...notes];
  }
  return [`${title}${diff.status === 'reverted' ? ' [REVERTED]' : ''}: ` +
    `${diff.assetDeltas.length} asset delta(s), ${diff.approvals.length} approval(s), ` +
    `${changes.length - missing.length} governance change(s)` +
    `${counted(diff.nftTransfers, 'NFT transfer')}` +
    `${counted(diff.erc1155Transfers, 'ERC-1155 transfer')}${partial}`,
  ...effectLines(diff), ...changes, ...notes];
}
