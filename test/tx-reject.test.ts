import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const OWNER = getAddress(`0x${'11'.repeat(20)}`);
const PENDING_HASH = `0x${'ab'.repeat(32)}`;

let baseUrl = '';
let handler: (url: string) => { status: number; body: unknown } = () => ({ status: 404, body: {} });

const server = createServer((req, res) => {
  const reply = handler(req.url ?? '/');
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
  process.env.SAFE_TX_SERVICE_URL = baseUrl;
  process.env.SAFE_QUEUE_SERVICE_URL = baseUrl;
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

test('tx reject builds 0-value self-call for pending nonce and lists replaced hashes', async () => {
  handler = (url) => {
    if (url === '/api/v1/about/ethereum-rpc/') return { status: 200, body: { chain_id: 11155111 } };
    if (url === `/api/v1/safes/${SAFE}/`) {
      return { status: 200, body: { nonce: '5', threshold: 1, owners: [OWNER], version: '1.4.1' } };
    }
    if (url.startsWith(`/api/v1/safes/${SAFE}/multisig-transactions`)) {
      return { status: 200, body: { count: 1, results: [{ safeTxHash: PENDING_HASH }] } };
    }
    return { status: 404, body: {} };
  };
  const r = await run(['tx', 'reject', '--chain', 'sep', '--safe', SAFE, '--nonce', '5', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.data.tx.to, SAFE);
  assert.equal(parsed.data.tx.value, '0');
  assert.equal(parsed.data.tx.data, '0x');
  assert.deepEqual(parsed.data.replaces, [PENDING_HASH]);
});

test('tx reject refuses already-executed nonce and invalid nonce input', async () => {
  handler = (url) => {
    if (url === '/api/v1/about/ethereum-rpc/') return { status: 200, body: { chain_id: 11155111 } };
    return { status: 200, body: { nonce: '5', threshold: 1, owners: [OWNER], version: '1.4.1' } };
  };
  const old = await run(['tx', 'reject', '--chain', 'sep', '--safe', SAFE, '--nonce', '4']);
  assert.equal(old.code, 2);
  assert.match(old.stderr, /already executed/);
  const bad = await run(['tx', 'reject', '--chain', 'sep', '--safe', SAFE, '--nonce', '-1']);
  assert.equal(bad.code, 2);
});
