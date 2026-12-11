import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress, zeroAddress } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { NO_REFUND, safeTxHash } from '../src/proposal.ts';
import { parseSafeWalletUrl, safeTxDigests } from '../src/tx-verify.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const TO = getAddress(`0x${'77'.repeat(20)}`);
const OTHER = getAddress(`0x${'88'.repeat(20)}`);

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

test('parseSafeWalletUrl parses valid URL and rejects bad hosts or mismatched Safes', () => {
  const h = `0x${'ab'.repeat(32)}`;
  const url = `https://app.safe.global/transactions/tx?safe=sep:${SAFE}&id=multisig_${SAFE}_${h}`;
  assert.deepEqual(parseSafeWalletUrl(url), { chain: 'sep', safe: SAFE, hash: h });
  assert.throws(() => parseSafeWalletUrl(`https://evil.example/tx?safe=sep:${SAFE}`),
    /app\.safe\.global/);
  assert.throws(() => parseSafeWalletUrl(
    `https://app.safe.global/transactions/tx?safe=sep:${SAFE}&id=multisig_${OTHER}_${h}`),
  /different Safe addresses/);
});

test('safeTxDigests matches safeTxHash and tx verify checks expectations and forged hashes',
  async () => {
    const tx = { to: TO, value: 1000n, data: '0x' as const, operation: 0 as const, nonce: 3n };
    const digests = safeTxDigests(tx, SAFE, 11155111, '1.4.1', NO_REFUND);
    assert.equal(digests.safeTxHash, safeTxHash(tx, SAFE, 11155111, '1.4.1', NO_REFUND));
    assert.deepEqual(safeTxDigests(tx, SAFE, 11155111, '1.4.1+L2', NO_REFUND), digests);
    assert.equal(safeTxDigests(tx, SAFE, 11155111, '1.3.0+L2', NO_REFUND).safeTxHash,
      digests.safeTxHash);

    handler = (url) => {
      if (url === '/api/v1/about/ethereum-rpc/') {
        return { status: 200, body: { chain_id: 11155111 } };
      }
      if (url === `/api/v1/safes/${SAFE}/`) {
        return { status: 200, body: { nonce: '3', threshold: 1, owners: [OTHER],
          version: '1.4.1', modules: [], guard: null, fallbackHandler: null } };
      }
      return { status: 200, body: {
        safe: SAFE, chainId: '11155111', safeTxHash: digests.safeTxHash,
        to: TO, value: '1000', data: null, operation: 0, nonce: '3',
        safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: zeroAddress,
        refundReceiver: zeroAddress,
      } };
    };
    const ok = await run(['tx', 'verify', '--chain', 'sep', '--safe', SAFE,
      '--hash', digests.safeTxHash, '--expect-to', TO, '--expect-value', '1000',
      '--expect-nonce', '3', '--json']);
    assert.equal(ok.code, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.data.digests.domainHash, digests.domainHash);
    assert.equal(parsed.data.digests.messageHash, digests.messageHash);

    const badExp = await run(['tx', 'verify', '--chain', 'sep', '--safe', SAFE,
      '--hash', digests.safeTxHash, '--expect-to', OTHER]);
    assert.equal(badExp.code, 2);
    assert.match(badExp.stderr, /Expectation mismatch/);

    const badOp = await run(['tx', 'verify', '--chain', 'sep', '--safe', SAFE,
      '--hash', digests.safeTxHash, '--expect-operation', '1']);
    assert.equal(badOp.code, 2);
    assert.match(badOp.stderr, /operation: expected 1, actual 0/);
  });
