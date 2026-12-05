import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, encodeFunctionData, encodePacked, erc20Abi, getAddress, maxUint256, parseAbi, size,
  toHex, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { MULTISEND_ABI, multiSendData } from '../src/build.ts';
import { batchNote, decodeBatch, risks, safeChanges } from '../src/guard.ts';
import type { BatchCall, Trusted, Tx } from '../src/guard.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const OTHER = getAddress(`0x${'7'.repeat(40)}`);
const DEAD = '0x000000000000000000000000000000000000dEaD';
const fill = (b: string) => getAddress(`0x${b.repeat(20)}`);
const [MOD, GUARD, HANDLER] = [fill('a1'), fill('b2'), fill('c3')];
const TRUSTED: Trusted[] = [{ role: 'module', address: MOD }, { role: 'guard', address: GUARD },
  { role: 'fallback handler', address: HANDLER }];
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const DATA = '0x12345678';
// MultiSendCallOnly 1.4.1, 1.5.0; MultiSend 1.1.1, 1.3.0, 1.4.1, 1.5.0; zksync MultiSendCallOnly.
const [MSCO141, MSCO150, MS111, MS130, MS141, MS150, MSCO_ZK] = [
  '0x9641d764fc13c8B624c04430C7356C1C7C8102e2', '0xA83c336B20401Af773B6219BA5027174338D1836',
  '0x8D29bE29923b68abfDD21e541b9374737B49cdAD', '0xA238CBeb142c10Ef7Ad8442C6D1f9E89e07e7761',
  '0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526', '0x218543288004CD07832472D464648173c77D7eB7',
  '0x0408EF011960d02349d50286D20531229BCef773'] as const;
const SELF = 'calls the Safe itself: it can change the owners, the threshold, the modules, the ' +
  'guard, the fallback handler or the singleton';
const NOT_EXACT = 'the calldata is not the exact ABI encoding of multiSend(bytes)';
const ABI = parseAbi(['function increaseAllowance(address, uint256)',
  'function setApprovalForAll(address, bool)',
  'function approve(address, address, uint160, uint48)']);

const call = (to: Address, operation = 0, data: Hex = '0x', value = 0n): BatchCall =>
  ({ operation, to, value, data });
const pack = (calls: BatchCall[]): Hex => concat(['0x', ...calls.map((c) => encodePacked(
  ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
  [c.operation, c.to, c.value, BigInt(size(c.data)), c.data]))]);
const wrap = (packed: Hex) =>
  encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend', args: [packed] });
const batch = (to: Address, calls: BatchCall[]): Tx =>
  ({ to, value: 0n, data: wrap(pack(calls)), operation: 1 });
const plain = (to: Address, data: Hex = '0x'): Tx => ({ to, value: 0n, data, operation: 0 });
const approve = (amount: bigint) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEAD, amount] });

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('each way to change the Safe gives its reason; plain calls and batches give none', () => {
  const foreign = (to: string) => `delegatecall to ${to}, which is not an official MultiSend: ` +
    'that code runs as the Safe and can change it';
  const cases: [Tx, string[]][] = [
    [plain(SAFE, DATA), [SELF]], [plain(SAFE.toLowerCase() as Address, DATA), [SELF]],
    [plain(SAFE), []], [{ ...plain(SAFE), value: 1n }, []],
    [{ ...plain(SAFE), operation: 1 }, [SELF, foreign(SAFE)]],
    [{ ...plain(OTHER, approve(1n)), operation: 1 }, [foreign(OTHER)]],
    [plain(OTHER, approve(1n)), []], [plain(MOD), [`calls module ${MOD} of the Safe`]],
    [plain(GUARD.toLowerCase() as Address, DATA), [`calls guard ${GUARD} of the Safe`]],
    [{ ...plain(HANDLER, DATA), operation: 1 },
      [`calls fallback handler ${HANDLER} of the Safe`, foreign(HANDLER)]],
    [batch(MSCO141, [call(DEAD, 0, '0x', 1n), call(SAFE, 0, '0x1234')]),
      ['call 2 of the batch calls the Safe itself']],
    [batch(MSCO141, [call(SAFE, 0, '0x', 1n), call(zeroAddress)]), []],
    [batch(MSCO150, [call(zeroAddress, 0, DATA)]), ['call 1 of the batch calls the Safe itself']],
    [batch(MSCO141, [call(OTHER), call(HANDLER, 0, DATA)]),
      [`call 2 of the batch calls fallback handler ${HANDLER} of the Safe`]],
    [batch(MS130, [call(MOD, 1)]), [`call 1 of the batch calls module ${MOD} of the Safe`,
      `call 1 of the batch is a delegatecall to ${MOD}`]],
    [batch(MS130, [call(DEAD, 1, '0xabcd'), call(OTHER)]),
      [`call 1 of the batch is a delegatecall to ${DEAD}`]],
    [batch(MS130, [call(OTHER), call(SAFE, 1)]), ['call 2 of the batch calls the Safe itself',
      `call 2 of the batch is a delegatecall to ${SAFE}`]],
    [batch(MS141, [call(MS141, 1, wrap(pack([call(SAFE, 0, DATA)])))]),
      [`call 1 of the batch is a delegatecall to ${MS141}`]],
    [batch(MS141, [call(DEAD, 0, '0x', 5n), call(OTHER, 0, approve(1n))]), []],
    [batch(MSCO_ZK, [call(DEAD), call(OTHER)]), []], [batch(MS150, [call(DEAD, 0, '0x', 1n)]), []],
    [batch(MS111, [call(DEAD, 0, DATA)]), []], [batch(MSCO141, []), []],
    [batch(MSCO141.toLowerCase() as Address, [call(DEAD)]), []]];
  for (const safe of [SAFE, SAFE.toLowerCase() as Address]) {
    for (const [tx, reasons] of cases) {
      assert.deepEqual(safeChanges(tx, safe, TRUSTED), reasons, `${tx.to} ${tx.data}`);
    }
  }
  assert.deepEqual(safeChanges(plain(MOD, DATA), SAFE, []), []);
});

test('a batch that does not decode exactly gives one reason; 1000 calls still decode', () => {
  const one = pack([call(DEAD, 0, '0x12345678')]);
  const encoded = wrap(one);
  const word = (n: bigint) => toHex(n, { size: 32 }).slice(2);
  const cases: [Hex, string][] = [
    [`0x12345678${encoded.slice(10)}`,
      'the calldata starts with 0x12345678, not the multiSend(bytes) selector 0x8d80ff0a'],
    ['0x', 'the calldata starts with 0x, not the multiSend(bytes) selector 0x8d80ff0a'],
    ['0x8d80ff0a', NOT_EXACT],
    [`${encoded}00`, NOT_EXACT],
    [`${encoded.slice(0, -2)}ff` as Hex, NOT_EXACT],
    [`0x8d80ff0a${word(0x40n)}${word(0n)}${word(89n)}${one.slice(2)}${'00'.repeat(7)}`, NOT_EXACT],
    [wrap(`${one}00`), 'call 2 is cut short: 1 of the 85 bytes of operation, to, value and data ' +
      'length'],
    [wrap(one.slice(0, -2) as Hex),
      'call 1 has a data length of 4 bytes, past the end of the batch'],
    [wrap(`0x00${one.slice(4, 108)}${'f'.repeat(64)}`),
      `call 1 has a data length of ${maxUint256} bytes, past the end of the batch`],
    [wrap(`0x02${one.slice(4)}`), 'call 1 has operation 2, not 0 or 1'],
    [wrap(pack(Array.from({ length: 1001 }, () => call(DEAD)))),
      'more than BATCH_CALLS_MAX = 1000 calls']];
  for (const [data, why] of cases) {
    assert.deepEqual(safeChanges({ to: MSCO141, value: 0n, data, operation: 1 }, SAFE, []),
      [`the batch does not decode: ${why}`], why);
  }
  const most = decodeBatch(wrap(pack(Array.from({ length: 1000 }, () => call(DEAD)))));
  assert.equal('calls' in most ? most.calls.length : most.error, 1000);
});

test('the batch line names the contract; upper-case calldata decodes as lower case', () => {
  const two = batch(MSCO141, [call(DEAD, 0, '0x', 1n), call(SAFE, 0, DATA)]);
  for (const data of [`0x8D80FF0A${two.data.slice(10)}`, `0x${two.data.slice(2).toUpperCase()}`]) {
    const tx = { ...two, data: data as Hex };
    assert.deepEqual(decodeBatch(tx.data), decodeBatch(two.data));
    assert.deepEqual(safeChanges(tx, SAFE, []), ['call 2 of the batch calls the Safe itself']);
    assert.equal(batchNote(tx), 'batch of 2 calls through MultiSendCallOnly 1.4.1');
  }
  assert.equal(batchNote(batch(MS141, [call(DEAD)])), 'batch of 1 call through MultiSend 1.4.1');
  assert.equal(batchNote(batch(MS111, [call(DEAD)])), 'batch of 1 call through MultiSend 1.1.1');
  assert.equal(batchNote(plain(MS141)), null);
});

test('property: random batches of 0 to 20 calls decode to the calls that were packed', (t) => {
  const seed = 20261204;
  t.diagnostic(`seed ${seed}`);
  const random = mulberry32(seed);
  const bytes = (n: number) =>
    toHex(Uint8Array.from({ length: n }, () => Math.floor(random() * 256)));
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(random() * items.length)];
    if (item === undefined) throw new Error('pick: the list is empty');
    return item;
  };
  for (let run = 0; run < 300; run += 1) {
    const calls = Array.from({ length: Math.floor(random() * 21) }, () =>
      call(pick([getAddress(bytes(20)), SAFE, zeroAddress, MOD]), pick([0, 0, 1]),
        bytes(pick([0, Math.floor(random() * 70)])), BigInt(bytes(32))));
    const built = calls.map(({ to, value, data }) =>
      ({ to, value, data, method: null, args: null }));
    const asCalls = calls.map((c) => ({ ...c, operation: 0 }));
    // multiSendData needs at least one call: toSafeTx never packs zero calls.
    if (calls.length > 0) assert.equal(wrap(pack(asCalls)), multiSendData(built));
    assert.deepEqual(decodeBatch(wrap(pack(asCalls))), { calls: asCalls });
    assert.deepEqual(decodeBatch(wrap(pack(calls))), { calls });
    const expected = calls.flatMap((c, i) => [
      ...((c.to === SAFE || c.to === zeroAddress) && (c.operation === 1 || c.data !== '0x')
        ? [`call ${i + 1} of the batch calls the Safe itself`] : []),
      ...(c.to === MOD ? [`call ${i + 1} of the batch calls module ${MOD} of the Safe`] : []),
      ...(c.operation === 1 ? [`call ${i + 1} of the batch is a delegatecall to ${c.to}`] : [])]);
    assert.deepEqual(safeChanges(batch(MS141, calls), SAFE, TRUSTED), expected, `run ${run}`);
  }
});

test('an approval with no limit is a risk, also inside a MultiSendCallOnly batch', () => {
  const at = (where: string, text: string, token: string = OTHER) =>
    [`${where} ${text.replace('<s>', DEAD)} ${token}`];
  const [unlimited, viaPermit2] = ['approves <s> for an unlimited amount of',
    'approves <s> through Permit2 for an unlimited amount of'];
  const increase = (amount: bigint) =>
    encodeFunctionData({ abi: ABI, functionName: 'increaseAllowance', args: [DEAD, amount] });
  const forAll = (approved: boolean) =>
    encodeFunctionData({ abi: ABI, functionName: 'setApprovalForAll', args: [DEAD, approved] });
  const permit2 = (amount: bigint) => encodeFunctionData({ abi: ABI, functionName: 'approve',
    args: [OTHER, DEAD, amount, 2 ** 48 - 1] });
  const cases: [Tx, string[]][] = [
    [plain(OTHER, approve(maxUint256)), at('the transaction', unlimited)],
    [plain(OTHER, approve(2n ** 255n)), at('the transaction', unlimited)],
    [plain(OTHER, approve(2n ** 255n - 1n)), []], [plain(OTHER, increase(2n ** 255n - 1n)), []],
    [plain(OTHER, `0x${approve(maxUint256).slice(2).toUpperCase()}`),
      at('the transaction', unlimited)],
    [plain(OTHER, approve(maxUint256).slice(0, -2) as Hex), []],
    [plain(OTHER, increase(2n ** 255n)),
      at('the transaction', 'raises the allowance of <s> by an unlimited amount of')],
    [plain(OTHER, forAll(true)), at('the transaction', 'approves <s> for all tokens of')],
    [plain(OTHER, forAll(false)), []], [plain(OTHER, permit2(2n ** 160n - 1n)), []],
    [plain(PERMIT2, permit2(2n ** 160n - 1n)), at('the transaction', viaPermit2)],
    [plain(PERMIT2, permit2(2n ** 159n)), at('the transaction', viaPermit2)],
    [plain(PERMIT2, permit2(2n ** 159n - 1n)), []],
    [plain(PERMIT2, permit2(2n ** 160n - 1n).slice(0, -2) as Hex), []],
    [batch(MSCO141, [call(DEAD, 0, '0x', 1n), call(OTHER, 0, approve(maxUint256))]),
      at('call 2', unlimited)],
    [batch(MSCO141, [call(OTHER, 0, forAll(true))]),
      at('call 1', 'approves <s> for all tokens of')],
    [batch(MSCO141, [call(OTHER, 0, approve(2n ** 255n - 1n))]), []],
    [batch(MS130, [call(OTHER, 1, approve(maxUint256))]), []],
    [{ ...plain(OTHER, approve(maxUint256)), operation: 1 }, []]];
  for (const [tx, expected] of cases) assert.deepEqual(risks(tx), expected, tx.data);
  assert.deepEqual(safeChanges(plain(OTHER, approve(maxUint256)), SAFE, TRUSTED), []);
});
