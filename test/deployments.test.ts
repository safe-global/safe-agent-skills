import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress } from 'viem';
import type { Address } from 'viem';
import {
  ACCESSORS, BATCH_CONTRACTS, GUARD_SLOT, MULTISEND_CALL_ONLY, SENTINEL, isZksyncSingleton,
  readSingleton, slotAddress,
} from '../src/deployments.ts';
import { CliError } from '../src/errors.ts';

const SAFE = getAddress(`0x${'11'.repeat(20)}`);
const SINGLETON = getAddress('0x41675C099F32341bf84BFc5382aF534df5C7461a');

test('deployment constants and isZksyncSingleton identify official Safe contracts', () => {
  assert.equal(SENTINEL, '0x0000000000000000000000000000000000000001');
  assert.equal(GUARD_SLOT, '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8');
  assert.ok(ACCESSORS.evm.length >= 3);
  assert.ok(ACCESSORS.zksync.length >= 2);
  assert.ok(MULTISEND_CALL_ONLY.evm.has('1.4.1'));
  assert.ok(MULTISEND_CALL_ONLY.zksync.has('1.4.1'));

  assert.deepEqual(
    BATCH_CONTRACTS.get('0x38869bf66a61cf6bdb996a6ae40d5853fd43b526'),
    { name: 'MultiSend', version: '1.4.1' },
  );
  assert.deepEqual(
    BATCH_CONTRACTS.get('0x0408ef011960d02349d50286d20531229bcef773'),
    { name: 'MultiSendCallOnly', version: '1.4.1' },
  );

  // EraVM singletons match case-insensitively; EVM singletons return false.
  assert.equal(isZksyncSingleton('0x1727c2c531cf966f902e5927b98490fdfb3b2b70'), true);
  assert.equal(isZksyncSingleton('0x610fcA2e0279Fa1F8C00c8c2F71dF522AD469380'), true);
  assert.equal(isZksyncSingleton(SINGLETON), false);
});

test('slotAddress and readSingleton decode storage slots and reject invalid RPC replies',
  async () => {
    const replies: { status?: number; body: unknown }[] = [];
    const seen: { method: string; params: unknown[] }[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as { id: number; method: string; params: unknown[] };
        seen.push({ method: body.method, params: body.params });
        const next = replies.shift() ?? { body: { jsonrpc: '2.0', id: body.id, result: null } };
        res.writeHead(next.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...(next.body as object) }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const ep = { url: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}` };

    try {
      // Valid readSingleton (slot 0x0, default tag 'latest').
      const padded = `0x${'0'.repeat(24)}${SINGLETON.slice(2).toLowerCase()}`;
      replies.push({ body: { result: padded } });
      const got = await readSingleton(ep, SAFE);
      assert.equal(got, SINGLETON);
      assert.deepEqual(seen[0], { method: 'eth_getStorageAt', params: [SAFE, '0x0', 'latest'] });

      // Valid slotAddress with explicit block tag.
      const guardAddr: Address = getAddress(`0x${'aa'.repeat(20)}`);
      replies.push({ body: { result: `0x${'0'.repeat(24)}${'aa'.repeat(20)}` } });
      const gotGuard = await slotAddress(ep, SAFE, GUARD_SLOT, { tag: '0x10' });
      assert.equal(gotGuard, guardAddr);
      assert.deepEqual(seen[1], { method: 'eth_getStorageAt', params: [SAFE, GUARD_SLOT, '0x10'] });

      // Dirty upper 12 bytes -> rejected as CliError('server_error').
      replies.push({ body: { result: `0x1${'0'.repeat(23)}${'aa'.repeat(20)}` } });
      await assert.rejects(
        () => slotAddress(ep, SAFE, GUARD_SLOT),
        (e: unknown) => e instanceof CliError && e.code === 'server_error',
      );

      // JSON-RPC revert error (no result field) -> rejected as CliError('server_error').
      replies.push({ body: { error: { code: 3, message: 'execution reverted', data: '0x' } } });
      await assert.rejects(
        () => slotAddress(ep, SAFE, GUARD_SLOT),
        (e: unknown) => e instanceof CliError && e.code === 'server_error',
      );

      // Pre-aborted signal rejects promptly.
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(() => readSingleton(ep, SAFE, { signal: ac.signal }));
    } finally {
      server.close();
    }
  });
