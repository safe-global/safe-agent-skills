import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getAddress } from 'viem';
import type { Address } from 'viem';
import {
  ACCESSORS, BATCH_CONTRACTS, GUARD_SLOT, MULTISEND_CALL_ONLY, SENTINEL, accessorsFor,
  batchContractAt, isZksyncSingleton, multiSendCallOnlyFor, readSingleton, slotAddress,
} from '../src/deployments.ts';
import { CliError } from '../src/errors.ts';

const SAFE = getAddress(`0x${'11'.repeat(20)}`);
const SINGLETON = getAddress('0x41675C099F32341bf84BFc5382aF534df5C7461a');

test('deployment constants and isZksyncSingleton identify official Safe contracts', () => {
  assert.equal(SENTINEL, '0x0000000000000000000000000000000000000001');
  assert.equal(GUARD_SLOT, '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8');
  assert.deepEqual(ACCESSORS.evm, [
    '0x3d4BA2E0884aa488718476ca2FB8Efc291A46199',
    '0x59AD6735bCd8152B84860Cb256dD9e96b85F69Da',
    '0x727a77a074D1E6c4530e814F89E618a3298FC044',
    '0x07EfA797c55B5DdE3698d876b277aBb6B893654C',
  ]);
  assert.deepEqual(ACCESSORS.zksync, [
    '0xdd35026932273768A3e31F4efF7313B5B7A7199d',
    '0x4191E2e12E8BC5002424CE0c51f9947b02675a44',
  ]);
  assert.ok(MULTISEND_CALL_ONLY.evm.has('1.4.1'));
  assert.ok(MULTISEND_CALL_ONLY.evm.has('1.5.0'));
  assert.ok(MULTISEND_CALL_ONLY.zksync.has('1.4.1'));
  assert.equal(MULTISEND_CALL_ONLY.zksync.has('1.5.0'), false);

  assert.deepEqual(
    BATCH_CONTRACTS.get('0x38869bf66a61cf6bdb996a6ae40d5853fd43b526'),
    { name: 'MultiSend', version: '1.4.1' },
  );
  assert.deepEqual(
    BATCH_CONTRACTS.get('0x0408ef011960d02349d50286d20531229bcef773'),
    { name: 'MultiSendCallOnly', version: '1.4.1' },
  );

  // Per-chain lookups backed by @safe-global/safe-deployments networkAddresses.
  assert.deepEqual(accessorsFor('evm', 714), ['0x07EfA797c55B5DdE3698d876b277aBb6B893654C']);
  assert.equal(accessorsFor('evm', 11155111)[0], '0x3d4BA2E0884aa488718476ca2FB8Efc291A46199');
  assert.ok(accessorsFor('zksync', 324).includes('0xdd35026932273768A3e31F4efF7313B5B7A7199d'));
  assert.deepEqual(accessorsFor('zksync', 1), []);

  assert.deepEqual(
    multiSendCallOnlyFor('evm', '1.4.1', 11155111),
    ['0x9641d764fc13c8B624c04430C7356C1C7C8102e2'],
  );
  assert.deepEqual(multiSendCallOnlyFor('zksync', '1.4.1', 1), []);
  assert.deepEqual(multiSendCallOnlyFor('evm', '9.9.9', 1), []);

  assert.deepEqual(
    batchContractAt('0x38869bf66a61cf6bdb996a6ae40d5853fd43b526', 11155111),
    { name: 'MultiSend', version: '1.4.1' },
  );
  assert.deepEqual(
    batchContractAt('0x9641d764fc13c8b624c04430c7356c1c7c8102e2', 11155111),
    { name: 'MultiSendCallOnly', version: '1.4.1' },
  );
  // zkSync-only MultiSendCallOnly is NOT official on Ethereum mainnet (chainId 1).
  assert.equal(batchContractAt('0x0408ef011960d02349d50286d20531229bcef773', 1), undefined);
  assert.equal(batchContractAt(SAFE, 1), undefined);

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
