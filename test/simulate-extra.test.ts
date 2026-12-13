import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodeAbiParameters, encodeErrorResult, getAddress, parseAbi, parseAbiParameters,
  toHex } from 'viem';
import { multiSendData } from '../src/build.ts';
import { endpoint } from '../src/rpc.ts';
import { checkGuard, pinpointBatch } from '../src/simulate.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const GUARD = getAddress(`0x${'66'.repeat(20)}`);
const GOOD_TO = getAddress(`0x${'11'.repeat(20)}`);
const BAD_TO = getAddress(`0x${'22'.repeat(20)}`);
const MSCO = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';
const SINGLETON = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762';
const ACCESSOR = '0x3d4BA2E0884aa488718476ca2FB8Efc291A46199';

const ERROR_ABI = parseAbi(['error Error(string message)']);
const word = (n: bigint) => n.toString(16).padStart(64, '0');
const simReply = (ok: boolean) =>
  `0x${[1n, 0x80n, 0xd25n, ok ? 1n : 0n, 0x60n, 0n].map(word).join('')}`;

let rpcUrl = '';
let guardReverts = false;

function handleEthCall(to: string, data: string): Record<string, unknown> {
  if (to.toLowerCase() === GUARD.toLowerCase()) {
    if (!guardReverts) return { result: '0x' };
    const errData = encodeErrorResult({ abi: ERROR_ABI, errorName: 'Error',
      args: ['blocked by guard'] });
    return { error: { code: 3, message: 'execution reverted', data: errData } };
  }
  if (data.startsWith('0xffa1ad74')) {
    return { result: encodeAbiParameters(parseAbiParameters('string'), ['1.4.1']) };
  }
  if (data.startsWith('0xb4faba09')) {
    const isBad = data.toLowerCase().includes(BAD_TO.slice(2).toLowerCase());
    return { error: { code: 3, message: 'execution reverted', data: simReply(!isBad) } };
  }
  return { result: '0x' };
}

function handleRpc(method: string, params: unknown[]): Record<string, unknown> {
  if (method === 'eth_chainId') return { result: toHex(11155111) };
  if (method === 'eth_getCode') return { result: '0x60' };
  if (method === 'eth_getStorageAt') {
    const addr = String(params[1]) === '0x0' ? SINGLETON : GUARD;
    return { result: `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}` };
  }
  if (method === 'eth_call') {
    const { to, data } = params[0] as { to: string; data: string };
    return handleEthCall(to, data);
  }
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
  const { port } = server.address() as AddressInfo;
  rpcUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
});

test('checkGuard detects allowed and reverted Safe transaction guards', async () => {
  const ep = endpoint(rpcUrl);
  if (ep === null) throw new Error('expected endpoint');
  const tx = { to: GOOD_TO, value: 0n, data: '0x' as const, operation: 0 as const };
  guardReverts = false;
  const ok = await checkGuard(ep, SAFE, tx);
  assert.deepEqual(ok, { guard: GUARD, allowed: true, revertText: null });

  guardReverts = true;
  const blocked = await checkGuard(ep, SAFE, tx);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.revertText, '"blocked by guard"');
});

test('pinpointBatch simulates decoded MultiSend calls and locates the failing call', async () => {
  const ep = endpoint(rpcUrl);
  if (ep === null) throw new Error('expected endpoint');
  assert.ok(ACCESSOR.startsWith('0x'));
  const batch = multiSendData([
    { to: GOOD_TO, value: 0n, data: '0x', method: null, args: null },
    { to: BAD_TO, value: 0n, data: '0x', method: null, args: null },
  ]);
  const steps = await pinpointBatch(ep, SAFE,
    { to: MSCO, value: 0n, data: batch, operation: 1 }, 'sep');
  assert.equal(steps.length, 2);
  assert.equal(steps[0]?.success, true);
  assert.equal(steps[1]?.success, false);
});
