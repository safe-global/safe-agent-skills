import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const TO = getAddress(`0x${'77'.repeat(20)}`);
const MODULE = getAddress(`0x${'88'.repeat(20)}`);
const SENDER = getAddress(`0x${'99'.repeat(20)}`);
const TX_HASH = `0x${'aa'.repeat(32)}`;
const SAFE_TX_HASH = `0x${'bb'.repeat(32)}`;

type RouteReply = { status: number; body: unknown };
let baseUrl = '';
let seenUrls: string[] = [];
let handler: (url: string) => RouteReply = () => ({ status: 404, body: {} });

const server = createServer((req, res) => {
  const url = req.url ?? '/';
  seenUrls.push(url);
  const reply = handler(url);
  res.writeHead(reply.status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(reply.body));
});

before(async () => {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
});

beforeEach(() => {
  seenUrls = [];
  process.env.SAFE_TX_SERVICE_URL = baseUrl;
  delete process.env.SAFE_QUEUE_SERVICE_URL;
  delete process.env.SAFE_API_KEY;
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

const SAMPLE_RESULTS = [
  { txType: 'MULTISIG_TRANSACTION', executionDate: '2026-12-01T10:00:00Z',
    transactionHash: TX_HASH, safeTxHash: SAFE_TX_HASH, nonce: 4, to: TO,
    value: '1000000000000000000', operation: 0, isSuccessful: true,
    dataDecoded: { method: 'transfer' }, transfers: [{}] },
  { txType: 'MODULE_TRANSACTION', executionDate: '2026-11-30T09:00:00Z',
    transactionHash: TX_HASH, module: MODULE, to: TO, value: '0', operation: 0,
    isSuccessful: false, transfers: [] },
  { txType: 'ETHEREUM_TRANSACTION', executionDate: '2026-11-29T08:00:00Z',
    txHash: TX_HASH, from: SENDER, to: SAFE, value: '500000000000000000',
    transfers: [{}, {}] },
];

test('history returns multisig, module, and incoming txs and filters by type', async () => {
  handler = (url) => {
    if (url === '/api/v1/about/ethereum-rpc/') return { status: 200, body: { chain_id: 11155111 } };
    return { status: 200, body: { count: 3, results: SAMPLE_RESULTS } };
  };
  const all = await run(['history', '--chain', 'sep', '--safe', SAFE, '--json']);
  assert.equal(all.code, 0, all.stderr);
  const parsed = JSON.parse(all.stdout);
  assert.equal(parsed.data.transactions.length, 3);
  assert.equal(parsed.data.transactions[0].method, 'transfer');
  assert.equal(parsed.data.transactions[1].module, MODULE);
  assert.equal(parsed.data.transactions[2].from, SENDER);

  const filtered = await run(['history', '--chain', 'sep', '--safe', SAFE, '--type', 'module',
    '--limit', '10', '--offset', '5']);
  assert.equal(filtered.code, 0, filtered.stderr);
  assert.match(filtered.stdout, /MODULE_TRANSACTION/);
  assert.doesNotMatch(filtered.stdout, /MULTISIG_TRANSACTION/);
  assert.ok(seenUrls.some((u) => u.includes('limit=10&offset=5')));
});

test('history validates limit, offset, and type options', async () => {
  const badLimit = await run(['history', '--chain', 'sep', '--safe', SAFE, '--limit', '0']);
  assert.equal(badLimit.code, 2);
  const badOffset = await run(['history', '--chain', 'sep', '--safe', SAFE, '--offset', '-1']);
  assert.equal(badOffset.code, 2);
  const badType = await run(['history', '--chain', 'sep', '--safe', SAFE, '--type', 'other']);
  assert.equal(badType.code, 2);
});
