import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';

const OWNER = getAddress(`0x${'33'.repeat(20)}`);
const SAFE1 = getAddress(`0x${'5a'.repeat(20)}`);
const SAFE2 = getAddress(`0x${'6b'.repeat(20)}`);

type RouteReply = { status: number; body: unknown };
let baseUrl = '';
let handler: (url: string) => RouteReply = () => ({ status: 404, body: {} });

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

test('owner safes lists Safes for an owner on a single chain', async () => {
  handler = (url) => {
    if (url === '/api/v1/about/ethereum-rpc/') return { status: 200, body: { chain_id: 11155111 } };
    if (url === `/api/v1/owners/${OWNER}/safes/`) {
      return { status: 200, body: { safes: [SAFE1, SAFE2] } };
    }
    return { status: 404, body: {} };
  };
  const r = await run(['owner', 'safes', '--chain', 'sep', '--owner', OWNER, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.data.totalSafes, 2);
  assert.deepEqual(parsed.data.chains[0].safes, [SAFE1, SAFE2]);
});

test('owner safes queries multiple chains and reports partial errors cleanly', async () => {
  delete process.env.SAFE_TX_SERVICE_URL;
  process.env.SAFE_API_KEY = 'test-key';
  const m = mock.method(globalThis, 'fetch', (input: string | URL) => {
    const url = String(input);
    if (url.includes('/tx-service/sep/')) {
      return Promise.resolve(new Response(JSON.stringify({ safes: [SAFE1] }), { status: 200 }));
    }
    if (url.includes('/tx-service/basesep/')) {
      return Promise.resolve(new Response(JSON.stringify({ safes: [] }), { status: 200 }));
    }
    return Promise.resolve(new Response(JSON.stringify({ detail: 'down' }), { status: 500 }));
  });
  try {
    const r = await run(['owner', 'safes', '--chains', 'sep,basesep,gno', '--owner', OWNER]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(SAFE1));
    assert.match(r.stdout, /No Safes on: basesep/);
    assert.match(r.stdout, /Error on gno:/);
  } finally {
    m.mock.restore();
  }
});

test('owner safes validates chain/chains exclusivity and self-hosted restriction', async () => {
  const neither = await run(['owner', 'safes', '--owner', OWNER]);
  assert.equal(neither.code, 2);
  const both = await run(['owner', 'safes', '--chain', 'sep', '--chains', 'sep',
    '--owner', OWNER]);
  assert.equal(both.code, 2);
  const selfHosted = await run(['owner', 'safes', '--chains', 'sep', '--owner', OWNER]);
  assert.equal(selfHosted.code, 2);
});
