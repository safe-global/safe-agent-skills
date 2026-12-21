import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  encodeAbiParameters, encodeFunctionData, getAddress, keccak256, maxUint256, pad,
  parseAbi, parseAbiParameters, toHex, zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import { GUARD_SLOT, SENTINEL } from '../src/deployments.ts';
import { endpoint } from '../src/rpc.ts';
import {
  MAX_SIM_LOGS, buildSimulateRequest, decodeSimLogs, formatSimulationDiff, simulateDiff,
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
const MODULE_GUARD_SLOT = '0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947';
const FALLBACK_SLOT = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';

const topic = (sig: string) => keccak256(toHex(sig));
const padAddr = (a: Address): Hex => pad(a, { size: 32 });
const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const mkLog = (address: string, sig: string, args: Hex[], data: Hex) =>
  ({ address, topics: [topic(sig), ...args], data });
const simAccessorOk = () =>
  `0x${[1n, 0x80n, 0xd25n, 1n, 0x60n, 0n].map((n) => n.toString(16).padStart(64, '0')).join('')}`;
const encBytes32 = (a: Address) => encodeAbiParameters(parseAbiParameters('bytes'), [padAddr(a)]);
const MULTISEND_ABI = parseAbi(['function multiSend(bytes transactions)']);

test('buildSimulateRequest wraps CALL and DELEGATECALL with state and balance reads', () => {
  const direct = buildSimulateRequest(
    SAFE, { to: USDC, value: 10n, data: '0x1234', operation: 0 }, [USDC],
  ) as { blockStateCalls: { stateOverrides?: unknown; calls: Record<string, string>[] }[] };
  assert.equal(direct.blockStateCalls[0]?.stateOverrides, undefined);
  assert.equal(direct.blockStateCalls[0]?.calls.length, 17);
  assert.deepEqual(direct.blockStateCalls[0]?.calls[8],
    { from: SAFE, to: USDC, data: '0x1234', value: '0xa' });

  const deleg = buildSimulateRequest(
    SAFE, { to: OTHER, value: 0n, data: '0xabcd', operation: 1 },
  ) as { blockStateCalls: { stateOverrides?: Record<string, { stateDiff: Record<string, Hex> }>;
    calls: Record<string, string>[] }[] };
  const b1 = deleg.blockStateCalls[0];
  assert.ok(b1?.stateOverrides?.[SAFE] !== undefined);
  assert.deepEqual(Object.values(b1.stateOverrides[SAFE].stateDiff), [padAddr(SENTINEL)]);
  assert.equal(b1.calls.length, 15);
  assert.equal(b1.calls[7]?.to, SAFE);
  assert.ok(b1.calls[7]?.data?.startsWith('0x468721a7'));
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
  | 'delegate-false' | 'reverted' | 'unexpected' | 'nft-no-double'
  | 'pass2-reverted' | 'modules-truncated';
type MockState = {
  owners: Address[]; threshold: bigint; modules: Address[]; nextModule: Address;
  singleton: Address; guard: Address; moduleGuard: Address; fallbackHandler: Address;
  balances: Record<string, bigint>; brokenAfter?: boolean;
};

let rpcUrl = '';
let simMode: SimMode = 'ok';
const okCall = (returnData: Hex) => ({ status: '0x1', returnData, gasUsed: '0x0', logs: [] });
const failCall = () => ({ status: '0x0', returnData: '0x', gasUsed: '0x0', logs: [] });

function baseState(): MockState {
  return { owners: [OTHER], threshold: 2n, modules: [], nextModule: SENTINEL, singleton: SINGLETON,
    guard: zeroAddress, moduleGuard: zeroAddress, fallbackHandler: zeroAddress,
    balances: { [USDC.toLowerCase()]: 5_000_000n, [WXDAI.toLowerCase()]: 0n, [NFT.toLowerCase()]: 1n } };
}

function respondRead(call: { to: string; data: string }, st: MockState, isAfter: boolean) {
  if (isAfter && st.brokenAfter) return failCall();
  const data = call.data.toLowerCase();
  if (data.startsWith('0xa0e67e2b')) return okCall(encodeAbiParameters(parseAbiParameters('address[]'), [st.owners]));
  if (data.startsWith('0xe75235b8')) return okCall(word(st.threshold));
  if (data.startsWith('0xcc2f8452')) return okCall(encodeAbiParameters(parseAbiParameters('address[],address'), [st.modules, st.nextModule]));
  if (data.startsWith('0x5624b25b')) {
    const map: Record<string, Address> = {
      [word(0n)]: st.singleton, [GUARD_SLOT]: st.guard,
      [MODULE_GUARD_SLOT]: st.moduleGuard, [FALLBACK_SLOT]: st.fallbackHandler,
    };
    return okCall(encBytes32(map[`0x${data.slice(10, 74)}`] ?? zeroAddress));
  }
  if (data.startsWith('0x70a08231')) {
    const bal = st.balances[call.to.toLowerCase()];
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
    afterSt.balances[USDC.toLowerCase()] = 4_000_000n; afterSt.guard = GUARD;
    res.logs = [mkLog(USDC, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(OTHER)], word(1_000_000n))];
  } else if (simMode === 'silent-gov') {
    Object.assign(afterSt, { threshold: 1n, singleton: SINGLETON_NEW, owners: [SPENDER], modules: [MODULE], moduleGuard: GUARD, fallbackHandler: HANDLER });
  } else if (simMode === 'spoofed-gov') { res.logs = [mkLog(SAFE, 'AddedOwner(address)', [padAddr(SPENDER)], '0x')]; } else if (simMode === 'wxdai-deposit') {
    afterSt.balances[WXDAI.toLowerCase()] = 10n ** 18n;
    res.logs = [
      mkLog(NATIVE_LOG, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(WXDAI)], word(10n ** 18n)),
      mkLog(WXDAI, 'Deposit(address,uint256)', [padAddr(SAFE)], word(10n ** 18n)),
    ];
  } else if (simMode === 'pass2-router') {
    afterSt.balances[WXDAI.toLowerCase()] = 250n;
    res.logs = [mkLog(WXDAI, 'Deposit(address,uint256)', [padAddr(SAFE)], word(250n))];
  } else if (simMode === 'pass2-reverted') {
    res.logs = [mkLog(USDC, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(OTHER)], word(1_000_000n))];
  } else if (simMode === 'modules-truncated') {
    Object.assign(afterSt, { modules: [SPENDER], nextModule: OTHER });
  } else if (simMode === 'state-broken') { afterSt.brokenAfter = true; }
  else if (simMode === 'truncated-logs') {
    afterSt.threshold = 1n;
    res.logs = Array.from({ length: MAX_SIM_LOGS + 5 }, () => mkLog(OTHER, 'Ping(uint256)', [], word(1n)));
  } else if (simMode === 'nft-no-double') {
    afterSt.balances[NFT.toLowerCase()] = 0n;
    res.logs = [mkLog(NFT, 'Transfer(address,address,uint256)', [padAddr(SAFE), padAddr(OTHER), word(9n)], '0x')];
  } else if (simMode === 'reverted') return { status: '0x0', returnData: '0x', gasUsed: 'bad', logs: null };
  else if (simMode === 'delegate-false') return { status: '0x1', returnData: word(0n), gasUsed: '0x5208', logs: [] };
  return res;
}

function handleSimulateV1(params: unknown[]): Record<string, unknown> {
  const canned = RPC_MODE_ERRORS[simMode];
  if (canned !== undefined) return canned;
  const req = params[0] as { blockStateCalls: { calls: { from?: string; to: string; data: string }[] }[] };
  const calls = req.blockStateCalls[0]?.calls ?? [];
  const targetIdx = calls.findIndex((c) => c.from !== undefined);
  const [before, afterSt] = [baseState(), baseState()];
  const isPass2 = simMode === 'pass2-reverted' && calls.length === 3;
  if (simMode === 'modules-truncated') Object.assign(before, { modules: [MODULE], nextModule: OTHER });
  const targetRes = isPass2 ? failCall() : applySimMode(afterSt);
  const out = calls.map((c, idx) =>
    idx === targetIdx ? targetRes : respondRead(c, idx < targetIdx ? before : afterSt, idx > targetIdx));
  return { result: [{ number: '0x10', calls: out }] };
}

function handleRpc(method: string, params: unknown[]): Record<string, unknown> {
  if (method === 'eth_chainId') return { result: toHex(11155111) };
  if (method === 'eth_getCode') return { result: '0x60' };
  if (method === 'eth_getStorageAt') return { result: `0x${'0'.repeat(24)}${SINGLETON.slice(2).toLowerCase()}` };
  if (method === 'eth_call') {
    return (params[0] as { data: string }).data.startsWith('0xffa1ad74')
      ? { result: encodeAbiParameters(parseAbiParameters('string'), ['1.4.1']) }
      : { error: { code: 3, message: 'execution reverted', data: simAccessorOk() } };
  }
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
before(async () => { await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); }); rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
after(async () => { await new Promise<void>((r) => { server.close(() => { r(); }); }); });

test('simulateDiff detects silent governance changes, ignores spoofed events, flags broken state', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  simMode = 'ok';
  const okDiff = await simulateDiff(ep, SAFE, { to: USDC, value: 0n, data: '0x', operation: 0 });
  assert.ok(okDiff.supported && okDiff.status === 'success' && okDiff.stateVerified);
  assert.deepEqual(okDiff.assetDeltas, [{ asset: USDC, delta: '-1000000', transfers: 1 }]);
  assert.deepEqual(okDiff.governanceChanges, [{ kind: 'ChangedGuard', guard: GUARD }]);
  simMode = 'silent-gov';
  const silent = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(silent.supported && silent.status === 'success');
  assert.deepEqual(silent.governanceChanges, [
    { kind: 'ChangedSingleton', singleton: SINGLETON_NEW },
    { kind: 'AddedOwner', owner: SPENDER }, { kind: 'RemovedOwner', owner: OTHER },
    { kind: 'ChangedThreshold', threshold: '1' }, { kind: 'EnabledModule', module: MODULE },
    { kind: 'ChangedModuleGuard', guard: GUARD }, { kind: 'ChangedFallbackHandler', handler: HANDLER },
  ]);
  simMode = 'spoofed-gov';
  const spoofed = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(spoofed.supported && spoofed.status === 'success');
  assert.deepEqual(spoofed.governanceChanges, []);
  simMode = 'state-broken';
  const broken = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 1 });
  assert.ok(broken.supported && broken.status === 'success' && !broken.stateVerified);
  assert.ok(broken.governanceChanges.some((c) => c.kind === 'StateUnreadable' && c.field === 'singleton'));
  simMode = 'modules-truncated';
  const mt = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 0 });
  assert.ok(mt.supported && mt.status === 'success' && !mt.stateVerified);
  assert.deepEqual(mt.governanceChanges, [{ kind: 'StateUnreadable', field: 'modules' }]);
});

test('simulateDiff captures WXDAI balanceOf (Pass 1 & 2), skips NFT double-count, fails closed', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  simMode = 'wxdai-deposit';
  const wrap = await simulateDiff(ep, SAFE,
    { to: WXDAI, value: 10n ** 18n, data: '0xd0e30db0', operation: 0 });
  assert.ok(wrap.supported && wrap.status === 'success');
  assert.deepEqual(wrap.assetDeltas, [
    { asset: 'native', delta: '-1000000000000000000', transfers: 1 },
    { asset: WXDAI, delta: '1000000000000000000', transfers: 0 },
  ]);
  assert.ok(formatSimulationDiff(wrap).some((l) => l.includes('+1000000000000000000 (balance change)')));
  simMode = 'pass2-router';
  const router = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 0 });
  assert.ok(router.supported && router.status === 'success');
  assert.deepEqual(router.assetDeltas, [{ asset: WXDAI, delta: '250', transfers: 0 }]);
  simMode = 'pass2-reverted';
  const p2rev = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 0 });
  assert.ok(p2rev.supported && p2rev.status === 'success');
  assert.deepEqual(p2rev.assetDeltas, [{ asset: USDC, delta: '-1000000', transfers: 1 }]);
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
  simMode = 'truncated-logs';
  const trunc = await simulateDiff(ep, SAFE, { to: OTHER, value: 0n, data: '0x', operation: 0 });
  assert.ok(trunc.supported && trunc.status === 'truncated' && !trunc.complete);
  assert.deepEqual(trunc.governanceChanges, [{ kind: 'ChangedThreshold', threshold: '1' }]);
  const truncLines = formatSimulationDiff(trunc);
  assert.ok(truncLines[0]?.includes('[INCOMPLETE]') && !truncLines[0]?.includes('0 asset delta'));
  assert.ok(truncLines.some((l) => l.includes('ChangedThreshold 1')));
});

test('simulateDiff distinguishes execution errors from unsupported RPC and formats all variants', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  const tx = { to: USDC, value: 0n, data: '0x' as Hex, operation: 0 as const };

  simMode = 'insufficient-funds';
  const ins = await simulateDiff(ep, SAFE, tx);
  assert.ok(ins.supported && ins.status === 'error' && formatSimulationDiff(ins)[0]?.includes('[FAILED]'));
  simMode = 'rpc-revert';
  const rpcRev = await simulateDiff(ep, SAFE, tx);
  assert.ok(rpcRev.supported && rpcRev.status === 'error');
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
  await assert.rejects(() => simulateDiff(ep, SAFE, tx, AbortSignal.abort()), { name: 'AbortError' });

  const lines = formatSimulationDiff({
    supported: true, status: 'reverted', complete: true, gasUsed: '1', logCount: 2,
    truncatedLogs: false, stateVerified: false,
    assetDeltas: [{ asset: 'native', delta: '500', transfers: 1 }, { asset: USDC, delta: '0', transfers: 0 }],
    nftTransfers: [{ asset: NFT, from: SAFE, to: OTHER, tokenId: '7' }],
    erc1155Transfers: [{ asset: ERC1155, from: SAFE, to: OTHER, tokenId: '3', amount: '9' }],
    approvals: [{ asset: USDC, spender: SPENDER, amount: 'all', unlimited: true, via: PERMIT2 }],
    governanceChanges: [
      { kind: 'ChangedSingleton', singleton: SINGLETON_NEW }, { kind: 'AddedOwner', owner: OTHER },
      { kind: 'ChangedThreshold', threshold: '2' }, { kind: 'EnabledModule', module: MODULE },
      { kind: 'ChangedGuard', guard: GUARD }, { kind: 'ChangedFallbackHandler', handler: HANDLER },
      { kind: 'StateUnreadable', field: 'owners' },
    ],
  });
  assert.ok(lines[0]?.includes('[REVERTED]') && lines[0]?.includes('1 ERC-1155 transfer(s)'));
  assert.ok(lines[0]?.includes('partial Safe state verification'));
  assert.ok(lines.some((l) => l.includes(`erc1155 ${ERC1155} #3 x9`)));
  assert.ok(lines.some((l) => l.includes(`via ${PERMIT2} (UNLIMITED)`)));
  assert.ok(lines.some((l) => l.includes('StateUnreadable owners')));
});
