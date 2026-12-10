import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeFunctionData, getAddress, parseAbi } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';

const CHILD_SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const PARENT_SAFE = getAddress(`0x${'6b'.repeat(20)}`);
const OTHER = getAddress(`0x${'7c'.repeat(20)}`);
const HASH = `0x${'cd'.repeat(32)}`;
const ABI = parseAbi(['function approveHash(bytes32 hashToApprove)']);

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

test('tx approve-hash builds call when parent Safe is owner of child Safe', async () => {
  handler = (url) => {
    if (url === '/api/v1/about/ethereum-rpc/') return { status: 200, body: { chain_id: 11155111 } };
    if (url === `/api/v1/safes/${CHILD_SAFE}/`) {
      return { status: 200, body: { nonce: '1', threshold: 1, owners: [PARENT_SAFE],
        version: '1.4.1' } };
    }
    if (url === `/api/v1/safes/${PARENT_SAFE}/`) {
      return { status: 200, body: { nonce: '2', threshold: 1, owners: [OTHER],
        version: '1.4.1' } };
    }
    if (url === `/api/v1/multisig-transactions/${HASH}`) {
      return { status: 200, body: { safe: CHILD_SAFE, chainId: '11155111', nonce: '1',
        to: OTHER, value: '0' } };
    }
    return { status: 404, body: {} };
  };
  const r = await run(['tx', 'approve-hash', '--chain', 'sep', '--safe', CHILD_SAFE,
    '--owner-safe', PARENT_SAFE, '--hash', HASH, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.data.tx.to, CHILD_SAFE);
  assert.equal(parsed.data.preview.found, true);
  assert.deepEqual(decodeFunctionData({ abi: ABI, data: parsed.data.tx.data }).args, [HASH]);
});

test('tx approve-hash refuses non-owner parent Safe and bad inputs', async () => {
  handler = (url) => {
    if (url === '/api/v1/about/ethereum-rpc/') return { status: 200, body: { chain_id: 11155111 } };
    return { status: 200, body: { nonce: '1', threshold: 1, owners: [OTHER], version: '1.4.1' } };
  };
  const notOwner = await run(['tx', 'approve-hash', '--chain', 'sep', '--safe', CHILD_SAFE,
    '--owner-safe', PARENT_SAFE, '--hash', HASH]);
  assert.equal(notOwner.code, 2);
  assert.match(notOwner.stderr, /not an owner/);

  const sameSafe = await run(['tx', 'approve-hash', '--chain', 'sep', '--safe', CHILD_SAFE,
    '--owner-safe', CHILD_SAFE, '--hash', HASH]);
  assert.equal(sameSafe.code, 2);
});
