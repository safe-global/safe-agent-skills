import {
  encodeAbiParameters, encodeFunctionData, getAddress, isAddress, keccak256, pad, toHex,
} from 'viem';
import type { Address, Hex } from 'viem';
import type { Tx } from './guard.ts';
import { SENTINEL } from './deployments.ts';
import { CliError } from './errors.ts';
import { isObject } from './lib.ts';
import { rpc } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';

type AssetDelta = { asset: Address | 'native'; delta: string; transfers: number };
type NftTransfer = { asset: Address; from: Address; to: Address; tokenId: string };
type SimulatedApproval = { asset: Address; spender: Address; amount: string; unlimited: boolean };
type GovernanceEvent =
  | { kind: 'AddedOwner' | 'RemovedOwner'; owner: Address }
  | { kind: 'ChangedThreshold'; threshold: string }
  | { kind: 'EnabledModule' | 'DisabledModule'; module: Address }
  | { kind: 'ChangedGuard' | 'ChangedModuleGuard'; guard: Address }
  | { kind: 'ChangedFallbackHandler'; handler: Address };

export type SimulationDiff =
  | {
    supported: true;
    status: 'success' | 'reverted';
    gasUsed: string;
    logCount: number;
    truncatedLogs: boolean;
    assetDeltas: AssetDelta[];
    nftTransfers: NftTransfer[];
    approvals: SimulatedApproval[];
    governanceEvents: GovernanceEvent[];
  }
  | { supported: false; reason: string };

export const MAX_SIM_LOGS = 500;
const SIM_MODULE = getAddress('0x0000000000000000000000000000000000005afe');
const NATIVE_LOG_ADDRESS = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const UNLIMITED_MIN = 2n ** 255n;
const UNLIMITED_96 = (1n << 96n) - 1n;
const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const TOPIC_RE = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY_RE = /^0x[0-9a-fA-F]{1,64}$/;
const EXEC_FROM_MODULE_ABI = [{
  type: 'function', name: 'execTransactionFromModule', stateMutability: 'nonpayable',
  inputs: [
    { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' },
  ],
  outputs: [{ name: 'success', type: 'bool' }],
}] as const;

const topicOf = (sig: string) => keccak256(toHex(sig)).toLowerCase();
const TOPIC_TRANSFER = topicOf('Transfer(address,address,uint256)');
const TOPIC_APPROVAL = topicOf('Approval(address,address,uint256)');
const TOPIC_APPROVAL_ALL = topicOf('ApprovalForAll(address,address,bool)');
const TOPIC_ADDED_OWNER = topicOf('AddedOwner(address)');
const TOPIC_REMOVED_OWNER = topicOf('RemovedOwner(address)');
const TOPIC_CHANGED_THRESHOLD = topicOf('ChangedThreshold(uint256)');
const TOPIC_ENABLED_MODULE = topicOf('EnabledModule(address)');
const TOPIC_DISABLED_MODULE = topicOf('DisabledModule(address)');
const TOPIC_CHANGED_GUARD = topicOf('ChangedGuard(address)');
const TOPIC_CHANGED_MODULE_GUARD = topicOf('ChangedModuleGuard(address)');
const TOPIC_CHANGED_FALLBACK = topicOf('ChangedFallbackHandler(address)');

type GovAddrBuilder = (addr: Address) => GovernanceEvent;
const GOV_ADDR_EVENTS: ReadonlyMap<string, GovAddrBuilder> = new Map<string, GovAddrBuilder>([
  [TOPIC_ADDED_OWNER, (owner) => ({ kind: 'AddedOwner', owner })],
  [TOPIC_REMOVED_OWNER, (owner) => ({ kind: 'RemovedOwner', owner })],
  [TOPIC_ENABLED_MODULE, (module) => ({ kind: 'EnabledModule', module })],
  [TOPIC_DISABLED_MODULE, (module) => ({ kind: 'DisabledModule', module })],
  [TOPIC_CHANGED_GUARD, (guard) => ({ kind: 'ChangedGuard', guard })],
  [TOPIC_CHANGED_MODULE_GUARD, (guard) => ({ kind: 'ChangedModuleGuard', guard })],
  [TOPIC_CHANGED_FALLBACK, (handler) => ({ kind: 'ChangedFallbackHandler', handler })],
]);

type ParsedLog = { address: Address; topics: Hex[]; data: Hex };
type Acc = {
  deltas: Map<Address | 'native', { net: bigint; transfers: number }>;
  nftTransfers: NftTransfer[];
  approvals: SimulatedApproval[];
  governanceEvents: GovernanceEvent[];
};

const topicAddress = (topic: Hex): Address => getAddress(`0x${topic.slice(-40)}`);

function dataWord(data: Hex, index: number): bigint | null {
  const start = 2 + index * 64;
  if (data.length < start + 64) return null;
  return BigInt(`0x${data.slice(start, start + 64)}`);
}

function dataAddress(data: Hex, index: number): Address | null {
  const start = 2 + index * 64;
  if (data.length < start + 64) return null;
  return getAddress(`0x${data.slice(start + 24, start + 64)}`);
}

function parseTopics(raw: unknown): Hex[] | null {
  if (!Array.isArray(raw)) return null;
  const topics: Hex[] = [];
  for (const t of raw) {
    if (typeof t !== 'string' || !TOPIC_RE.test(t)) return null;
    topics.push(t.toLowerCase() as Hex);
  }
  return topics;
}

function parseLog(raw: unknown): ParsedLog | null {
  if (!isObject(raw) || typeof raw.address !== 'string' || typeof raw.data !== 'string') {
    return null;
  }
  if (!isAddress(raw.address, { strict: false }) || !HEX_RE.test(raw.data)) return null;
  const topics = parseTopics(raw.topics);
  if (topics === null) return null;
  return { address: getAddress(raw.address), topics, data: raw.data as Hex };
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
    log.address.toLowerCase() === NATIVE_LOG_ADDRESS ? 'native' : log.address;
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

function buildApprovalEntry(
  topic0: Hex | undefined, asset: Address, spender: Address, word: bigint,
): SimulatedApproval {
  if (topic0 === TOPIC_APPROVAL) {
    return {
      asset, spender, amount: word.toString(),
      unlimited: word >= UNLIMITED_MIN || word === UNLIMITED_96,
    };
  }
  const approved = word !== 0n;
  return { asset, spender, amount: approved ? 'all' : 'revoked', unlimited: approved };
}

function isNftApproval(log: ParsedLog, t0: Hex | undefined): boolean {
  return t0 === TOPIC_APPROVAL && log.topics.length === 4 && log.topics[3] !== undefined;
}

function recordApproval(acc: Acc, safeLower: string, log: ParsedLog): void {
  const [t0, t1, t2, t3] = log.topics;
  if (t1 === undefined || t2 === undefined || topicAddress(t1).toLowerCase() !== safeLower) return;
  if (isNftApproval(log, t0) && t3 !== undefined) {
    acc.approvals.push({
      asset: log.address, spender: topicAddress(t2), amount: `#${BigInt(t3).toString()}`,
      unlimited: false,
    });
    return;
  }
  if (log.topics.length !== 3) return;
  const word = dataWord(log.data, 0);
  if (word !== null) {
    acc.approvals.push(buildApprovalEntry(t0, log.address, topicAddress(t2), word));
  }
}

function recordGovernance(acc: Acc, log: ParsedLog): void {
  const [t0, t1] = log.topics;
  if (t0 === undefined) return;
  if (t0 === TOPIC_CHANGED_THRESHOLD) {
    const threshold = dataWord(log.data, 0);
    if (threshold !== null) {
      acc.governanceEvents.push({ kind: 'ChangedThreshold', threshold: threshold.toString() });
    }
    return;
  }
  const build = GOV_ADDR_EVENTS.get(t0);
  if (build === undefined) return;
  const addr = t1 !== undefined ? topicAddress(t1) : dataAddress(log.data, 0);
  if (addr !== null) acc.governanceEvents.push(build(addr));
}

function sortAssetDeltas(deltas: Acc['deltas']): AssetDelta[] {
  return [...deltas.entries()]
    .sort(([a], [b]) => (a === 'native' ? -1 : b === 'native' ? 1 : a.localeCompare(b)))
    .map(([asset, { net, transfers }]) => ({ asset, delta: net.toString(), transfers }));
}

function processLog(acc: Acc, safeLower: string, raw: unknown): void {
  const log = parseLog(raw);
  const t0 = log?.topics[0];
  if (log === null || t0 === undefined) return;
  if (t0 === TOPIC_TRANSFER) recordTransfer(acc, safeLower, log);
  else if (t0 === TOPIC_APPROVAL || t0 === TOPIC_APPROVAL_ALL) recordApproval(acc, safeLower, log);
  else if (log.address.toLowerCase() === safeLower) recordGovernance(acc, log);
}

/** Decodes bounded eth_simulateV1 logs into Safe asset deltas, approvals, and governance events. */
export function decodeSimLogs(safe: Address, rawLogs: readonly unknown[]) {
  const safeLower = safe.toLowerCase();
  const limit = Math.min(rawLogs.length, MAX_SIM_LOGS);
  const acc: Acc = { deltas: new Map(), nftTransfers: [], approvals: [], governanceEvents: [] };
  for (let i = 0; i < limit; i++) processLog(acc, safeLower, rawLogs[i]);
  return {
    logCount: rawLogs.length,
    truncatedLogs: rawLogs.length > MAX_SIM_LOGS,
    assetDeltas: sortAssetDeltas(acc.deltas),
    nftTransfers: acc.nftTransfers,
    approvals: acc.approvals,
    governanceEvents: acc.governanceEvents,
  };
}

/** Builds an EIP-7523 eth_simulateV1 request for a Safe CALL or DELEGATECALL. */
export function buildSimulateRequest(safe: Address, tx: Tx): Record<string, unknown> {
  if (tx.operation === 0) {
    const call: Record<string, string> = { from: safe, to: tx.to, data: tx.data };
    if (tx.value > 0n) call.value = toHex(tx.value);
    return { blockStateCalls: [{ calls: [call] }], traceTransfers: true, validation: false };
  }
  const execData = encodeFunctionData({
    abi: EXEC_FROM_MODULE_ABI,
    functionName: 'execTransactionFromModule',
    args: [tx.to, tx.value, tx.data, 1],
  });
  const moduleSlot = keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [SIM_MODULE, 1n],
  ));
  return {
    blockStateCalls: [{
      stateOverrides: {
        [safe]: { stateDiff: { [moduleSlot]: pad(SENTINEL, { size: 32 }) } },
      },
      calls: [{ from: SIM_MODULE, to: safe, data: execData }],
    }],
    traceTransfers: true,
    validation: false,
  };
}

function callSucceeded(callRes: Record<string, unknown>, operation: 0 | 1): boolean {
  const rawOk = callRes.status === '0x1' || callRes.status === 1;
  if (!rawOk) return false;
  if (operation === 0) return true;
  const ret = callRes.returnData;
  return typeof ret === 'string' && ret.length === 66 && HEX_RE.test(ret) && BigInt(ret) === 1n;
}

function extractSimCall(result: unknown): Record<string, unknown> | null {
  if (!Array.isArray(result) || !isObject(result[0])) return null;
  const calls = result[0].calls;
  return Array.isArray(calls) && isObject(calls[0]) ? calls[0] : null;
}

function parseGasUsed(raw: unknown): string {
  return typeof raw === 'string' && QUANTITY_RE.test(raw) ? BigInt(raw).toString() : '0';
}

/** Runs eth_simulateV1 and decodes asset deltas, approvals, and Safe governance events. */
export async function simulateDiff(
  ep: RpcEndpoint, safe: Address, tx: Tx, signal?: AbortSignal,
): Promise<SimulationDiff> {
  let answer: Awaited<ReturnType<typeof rpc>>;
  try {
    answer = await rpc(ep, 'eth_simulateV1', [buildSimulateRequest(safe, tx), 'latest'], signal);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return { supported: false, reason: error.message };
  }
  if ('error' in answer) return { supported: false, reason: answer.error.message };
  const callRes = extractSimCall(answer.result);
  if (callRes === null) return { supported: false, reason: 'unexpected eth_simulateV1 response' };
  const rawLogs = Array.isArray(callRes.logs) ? callRes.logs : [];
  return {
    supported: true,
    status: callSucceeded(callRes, tx.operation) ? 'success' : 'reverted',
    gasUsed: parseGasUsed(callRes.gasUsed),
    ...decodeSimLogs(safe, rawLogs),
  };
}

function formatGovEvent(e: GovernanceEvent): string {
  if ('owner' in e) return `${e.kind} ${e.owner}`;
  if ('threshold' in e) return `${e.kind} ${e.threshold}`;
  if ('module' in e) return `${e.kind} ${e.module}`;
  if ('guard' in e) return `${e.kind} ${e.guard}`;
  return `${e.kind} ${e.handler}`;
}

function formatSignedDelta(delta: string): string {
  if (delta.startsWith('-') || delta === '0') return delta;
  return `+${delta}`;
}

/** Formats a SimulationDiff as concise human-readable lines for CLI output. */
export function formatSimulationDiff(diff: SimulationDiff): string[] {
  if (!diff.supported) {
    return [`Simulated diff (eth_simulateV1): unavailable (${diff.reason})`];
  }
  const nftPart = diff.nftTransfers.length > 0
    ? `, ${diff.nftTransfers.length} NFT transfer(s)` : '';
  const truncPart = diff.truncatedLogs ? ` (truncated at ${MAX_SIM_LOGS} logs)` : '';
  const revPart = diff.status === 'reverted' ? ' [REVERTED]' : '';
  const head = `Simulated effects (eth_simulateV1)${revPart}: ${diff.assetDeltas.length} ` +
    `asset delta(s), ${diff.approvals.length} approval(s), ` +
    `${diff.governanceEvents.length} governance event(s)${nftPart}${truncPart}`;
  return [
    head,
    ...diff.assetDeltas.map((d) =>
      `  asset ${d.asset}: ${formatSignedDelta(d.delta)} (${d.transfers} transfer(s))`),
    ...diff.nftTransfers.map((n) => `  nft ${n.asset} #${n.tokenId}: ${n.from} -> ${n.to}`),
    ...diff.approvals.map((a) => `  approval ${a.asset} spender ${a.spender}: ${a.amount}` +
      (a.unlimited ? ' (UNLIMITED)' : '')),
    ...diff.governanceEvents.map((e) => `  governance ${formatGovEvent(e)}`),
  ];
}
