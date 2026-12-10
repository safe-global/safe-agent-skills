import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFunctionData, erc20Abi, getAddress, maxUint256 } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const TOKEN = getAddress(`0x${'11'.repeat(20)}`);
const SPENDER = getAddress(`0x${'22'.repeat(20)}`);
const DIR = mkdtempSync(join(tmpdir(), 'tx-decode-'));

after(() => { rmSync(DIR, { recursive: true, force: true }); });

beforeEach(() => {
  delete process.env.SAFE_TX_SERVICE_URL;
  delete process.env.SAFE_QUEUE_SERVICE_URL;
  process.env.SAFE_API_KEY = 'test-key';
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

function jsonReply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status,
    headers: { 'Content-Type': 'application/json' } });
}

function stubDecoderFetch() {
  return mock.method(globalThis, 'fetch', (input: string | URL) => {
    const url = String(input);
    if (url.includes('/api/v1/about/ethereum-rpc/')) {
      return Promise.resolve(jsonReply(200, { chain_id: 11155111 }));
    }
    if (url.endsWith('/decoder/api/v1/data-decoder')) {
      return Promise.resolve(jsonReply(200, {
        method: 'approve', accuracy: 'FULL_MATCH',
        parameters: [
          { name: 'spender', type: 'address', value: SPENDER },
          { name: 'value', type: 'uint256', value: maxUint256.toString() },
        ],
      }));
    }
    if (url.includes(`/api/v1/tokens/${TOKEN}/`)) {
      return Promise.resolve(jsonReply(200, { type: 'ERC20', symbol: 'USDC', decimals: 6 }));
    }
    if (url.includes(`/api/v1/contracts/${TOKEN}/`)) {
      return Promise.resolve(jsonReply(200, { displayName: 'USD Coin' }));
    }
    if (url.includes(`/api/v1/safes/${SAFE}/`)) {
      return Promise.resolve(jsonReply(200, { nonce: '0', threshold: 1, owners: [SPENDER],
        version: '1.4.1', modules: [], guard: null, fallbackHandler: null }));
    }
    return Promise.resolve(jsonReply(404, { detail: 'Not found' }));
  });
}

test('tx decode decodes ERC-20 approve calldata and reports unlimited approval risk', async () => {
  const m = stubDecoderFetch();
  try {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve',
      args: [SPENDER, maxUint256] });
    const r = await run(['tx', 'decode', '--chain', 'sep', '--to', TOKEN, '--data', data,
      '--safe', SAFE, '--json']);
    assert.equal(r.code, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.data.decoded.method, 'approve');
    assert.equal(parsed.data.decoded.checked, true);
    assert.equal(parsed.data.risks.length, 1);
    assert.match(parsed.data.risks[0], /unlimited amount/);
  } finally {
    m.mock.restore();
  }
});

test('tx decode supports --from-file Transaction Builder JSON and detects self-call', async () => {
  const m = stubDecoderFetch();
  try {
    const file = join(DIR, 'batch.json');
    const approveData = encodeFunctionData({ abi: erc20Abi, functionName: 'approve',
      args: [SPENDER, maxUint256] });
    writeFileSync(file, JSON.stringify({
      version: '1.0', chainId: '11155111', meta: { name: 'test' },
      transactions: [
        { to: TOKEN, value: '0', data: approveData },
        { to: SAFE, value: '0', data: '0x12345678' },
      ],
    }));
    const r = await run(['tx', 'decode', '--chain', 'sep', '--from-file', file, '--safe', SAFE]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /call 1 of the batch/);
    assert.match(r.stdout, /call 2 of the batch calls the Safe itself/);
    assert.match(r.stdout, /unlimited amount/);
  } finally {
    m.mock.restore();
  }
});

test('tx decode validates conflicting and missing options', async () => {
  const neither = await run(['tx', 'decode', '--chain', 'sep']);
  assert.equal(neither.code, 2);
  const conflict = await run(['tx', 'decode', '--chain', 'sep', '--to', TOKEN,
    '--from-file', 'a.json']);
  assert.equal(conflict.code, 2);
});
