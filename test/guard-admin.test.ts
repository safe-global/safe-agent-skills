import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, getAddress, parseAbi } from 'viem';
import { multiSendData } from '../src/build.ts';
import { adminRisks } from '../src/guard.ts';

const PROXY = getAddress(`0x${'22'.repeat(20)}`);
const IMPL = getAddress(`0x${'33'.repeat(20)}`);
const ALICE = getAddress(`0x${'44'.repeat(20)}`);
const MSCO = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';

const ADMIN_ABI = parseAbi([
  'function upgradeTo(address newImplementation)',
  'function transferOwnership(address newOwner)',
  'function grantRole(bytes32 role, address account)',
]);

test('adminRisks detects proxy upgrades, ownership transfers, and role grants in batches', () => {
  const role = `0x${'00'.repeat(31)}01` as const;
  const batch = multiSendData([
    { to: PROXY, value: 0n,
      data: encodeFunctionData({ abi: ADMIN_ABI, functionName: 'upgradeTo', args: [IMPL] }),
      method: null, args: null },
    { to: PROXY, value: 0n,
      data: encodeFunctionData({ abi: ADMIN_ABI, functionName: 'transferOwnership',
        args: [ALICE] }), method: null, args: null },
    { to: PROXY, value: 0n,
      data: encodeFunctionData({ abi: ADMIN_ABI, functionName: 'grantRole',
        args: [role, ALICE] }), method: null, args: null },
  ]);
  const found = adminRisks({ to: MSCO, value: 0n, data: batch, operation: 1 });
  assert.equal(found.length, 3);
  assert.match(found[0] ?? '', /upgrades proxy/);
  assert.match(found[1] ?? '', /transfers ownership/);
  assert.match(found[2] ?? '', /grants role/);
});
