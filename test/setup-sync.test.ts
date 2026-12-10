import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, getAddress, parseAbi, zeroAddress } from 'viem';
import { parseBatch } from '../src/build.ts';
import type { ChainSetup } from '../src/export.ts';
import { planReconcile } from '../src/setup-sync.ts';
import type { SpecSetup } from '../src/setup-verify.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const SINGLETON = getAddress(`0x${'29'.repeat(20)}`);
const SINGLETON_OTHER = getAddress(`0x${'2a'.repeat(20)}`);
const OWNER1 = getAddress(`0x${'11'.repeat(20)}`);
const OWNER2 = getAddress(`0x${'22'.repeat(20)}`);
const OWNER3 = getAddress(`0x${'33'.repeat(20)}`);
const MOD1 = getAddress(`0x${'44'.repeat(20)}`);
const MOD2 = getAddress(`0x${'55'.repeat(20)}`);
const GUARD1 = getAddress(`0x${'66'.repeat(20)}`);
const FALLBACK = getAddress(`0x${'77'.repeat(20)}`);
const SENTINEL = '0x0000000000000000000000000000000000000001';

const ABI = parseAbi([
  'function addOwnerWithThreshold(address owner, uint256 _threshold)',
  'function removeOwner(address prevOwner, address owner, uint256 _threshold)',
  'function changeThreshold(uint256 _threshold)',
  'function enableModule(address module)',
  'function disableModule(address prevModule, address module)',
  'function setGuard(address guard)',
  'function setFallbackHandler(address handler)',
]);

test('planReconcile computes exact linked-list prevOwner/prevModule and Transaction Builder JSON',
  () => {
    const live: ChainSetup = {
      chain: 'basesep', chainId: 84532, block: 50n,
      setup: {
        version: '1.4.1', singleton: SINGLETON, threshold: 1,
        owners: { [OWNER1]: 'no code', [OWNER2]: 'no code' },
        modules: [MOD1], guard: GUARD1, fallbackHandler: null,
      },
      nested: {},
      orderedOwners: [OWNER2, OWNER1],
      orderedModules: [MOD1],
    };
    const target: SpecSetup = {
      version: '1.4.1', singleton: SINGLETON, threshold: 2,
      owners: { [OWNER1]: 'no code', [OWNER3]: 'no code' },
      modules: [MOD2], guard: null, fallbackHandler: FALLBACK,
      nested: {},
    };
    const plan = planReconcile(SAFE, live, target);
    assert.equal(plan.inSync, false);
    assert.deepEqual(plan.warnings, []);
    assert.deepEqual(plan.calls.map((c) => c.method), [
      'addOwnerWithThreshold', 'removeOwner', 'changeThreshold',
      'enableModule', 'disableModule', 'setGuard', 'setFallbackHandler',
    ]);

    // After addOwnerWithThreshold(OWNER3, 1), simulated list is [OWNER3, OWNER2, OWNER1].
    // Removing OWNER2 must pass prevOwner = OWNER3!
    const remOwner = decodeFunctionData({ abi: ABI, data: plan.calls[1]?.data ?? '0x' });
    assert.deepEqual(remOwner.args, [OWNER3, OWNER2, 1n]);

    // After enableModule(MOD2), simulated modules is [MOD2, MOD1].
    // Disabling MOD1 must pass prevModule = MOD2!
    const disMod = decodeFunctionData({ abi: ABI, data: plan.calls[4]?.data ?? '0x' });
    assert.deepEqual(disMod.args, [MOD2, MOD1]);

    // Clearing guard passes zeroAddress.
    const setGuard = decodeFunctionData({ abi: ABI, data: plan.calls[5]?.data ?? '0x' });
    assert.deepEqual(setGuard.args, [zeroAddress]);

    // Verify Transaction Builder JSON produced from calls parses cleanly with src/build.ts.
    const batch = parseBatch(JSON.stringify({
      version: '1.0', chainId: '84532',
      meta: { name: 'sync', createdFromSafeAddress: SAFE },
      transactions: plan.calls.map((c) => ({ to: c.to, value: c.value, data: c.data })),
    }));
    assert.equal(batch.transactions.length, 7);
  });

test('planReconcile uses SENTINEL when removing head owner and warns on singleton drift', () => {
  const live: ChainSetup = {
    chain: 'sep', chainId: 11155111, block: 50n,
    setup: {
      version: '1.4.1', singleton: SINGLETON, threshold: 2,
      owners: { [OWNER1]: 'no code', [OWNER2]: 'no code' },
      modules: [], guard: null, fallbackHandler: FALLBACK,
    },
    nested: {},
    orderedOwners: [OWNER1, OWNER2],
    orderedModules: [],
  };
  const target: SpecSetup = {
    version: '1.4.1', singleton: SINGLETON_OTHER, threshold: 1,
    owners: { [OWNER2]: 'no code' },
    modules: [], guard: null, fallbackHandler: FALLBACK,
    nested: {},
  };
  const plan = planReconcile(SAFE, live, target);
  assert.equal(plan.calls.length, 1);
  const rem = decodeFunctionData({ abi: ABI, data: plan.calls[0]?.data ?? '0x' });
  assert.deepEqual(rem.args, [SENTINEL, OWNER1, 1n]);
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0] ?? '', /singleton differs/);
});
