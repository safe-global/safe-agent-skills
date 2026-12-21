import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  encodeAbiParameters, encodeFunctionData, getAddress, keccak256, maxUint256, pad,
  parseAbi, parseAbiParameters, toHex, zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import { GUARD_SLOT, SENTINEL, isOfficialSingleton } from '../src/deployments.ts';
import { endpoint } from '../src/rpc.ts';
import {
  MAX_SIM_LOGS, MAX_STORAGE_PROBES, buildSimulateRequest, decodeSimLogs,
  formatSimulationDiff, simulateDiff,
} from '../src/sim-diff.ts';

const [SAFE, OTHER, SPENDER, USDC, WXDAI, PERMIT2, NFT, ERC1155, GUARD, MODULE, HANDLER, SINGLETON,
  SINGLETON_NEW] = [
  '0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b', '0x1111111111111111111111111111111111111111',
  '0x2222222222222222222222222222222222222222', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  '0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d', '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  '0x3333333333333333333333333333333333333333', '0x7777777777777777777777777777777777777777',
  '0x4444444444444444444444444444444444444444', '0x5555555555555555555555555555555555555555',
  '0x6666666666666666666666666666666666666666', '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762',
  '0x41675C099F32341bf84BFc5382aF534df5C7461a',
].map((a) => getAddress(a)) as [
  Address, Address, Address, Address, Address, Address, Address, Address,
  Address, Address, Address, Address, Address,
];
const NATIVE_LOG = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const GETH_NATIVE_LOG = '0xfffffffffffffffffffffffffffffffffffffffe';
const STATIC_CALLER = getAddress('0x0000000000000000000000000000000000005af1');
const SLOT_SINGLETON = pad(toHex(0n), { size: 32 }).toLowerCase() as Hex;
const SLOT_OWNER_COUNT = pad(toHex(3n), { size: 32 }).toLowerCase() as Hex;
const SLOT_THRESHOLD = pad(toHex(4n), { size: 32 }).toLowerCase() as Hex;
const SLOT_NONCE = pad(toHex(5n), { size: 32 }).toLowerCase() as Hex;
const MODULE_GUARD_SLOT: Hex = '0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947';
const FALLBACK_SLOT: Hex = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';
const SAMPLE_HASH: Hex = `0x${'ab'.repeat(32)}`;
const MSG_HASH: Hex = `0x${'cd'.repeat(32)}`;
const mapSlot = (a: Address, base: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, base]))
    .toLowerCase() as Hex;
const APPROVED_SLOT: Hex = keccak256(
  encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [SAMPLE_HASH, mapSlot(OTHER, 8n)]),
).toLowerCase() as Hex;
const SIGNED_SLOT: Hex = keccak256(
  encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [MSG_HASH, 7n]),
).toLowerCase() as Hex;
const SHADOW_OWNER_SLOT = mapSlot(SPENDER, 2n);
const SIM_MODULE = getAddress('0x0000000000000000000000000000000000005afe');
const SIM_MODULE_SLOT = mapSlot(SIM_MODULE, 1n);
const HIDDEN_MODULE_SLOT = mapSlot(MODULE, 1n);
// Of the 32 balance probes, a call takes one for its own target.
const DISCOVERED_PROBES = 31;
const junk = (count: number) => Array.from({ length: count }, (_, i) =>
  mkLog(getAddress(toHex(0x900000 + i, { size: 20 })), 'Ping(uint256)', [], word(1n)));

const topic = (sig: string) => keccak256(toHex(sig));
const padAddr = (a: Address): Hex => pad(a, { size: 32 });
const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const mkLog = (address: string, sig: string, args: Hex[], data: Hex) =>
  ({ address, topics: [topic(sig), ...args], data });
const MULTISEND_ABI = parseAbi(['function multiSend(bytes transactions)']);

test('buildSimulateRequest puts call first in block0 with no reader overrides', () => {
  const direct = buildSimulateRequest(
    SAFE, { to: USDC, value: 10n, data: '0x1234', operation: 0 }, [USDC],
  ) as { blockStateCalls: { stateOverrides?: Record<string, unknown>;
    calls: Record<string, string>[] }[] };
  assert.equal(direct.blockStateCalls.length, 2);
  const [b0, b1] = direct.blockStateCalls as [
    { stateOverrides?: Record<string, unknown>; calls: Record<string, string>[] },
    { stateOverrides?: Record<string, { code?: Hex }>; calls: Record<string, string>[] },
  ];
  assert.equal(b0.stateOverrides, undefined);
  assert.equal(b0.calls.length, 3);
  assert.deepEqual(b0.calls[0], { from: SAFE, to: USDC, data: '0x1234', value: '0xa' });
  assert.ok(b1.stateOverrides?.[SAFE]?.code !== undefined);
  assert.ok(b1.stateOverrides?.[STATIC_CALLER]?.code !== undefined);
  assert.equal(b1.calls.length, 8);
  assert.equal(b1.calls[0]?.data, '0x');
  assert.equal(b1.calls[7]?.to, STATIC_CALLER);

  const deleg = buildSimulateRequest(
    SAFE, { to: OTHER, value: 0n, data: '0xabcd', operation: 1 },
  ) as { blockStateCalls: { stateOverrides?: Record<string, { stateDiff?: Record<string, Hex>;
    code?: Hex }>; calls: Record<string, string>[] }[] };
  const [db0, db1] = deleg.blockStateCalls as [
    { stateOverrides?: Record<string, { stateDiff?: Record<string, Hex>; code?: Hex }>;
      calls: Record<string, string>[] },
    { stateOverrides?: Record<string, { code?: Hex }>; calls: Record<string, string>[] },
  ];
  assert.deepEqual(Object.keys(db0.stateOverrides ?? {}), [SAFE]);
  assert.equal(db0.stateOverrides?.[SAFE]?.code, undefined);
  assert.deepEqual(Object.values(db0.stateOverrides?.[SAFE]?.stateDiff ?? {}), [padAddr(SENTINEL)]);
  assert.equal(db0.calls[0]?.to, SAFE);
  assert.ok(db0.calls[0]?.data?.startsWith('0x468721a7'));
  assert.equal(db1.stateOverrides?.[STATIC_CALLER], undefined);
  assert.equal(db1.calls.length, 7);
});

test('decodeSimLogs handles both native addresses, ERC-20, ERC-721, ERC-1155, and approvals', () => {
  const batchData = encodeAbiParameters(
    [{ type: 'uint256[]' }, { type: 'uint256[]' }], [[10n, 11n], [3n, 0n]],
  );
  const T = 'Transfer(address,address,uint256)';
  const A = 'Approval(address,address,uint256)';
  const AA = 'ApprovalForAll(address,address,bool)';
  const decoded = decodeSimLogs(SAFE, [
    mkLog(NATIVE_LOG, T, [padAddr(SAFE), padAddr(OTHER)], word(500n)),
    mkLog(GETH_NATIVE_LOG, T, [padAddr(OTHER), padAddr(SAFE)], word(200n)),
    mkLog(USDC, T, [padAddr(SAFE), padAddr(OTHER)], word(1000n)),
    mkLog(USDC, T, [padAddr(OTHER), padAddr(SAFE)], word(250n)),
    mkLog(USDC, T, [padAddr(SAFE), padAddr(SAFE)], word(999n)),
    mkLog(NFT, T, [padAddr(SAFE), padAddr(OTHER), word(42n)], '0x'),
    mkLog(ERC1155, 'TransferSingle(address,address,address,uint256,uint256)',
      [padAddr(SPENDER), padAddr(SAFE), padAddr(OTHER)], `${word(7n)}${word(5n).slice(2)}`),
    mkLog(ERC1155, 'TransferBatch(address,address,address,uint256[],uint256[])',
      [padAddr(SPENDER), padAddr(OTHER), padAddr(SAFE)], batchData),
    mkLog(USDC, A, [padAddr(SAFE), padAddr(SPENDER)], word(maxUint256)),
    mkLog(USDC, A, [padAddr(SAFE), padAddr(OTHER)], word((1n << 96n) - 1n)),
    mkLog(NFT, A, [padAddr(SAFE), padAddr(SPENDER), word(42n)], '0x'),
    mkLog(NFT, A, [padAddr(SAFE), padAddr(zeroAddress), word(42n)], '0x'),
    mkLog(NFT, AA, [padAddr(SAFE), padAddr(SPENDER)], word(1n)),
    mkLog(NFT, AA, [padAddr(SAFE), padAddr(OTHER)], word(0n)),
    mkLog(PERMIT2, 'Approval(address,address,address,uint160,uint48)',
      [padAddr(SAFE), padAddr(USDC), padAddr(SPENDER)],
      `${word((1n << 160n) - 1n)}${word(1900000000n).slice(2)}`),
    mkLog(PERMIT2, 'Permit(address,address,address,uint160,uint48,uint48)',
      [padAddr(SAFE), padAddr(USDC), padAddr(OTHER)],
      `${word(500n)}${word(1900000000n).slice(2)}${word(0n).slice(2)}`),
  ]);
  assert.equal(decoded.truncatedLogs, false);
  assert.deepEqual(decoded.assetDeltas, [
    { asset: 'native', delta: '-300', transfers: 2 },
    { asset: USDC, delta: '-750', transfers: 2 },
  ]);
  assert.deepEqual(decoded.nftTransfers, [{ asset: NFT, from: SAFE, to: OTHER, tokenId: '42' }]);
  assert.deepEqual(decoded.erc1155Transfers, [
    { asset: ERC1155, from: SAFE, to: OTHER, tokenId: '7', amount: '5' },
    { asset: ERC1155, from: OTHER, to: SAFE, tokenId: '10', amount: '3' },
  ]);
  assert.deepEqual(decoded.approvals, [
    { asset: USDC, spender: SPENDER, amount: maxUint256.toString(), unlimited: true },
    { asset: USDC, spender: OTHER, amount: ((1n << 96n) - 1n).toString(), unlimited: true },
    { asset: NFT, spender: SPENDER, amount: '#42', unlimited: false },
    { asset: NFT, spender: zeroAddress, amount: '#42 (revoked)', unlimited: false },
    { asset: NFT, spender: SPENDER, amount: 'all', unlimited: true },
    { asset: NFT, spender: OTHER, amount: 'revoked', unlimited: false },
    { asset: USDC, spender: SPENDER, amount: ((1n << 160n) - 1n).toString(), unlimited: true,
      via: PERMIT2, expiration: '1900000000' },
    { asset: USDC, spender: OTHER, amount: '500', unlimited: false,
      via: PERMIT2, expiration: '1900000000' },
  ]);
});

test('decodeSimLogs fails closed on log overflow and ignores malformed logs', () => {
  const many = Array.from({ length: MAX_SIM_LOGS + 5 }, () =>
    mkLog(USDC, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(OTHER)], word(1n)));
  assert.deepEqual(decodeSimLogs(SAFE, many), { logCount: MAX_SIM_LOGS + 5, truncatedLogs: true });

  const bigIds = Array.from({ length: MAX_SIM_LOGS + 1 }, (_, i) => BigInt(i));
  const bigBatch = decodeSimLogs(SAFE, [mkLog(
    ERC1155, 'TransferBatch(address,address,address,uint256[],uint256[])',
    [padAddr(SPENDER), padAddr(SAFE), padAddr(OTHER)],
    encodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], [bigIds, bigIds]),
  )]);
  assert.deepEqual(bigBatch, { logCount: 1, truncatedLogs: true });

  const malformed = decodeSimLogs(SAFE, [
    null, { address: 'bad', topics: [], data: '0x' },
    { address: USDC, topics: ['bad'], data: '0x' }, { address: USDC, topics: 'bad', data: '0x' },
    { address: USDC, topics: [], data: '0x' },
    mkLog(USDC, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(OTHER)], word(0n)),
    mkLog(ERC1155, 'TransferBatch(address,address,address,uint256[],uint256[])',
      [padAddr(SPENDER), padAddr(SAFE), padAddr(OTHER)], '0x1234'),
    mkLog(PERMIT2, 'Permit(address,address,address,uint160,uint48,uint48)',
      [padAddr(SAFE), padAddr(USDC), padAddr(OTHER)], word(1n)),
  ]);
  assert.equal(malformed.truncatedLogs, false);
  assert.deepEqual(malformed.assetDeltas, []);
  assert.deepEqual(malformed.erc1155Transfers, []);
  assert.deepEqual(malformed.approvals, []);
});

type SimMode =
  | 'ok' | 'silent-gov' | 'spoofed-gov' | 'wxdai-deposit' | 'pass2-router' | 'state-broken'
  | 'truncated-logs' | 'insufficient-funds' | 'rpc-revert' | 'unsupported' | 'internal-err'
  | 'delegate-false' | 'reverted' | 'unexpected' | 'nft-no-double' | 'pass2-reverted'
  | 'pass2-divergent' | 'modules-truncated' | 'silent-nonce' | 'silent-approved-hash'
  | 'approve-hash-event' | 'spoofed-approve-hash' | 'sign-msg-event' | 'shadow-owner-slot'
  | 'access-list-err' | 'access-list-overflow' | 'access-list-no-override'
  | 'access-list-reverted' | 'gated-module' | 'sim-module-write'
  | 'balance-cap' | 'balance-at-cap' | 'balance-one-sided' | 'pre-snapshot-err'
  | 'truncated-with-storage' | 'silent-native' | 'unpinned-zero' | 'given-logs';

type MockState = {
  owners: Address[]; threshold: bigint; nonce: bigint; modules: Address[]; nextModule: Address;
  native: bigint; slots: Record<string, Hex>; balances: Record<string, bigint>;
  brokenAfter?: boolean;
};

let rpcUrl = '';
let simMode: SimMode = 'ok';
let simBlockNumber: string | undefined = '0x10';
let givenLogs: unknown;
let singletonBefore = SINGLETON;
let refuseAccessList = false;
const okCall = (returnData: Hex) => ({ status: '0x1', returnData, gasUsed: '0x0', logs: [] });
const failCall = () => ({ status: '0x0', returnData: '0x', gasUsed: '0x0', logs: [] });

function baseState(): MockState {
  return {
    owners: [OTHER], threshold: 2n, nonce: 5n, modules: [], nextModule: SENTINEL,
    native: 2n * 10n ** 18n,
    slots: {
      [SLOT_SINGLETON]: padAddr(singletonBefore), [SLOT_THRESHOLD]: word(2n), [SLOT_NONCE]: word(5n),
      [GUARD_SLOT.toLowerCase()]: padAddr(zeroAddress),
      [MODULE_GUARD_SLOT]: padAddr(zeroAddress), [FALLBACK_SLOT]: padAddr(zeroAddress),
    },
    balances: { [USDC.toLowerCase()]: 5_000_000n, [WXDAI.toLowerCase()]: 0n, [NFT.toLowerCase()]: 1n },
  };
}

function respondMockCall(call: { to: string; data: string }, st: MockState, isAfter: boolean) {
  if (isAfter && st.brokenAfter) return failCall();
  const data = call.data.toLowerCase();
  if (call.to.toLowerCase() === SAFE.toLowerCase()) {
    if (data === '0x') return okCall(word(st.native));
    if (data.startsWith('0xa0e67e2b')) {
      return okCall(encodeAbiParameters(parseAbiParameters('address[]'), [st.owners]));
    }
    if (data.startsWith('0xcc2f8452')) {
      return okCall(encodeAbiParameters(parseAbiParameters('address[],address'),
        [st.modules, st.nextModule]));
    }
    if (data.length === 66) return okCall(st.slots[data] ?? word(0n));
  }
  if (call.to.toLowerCase() === STATIC_CALLER.toLowerCase() && data.length >= 114) {
    const target = `0x${data.slice(2, 42)}`;
    const bal = st.balances[target];
    return bal === undefined ? failCall() : okCall(word(bal));
  }
  return failCall();
}

const RPC_MODE_ERRORS: Partial<Record<SimMode, Record<string, unknown>>> = {
  unsupported: { error: { code: -32601, message: 'Method not found' } },
  'internal-err': { error: { code: -32603, message: 'internal error' } },
  'insufficient-funds': { error: { code: -38014, message: 'Insufficient funds for gas and value' } },
  'rpc-revert': { error: { code: 3, message: 'execution reverted' } },
  unexpected: { result: [{ calls: [] }] },
};

function applySimMode(afterSt: MockState): Record<string, unknown> {
  const res: Record<string, unknown> = { status: '0x1', returnData: word(1n), gasUsed: '0x9c40', logs: [] };
  if (simMode === 'ok') {
    afterSt.balances[USDC.toLowerCase()] = 4_000_000n;
    afterSt.slots[GUARD_SLOT.toLowerCase()] = padAddr(GUARD);
    res.logs = [mkLog(USDC, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(OTHER)], word(1_000_000n))];
  } else if (simMode === 'silent-gov') {
    Object.assign(afterSt, { owners: [SPENDER], modules: [MODULE] });
    Object.assign(afterSt.slots, {
      [SLOT_SINGLETON]: padAddr(SINGLETON_NEW), [SLOT_THRESHOLD]: word(1n),
      [MODULE_GUARD_SLOT]: padAddr(GUARD), [FALLBACK_SLOT]: padAddr(HANDLER),
    });
  } else if (simMode === 'spoofed-gov') {
    res.logs = [mkLog(SAFE, 'AddedOwner(address)', [padAddr(SPENDER)], '0x')];
  } else if (simMode === 'wxdai-deposit') {
    afterSt.native -= 10n ** 18n;
    afterSt.balances[WXDAI.toLowerCase()] = 10n ** 18n;
    res.logs = [
      mkLog(NATIVE_LOG, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(WXDAI)], word(10n ** 18n)),
      mkLog(WXDAI, 'Deposit(address,uint256)', [padAddr(SAFE)], word(10n ** 18n)),
    ];
  } else if (simMode === 'pass2-router') {
    afterSt.balances[WXDAI.toLowerCase()] = 250n;
    res.logs = [mkLog(WXDAI, 'Deposit(address,uint256)', [padAddr(SAFE)], word(250n))];
  } else if (simMode === 'pass2-reverted' || simMode === 'pass2-divergent') {
    res.logs = [mkLog(USDC, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(OTHER)], word(1_000_000n))];
  } else if (simMode === 'unpinned-zero') {
    res.logs = [mkLog(USDC, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(OTHER)], word(1_000_000n))];
  } else if (simMode === 'modules-truncated') {
    Object.assign(afterSt, { modules: [SPENDER], nextModule: OTHER });
  } else if (simMode === 'state-broken') {
    afterSt.brokenAfter = true;
  } else if (simMode === 'truncated-logs' || simMode === 'truncated-with-storage') {
    afterSt.slots[SLOT_THRESHOLD] = word(1n);
    if (simMode === 'truncated-with-storage') afterSt.slots[APPROVED_SLOT] = word(1n);
    res.logs = Array.from({ length: MAX_SIM_LOGS + 5 }, () => mkLog(OTHER, 'Ping(uint256)', [], word(1n)));
  } else if (simMode === 'nft-no-double') {
    afterSt.balances[NFT.toLowerCase()] = 0n;
    res.logs = [mkLog(NFT, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(OTHER), word(9n)], '0x')];
  } else if (simMode === 'given-logs') {
    res.logs = givenLogs;
  } else if (simMode === 'silent-nonce') {
    afterSt.slots[SLOT_NONCE] = word(99n);
  } else if (simMode === 'silent-approved-hash') {
    afterSt.slots[APPROVED_SLOT] = word(1n);
  } else if (simMode === 'approve-hash-event') {
    afterSt.slots[APPROVED_SLOT] = word(1n);
    res.logs = [mkLog(SAFE, 'ApproveHash(bytes32,address)', [SAMPLE_HASH, padAddr(OTHER)], '0x')];
  } else if (simMode === 'spoofed-approve-hash') {
    res.logs = [mkLog(SAFE, 'ApproveHash(bytes32,address)', [SAMPLE_HASH, padAddr(OTHER)], '0x')];
  } else if (simMode === 'sign-msg-event') {
    afterSt.slots[SIGNED_SLOT] = word(1n);
    res.logs = [mkLog(SAFE, 'SignMsg(bytes32)', [MSG_HASH], '0x')];
  } else if (simMode === 'shadow-owner-slot') {
    afterSt.slots[SHADOW_OWNER_SLOT] = padAddr(SPENDER);
    afterSt.slots[SLOT_OWNER_COUNT] = word(2n);
  } else if (simMode === 'gated-module') {
    // The target writes only when it sees the storage override of the simulated call.
    afterSt.slots[HIDDEN_MODULE_SLOT] = word(1n);
  } else if (simMode === 'sim-module-write') {
    afterSt.slots[SIM_MODULE_SLOT] = word(0n);
  } else if (simMode === 'balance-cap' || simMode === 'balance-at-cap') {
    afterSt.balances[WXDAI.toLowerCase()] = 7n;
    res.logs = [...junk(simMode === 'balance-cap' ? DISCOVERED_PROBES : DISCOVERED_PROBES - 1),
      mkLog(WXDAI, 'Withdrawal(address,uint256)', [padAddr(SAFE)], word(7n))];
  } else if (simMode === 'balance-one-sided') {
    delete afterSt.balances[USDC.toLowerCase()];
  } else if (simMode === 'silent-native') {
    afterSt.native -= 12345n;
  } else if (simMode === 'reverted') {
    return { status: '0x0', returnData: '0x', gasUsed: 'bad', logs: null };
  } else if (simMode === 'delegate-false') {
    return { status: '0x1', returnData: word(0n), gasUsed: '0x5208', logs: [] };
  }
  return res;
}

const EXEC_FROM_MODULE = '0x468721a7';
type Overrides = Record<string, { stateDiff?: Record<string, Hex> } | undefined>;

/** The list of a node: it depends on the call and on its storage override, as on a real one. */
function handleAccessList(params: unknown[]): Record<string, unknown> {
  if (simMode === 'access-list-err' || refuseAccessList) return { error: { code: -32601, message: 'Method not found' } };
  const [call, , overrides] = params as [{ to: string; data: string }, string, Overrides?];
  const injected = overrides?.[SAFE]?.stateDiff?.[SIM_MODULE_SLOT] !== undefined;
  if (simMode === 'access-list-no-override' && overrides !== undefined) {
    return { error: { code: -32602, message: 'invalid params' } };
  }
  const isDelegate = call.data.startsWith(EXEC_FROM_MODULE);
  if (isDelegate && !injected) {
    return { result: { accessList: [], error: 'execution reverted: GS104' } };
  }
  const safeKeys: Hex[] = [SLOT_SINGLETON];
  if (isDelegate) safeKeys.push(SIM_MODULE_SLOT);
  if (simMode === 'gated-module' && injected) safeKeys.push(HIDDEN_MODULE_SLOT);
  if (simMode === 'silent-approved-hash' || simMode === 'truncated-with-storage') {
    safeKeys.push(APPROVED_SLOT);
  }
  if (simMode === 'approve-hash-event') safeKeys.push(APPROVED_SLOT);
  if (simMode === 'sign-msg-event') safeKeys.push(SIGNED_SLOT);
  if (simMode === 'shadow-owner-slot') safeKeys.push(SHADOW_OWNER_SLOT, SLOT_OWNER_COUNT);
  if (simMode === 'access-list-overflow') {
    for (let i = 10; i < 10 + MAX_STORAGE_PROBES + 2; i++) {
      safeKeys.push(pad(toHex(BigInt(i)), { size: 32 }).toLowerCase() as Hex);
    }
  }
  const result: Record<string, unknown> = { accessList: [{ address: SAFE, storageKeys: safeKeys }] };
  if (simMode === 'access-list-reverted') result.error = 'execution reverted';
  return { result };
}

function handleSimulateV1(params: unknown[]): Record<string, unknown> {
  const canned = RPC_MODE_ERRORS[simMode];
  if (canned !== undefined) return canned;
  const req = params[0] as {
    traceTransfers?: boolean;
    blockStateCalls: { calls: { from?: string; to: string; data: string }[];
      stateOverrides?: Overrides }[];
  };
  const blocks = req.blockStateCalls;
  const [b0, b1] = blocks;
  const [before, afterSt] = [baseState(), baseState()];
  const injected = b0?.stateOverrides?.[SAFE]?.stateDiff ?? {};
  Object.assign(before.slots, injected);
  Object.assign(afterSt.slots, injected);
  if (simMode === 'modules-truncated') Object.assign(before, { modules: [MODULE], nextModule: OTHER });
  const isPass1 = req.traceTransfers === true;
  if (!b0) return { result: [] };
  const isPass2 = blocks.length === 2 && b0.calls.length === 1;
  if (blocks.length === 1) {
    return { result: [{ number: '0x10', timestamp: '0x100',
      calls: b0.calls.map((c) => respondMockCall(c, before, false)) }] };
  }
  if (!b1) return { result: [] };
  if (isPass2) {
    const tRes = simMode === 'pass2-reverted' ? failCall()
      : simMode === 'pass2-divergent'
        ? { ...applySimMode(afterSt), logs: [] }
        : applySimMode(afterSt);
    return { result: [
      { number: '0x10', timestamp: '0x100', calls: [tRes] },
      { number: '0x11', timestamp: '0x10c',
        calls: b1.calls.map((c) => respondMockCall(c, afterSt, true)) },
    ] };
  }
  if (isPass1) {
    const tRes = applySimMode(afterSt);
    return { result: [
      { number: simBlockNumber, timestamp: '0x100',
        calls: [tRes, ...b0.calls.slice(1).map((c) => respondMockCall(c, afterSt, true))] },
      { number: '0x11', timestamp: '0x10c',
        calls: b1.calls.map((c) => respondMockCall(c, afterSt, true)) },
    ] };
  }
  if (simMode === 'pre-snapshot-err') return { error: { code: -32603, message: 'internal error' } };
  return { result: [
    { number: '0x10', timestamp: '0x100',
      calls: b0.calls.map((c) => respondMockCall(c, before, false)) },
    { number: '0x11', timestamp: '0x10c',
      calls: b1.calls.map((c) => respondMockCall(c, before, false)) },
  ] };
}

const simAccessorOk = () =>
  `0x${[1n, 0x80n, 0xd25n, 1n, 0x60n, 0n].map((n) => n.toString(16).padStart(64, '0')).join('')}`;

function handleRpc(method: string, params: unknown[]): Record<string, unknown> {
  if (method === 'eth_chainId') return { result: toHex(11155111) };
  if (method === 'eth_getCode') return { result: '0x60' };
  if (method === 'eth_getStorageAt') {
    return { result: `0x${'0'.repeat(24)}${SINGLETON.slice(2).toLowerCase()}` };
  }
  if (method === 'eth_call') {
    return (params[0] as { data: string }).data.startsWith('0xffa1ad74')
      ? { result: encodeAbiParameters(parseAbiParameters('string'), ['1.4.1']) }
      : { error: { code: 3, message: 'execution reverted', data: simAccessorOk() } };
  }
  if (method === 'eth_createAccessList') return handleAccessList(params);
  return method === 'eth_simulateV1' ? handleSimulateV1(params) : { result: '0x' };
}
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c: Buffer) => { body += c.toString(); });
  req.on('end', () => {
    const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, ...handleRpc(method, params) }));
  });
});
before(async () => {
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await new Promise<void>((r) => { server.close(() => { r(); }); }); });

test('simulateDiff detects silent governance changes, nonce, approved hashes, and spoofed events', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  simBlockNumber = '0x10';
  simMode = 'ok';
  const okDiff = await simulateDiff(ep, SAFE, { to: USDC, value: 0n, data: '0x', operation: 0 });
  assert.ok(okDiff.supported && okDiff.status === 'success' && okDiff.stateVerified);
  assert.deepEqual(okDiff.assetDeltas, [{ asset: USDC, delta: '-1000000', transfers: 1 }]);
  assert.deepEqual(okDiff.governanceChanges, [{ kind: 'ChangedGuard', guard: GUARD }]);

  simMode = 'silent-gov';
  const silent = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(silent.supported && silent.status === 'success' && silent.stateVerified);
  assert.deepEqual(silent.governanceChanges, [
    { kind: 'ChangedSingleton', singleton: SINGLETON_NEW },
    { kind: 'AddedOwner', owner: SPENDER }, { kind: 'RemovedOwner', owner: OTHER },
    { kind: 'ChangedThreshold', threshold: '1' }, { kind: 'EnabledModule', module: MODULE },
    { kind: 'ChangedModuleGuard', guard: GUARD }, { kind: 'ChangedFallbackHandler', handler: HANDLER },
  ]);

  simMode = 'silent-nonce';
  const sn = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(sn.supported && sn.status === 'success' && sn.stateVerified);
  assert.deepEqual(sn.governanceChanges, [{ kind: 'ChangedNonce', nonce: '99' }]);

  simMode = 'silent-approved-hash';
  const sah = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(sah.supported && sah.status === 'success' && sah.stateVerified);
  assert.deepEqual(sah.governanceChanges, [
    { kind: 'ChangedStorage', slot: APPROVED_SLOT, before: word(0n), after: word(1n) },
  ]);

  simMode = 'approve-hash-event';
  const ahe = await simulateDiff(ep, SAFE, { to: SAFE, value: 0n, data: '0x', operation: 0 });
  assert.ok(ahe.supported && ahe.status === 'success' && ahe.stateVerified);
  assert.deepEqual(ahe.governanceChanges, [{ kind: 'ApprovedHash', owner: OTHER, hash: SAMPLE_HASH }]);

  simMode = 'spoofed-approve-hash';
  const spah = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(spah.supported && spah.status === 'success' && spah.stateVerified);
  assert.deepEqual(spah.governanceChanges, []);

  simMode = 'sign-msg-event';
  const sme = await simulateDiff(ep, SAFE, { to: SAFE, value: 0n, data: '0x', operation: 0 });
  assert.ok(sme.supported && sme.status === 'success' && sme.stateVerified);
  assert.deepEqual(sme.governanceChanges, [{ kind: 'SignedMessage', msgHash: MSG_HASH }]);

  simMode = 'shadow-owner-slot';
  const sh = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(sh.supported && sh.status === 'success' && sh.stateVerified);
  assert.ok(sh.governanceChanges.some((c) => c.kind === 'ChangedStorage' && c.slot === SHADOW_OWNER_SLOT));

  simMode = 'spoofed-gov';
  const spoofed = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(spoofed.supported && spoofed.status === 'success');
  assert.deepEqual(spoofed.governanceChanges, []);
});

test('simulateDiff fails closed on broken state, truncated modules, access list errors, and log padding', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  simBlockNumber = '0x10';

  simMode = 'state-broken';
  const broken = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(broken.supported && broken.status === 'success' && !broken.stateVerified);
  assert.ok(broken.governanceChanges.some((c) => c.kind === 'StateUnreadable' && c.field === 'singleton'));

  simMode = 'modules-truncated';
  const mt = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 0 });
  assert.ok(mt.supported && mt.status === 'success' && !mt.stateVerified);
  assert.deepEqual(mt.governanceChanges, [{ kind: 'StateUnreadable', field: 'modules' }]);

  for (const mode of [
    'access-list-err', 'access-list-overflow', 'access-list-no-override', 'access-list-reverted',
  ] as const) {
    simMode = mode;
    const res = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
    assert.ok(res.supported && res.status === 'success' && !res.stateVerified, mode);
    assert.ok(res.governanceChanges.some((c) => c.kind === 'StateUnreadable' && c.field === 'storage'), mode);
  }

  simMode = 'truncated-with-storage';
  const trunc = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 0 });
  assert.ok(trunc.supported && trunc.status === 'truncated' && !trunc.complete);
  assert.deepEqual(trunc.governanceChanges, [
    { kind: 'ChangedThreshold', threshold: '1' },
    { kind: 'ChangedStorage', slot: APPROVED_SLOT, before: word(0n), after: word(1n) },
  ]);
  const truncLines = formatSimulationDiff(trunc);
  assert.ok(truncLines[0]?.includes('[INCOMPLETE]') && !truncLines[0]?.includes('0 asset delta'));
  assert.ok(truncLines.some((l) => l.includes('ChangedThreshold 1')));
});

test('a write that depends on the storage override of the simulated call is reported', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  simBlockNumber = '0x10';
  const tx = { to: OTHER, value: 0n, data: '0x' as Hex, operation: 1 as const };

  simMode = 'gated-module';
  const gated = await simulateDiff(ep, SAFE, tx);
  assert.ok(gated.supported && gated.status === 'success' && gated.stateVerified);
  assert.deepEqual(gated.governanceChanges, [
    { kind: 'ChangedStorage', slot: HIDDEN_MODULE_SLOT, before: word(0n), after: word(1n) },
  ]);

  // The override itself is no change, but a write of the target to the same slot is one.
  simMode = 'spoofed-gov';
  const clean = await simulateDiff(ep, SAFE, tx);
  assert.ok(clean.supported && clean.status === 'success' && clean.stateVerified);
  assert.deepEqual(clean.governanceChanges, []);
  simMode = 'sim-module-write';
  const write = await simulateDiff(ep, SAFE, tx);
  assert.ok(write.supported && write.status === 'success');
  assert.deepEqual(write.governanceChanges, [
    { kind: 'ChangedStorage', slot: SIM_MODULE_SLOT, before: word(1n), after: word(0n) },
  ]);
});

test('a balance that is not compared makes the result unverified', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  simBlockNumber = '0x10';
  const tx = { to: OTHER, value: 0n, data: '0x' as Hex, operation: 0 as const };
  const balances = [{ kind: 'StateUnreadable', field: 'balances' }];

  simMode = 'balance-at-cap';
  const atCap = await simulateDiff(ep, SAFE, tx);
  assert.ok(atCap.supported && atCap.status === 'success' && atCap.stateVerified);
  assert.deepEqual(atCap.assetDeltas, [{ asset: WXDAI, delta: '7', transfers: 0 }]);

  // Junk logs before the token fill the probes, so its change is not seen.
  simMode = 'balance-cap';
  const capped = await simulateDiff(ep, SAFE, tx);
  assert.ok(capped.supported && capped.status === 'success');
  assert.deepEqual([capped.assetDeltas, capped.stateVerified, capped.governanceChanges],
    [[], false, balances]);
  assert.match(formatSimulationDiff(capped)[0] ?? '',
    /0 governance change\(s\) \(partial Safe state verification; NOT VERIFIED: balances\)$/);

  // The same for the targets of a batch: 33 calls to different contracts and the MultiSend.
  simMode = 'spoofed-gov';
  const packed = junk(33).map((log) =>
    `00${log.address.slice(2)}${'0'.repeat(64)}${'0'.repeat(64)}`).join('');
  const data = encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend',
    args: [`0x${packed}`] });
  const batch = await simulateDiff(ep, SAFE, { ...tx, data, operation: 1 });
  assert.ok(batch.supported && batch.status === 'success' && !batch.stateVerified);
  assert.deepEqual(batch.governanceChanges, balances);

  simMode = 'balance-one-sided';
  const oneSided = await simulateDiff(ep, SAFE, { ...tx, to: USDC });
  assert.ok(oneSided.supported && oneSided.status === 'success' && !oneSided.stateVerified);
  assert.deepEqual(oneSided.governanceChanges, balances);
});

test('without the state before the call, every field is named as not verified', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  simBlockNumber = '0x10';
  simMode = 'pre-snapshot-err';
  const diff = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(diff.supported && diff.status === 'success' && !diff.stateVerified);
  const fields = ['singleton', 'owners', 'threshold', 'nonce', 'modules', 'guard', 'moduleGuard',
    'fallbackHandler', 'balances'];
  assert.deepEqual(diff.governanceChanges,
    fields.map((field) => ({ kind: 'StateUnreadable', field })));
  assert.ok(formatSimulationDiff(diff)[0]?.endsWith(`NOT VERIFIED: ${fields.join(', ')})`));
});

test('simulateDiff captures WXDAI, silent native, protects Pass-1 deltas, and handles unpinned blocks', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  simBlockNumber = '0x10';

  simMode = 'wxdai-deposit';
  const wrap = await simulateDiff(ep, SAFE,
    { to: WXDAI, value: 10n ** 18n, data: '0xd0e30db0', operation: 0 });
  assert.ok(wrap.supported && wrap.status === 'success');
  assert.deepEqual(wrap.assetDeltas, [
    { asset: 'native', delta: '-1000000000000000000', transfers: 1 },
    { asset: WXDAI, delta: '1000000000000000000', transfers: 0 },
  ]);
  assert.ok(formatSimulationDiff(wrap).some((l) => l.includes('+1000000000000000000 (balance change)')));

  simMode = 'silent-native';
  const snat = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 0 });
  assert.ok(snat.supported && snat.status === 'success');
  assert.deepEqual(snat.assetDeltas, [{ asset: 'native', delta: '-12345', transfers: 0 }]);

  simMode = 'pass2-router';
  const router = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 0 });
  assert.ok(router.supported && router.status === 'success');
  assert.deepEqual(router.assetDeltas, [{ asset: WXDAI, delta: '250', transfers: 0 }]);

  for (const mode of ['pass2-reverted', 'pass2-divergent'] as const) {
    simMode = mode;
    const p2 = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 0 });
    assert.ok(p2.supported && p2.status === 'success', mode);
    assert.deepEqual(p2.assetDeltas, [{ asset: USDC, delta: '-1000000', transfers: 1 }], mode);
    assert.deepEqual([p2.stateVerified, p2.governanceChanges],
      [false, [{ kind: 'StateUnreadable', field: 'balances' }]], mode);
  }

  simBlockNumber = undefined;
  simMode = 'unpinned-zero';
  const unp = await simulateDiff(ep, SAFE, { to: USDC, value: 0n, data: '0x', operation: 0 });
  assert.ok(unp.supported && unp.status === 'success');
  assert.deepEqual(unp.assetDeltas, [{ asset: USDC, delta: '-1000000', transfers: 1 }]);
  simBlockNumber = '0x10';

  const packed = `0x00${WXDAI.slice(2)}${'0'.repeat(64)}${'0'.repeat(64)}` as Hex;
  const msData = encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend', args: [packed] });
  simMode = 'wxdai-deposit';
  const ms = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: msData, operation: 1 });
  assert.ok(ms.supported && ms.status === 'success' &&
    ms.assetDeltas.some((d) => d.asset === WXDAI && d.delta === '1000000000000000000'));

  simMode = 'nft-no-double';
  const nftRes = await simulateDiff(ep, SAFE, { to: NFT, value: 0n, data: '0x', operation: 0 });
  assert.ok(nftRes.supported && nftRes.status === 'success' && nftRes.nftTransfers.length === 1);
  assert.deepEqual(nftRes.assetDeltas, []);
});

test('simulateDiff distinguishes execution errors from unsupported RPC and formats all variants', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  simBlockNumber = '0x10';
  const tx = { to: USDC, value: 0n, data: '0x' as Hex, operation: 0 as const };

  simMode = 'insufficient-funds';
  const ins = await simulateDiff(ep, SAFE, tx);
  assert.ok(ins.supported && ins.status === 'error' && formatSimulationDiff(ins)[0]?.includes('[FAILED]'));
  simMode = 'rpc-revert';
  assert.deepEqual(await simulateDiff(ep, SAFE, tx),
    { supported: true, status: 'error', reason: 'execution reverted' });
  simMode = 'unsupported';
  const unsup = await simulateDiff(ep, SAFE, tx);
  assert.ok(!unsup.supported && formatSimulationDiff(unsup)[0]?.includes('unavailable'));
  simMode = 'internal-err';
  assert.equal((await simulateDiff(ep, SAFE, tx)).supported, false);
  simMode = 'unexpected';
  assert.equal((await simulateDiff(ep, SAFE, tx)).supported, false);
  simMode = 'delegate-false';
  const df = await simulateDiff(ep, SAFE, { ...tx, operation: 1 });
  assert.ok(df.supported && df.status === 'reverted');
  simMode = 'reverted';
  const rev = await simulateDiff(ep, SAFE, tx);
  assert.ok(rev.supported && rev.status === 'reverted' && rev.gasUsed === '0');
  // An abort ends the call; it is never shown as a result of the simulation.
  await assert.rejects(simulateDiff(ep, SAFE, tx, AbortSignal.abort()));

  const lines = formatSimulationDiff({
    supported: true, status: 'reverted', complete: true, gasUsed: '1', logCount: 2,
    truncatedLogs: false, stateVerified: false, notes: ['a gap'],
    assetDeltas: [{ asset: 'native', delta: '500', transfers: 1 }, { asset: USDC, delta: '0', transfers: 0 }],
    nftTransfers: [{ asset: NFT, from: SAFE, to: OTHER, tokenId: '7' }],
    erc1155Transfers: [{ asset: ERC1155, from: SAFE, to: OTHER, tokenId: '3', amount: '9' }],
    approvals: [{ asset: USDC, spender: SPENDER, amount: 'all', unlimited: true, via: PERMIT2 }],
    governanceChanges: [
      { kind: 'ChangedSingleton', singleton: SINGLETON_NEW }, { kind: 'AddedOwner', owner: OTHER },
      { kind: 'ChangedThreshold', threshold: '2' }, { kind: 'ChangedNonce', nonce: '6' },
      { kind: 'EnabledModule', module: MODULE }, { kind: 'ChangedGuard', guard: GUARD },
      { kind: 'ChangedFallbackHandler', handler: HANDLER },
      { kind: 'ApprovedHash', owner: OTHER, hash: SAMPLE_HASH },
      { kind: 'SignedMessage', msgHash: MSG_HASH },
      { kind: 'ChangedStorage', slot: APPROVED_SLOT, before: word(0n), after: word(1n) },
      { kind: 'StateUnreadable', field: 'storage' },
    ],
  });
  assert.ok(lines[0]?.includes('[REVERTED]') && lines[0]?.includes('1 ERC-1155 transfer(s)'));
  assert.ok(lines[0]?.includes('partial Safe state verification'));
  assert.ok(lines.some((l) => l.includes(`erc1155 ${ERC1155} #3 x9`)));
  assert.ok(lines.some((l) => l.includes(`via ${PERMIT2} (UNLIMITED)`)));
  assert.ok(lines.some((l) => l.includes('ChangedNonce 6')));
  assert.ok(lines.some((l) => l.includes(`ApprovedHash ${SAMPLE_HASH} by ${OTHER}`)));
  assert.ok(lines.some((l) => l.includes(`SignedMessage ${MSG_HASH}`)));
  assert.ok(lines.some((l) => l.includes(`ChangedStorage ${APPROVED_SLOT}`)));
  assert.ok(lines.some((l) => l.includes('StateUnreadable storage')));
  assert.equal(lines.at(-1), '  note: a gap');
});

const MULTISEND_CALL_ONLY = getAddress('0x9641d764fc13c8B624c04430C7356C1C7C8102e2');
const MULTISEND = getAddress('0x38869bF66a61cF6bDB996A6aE40D5853Fd43B526');
const ranFor = (event: string, module: Address) => mkLog(SAFE, event, [padAddr(module)], '0x');
const OWN_RUN = ranFor('ExecutionFromModuleSuccess(address)', SIM_MODULE);
const CALL = { to: OTHER, value: 0n, data: '0x' as Hex, operation: 0 as const };
const BATCH = { ...CALL, to: MULTISEND_CALL_ONLY, operation: 1 as const };

/** The result on a node that gives no access list, as the public ones of several chains. */
async function withoutAccessList(t: TestContext, tx: Parameters<typeof simulateDiff>[2],
  mode: SimMode, logs: unknown = [], singleton = SINGLETON) {
  t.after(() => { [refuseAccessList, singletonBefore] = [false, SINGLETON]; });
  [refuseAccessList, singletonBefore, simMode, givenLogs] = [true, singleton, mode, logs];
  simBlockNumber = '0x10';
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  const diff = await simulateDiff(ep, SAFE, tx);
  assert.ok(diff.supported && diff.status !== 'error');
  return diff;
}
const STORAGE = { kind: 'StateUnreadable', field: 'storage' };

test('without an access list, a call and a batch of calls of an official Safe are verified', async (t) => {
  // When another Safe runs a transaction, that writes nothing in this one.
  const elsewhere = { ...OWN_RUN, address: OTHER, topics: [OWN_RUN.topics[0], padAddr(MODULE)] };
  for (const [tx, logs] of [[CALL, []], [CALL, [elsewhere]], [BATCH, [OWN_RUN]]] as const) {
    const diff = await withoutAccessList(t, tx, 'given-logs', logs);
    assert.deepEqual([diff.stateVerified, diff.governanceChanges], [true, []]);
    // What the diff can still miss is said, but not as a failed verification.
    const [headline, note, ...rest] = formatSimulationDiff(diff);
    assert.ok(headline?.endsWith('0 governance change(s)'));
    assert.match(note ?? '', /^ {2}note: the RPC gives no access list, .*emits no event/);
    assert.deepEqual(rest, []);
  }
  const hash = await withoutAccessList(t, BATCH, 'approve-hash-event');
  assert.deepEqual([hash.stateVerified, hash.governanceChanges],
    [true, [{ kind: 'ApprovedHash', owner: OTHER, hash: SAMPLE_HASH }]]);
});

test('without an access list, storage that other code could write is not verified', async (t) => {
  const executed = (event: string) => mkLog(SAFE, event, [SAMPLE_HASH], word(0n));
  const hashes = Array.from({ length: MAX_STORAGE_PROBES + 1 }, (_, i) =>
    mkLog(SAFE, 'ApproveHash(bytes32,address)', [word(BigInt(i + 1)), padAddr(OTHER)], '0x'));
  const cases: [string, Parameters<typeof simulateDiff>[2], SimMode, unknown?, Address?][] = [
    ['a delegatecall to an unknown contract', { ...BATCH, to: OTHER }, 'given-logs', [OWN_RUN]],
    ['MultiSend, which can delegatecall', { ...BATCH, to: MULTISEND }, 'given-logs', [OWN_RUN]],
    ['an unknown singleton', CALL, 'given-logs', [], OTHER],
    ['a changed singleton', CALL, 'silent-gov'],
    ['a transaction of the Safe', CALL, 'given-logs', [executed('ExecutionSuccess(bytes32,uint256)')]],
    ['one that fails', CALL, 'given-logs', [executed('ExecutionFailure(bytes32,uint256)')]],
    ['a module', BATCH, 'given-logs',
      [ranFor('ExecutionFromModuleSuccess(address)', MODULE), OWN_RUN]],
    ['one that fails', CALL, 'given-logs', [ranFor('ExecutionFromModuleFailure(address)', MODULE)]],
    ['a log that does not parse', CALL, 'given-logs', [{ address: SAFE }]],
    ['no logs in the answer', CALL, 'given-logs', null],
    ['too many logs', CALL, 'truncated-with-storage'],
    ['more hashes than probes', CALL, 'given-logs', hashes],
  ];
  for (const [name, tx, mode, logs, singleton] of cases) {
    const diff = await withoutAccessList(t, tx, mode, logs, singleton);
    assert.equal(diff.stateVerified, false, name);
    assert.deepEqual(diff.governanceChanges.filter((c) => c.kind === 'StateUnreadable'),
      [STORAGE], name);
  }
});

test('with an access list, the result has no note', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  [simBlockNumber, simMode, givenLogs] = ['0x10', 'given-logs', []];
  const diff = await simulateDiff(ep, SAFE, CALL);
  assert.ok(diff.supported && diff.status === 'success' && diff.stateVerified);
  assert.deepEqual(diff.notes, []);
});

test('isOfficialSingleton knows each official Safe from 1.3.0, and nothing else', () => {
  for (const official of [SINGLETON, SINGLETON_NEW, SINGLETON.toLowerCase(),
    '0xfb1bffC9d739B8D520DaF37dF666da4C687191EA', // GnosisSafeL2 1.3.0, eip155
    '0x1727c2c531cf966f902e5927b98490fdfb3b2b70']) { // SafeL2 1.3.0 on zkSync
    assert.equal(isOfficialSingleton(official), true, official);
  }
  // GnosisSafe 1.1.1 can change its singleton, and is not supported.
  for (const other of [SAFE, '0x34CfAC646f301356fAa8B21e94227e3583Fe3F5F', '']) {
    assert.equal(isOfficialSingleton(other), false, other);
  }
});

test('safe tx simulate --diff works with supported and unsupported RPCs', async () => {
  const runCli = async (argv: string[]) => {
    let stdout = '';
    let stderr = '';
    const io = {
      out: (t: string) => { stdout += t; },
      err: (t: string) => { stderr += t; },
      isTTY: false,
      confirm: () => Promise.resolve(false),
    };
    const code = await main(argv, COMMANDS, io);
    return { code, stdout, stderr };
  };

  simMode = 'ok';
  const rOk = await runCli([
    'tx', 'simulate', '--chain', 'sep', '--safe', SAFE, '--to', USDC,
    '--rpc-url', rpcUrl, '--diff', '--json',
  ]);
  assert.equal(rOk.code, 0, rOk.stderr);
  const parsedOk = JSON.parse(rOk.stdout);
  assert.equal(parsedOk.data.diff.supported, true);
  assert.equal(parsedOk.data.diff.assetDeltas[0].delta, '-1000000');

  simMode = 'unsupported';
  const rFb = await runCli([
    'tx', 'simulate', '--chain', 'sep', '--safe', SAFE, '--to', USDC,
    '--rpc-url', rpcUrl, '--diff', '--json',
  ]);
  assert.equal(rFb.code, 0, rFb.stderr);
  assert.equal(JSON.parse(rFb.stdout).data.diff.supported, false);
});
