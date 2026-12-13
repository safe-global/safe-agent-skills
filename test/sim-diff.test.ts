import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  encodeAbiParameters, getAddress, keccak256, maxUint256, pad, parseAbiParameters, toHex,
} from 'viem';
import type { Address, Hex } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import { endpoint } from '../src/rpc.ts';
import {
  MAX_SIM_LOGS, buildSimulateRequest, decodeSimLogs, formatSimulationDiff, simulateDiff,
} from '../src/sim-diff.ts';

const SAFE = getAddress('0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b');
const OTHER = getAddress('0x1111111111111111111111111111111111111111');
const SPENDER = getAddress('0x2222222222222222222222222222222222222222');
const USDC = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const NFT = getAddress('0x3333333333333333333333333333333333333333');
const GUARD = getAddress('0x4444444444444444444444444444444444444444');
const MODULE = getAddress('0x5555555555555555555555555555555555555555');
const HANDLER = getAddress('0x6666666666666666666666666666666666666666');
const NATIVE_LOG = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const SINGLETON = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762';

const topic = (sig: string) => keccak256(toHex(sig));
const padAddr = (a: Address): Hex => pad(a, { size: 32 });
const word = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const simAccessorOk = () =>
  `0x${[1n, 0x80n, 0xd25n, 1n, 0x60n, 0n].map((n) => n.toString(16).padStart(64, '0')).join('')}`;

test('buildSimulateRequest uses direct call for op=0 and module stateDiff for op=1', () => {
  const direct = buildSimulateRequest(SAFE, {
    to: USDC, value: 10n, data: '0x1234', operation: 0,
  }) as { blockStateCalls: { stateOverrides?: unknown; calls: Record<string, string>[] }[] };
  const [block0] = direct.blockStateCalls;
  assert.equal(block0?.stateOverrides, undefined);
  assert.deepEqual(block0?.calls[0], { from: SAFE, to: USDC, data: '0x1234', value: '0xa' });

  const deleg = buildSimulateRequest(SAFE, {
    to: OTHER, value: 0n, data: '0xabcd', operation: 1,
  }) as {
    blockStateCalls: {
      stateOverrides?: Record<string, { stateDiff: Record<string, Hex> }>;
      calls: Record<string, string>[];
    }[];
  };
  const [block1] = deleg.blockStateCalls;
  assert.ok(block1?.stateOverrides?.[SAFE] !== undefined);
  const diffValues = Object.values(block1.stateOverrides[SAFE].stateDiff);
  assert.deepEqual(diffValues, [pad('0x0000000000000000000000000000000000000001', { size: 32 })]);
  const call1 = block1.calls[0];
  assert.ok(call1 !== undefined);
  assert.equal(call1.to, SAFE);
  assert.ok(call1.data?.startsWith('0x468721a7'));
});

test('decodeSimLogs computes native + multi-hop ERC-20 deltas, NFTs, and approvals', () => {
  const logs = [
    { address: NATIVE_LOG, topics: [topic('Transfer(address,address,uint256)'), padAddr(SAFE),
      padAddr(OTHER)], data: word(500n) },
    { address: USDC, topics: [topic('Transfer(address,address,uint256)'), padAddr(SAFE),
      padAddr(OTHER)], data: word(1000n) },
    { address: USDC, topics: [topic('Transfer(address,address,uint256)'), padAddr(OTHER),
      padAddr(SAFE)], data: word(250n) },
    // Self-transfer should not change net delta
    { address: USDC, topics: [topic('Transfer(address,address,uint256)'), padAddr(SAFE),
      padAddr(SAFE)], data: word(999n) },
    // ERC-721 4-topic transfer
    { address: NFT, topics: [topic('Transfer(address,address,uint256)'), padAddr(SAFE),
      padAddr(OTHER), word(42n)], data: '0x' },
    // Unlimited ERC-20 approvals (2^256-1 and 2^96-1) + finite approval + ApprovalForAll
    { address: USDC, topics: [topic('Approval(address,address,uint256)'), padAddr(SAFE),
      padAddr(SPENDER)], data: word(maxUint256) },
    { address: USDC, topics: [topic('Approval(address,address,uint256)'), padAddr(SAFE),
      padAddr(OTHER)], data: word((1n << 96n) - 1n) },
    { address: USDC, topics: [topic('Approval(address,address,uint256)'), padAddr(SAFE),
      padAddr(SPENDER)], data: word(500n) },
    { address: NFT, topics: [topic('ApprovalForAll(address,address,bool)'), padAddr(SAFE),
      padAddr(SPENDER)], data: word(1n) },
    { address: NFT, topics: [topic('ApprovalForAll(address,address,bool)'), padAddr(SAFE),
      padAddr(OTHER)], data: word(0n) },
  ];
  const decoded = decodeSimLogs(SAFE, logs);
  assert.deepEqual(decoded.assetDeltas, [
    { asset: 'native', delta: '-500', transfers: 1 },
    { asset: USDC, delta: '-750', transfers: 2 },
  ]);
  assert.deepEqual(decoded.nftTransfers, [{ asset: NFT, from: SAFE, to: OTHER, tokenId: '42' }]);
  assert.deepEqual(decoded.approvals, [
    { asset: USDC, spender: SPENDER, amount: maxUint256.toString(), unlimited: true },
    { asset: USDC, spender: OTHER, amount: ((1n << 96n) - 1n).toString(), unlimited: true },
    { asset: USDC, spender: SPENDER, amount: '500', unlimited: false },
    { asset: NFT, spender: SPENDER, amount: 'all', unlimited: true },
    { asset: NFT, spender: OTHER, amount: 'revoked', unlimited: false },
  ]);
});

test('decodeSimLogs handles Safe 1.3.0/1.4.1+ governance, blocks spoofing, and bounds logs', () => {
  const logs = [
    // Safe 1.4.1+ indexed AddedOwner
    { address: SAFE, topics: [topic('AddedOwner(address)'), padAddr(OTHER)], data: '0x' },
    // Safe 1.3.0 non-indexed ChangedGuard + EnabledModule + ChangedFallbackHandler
    { address: SAFE, topics: [topic('ChangedGuard(address)')], data: padAddr(GUARD) },
    { address: SAFE, topics: [topic('EnabledModule(address)')], data: padAddr(MODULE) },
    { address: SAFE, topics: [topic('ChangedFallbackHandler(address)')], data: padAddr(HANDLER) },
    { address: SAFE, topics: [topic('ChangedThreshold(uint256)')], data: word(2n) },
    // Spoofed governance events from non-Safe contract MUST be ignored
    { address: OTHER, topics: [topic('AddedOwner(address)'), padAddr(SPENDER)], data: '0x' },
    { address: OTHER, topics: [topic('ChangedGuard(address)')], data: padAddr(SPENDER) },
    { address: OTHER, topics: [topic('ChangedThreshold(uint256)')], data: word(1n) },
  ];
  const decoded = decodeSimLogs(SAFE, logs);
  assert.deepEqual(decoded.governanceEvents, [
    { kind: 'AddedOwner', owner: OTHER },
    { kind: 'ChangedGuard', guard: GUARD },
    { kind: 'EnabledModule', module: MODULE },
    { kind: 'ChangedFallbackHandler', handler: HANDLER },
    { kind: 'ChangedThreshold', threshold: '2' },
  ]);

  const many = Array.from({ length: MAX_SIM_LOGS + 5 }, () => ({
    address: SAFE, topics: [topic('ChangedThreshold(uint256)')], data: word(3n),
  }));
  const bounded = decodeSimLogs(SAFE, many);
  assert.equal(bounded.logCount, MAX_SIM_LOGS + 5);
  assert.equal(bounded.truncatedLogs, true);
  assert.equal(bounded.governanceEvents.length, MAX_SIM_LOGS);
});

let rpcUrl = '';
let simMode: 'ok' | 'delegate-false' | 'unsupported' = 'ok';

function handleSimulateV1(): Record<string, unknown> {
  if (simMode === 'unsupported') {
    return { error: { code: -32601, message: 'Method not found' } };
  }
  if (simMode === 'delegate-false') {
    return { result: [{ calls: [{ status: '0x1', returnData: word(0n), gasUsed: '0x5208',
      logs: [] }] }] };
  }
  return {
    result: [{
      calls: [{
        status: '0x1',
        returnData: word(1n),
        gasUsed: '0x9c40',
        logs: [
          { address: USDC, topics: [topic('Transfer(address,address,uint256)'), padAddr(SAFE),
            padAddr(OTHER)], data: word(1_000_000n) },
          { address: SAFE, topics: [topic('ChangedGuard(address)'), padAddr(GUARD)], data: '0x' },
        ],
      }],
    }],
  };
}

function handleRpc(method: string, params: unknown[]): Record<string, unknown> {
  if (method === 'eth_chainId') return { result: toHex(11155111) };
  if (method === 'eth_getCode') return { result: '0x60' };
  if (method === 'eth_getStorageAt') {
    return { result: `0x${'0'.repeat(24)}${SINGLETON.slice(2).toLowerCase()}` };
  }
  if (method === 'eth_call') {
    const { data } = params[0] as { data: string };
    if (data.startsWith('0xffa1ad74')) {
      return { result: encodeAbiParameters(parseAbiParameters('string'), ['1.4.1']) };
    }
    return { error: { code: 3, message: 'execution reverted', data: simAccessorOk() } };
  }
  if (method === 'eth_simulateV1') return handleSimulateV1();
  return { result: '0x' };
}

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c: Buffer) => { body += c.toString(); });
  req.on('end', () => {
    const { id, method, params } = JSON.parse(body) as {
      id: number; method: string; params: unknown[];
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, ...handleRpc(method, params) }));
  });
});

before(async () => {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
});

test('simulateDiff handles ok, delegatecall false return, and unsupported fallback', async () => {
  const ep = endpoint(rpcUrl);
  assert.ok(ep !== null);
  const tx = { to: USDC, value: 0n, data: '0x' as Hex, operation: 0 as const };

  simMode = 'ok';
  const okDiff = await simulateDiff(ep, SAFE, tx);
  assert.equal(okDiff.supported, true);
  assert.equal(okDiff.status, 'success');
  assert.equal(okDiff.gasUsed, '40000');
  assert.deepEqual(okDiff.assetDeltas, [{ asset: USDC, delta: '-1000000', transfers: 1 }]);
  assert.deepEqual(okDiff.governanceEvents, [{ kind: 'ChangedGuard', guard: GUARD }]);
  assert.ok(formatSimulationDiff(okDiff).some((l) => l.includes('-1000000')));

  simMode = 'delegate-false';
  const delFail = await simulateDiff(ep, SAFE, { ...tx, operation: 1 });
  assert.equal(delFail.supported, true);
  assert.equal(delFail.status, 'reverted');

  simMode = 'unsupported';
  const fallback = await simulateDiff(ep, SAFE, tx);
  assert.equal(fallback.supported, false);
  assert.ok(fallback.reason.includes('-32601'));
  assert.ok(formatSimulationDiff(fallback)[0]?.includes('unavailable'));
});

test('safe tx simulate --diff works with supported and unsupported RPCs; queue rejects bare --diff',
  async () => {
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

    const badQueue = await runCli(['queue', '--chain', 'sep', '--safe', SAFE, '--diff']);
    assert.equal(badQueue.code, 2);
    assert.ok(badQueue.stderr.includes('--diff requires --simulate'));
  });
