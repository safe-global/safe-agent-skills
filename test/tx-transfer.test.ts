import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAbiParameters, getAddress, parseAbiParameters, toHex, zeroAddress } from 'viem';
import { parseBatch } from '../src/build.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { parseExactUnits, parsePayoutCsv, parsePayoutJson } from '../src/tx-transfer.ts';

const DIR = mkdtempSync(join(tmpdir(), 'tx-transfer-'));
const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const ALICE = getAddress(`0x${'11'.repeat(20)}`);
const BOB = getAddress(`0x${'22'.repeat(20)}`);
const USDC = getAddress(`0x${'33'.repeat(20)}`);

let rpcUrl = '';
let usdcBalance = 10_000_000n;

const rpcServer = createServer((req, res) => {
  let body = '';
  req.on('data', (c: Buffer) => { body += c.toString(); });
  req.on('end', () => {
    const { id, method, params } = JSON.parse(body) as {
      id: number; method: string; params: unknown[];
    };
    let result: unknown = '0x';
    if (method === 'eth_chainId') result = toHex(11155111);
    else if (method === 'eth_getBalance') result = toHex(5n * 10n ** 18n);
    else if (method === 'eth_call') {
      const { data } = params[0] as { data: string };
      if (data.startsWith('0x313ce567')) {
        result = encodeAbiParameters(parseAbiParameters('uint8'), [6]);
      } else if (data.startsWith('0x95d89b41')) {
        result = encodeAbiParameters(parseAbiParameters('string'), ['USDC']);
      } else if (data.startsWith('0x70a08231')) {
        result = encodeAbiParameters(parseAbiParameters('uint256'), [usdcBalance]);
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
  rmSync(DIR, { recursive: true, force: true });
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

test('parsePayoutCsv and parsePayoutJson parse valid payouts and reject bad rows', () => {
  const csv = `to,amount,token\n${ALICE},1.5\n${BOB},25.25,${USDC}\n`;
  assert.deepEqual(parsePayoutCsv(csv), [
    { to: ALICE, amount: '1.5', token: null },
    { to: BOB, amount: '25.25', token: USDC },
  ]);
  const json = JSON.stringify([{ to: ALICE, amount: '2', token: USDC }]);
  assert.deepEqual(parsePayoutJson(json), [{ to: ALICE, amount: '2', token: USDC }]);
  assert.throws(() => parsePayoutCsv(`${ALICE},0`), /greater than 0/);
  assert.throws(() => parsePayoutJson('[]'), /non-empty array/);
  assert.deepEqual(parsePayoutCsv(`\uFEFFto,amount\n${ALICE},1.5\n`),
    [{ to: ALICE, amount: '1.5', token: null }]);
  assert.throws(() => parsePayoutCsv(`${zeroAddress},1`), /zero address/);
  assert.throws(() => parsePayoutJson(JSON.stringify([{ to: ALICE, amount: 1.5 }])),
    /decimal string/);
  assert.equal(parseExactUnits('1.234567', 6), 1_234_567n);
  assert.throws(() => parseExactUnits('1.1234567', 6), /more than 6 decimal places/);
});

test('tx transfer scales ERC-20 decimals, checks balance, and writes builder JSON', async () => {
  usdcBalance = 10_000_000n;
  const out = join(DIR, 'payout.json');
  const r = await run(['tx', 'transfer', '--chain', 'sep', '--safe', SAFE, '--to', ALICE,
    '--token', USDC, '--amount', '2.5', '--rpc-url', rpcUrl, '--out', out, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.data.payouts[0].raw, '2500000');
  assert.equal(parsed.data.payouts[0].symbol, 'USDC');
  const batch = parseBatch(readFileSync(out, 'utf8'));
  assert.equal(batch.transactions.length, 1);

  usdcBalance = 1_000_000n;
  const short = await run(['tx', 'transfer', '--chain', 'sep', '--safe', SAFE, '--to', ALICE,
    '--token', USDC, '--amount', '2.5', '--rpc-url', rpcUrl]);
  assert.equal(short.code, 2);
  assert.match(short.stderr, /insufficient balance/);
});
