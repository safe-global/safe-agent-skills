import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashTypedData, recoverTypedDataAddress } from 'viem';
import type { Hex } from 'viem';
import {
  checkDelegateSignature, deadlineOf, delegateTypedData, normaliseV, totpAt,
} from '../src/delegate.ts';

// Vectors from cast: keccak/abi-encode for the digests, `cast wallet sign --no-hash` by anvil
// account 1 for the signature.
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const DELEGATE = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const SAFE = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const TOTP = 493000;
const START = TOTP * 3600;
const DIGEST = '0x6993e212d0f46c3c99832255a14022c30171d01811fab3b3703fd03f5af1e52d';
const DELETE_DIGEST = '0x0eddf93a8d7cc0df1c9630a65e47a1a998addb8ead760f2d35d7815b57f4a813';
const SIGNATURE: Hex = '0x971465434f9b48dd1a1740b8df428c5b8e624b0946ed5a6e0bba0d41256b9217' +
  '3095e0d382e51ec1d45f4c8e1097dcdbea0342aa6d225b4cc42b0e5e2381cabf1b' as Hex;

const check = (now: number, delegator: Hex = OWNER, chainId = 31337, safe: Hex = SAFE) =>
  checkDelegateSignature(SIGNATURE, DELEGATE, delegator, { chainId, safe }, now);

test('the delegate typed data hashes to the cast digests for add and delete', () => {
  assert.equal(hashTypedData(delegateTypedData(DELEGATE, TOTP, 31337, SAFE)), DIGEST);
  assert.equal(hashTypedData(delegateTypedData(DELEGATE, TOTP, 31337, SAFE, 'delete')),
    DELETE_DIGEST);
});

test('the cast signature recovers to the owner over this typed data', async () => {
  const typedData = delegateTypedData(DELEGATE, TOTP, 31337, SAFE);
  assert.equal(await recoverTypedDataAddress({ ...typedData, signature: SIGNATURE }), OWNER);
});

test('a signature is valid in its hour and the next one, then expires', async () => {
  assert.equal(totpAt(START - 1), TOTP - 1);
  assert.equal(totpAt(START), TOTP);
  assert.equal(deadlineOf(TOTP), START + 7200);
  for (const now of [START, START + 3599, START + 3600, START + 7199]) {
    const at = `at +${now - START} s`;
    assert.deepEqual(await check(now), { status: 'valid', deadline: START + 7200 }, at);
  }
  assert.deepEqual(await check(START + 7200), { status: 'expired', deadline: START + 7200 });
  const future = { status: 'future', deadline: START + 7200 };
  assert.deepEqual(await check(START - 1), future, 'a signature for the next hour');
  assert.equal((await check(START - 3601)).status, 'mismatch', 'two hours ahead');
});

test('a signature by another key, for another chain or another Safe does not match', async () => {
  assert.equal((await check(START, DELEGATE)).status, 'mismatch');
  assert.equal((await check(START, OWNER, 1)).status, 'mismatch');
  assert.equal((await check(START, OWNER, 31337, DELEGATE)).status, 'mismatch');
});

test('a signature with v = 0 or 1 gets v = 27 or 28, and 27 or 28 stays', () => {
  const rs = SIGNATURE.slice(0, -2);
  const pairs: [string, string][] = [['00', '1b'], ['01', '1c'], ['1b', '1b'], ['1c', '1c']];
  for (const [v, want] of pairs) assert.equal(normaliseV(`${rs}${v}` as Hex), `${rs}${want}`, v);
});
