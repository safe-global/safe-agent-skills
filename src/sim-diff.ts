import {
  decodeAbiParameters, decodeFunctionResult, encodeAbiParameters, encodeFunctionData,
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
  | 'owners' | 'threshold' | 'modules' | 'singleton'
  | 'guard' | 'moduleGuard' | 'fallbackHandler';
type GovernanceChange =
  | { kind: 'ChangedSingleton'; singleton: Address }
  | { kind: 'AddedOwner' | 'RemovedOwner'; owner: Address }
  | { kind: 'ChangedThreshold'; threshold: string }
  | { kind: 'EnabledModule' | 'DisabledModule'; module: Address }
  | { kind: 'ChangedGuard' | 'ChangedModuleGuard'; guard: Address }
  | { kind: 'ChangedFallbackHandler'; handler: Address }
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
const [MAX_BALANCE_PROBES, MODULE_PAGE_SIZE, STATE_READ_COUNT] = [32, 100n, 7];
const SIM_MODULE = getAddress('0x0000000000000000000000000000000000005afe');
const NATIVE_LOG_ADDRESSES = new Set([
  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '0xfffffffffffffffffffffffffffffffffffffffe',
]);
const MODULE_GUARD_SLOT: Hex = '0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947';
const FALLBACK_HANDLER_SLOT: Hex = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';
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
  'function getStorageAt(uint256 offset, uint256 length) view returns (bytes)',
  'function balanceOf(address account) view returns (uint256)',
  'function execTransactionFromModule(address to, uint256 value, bytes data, uint8 operation) returns (bool)',
]);

const [TOPIC_TRANSFER, TOPIC_APPROVAL, TOPIC_APPROVAL_ALL, TOPIC_PERMIT2_APPROVAL,
  TOPIC_PERMIT2_PERMIT, TOPIC_TRANSFER_SINGLE, TOPIC_TRANSFER_BATCH] = [
  'Transfer(address,address,uint256)', 'Approval(address,address,uint256)',
  'ApprovalForAll(address,address,bool)', 'Approval(address,address,address,uint160,uint48)',
  'Permit(address,address,address,uint160,uint48,uint48)',
  'TransferSingle(address,address,address,uint256,uint256)',
  'TransferBatch(address,address,address,uint256[],uint256[])',
].map((sig) => keccak256(toHex(sig)).toLowerCase()) as [
  string, string, string, string, string, string, string,
];

const slotCall = (slot: bigint) =>
  encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'getStorageAt', args: [slot, 1n] });
const STATE_CALL_DATA: readonly Hex[] = [
  encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'getOwners' }),
  encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'getThreshold' }),
  encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'getModulesPaginated',
    args: [SENTINEL, MODULE_PAGE_SIZE] }),
  slotCall(0n), slotCall(BigInt(GUARD_SLOT)),
  slotCall(BigInt(MODULE_GUARD_SLOT)), slotCall(BigInt(FALLBACK_HANDLER_SLOT)),
];

type ParsedLog = { address: Address; topics: Hex[]; data: Hex };
type Acc = {
  deltas: Map<Address | 'native', { net: bigint; transfers: number }>;
  nftTransfers: NftTransfer[]; erc1155Transfers: Erc1155Transfer[];
  approvals: SimulatedApproval[]; overflow: boolean;
};
type ModulePage = { list: Address[]; complete: boolean };
type SafeSnapshot = {
  owners: Address[] | null; threshold: bigint | null; modules: ModulePage | null;
  singleton: Address | null; guard: Address | null;
  moduleGuard: Address | null; fallbackHandler: Address | null;
};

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
  return { address: getAddress(raw.address), topics, data: raw.data as Hex };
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
    return void acc.nftTransfers.push({ asset: log.address, from, to, tokenId: BigInt(t3).toString() });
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
  if (from === to || (from.toLowerCase() !== safeLower && to.toLowerCase() !== safeLower)) return null;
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
  try { [ids, values] = decodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], log.data); }
  catch { return; }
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
  call: Record<string, string>;
  stateOverrides?: Record<string, { stateDiff: Record<string, Hex> }>;
} {
  if (tx.operation === 0) {
    const call: Record<string, string> = { from: safe, to: tx.to, data: tx.data };
    if (tx.value > 0n) call.value = toHex(tx.value);
    return { call };
  }
  const execData = encodeFunctionData({
    abi: SAFE_STATE_ABI, functionName: 'execTransactionFromModule',
    args: [tx.to, tx.value, tx.data, 1],
  });
  const moduleSlot = keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }], [SIM_MODULE, 1n],
  ));
  return {
    call: { from: SIM_MODULE, to: safe, data: execData },
    stateOverrides: { [safe]: { stateDiff: { [moduleSlot]: pad(SENTINEL, { size: 32 }) } } },
  };
}

const balanceCallSpec = (safe: Address, targets: readonly Address[]): Record<string, string>[] => {
  const data = encodeFunctionData({ abi: SAFE_STATE_ABI, functionName: 'balanceOf', args: [safe] });
  return targets.map((to) => ({ to, data }));
};

function simRequest(
  calls: Record<string, string>[],
  stateOverrides: Record<string, { stateDiff: Record<string, Hex> }> | undefined,
  traceTransfers: boolean,
): Record<string, unknown> {
  const blockCall: Record<string, unknown> = { calls };
  if (stateOverrides !== undefined) blockCall.stateOverrides = stateOverrides;
  return { blockStateCalls: [blockCall], traceTransfers, validation: false };
}

/** Builds an eth_simulateV1 request wrapping a Safe tx with before/after state & balance reads. */
export function buildSimulateRequest(
  safe: Address, tx: Tx, balanceTargets: readonly Address[] = [],
): Record<string, unknown> {
  const stateCalls = STATE_CALL_DATA.map((data) => ({ to: safe, data }));
  const balCalls = balanceCallSpec(safe, balanceTargets);
  const { call, stateOverrides } = targetCallSpec(safe, tx);
  return simRequest([...stateCalls, ...balCalls, call, ...balCalls, ...stateCalls],
    stateOverrides, true);
}

const isCallOk = (c: Record<string, unknown>) => c.status === '0x1' || c.status === 1;
const callReturnHex = (c: Record<string, unknown>): Hex | null =>
  isCallOk(c) && typeof c.returnData === 'string' && HEX_RE.test(c.returnData) && c.returnData !== '0x'
    ? (c.returnData as Hex) : null;

function callSucceeded(c: Record<string, unknown>, operation: 0 | 1): boolean {
  if (!isCallOk(c)) return false;
  if (operation === 0) return true;
  return typeof c.returnData === 'string' && c.returnData.length === 66 &&
    HEX_RE.test(c.returnData) && BigInt(c.returnData) === 1n;
}

function decodeSafeCall<T>(callRes: Record<string, unknown>, fn: (data: Hex) => T): T | null {
  const hex = callReturnHex(callRes);
  if (hex === null) return null;
  try { return fn(hex); } catch { return null; }
}

const decodeSlotWord = (callRes: Record<string, unknown>): Address | null =>
  decodeSafeCall(callRes, (data) => {
    const raw = decodeFunctionResult({ abi: SAFE_STATE_ABI, functionName: 'getStorageAt', data });
    if (!SLOT_ADDRESS_RE.test(raw)) throw new Error('bad slot');
    return getAddress(`0x${raw.slice(-40)}`);
  });

function parseSafeSnapshot(slice: readonly Record<string, unknown>[]): SafeSnapshot {
  const [c0, c1, c2, c3, c4, c5, c6] = slice as [
    Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
    Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
  ];
  return {
    owners: decodeSafeCall(c0, (d) =>
      [...decodeFunctionResult({ abi: SAFE_STATE_ABI, functionName: 'getOwners', data: d })].map((a) => getAddress(a))),
    threshold: decodeSafeCall(c1, (d) =>
      decodeFunctionResult({ abi: SAFE_STATE_ABI, functionName: 'getThreshold', data: d })),
    modules: decodeSafeCall(c2, (d) => {
      const [list, next] = decodeFunctionResult({ abi: SAFE_STATE_ABI, functionName: 'getModulesPaginated', data: d });
      return { list: list.map((a) => getAddress(a)), complete: getAddress(next) === SENTINEL };
    }),
    singleton: decodeSlotWord(c3), guard: decodeSlotWord(c4),
    moduleGuard: decodeSlotWord(c5), fallbackHandler: decodeSlotWord(c6),
  };
}

function diffAddressSet(
  before: readonly Address[], after: readonly Address[],
  add: (a: Address) => GovernanceChange, rem: (a: Address) => GovernanceChange,
): GovernanceChange[] {
  const [bSet, aSet] = [new Set(before.map((a) => a.toLowerCase())), new Set(after.map((a) => a.toLowerCase()))];
  return [...after.filter((a) => !bSet.has(a.toLowerCase())).map(add),
    ...before.filter((a) => !aSet.has(a.toLowerCase())).map(rem)];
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

function diffSafeSnapshots(before: SafeSnapshot, after: SafeSnapshot): {
  governanceChanges: GovernanceChange[]; stateVerified: boolean;
} {
  const changes: GovernanceChange[] = [];
  let ok = diffSlotField(changes, 'singleton', before.singleton, after.singleton, (singleton) => ({ kind: 'ChangedSingleton', singleton }));
  if (before.owners && after.owners) {
    changes.push(...diffAddressSet(before.owners, after.owners, (owner) => ({ kind: 'AddedOwner', owner }), (owner) => ({ kind: 'RemovedOwner', owner })));
  } else { if (before.owners) changes.push({ kind: 'StateUnreadable', field: 'owners' }); ok = false; }
  if (before.threshold !== null && after.threshold !== null) {
    if (before.threshold !== after.threshold) changes.push({ kind: 'ChangedThreshold', threshold: after.threshold.toString() });
  } else { if (before.threshold !== null) changes.push({ kind: 'StateUnreadable', field: 'threshold' }); ok = false; }
  if (before.modules && after.modules && before.modules.complete && after.modules.complete) {
    changes.push(...diffAddressSet(before.modules.list, after.modules.list, (module) => ({ kind: 'EnabledModule', module }), (module) => ({ kind: 'DisabledModule', module })));
  } else { if (before.modules) changes.push({ kind: 'StateUnreadable', field: 'modules' }); ok = false; }
  ok = diffSlotField(changes, 'guard', before.guard, after.guard, (guard) => ({ kind: 'ChangedGuard', guard })) && ok;
  ok = diffSlotField(changes, 'moduleGuard', before.moduleGuard, after.moduleGuard, (guard) => ({ kind: 'ChangedModuleGuard', guard })) && ok;
  ok = diffSlotField(changes, 'fallbackHandler', before.fallbackHandler, after.fallbackHandler, (handler) => ({ kind: 'ChangedFallbackHandler', handler })) && ok;
  return { governanceChanges: changes, stateVerified: ok };
}

function initialBalanceTargets(safe: Address, tx: Tx): Address[] {
  const seen = new Set<string>([safe.toLowerCase(), zeroAddress]);
  const out: Address[] = [];
  const push = (addr: Address) => {
    const low = addr.toLowerCase();
    if (!seen.has(low) && out.length < MAX_BALANCE_PROBES) { seen.add(low); out.push(getAddress(addr)); }
  };
  push(tx.to);
  if (tx.operation === 1) {
    const batch = decodeBatch(tx.data);
    if (!('error' in batch)) for (const inner of batch.calls) push(inner.to);
  }
  return out;
}

function discoveredBalanceTargets(
  safe: Address, rawLogs: readonly unknown[], already: readonly Address[], nftAssets: ReadonlySet<string>,
): Address[] {
  const seen = new Set<string>([
    safe.toLowerCase(), zeroAddress, ...NATIVE_LOG_ADDRESSES,
    ...already.map((a) => a.toLowerCase()), ...nftAssets,
  ]);
  const limit = MAX_BALANCE_PROBES - already.length;
  const out: Address[] = [];
  for (let i = 0; i < rawLogs.length && out.length < limit; i++) {
    const log = parseLog(rawLogs[i]);
    if (log !== null && !seen.has(log.address.toLowerCase())) {
      seen.add(log.address.toLowerCase());
      out.push(log.address);
    }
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
    const [bHex, aHex] = [callReturnHex(bCall), callReturnHex(aCall)];
    if (bHex?.length === 66 && aHex?.length === 66) out.set(target, BigInt(aHex) - BigInt(bHex));
  }
}

function reconcileAssetDeltas(
  logDeltas: readonly AssetDelta[], balanceDeltas: ReadonlyMap<Address, bigint>,
  nftAssets: ReadonlySet<string>,
): AssetDelta[] {
  const merged = new Map<Address | 'native', { net: bigint; transfers: number }>();
  for (const d of logDeltas) merged.set(d.asset, { net: BigInt(d.delta), transfers: d.transfers });
  for (const [asset, net] of balanceDeltas) {
    if (nftAssets.has(asset.toLowerCase())) continue;
    if (net === 0n) merged.delete(asset);
    else merged.set(asset, { net, transfers: merged.get(asset)?.transfers ?? 0 });
  }
  return sortAssetDeltas(merged);
}

function extractSimBlock(result: unknown, expectedCalls: number): {
  calls: Record<string, unknown>[]; blockNumber: string | undefined;
} | null {
  if (!Array.isArray(result) || !isObject(result[0])) return null;
  const calls = result[0].calls;
  if (!Array.isArray(calls) || calls.length !== expectedCalls || !calls.every(isObject)) return null;
  return { calls: calls as Record<string, unknown>[],
    blockNumber: typeof result[0].number === 'string' ? result[0].number : undefined };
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

const parentBlockTag = (blockNumber: string | undefined): string =>
  blockNumber !== undefined && QUANTITY_RE.test(blockNumber) && BigInt(blockNumber) > 0n
    ? toHex(BigInt(blockNumber) - 1n) : 'latest';
const parseGasUsed = (raw: unknown): string =>
  typeof raw === 'string' && QUANTITY_RE.test(raw) ? BigInt(raw).toString() : '0';

async function probeExtraBalances(
  ep: RpcEndpoint, safe: Address, tx: Tx, extra: readonly Address[],
  blockTag: string, out: Map<Address, bigint>, signal?: AbortSignal,
): Promise<void> {
  if (extra.length === 0) return;
  const balCalls = balanceCallSpec(safe, extra);
  const { call, stateOverrides } = targetCallSpec(safe, tx);
  try {
    const req = simRequest([...balCalls, call, ...balCalls], stateOverrides, false);
    const ans = await rpc(ep, 'eth_simulateV1', [req, blockTag], signal);
    if ('error' in ans) return;
    const block = extractSimBlock(ans.result, extra.length * 2 + 1);
    const targetCall = block?.calls[extra.length];
    if (block !== null && targetCall !== undefined && callSucceeded(targetCall, tx.operation)) {
      collectBalanceDeltas(extra, block.calls.slice(0, extra.length),
        block.calls.slice(extra.length + 1), out);
    }
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
  }
}

/** Runs eth_simulateV1 with before/after Safe state & token balance diffs plus log decoding. */
export async function simulateDiff(
  ep: RpcEndpoint, safe: Address, tx: Tx, signal?: AbortSignal,
): Promise<SimulationDiff> {
  const initialTargets = initialBalanceTargets(safe, tx);
  const k = initialTargets.length;
  let answer: Awaited<ReturnType<typeof rpc>>;
  try {
    answer = await rpc(
      ep, 'eth_simulateV1', [buildSimulateRequest(safe, tx, initialTargets), 'latest'], signal,
    );
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return classifyCliError(error);
  }
  if ('error' in answer) return classifyRpcError(answer.error.code, answer.error.message);
  const block = extractSimBlock(answer.result, STATE_READ_COUNT * 2 + k * 2 + 1);
  if (block === null) return { supported: false, reason: 'unexpected eth_simulateV1 response' };
  const targetIdx = STATE_READ_COUNT + k;
  const targetRes = block.calls[targetIdx]!;
  const { governanceChanges, stateVerified } = diffSafeSnapshots(
    parseSafeSnapshot(block.calls.slice(0, STATE_READ_COUNT)),
    parseSafeSnapshot(block.calls.slice(targetIdx + k + 1)),
  );
  const gasUsed = parseGasUsed(targetRes.gasUsed);
  const status = callSucceeded(targetRes, tx.operation) ? 'success' : 'reverted';
  const rawLogs = Array.isArray(targetRes.logs) ? targetRes.logs : [];
  const decoded = decodeSimLogs(safe, rawLogs);
  if (decoded.truncatedLogs) {
    return {
      supported: true, status: 'truncated', complete: false, gasUsed,
      logCount: decoded.logCount, truncatedLogs: true,
      reason: `${decoded.logCount} logs exceeded limit of ${MAX_SIM_LOGS}; log-based asset ` +
        'deltas and approvals omitted to avoid hiding effects after the limit',
      governanceChanges, stateVerified,
    };
  }
  const nftAssets = new Set(decoded.nftTransfers.map((n) => n.asset.toLowerCase()));
  const balanceDeltas = new Map<Address, bigint>();
  collectBalanceDeltas(initialTargets, block.calls.slice(STATE_READ_COUNT, targetIdx),
    block.calls.slice(targetIdx + 1, targetIdx + k + 1), balanceDeltas);
  if (status === 'success') {
    const extra = discoveredBalanceTargets(safe, rawLogs, initialTargets, nftAssets);
    await probeExtraBalances(ep, safe, tx, extra, parentBlockTag(block.blockNumber),
      balanceDeltas, signal);
  }
  return {
    supported: true, status, complete: true, gasUsed, logCount: decoded.logCount,
    truncatedLogs: false,
    assetDeltas: reconcileAssetDeltas(decoded.assetDeltas, balanceDeltas, nftAssets),
    nftTransfers: decoded.nftTransfers, erc1155Transfers: decoded.erc1155Transfers,
    approvals: decoded.approvals, governanceChanges, stateVerified,
  };
}

function formatGovChange(c: GovernanceChange): string {
  if ('singleton' in c) return `${c.kind} ${c.singleton}`;
  if ('owner' in c) return `${c.kind} ${c.owner}`;
  if ('threshold' in c) return `${c.kind} ${c.threshold}`;
  if ('module' in c) return `${c.kind} ${c.module}`;
  if ('guard' in c) return `${c.kind} ${c.guard}`;
  return 'handler' in c ? `${c.kind} ${c.handler}` : `${c.kind} ${c.field}`;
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
