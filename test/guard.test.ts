import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  concatHex, encodeFunctionData, erc20Abi, getAddress, padHex, parseAbi, toHex, zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import { BATCH_CONTRACTS } from '../src/deployments.ts';
import {
  adminRisks, batchNote, decodeBatch, extractMovements, risks, safeChanges,
} from '../src/guard.ts';
import type { BatchCall, Trusted } from '../src/guard.ts';

const SAFE = getAddress(`0x${'11'.repeat(20)}`);
const TARGET = getAddress(`0x${'22'.repeat(20)}`);
const SPENDER = getAddress(`0x${'33'.repeat(20)}`);
const TOKEN = getAddress(`0x${'44'.repeat(20)}`);
const MODULE = getAddress(`0x${'55'.repeat(20)}`);
const PERMIT2 = getAddress('0x000000000022d473030f116ddee9f6b43ac78ba3');
const MULTISEND_141 = getAddress('0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526');
const MSCO_141 = getAddress('0x9641d764fc13c8B624c04430C7356C1C7C8102e2');

const MULTISEND_ABI = parseAbi(['function multiSend(bytes transactions) payable']);
const EXTRA_ABI = parseAbi([
  'function increaseAllowance(address spender, uint256 addedValue)',
  'function setApprovalForAll(address operator, bool approved)',
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function upgradeTo(address newImplementation)',
  'function upgradeToAndCall(address newImplementation, bytes data)',
  'function transferOwnership(address newOwner)',
  'function renounceOwnership()',
  'function grantRole(bytes32 role, address account)',
  'function revokeRole(bytes32 role, address account)',
]);

function packCall(c: BatchCall): Hex {
  const bytes = (c.data.length - 2) / 2;
  return concatHex([
    padHex(toHex(c.operation), { size: 1 }),
    c.to,
    padHex(toHex(c.value), { size: 32 }),
    padHex(toHex(bytes), { size: 32 }),
    c.data,
  ]);
}

function encodeMultiSend(calls: readonly BatchCall[]): Hex {
  const packed = calls.length === 0 ? '0x' : concatHex(calls.map(packCall));
  return encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend', args: [packed] });
}

test('decodeBatch decodes valid and empty batches and rejects malformed/oversized inputs', () => {
  const empty = decodeBatch(encodeMultiSend([]));
  assert.deepEqual(empty, { calls: [] });

  const calls: BatchCall[] = [
    { operation: 0, to: TARGET, value: 123n, data: '0xdeadbeef' },
    { operation: 1, to: SPENDER, value: 0n, data: '0x' },
  ];
  const decoded = decodeBatch(encodeMultiSend(calls));
  assert.deepEqual(decoded, { calls });

  // Wrong selector.
  const wrongSel = decodeBatch('0x12345678');
  assert.ok('error' in wrongSel && wrongSel.error.includes('not the multiSend(bytes) selector'));

  // Non-canonical ABI encoding (trailing junk word after valid calldata).
  const nonCanonical = `${encodeMultiSend([])}${'00'.repeat(32)}` as Hex;
  const ncRes = decodeBatch(nonCanonical);
  assert.ok('error' in ncRes && ncRes.error.includes('not the exact ABI encoding'));

  // Cut-short call (< 85 bytes).
  const shortPacked = encodeFunctionData({
    abi: MULTISEND_ABI, functionName: 'multiSend', args: ['0x001122'],
  });
  const shortRes = decodeBatch(shortPacked);
  assert.ok('error' in shortRes && shortRes.error.includes('cut short'));

  // Invalid operation (> 1).
  const badOp = encodeMultiSend([{ operation: 2, to: TARGET, value: 0n, data: '0x' }]);
  const badOpRes = decodeBatch(badOp);
  assert.ok('error' in badOpRes && badOpRes.error.includes('operation 2'));

  // Data length past end of batch.
  const badLenPacked = concatHex([
    '0x00', TARGET, padHex('0x0', { size: 32 }), padHex('0x0a', { size: 32 }), '0xdead',
  ]);
  const badLenRes = decodeBatch(encodeFunctionData({
    abi: MULTISEND_ABI, functionName: 'multiSend', args: [badLenPacked],
  }));
  assert.ok('error' in badLenRes && badLenRes.error.includes('past the end of the batch'));

  // Exceeding BATCH_CALLS_MAX (1000 calls).
  const oneCall = packCall({ operation: 0, to: TARGET, value: 0n, data: '0x' }).slice(2);
  const tooMany = encodeFunctionData({
    abi: MULTISEND_ABI, functionName: 'multiSend', args: [`0x${oneCall.repeat(1001)}`],
  });
  const capRes = decodeBatch(tooMany);
  assert.ok('error' in capRes && capRes.error.includes('BATCH_CALLS_MAX = 1000'));
});

test('safeChanges and batchNote flag self-calls, trusted roles, delegatecalls, and MultiSend 1.5',
  () => {
    const trusted: Trusted[] = [{ role: 'module', address: MODULE }];

    // Plain ETH call to Safe itself is safe (receive()).
    assert.deepEqual(safeChanges({ to: SAFE, value: 1n, data: '0x', operation: 0 }, SAFE, trusted),
      []);

    // Non-plain call to Safe itself is flagged.
    const selfReasons = safeChanges(
      { to: SAFE, value: 0n, data: '0xdeadbeef', operation: 0 }, SAFE, trusted,
    );
    assert.equal(selfReasons.length, 1);
    assert.match(selfReasons[0] ?? '', /calls the Safe itself/);

    // Call to trusted module is flagged.
    const modReasons = safeChanges(
      { to: MODULE, value: 0n, data: '0x', operation: 0 }, SAFE, trusted,
    );
    assert.deepEqual(modReasons, [`calls module ${MODULE} of the Safe`]);

    // Delegatecall to non-official MultiSend is flagged.
    const rogue = safeChanges(
      { to: TARGET, value: 0n, data: '0x', operation: 1 }, SAFE, trusted,
    );
    assert.equal(rogue.length, 1);
    assert.match(rogue[0] ?? '', /not an official MultiSend/);

    // Delegatecall to official MultiSend with unparseable batch is flagged.
    const badBatch = safeChanges(
      { to: MULTISEND_141, value: 0n, data: '0x12345678', operation: 1 }, SAFE, trusted,
    );
    assert.equal(badBatch.length, 1);
    assert.match(badBatch[0] ?? '', /the batch does not decode/);

    // Official MultiSend batch: plain ETH to zeroAddress allowed; non-plain to zeroAddress,
    // trusted role, and inner delegatecall are all flagged.
    const batch = encodeMultiSend([
      { operation: 0, to: zeroAddress, value: 1n, data: '0x' },
      { operation: 0, to: zeroAddress, value: 0n, data: '0xdeadbeef' },
      { operation: 0, to: MODULE, value: 0n, data: '0x' },
      { operation: 1, to: TARGET, value: 0n, data: '0x' },
    ]);
    const batchReasons = safeChanges(
      { to: MULTISEND_141, value: 0n, data: batch, operation: 1 }, SAFE, trusted,
    );
    assert.deepEqual(batchReasons, [
      'call 2 of the batch calls the Safe itself',
      `call 3 of the batch calls module ${MODULE} of the Safe`,
      `call 4 of the batch is a delegatecall to ${TARGET}`,
    ]);

    // batchNote: singular, plural, non-delegatecall, non-official, invalid calldata.
    assert.equal(
      batchNote({ to: MSCO_141, value: 0n, data: encodeMultiSend([
        { operation: 0, to: TARGET, value: 0n, data: '0x' },
      ]), operation: 1 }),
      'batch of 1 call through MultiSendCallOnly 1.4.1',
    );
    assert.equal(
      batchNote({ to: MULTISEND_141, value: 0n, data: batch, operation: 1 }),
      'batch of 4 calls through MultiSend 1.4.1',
    );
    assert.equal(batchNote({ to: MULTISEND_141, value: 0n, data: batch, operation: 0 }), null);
    assert.equal(batchNote({ to: TARGET, value: 0n, data: batch, operation: 1 }), null);
    assert.equal(batchNote({ to: MULTISEND_141, value: 0n, data: '0x1234', operation: 1 }), null);
  });

test('risks flags unlimited approvals (ERC-20, increaseAllowance, setApprovalForAll, Permit2)',
  () => {
    const unlimited256 = 2n ** 255n;
    const bounded256 = unlimited256 - 1n;
    const unlimited160 = 2n ** 159n;

    const approveUnlim = encodeFunctionData({
      abi: erc20Abi, functionName: 'approve', args: [SPENDER, unlimited256],
    });
    const approveSmall = encodeFunctionData({
      abi: erc20Abi, functionName: 'approve', args: [SPENDER, bounded256],
    });
    const incUnlim = encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'increaseAllowance', args: [SPENDER, unlimited256],
    });
    const incSmall = encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'increaseAllowance', args: [SPENDER, 100n],
    });
    const nftAll = encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'setApprovalForAll', args: [SPENDER, true],
    });
    const nftRevoke = encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'setApprovalForAll', args: [SPENDER, false],
    });
    const p2Unlim = encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'approve', args: [TOKEN, SPENDER, unlimited160, 999999],
    });
    const p2Small = encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'approve', args: [TOKEN, SPENDER, unlimited160 - 1n, 999999],
    });

    assert.equal(risks({ to: TOKEN, value: 0n, data: approveUnlim, operation: 0 }).length, 1);
    assert.deepEqual(risks({ to: TOKEN, value: 0n, data: approveSmall, operation: 0 }), []);
    assert.equal(risks({ to: TOKEN, value: 0n, data: incUnlim, operation: 0 }).length, 1);
    assert.deepEqual(risks({ to: TOKEN, value: 0n, data: incSmall, operation: 0 }), []);
    assert.equal(risks({ to: TOKEN, value: 0n, data: nftAll, operation: 0 }).length, 1);
    assert.deepEqual(risks({ to: TOKEN, value: 0n, data: nftRevoke, operation: 0 }), []);

    // Permit2 only triggers when target is Permit2 AND amount >= 2^159.
    assert.match(
      risks({ to: PERMIT2, value: 0n, data: p2Unlim, operation: 0 })[0] ?? '',
      /through Permit2/,
    );
    assert.deepEqual(risks({ to: PERMIT2, value: 0n, data: p2Small, operation: 0 }), []);
    assert.deepEqual(risks({ to: TARGET, value: 0n, data: p2Unlim, operation: 0 }), []);

    // Truncated calldata and non-official delegatecall produce no risks.
    assert.deepEqual(risks({ to: TOKEN, value: 0n, data: '0x095ea7b3', operation: 0 }), []);
    assert.deepEqual(risks({ to: TARGET, value: 0n, data: approveUnlim, operation: 1 }), []);

    // Inside official MultiSend batch: call 1 triggers, inner delegatecall call 2 ignored.
    const batch = encodeMultiSend([
      { operation: 0, to: TOKEN, value: 0n, data: approveUnlim },
      { operation: 1, to: TOKEN, value: 0n, data: approveUnlim },
    ]);
    const found = risks({ to: MULTISEND_141, value: 0n, data: batch, operation: 1 });
    assert.equal(found.length, 1);
    assert.match(found[0] ?? '', /^call 1 approves /);
  });

test('adminRisks detects all six high-privilege selectors at top level and in batches', () => {
  const role = `0x${'00'.repeat(31)}01` as Hex;
  const calls: BatchCall[] = [
    { operation: 0, to: TARGET, value: 0n, data: encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'upgradeTo', args: [SPENDER],
    }) },
    { operation: 0, to: TARGET, value: 0n, data: encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'upgradeToAndCall', args: [SPENDER, '0x1234'],
    }) },
    { operation: 0, to: TARGET, value: 0n, data: encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'transferOwnership', args: [SPENDER],
    }) },
    { operation: 0, to: TARGET, value: 0n, data: encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'renounceOwnership', args: [],
    }) },
    { operation: 0, to: TARGET, value: 0n, data: encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'grantRole', args: [role, SPENDER],
    }) },
    { operation: 0, to: TARGET, value: 0n, data: encodeFunctionData({
      abi: EXTRA_ABI, functionName: 'revokeRole', args: [role, SPENDER],
    }) },
  ];

  // Top-level check.
  assert.match(
    adminRisks({ to: TARGET, value: 0n, data: calls[3].data, operation: 0 })[0] ?? '',
    /renounces ownership/,
  );
  assert.deepEqual(adminRisks({ to: TARGET, value: 0n, data: '0x', operation: 0 }), []);
  assert.deepEqual(adminRisks({ to: TARGET, value: 0n, data: calls[0].data, operation: 1 }), []);

  // Batch check (plus an inner delegatecall that is skipped).
  const batch = encodeMultiSend([...calls, { ...calls[0], operation: 1 }]);
  const found = adminRisks({ to: MULTISEND_141, value: 0n, data: batch, operation: 1 });
  assert.equal(found.length, 6);
  assert.match(found[1] ?? '', /init calldata/);
  assert.match(found[5] ?? '', /revokes role/);
});

test('extractMovements captures native/ERC-20 flows and ignores value on delegatecall', () => {
  const xfer = encodeFunctionData({
    abi: erc20Abi, functionName: 'transfer', args: [SPENDER, 100n],
  });
  const xferFrom = encodeFunctionData({
    abi: erc20Abi, functionName: 'transferFrom', args: [SAFE, SPENDER, 200n],
  });
  const approve = encodeFunctionData({
    abi: erc20Abi, functionName: 'approve', args: [SPENDER, 300n],
  });

  // Top-level native + ERC-20 transfer.
  assert.deepEqual(extractMovements({ to: TOKEN, value: 5n, data: xfer, operation: 0 }, SAFE), [
    { kind: 'native', asset: 'native', to: TOKEN, amount: '5' },
    { kind: 'erc20-transfer', asset: TOKEN, to: SPENDER, amount: '100' },
  ]);

  // Top-level delegatecall with non-zero value to non-MultiSend must return [].
  assert.deepEqual(extractMovements({ to: TARGET, value: 999n, data: '0x', operation: 1 }, SAFE), []);

  // Batch containing transferFrom, approve, and an inner delegatecall with value > 0n:
  // inner delegatecall must NOT emit a bogus native ETH transfer movement.
  const batch = encodeMultiSend([
    { operation: 0, to: TOKEN, value: 0n, data: xferFrom },
    { operation: 0, to: TOKEN, value: 0n, data: approve },
    { operation: 1, to: TARGET, value: 12345n, data: xfer },
  ]);
  const batchTx = { to: MULTISEND_141, value: 0n, data: batch, operation: 1 } as const;
  assert.deepEqual(extractMovements(batchTx, SAFE), [
    { kind: 'token-transferFrom', asset: TOKEN, from: SAFE, to: SPENDER, amountOrTokenId: '200' },
    { kind: 'token-approve', asset: TOKEN, to: SPENDER, amountOrTokenId: '300' },
  ]);

  // ERC-721 transferFrom/approve share identical selectors with ERC-20 and report amountOrTokenId.
  const nftXfer = encodeFunctionData({
    abi: erc20Abi, functionName: 'transferFrom', args: [SAFE, SPENDER, 7n],
  });
  const nftApprove = encodeFunctionData({
    abi: erc20Abi, functionName: 'approve', args: [SPENDER, 7n],
  });
  assert.deepEqual(extractMovements({ to: TOKEN, value: 0n, data: nftXfer, operation: 0 }, SAFE), [
    { kind: 'token-transferFrom', asset: TOKEN, from: SAFE, to: SPENDER, amountOrTokenId: '7' },
  ]);
  assert.deepEqual(extractMovements({ to: TOKEN, value: 0n, data: nftApprove, operation: 0 }, SAFE), [
    { kind: 'token-approve', asset: TOKEN, to: SPENDER, amountOrTokenId: '7' },
  ]);
});

test('extractMovements resolves an inner zero target to the Safe only for MultiSend 1.5.0', () => {
  const xfer = encodeFunctionData({
    abi: erc20Abi, functionName: 'transfer', args: [SPENDER, 100n],
  });
  const data = encodeMultiSend([
    { operation: 0, to: zeroAddress, value: 10n, data: '0x' },
    { operation: 0, to: zeroAddress, value: 0n, data: xfer },
    { operation: 0, to: TARGET, value: 20n, data: '0x' },
    { operation: 1, to: zeroAddress, value: 30n, data: '0x' },
  ]);
  const movedTo = (target: Address) => [
    { kind: 'native', asset: 'native', to: target, amount: '10' },
    { kind: 'erc20-transfer', asset: target, to: SPENDER, amount: '100' },
    { kind: 'native', asset: 'native', to: TARGET, amount: '20' },
  ];
  // A Safe whose checksum has upper-case letters, given in lower case: the output has the checksum.
  const safe = getAddress(`0x${'ab'.repeat(20)}`);
  const lowerSafe = `0x${'ab'.repeat(20)}` as const;
  assert.notEqual(safe, lowerSafe);
  const versions = new Set<string>();
  for (const [address, { name, version }] of BATCH_CONTRACTS) {
    versions.add(version);
    const tx = { to: getAddress(address), value: 0n, data, operation: 1 } as const;
    assert.deepEqual(extractMovements(tx, lowerSafe),
      movedTo(version === '1.5.0' ? safe : zeroAddress), `${name} ${version} ${address}`);
  }
  assert.ok(versions.has('1.4.1') && versions.has('1.5.0'), [...versions].join());

  // Outside a batch, the zero address is the real target of the call.
  assert.deepEqual(extractMovements({ to: zeroAddress, value: 1n, data: '0x', operation: 0 }, safe),
    [{ kind: 'native', asset: 'native', to: zeroAddress, amount: '1' }]);
});
