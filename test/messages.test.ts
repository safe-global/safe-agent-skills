import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { safeMessageHash } from '../src/messages.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const OWNER1 = getAddress(`0x${'11'.repeat(20)}`);
const OWNER2 = getAddress(`0x${'22'.repeat(20)}`);
const NOT_OWNER = getAddress(`0x${'99'.repeat(20)}`);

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

test('messages lists EIP-1271 messages, verifies hash, and flags mismatch', async () => {
  const goodHash = safeMessageHash('Hello Safe', SAFE, 11155111, '1.4.1');
  assert.ok(goodHash !== null);
  const badHash = `0x${'ff'.repeat(32)}`;
  handler = (url) => {
    if (url === '/api/v1/about/ethereum-rpc/') return { status: 200, body: { chain_id: 11155111 } };
    if (url === `/api/v1/safes/${SAFE}/`) {
      return { status: 200, body: { nonce: '0', threshold: 2, owners: [OWNER1, OWNER2],
        version: '1.4.1' } };
    }
    return { status: 200, body: { results: [
      { messageHash: goodHash, message: 'Hello Safe', proposedBy: OWNER1,
        created: '2026-12-01T00:00:00Z',
        confirmations: [{ owner: OWNER1 }, { owner: OWNER2 }, { owner: NOT_OWNER }] },
      { messageHash: badHash, message: 'Tampered', proposedBy: OWNER1,
        created: '2026-12-02T00:00:00Z', confirmations: [{ owner: OWNER1 }] },
    ] } };
  };
  const r = await run(['messages', '--chain', 'sep', '--safe', SAFE, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const msgs = JSON.parse(r.stdout).data.messages;
  assert.equal(msgs.length, 2);
  assert.deepEqual([msgs[0].hashMatches, msgs[0].status, msgs[0].confirmations.length],
    [true, 'confirmed', 2]);
  assert.deepEqual([msgs[1].hashMatches, msgs[1].status], [false, 'pending']);
  assert.match(msgs[1].warning, /does not match/);
});

test('messages validates --limit and --hash before any request', async () => {
  const badLimit = await run(['messages', '--chain', 'sep', '--safe', SAFE, '--limit', '0']);
  assert.equal(badLimit.code, 2);
  const badHash = await run(['messages', '--chain', 'sep', '--safe', SAFE, '--hash', '0x1234']);
  assert.equal(badHash.code, 2);
});
