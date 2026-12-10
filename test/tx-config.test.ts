import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeFunctionData, encodeAbiParameters, getAddress, parseAbi, parseAbiParameters,
  toHex, zeroAddress } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { planModuleChange } from '../src/tx-config.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const MOD1 = getAddress(`0x${'11'.repeat(20)}`);
const MOD2 = getAddress(`0x${'22'.repeat(20)}`);
const GUARD1 = getAddress(`0x${'33'.repeat(20)}`);
const FALLBACK1 = getAddress(`0x${'44'.repeat(20)}`);
const SENTINEL = '0x0000000000000000000000000000000000000001';

const ABI = parseAbi([
  'function enableModule(address module)',
  'function disableModule(address prevModule, address module)',
  'function setGuard(address guard)',
  'function setFallbackHandler(address handler)',
]);

let rpcUrl = '';
let currentSlotVal = `0x${'0'.repeat(64)}`;

const rpcServer = createServer((req, res) => {
  let body = '';
  req.on('data', (c: Buffer) => { body += c.toString(); });
  req.on('end', () => {
    const { id, method, params } = JSON.parse(body) as {
      id: number; method: string; params: unknown[];
    };
    let result: unknown = '0x';
    if (method === 'eth_chainId') result = toHex(11155111);
    else if (method === 'eth_getCode') result = '0x60';
    else if (method === 'eth_getStorageAt') result = currentSlotVal;
    else if (method === 'eth_call') {
      const { data } = params[0] as { data: string };
      if (data.startsWith('0xffa1ad74')) {
        result = encodeAbiParameters(parseAbiParameters('string'), ['1.4.1']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
});

before(async () => {
  await new Promise<void>((resolve) => { rpcServer.listen(0, '127.0.0.1', resolve); });
  const { port } = rpcServer.address() as AddressInfo;
  rpcUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => { rpcServer.close(() => { resolve(); }); });
});

async function run(args: string[]) {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    out: (t) => { stdout += t; },
    err: (t) => { stderr += t; },
    isTTY: false,
    confirm: () => Promise.resolve(false),
  };
  const code = await main(args, COMMANDS, io);
  return { code, stdout, stderr };
}

test('planModuleChange resolves prevModule for head and non-head disable', () => {
  const enable = planModuleChange(SAFE, [MOD1], { kind: 'enable', module: MOD2 });
  assert.equal(enable.method, 'enableModule');
  assert.deepEqual(decodeFunctionData({ abi: ABI, data: enable.data }).args, [MOD2]);

  const disHead = planModuleChange(SAFE, [MOD1, MOD2], { kind: 'disable', module: MOD1 });
  assert.equal(disHead.prevModule, SENTINEL);
  assert.deepEqual(decodeFunctionData({ abi: ABI, data: disHead.data }).args, [SENTINEL, MOD1]);

  const disSecond = planModuleChange(SAFE, [MOD1, MOD2], { kind: 'disable', module: MOD2 });
  assert.equal(disSecond.prevModule, MOD1);
  assert.deepEqual(decodeFunctionData({ abi: ABI, data: disSecond.data }).args, [MOD1, MOD2]);

  assert.throws(() => planModuleChange(SAFE, [MOD1], { kind: 'enable', module: MOD1 }),
    /already enabled/);
  assert.throws(() => planModuleChange(SAFE, [], { kind: 'disable', module: MOD1 }),
    /not enabled/);
});

test('tx guard and tx fallback build set/remove calls and refuse no-ops or old moduleGuard',
  async () => {
    currentSlotVal = `0x${'0'.repeat(64)}`;
    const setG = await run(['tx', 'guard', '--chain', 'sep', '--safe', SAFE, '--set', GUARD1,
      '--rpc-url', rpcUrl, '--json']);
    assert.equal(setG.code, 0, setG.stderr);
    const gData = JSON.parse(setG.stdout).data;
    assert.deepEqual(decodeFunctionData({ abi: ABI, data: gData.tx.data }).args, [GUARD1]);

    const modGuard141 = await run(['tx', 'guard', '--chain', 'sep', '--safe', SAFE,
      '--set', GUARD1, '--module-guard', '--rpc-url', rpcUrl]);
    assert.equal(modGuard141.code, 2);
    assert.match(modGuard141.stderr, /1\.5\.0/);

    currentSlotVal = `0x${'0'.repeat(24)}${FALLBACK1.slice(2).toLowerCase()}`;
    const remFb = await run(['tx', 'fallback', '--chain', 'sep', '--safe', SAFE, '--remove',
      '--rpc-url', rpcUrl, '--json']);
    assert.equal(remFb.code, 0, remFb.stderr);
    const fbData = JSON.parse(remFb.stdout).data;
    assert.deepEqual(decodeFunctionData({ abi: ABI, data: fbData.tx.data }).args, [zeroAddress]);
  });
