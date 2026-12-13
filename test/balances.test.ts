import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const TOKEN = getAddress(`0x${'11'.repeat(20)}`);
const TOKEN2 = getAddress(`0x${'22'.repeat(20)}`);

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

test('balances formats native and ERC-20 tokens, paginates, and quotes names', async () => {
  handler = (url) => {
    if (url === '/api/v1/about/ethereum-rpc/') return { status: 200, body: { chain_id: 11155111 } };
    if (url.includes('offset=1')) {
      return { status: 200, body: { count: 2, next: null, results: [
        { tokenAddress: TOKEN2, balance: '5000000',
          token: { symbol: 'USDC\ninject', name: 'USD Coin', decimals: 6 } },
      ] } };
    }
    if (url.startsWith(`/api/v2/safes/${SAFE}/balances/`)) {
      return { status: 200, body: { count: 2,
        next: `${baseUrl}/api/v2/safes/${SAFE}/balances/?offset=1&limit=100`,
        results: [
          { tokenAddress: null, token: null, balance: '1500000000000000000' },
          { tokenAddress: TOKEN, balance: '25000000000000000000',
            token: { symbol: 'LINK', name: 'Chainlink', decimals: 18 } },
        ] } };
    }
    return { status: 404, body: {} };
  };
  const r = await run(['balances', '--chain', 'sep', '--safe', SAFE, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.chains.length, 1);
  assert.deepEqual(parsed.data.chains[0].balances.map((b: { formatted: string }) => b.formatted),
    ['1.5', '25', '5']);
  assert.equal(parsed.data.chains[0].truncated, false);

  const text = await run(['balances', '--chain', 'sep', '--safe', SAFE]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /native: 1\.5 \(raw 1500000000000000000 wei\)/);
  assert.match(text.stdout, /"USDC\\ninject"/);
});

test('balances passes trusted, include-spam, and limit flags without pagination', async () => {
  handler = (url) => {
    if (url === '/api/v1/about/ethereum-rpc/') return { status: 200, body: { chain_id: 11155111 } };
    return { status: 200, body: { count: 5,
      next: `${baseUrl}/api/v2/safes/${SAFE}/balances/?offset=2&limit=2`,
      results: [{ tokenAddress: null, token: null, balance: '0' }] } };
  };
  const r = await run(['balances', '--chain', 'sep', '--safe', SAFE, '--trusted',
    '--include-spam', '--limit', '2', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const query = seenUrls.find((u) => u.startsWith('/api/v2/safes/')) ?? '';
  assert.ok(query.includes('exclude_spam=false'), query);
  assert.ok(query.includes('trusted=true'), query);
  assert.ok(query.includes('limit=2'), query);
  assert.equal(seenUrls.filter((u) => u.startsWith('/api/v2/safes/')).length, 1);
});

test('balances validates options and refuses bad chain/chains combinations', async () => {
  const both = await run(['balances', '--chain', 'sep', '--chains', 'sep', '--safe', SAFE]);
  assert.equal(both.code, 2);
  const neither = await run(['balances', '--safe', SAFE]);
  assert.equal(neither.code, 2);
  const badLimit = await run(['balances', '--chain', 'sep', '--safe', SAFE, '--limit', '999']);
  assert.equal(badLimit.code, 2);
  const selfHostedChains = await run(['balances', '--chains', 'sep', '--safe', SAFE]);
  assert.equal(selfHostedChains.code, 2);
});
