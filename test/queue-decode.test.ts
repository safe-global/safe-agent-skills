import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  concat, decodeFunctionData, encodeAbiParameters, encodeFunctionData, maxUint256, parseAbi,
  parseAbiParameters, toHex, zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import { MISMATCH, decodeTx, newFound, newRun } from '../src/decode.ts';
import type { Nested, Node } from '../src/decode.ts';
import { SAFE, routes, stubFetch } from './stub.ts';
import {
  ABI, ALICE, BATCH, FAILED, HOSTED, INFO, MODULE, MS141, MULTISEND, NESTED, OWNER2, SEP, SPENDER,
  TOKEN, TS, answers, approve, claimed, cli, decoded, decodedAt, fill, has, multiSend, queued,
  queues, rowAt, transfer,
} from './queue-helpers.ts';
import type { Call } from './queue-helpers.ts';

const OTHER = parseAbi(['function transferOwnership(address newOwner)',
  'function settle((address who, uint8 amount, bool paid)[] legs, bool last, string memo)',
  'function nest(uint8[][][][][][][][][] v)']);
const EXEC = parseAbiParameters(
  'address, uint256, bytes, uint8, uint256, uint256, uint256, address, address, bytes');
const LIMIT = 'not read: DECODE_REQUESTS_MAX = 200 requests were made';
const exec = (to: Address, data: Hex, op = 0) => concat(['0x6a761202',
  encodeAbiParameters(EXEC, [to, 0n, data, op, 0n, 0n, 0n, zeroAddress, zeroAddress, '0x'])]);
const owned = (to: Address) =>
  encodeFunctionData({ abi: OTHER, functionName: 'transferOwnership', args: [to] });

function assertNestedBatch(batch: Node, hash: Hex) {
  assert.deepEqual(batch.calls?.[0]?.nested, { safe: NESTED[0], isSafe: true,
    method: 'approveHash', hash, call: null, stopped: null });
  const inner = batch.calls[1]?.nested?.call;
  assert.deepEqual([inner?.to, inner?.method, inner?.amount], [TOKEN, 'approve',
    { raw: '1000', units: '0.001', why: null }]);
}

test('nested Safes: followed and checked; stopped at the depth limit, a 404, a 500', async () => {
  const hash = toHex(7n, { size: 32 });
  routes.set(`GET ${TS}/safes/${fill('e5')}/`, { status: 500, body: {} });
  routes.set(`GET ${TS}/safes/${NESTED[0]}/`,
    { status: 200, body: { ...INFO, modules: [MODULE] } });
  const deep = exec(NESTED[1], exec(NESTED[2], exec(NESTED[3], exec(TOKEN, approve(1n)))));
  queues[SEP] = [queued({ to: MULTISEND, operation: 1, nonce: 5, data: multiSend([
    { to: NESTED[0], data: encodeFunctionData({ abi: ABI, functionName: 'approveHash',
      args: [hash] }) }, { to: NESTED[0], data: exec(TOKEN, approve(1000n)) }]) }),
  queued({ to: NESTED[0], data: deep, nonce: 6 }),
  queued({ to: NESTED[0], data: exec(TOKEN, approve(maxUint256)), nonce: 7 }),
  queued({ to: NESTED[0], data: exec(fill('ab'), '0x12345678', 1), nonce: 8 }),
  queued({ to: fill('ad'), data: exec(TOKEN, approve(maxUint256)), nonce: 9 }),
  queued({ to: fill('e5'), data: exec(TOKEN, approve(3n)), nonce: 10 }),
  queued({ to: NESTED[0], data: exec(TOKEN, approve(4n)), operation: 1, nonce: 11 }),
  queued({ to: NESTED[0], data: exec(MODULE, '0x12345678'), nonce: 12 }),
  queued({ to: NESTED[0], nonce: 13, data: exec(MS141, multiSend([{ to: MULTISEND,
    data: multiSend([{ to: MODULE }]), operation: 1 }]), 1) }),
  queued({ to: fill('e6'), data: exec(TOKEN, approve(5n)), nonce: 14 })];
  routes.set(`GET ${TS}/safes/${fill('e6')}/`, { status: 200, body: { address: fill('e6') } });
  const { lines, data } = await cli();
  const [batch, chain, none] = [decodedAt(data, 0), decodedAt(data, 1), decodedAt(data, 4)];
  const [broken, delegated] = [decodedAt(data, 5), decodedAt(data, 6)];
  assertNestedBatch(batch, hash);
  const levels: (Nested | null | undefined)[] = [chain.nested];
  for (let i = 0; i < 3; i++) levels.push(levels[i]?.call?.nested);
  assert.deepEqual(levels.map((n) => [n?.safe, n?.stopped]), [[NESTED[0], null],
    [NESTED[1], null], [NESTED[2], null],
    [NESTED[3], 'not followed: it is deeper than NESTED_DEPTH_MAX = 3']]);
  assert.deepEqual([levels[3], none.nested, broken.nested].map((n) => [n?.call?.error,
    n?.call?.data, n?.stopped]), [
    ['its Safe is not followed', approve(1n), levels[3]?.stopped],
    ['its Safe is not followed', approve(maxUint256), 'not followed: the service knows no Safe ' +
      'at this address'],
    ['its Safe is not followed', approve(3n),
      `not followed: no check that it is a Safe: ${FAILED}`]]);
  assert.deepEqual([delegated.nested, data.rows.map((r) => r.warnings.length),
    rowAt(data, 9).decoded?.nested?.stopped], [null, [0, 1, 0, 0, 1, 1, 0, 0, 0, 1],
    'not followed: no check that it is a Safe: the service gave no modules']);
  const at = `nested Safe ${NESTED[0]}: `;
  assert.deepEqual([rowAt(data, 2).risks, rowAt(data, 3).safeChanges, rowAt(data, 4).risks], [
    [`${at}the transaction approves ${SPENDER} for an unlimited amount of ${TOKEN}`],
    [`${at}delegatecall to ${fill('ab')}, which is not an official MultiSend: that code runs ` +
      'as the Safe and can change it'], [`execTransaction to ${fill('ad')}: the transaction ` +
      `approves ${SPENDER} for an unlimited amount of ${TOKEN}`]]);
  assert.deepEqual([rowAt(data, 7).safeChanges, rowAt(data, 8).safeChanges], [
    [`${at}calls module ${MODULE} of the Safe`],
    [`${at}call 1 of the batch is a delegatecall to ${MULTISEND}`, `nested Safe ${NESTED[0]} > ` +
      `call 1 of the batch: call 1 of the batch calls module ${MODULE} of the Safe`]]);
  has(lines, [`    nested Safe ${NESTED[0]}: approves the hash ${hash}`,
    `      call: to ${TOKEN}, value 0 wei, operation 0`,
    '        amount: 0.001 "USDC" (raw 1000, 6 decimals)',
    '      not decoded: its Safe is not followed', `      data: ${approve(maxUint256)}`,
    `  execTransaction to ${fill('ad')}: not followed: the service knows no Safe at this address`]);
});

test('decoder 404, 500 and answers that do not encode to the data show the call raw', async () => {
  const legs = [{ who: ALICE, amount: 5, paid: true }, { who: SPENDER, amount: 6, paid: false }];
  const settle = (last: boolean, memo = 'm') => encodeFunctionData({ abi: OTHER,
    functionName: 'settle', args: [legs, last, memo] });
  const UPPER = `0x${ALICE.slice(2).toUpperCase()}`;
  const settled = (last: string, memo = 'm', first = [UPPER, '0x05', 'True']) => [{ name: 'legs',
    type: '(address,uint8,bool)[]', value: [first, [SPENDER, '6', 'False']] },
  { name: 'last', type: 'bool', value: last }, { name: 'memo', type: 'string', value: memo }];
  const nest = encodeFunctionData({ abi: OTHER, functionName: 'nest',
    args: [[[[[[[[[[1]]]]]]]]]] });
  const swap = encodeFunctionData({ abi: ABI, functionName: 'swapOwner',
    args: [ALICE, OWNER2, SPENDER] });
  const pull = encodeFunctionData({ abi: ABI, functionName: 'transferFrom',
    args: [ALICE, SPENDER, 5n] });
  const limit = encodeFunctionData({ args: [1n],
    abi: parseAbi(['function changeThreshold(uint256 _threshold)']) });
  const calls: Call[] = [{ to: ALICE, data: '0xdeadbeef00' },
    { to: TOKEN, data: transfer(ALICE, 7n) }, { to: SPENDER, value: 3n },
    { to: TOKEN, data: transfer(ALICE, 8n) }, { to: TOKEN, data: approve(maxUint256) },
    { to: SPENDER, data: '0x1234567800' }, { to: TOKEN, data: transfer(ALICE, 9n) },
    { to: SPENDER, data: owned(ALICE) }, { to: SPENDER, data: settle(false) },
    { to: SPENDER, data: settle(true) }, { to: SPENDER, data: nest },
    { to: SPENDER, data: settle(true, 'n') }, { to: SAFE, data: swap }, { to: TOKEN, data: pull },
    { to: SPENDER, data: owned(OWNER2) }, { to: SPENDER, data: owned(MODULE) },
    { to: TOKEN, data: concat([transfer(ALICE, 10n), '0x0000']) }, { to: SAFE, data: limit }];
  const batch = multiSend(calls);
  decoded(batch, 'multiSend', [{ name: 'transactions', type: 'bytes',
    value: decodeFunctionData({ abi: ABI, data: batch }).args[0],
    valueDecoded: claimed([{ to: SPENDER }, ...calls.slice(1)]) }]);
  answers.set(transfer(ALICE, 7n), { status: 500, body: {} });
  decoded(transfer(ALICE, 8n), 'transfer', [{ name: 'to', type: 'address', value: SPENDER },
    { name: 'value', type: 'uint256', value: '8' }]);
  decoded(limit, 'changeThreshold', [{ name: 'n', type: 'uint256',
    value: `0x${'0'.repeat(98)}01` }]);
  decoded(approve(maxUint256), 'balanceOf', [{ name: 'owner', type: 'address', value: SPENDER }]);
  decoded('0x1234567800', 'swap', [{ name: 'order', type: 'tuple', value: ['x'] }]);
  decoded(transfer(ALICE, 9n), 'transfer', [{ name: 'to', type: 'tuple', value: ALICE },
    { name: 'value', type: 'uint256', value: '9' }]);
  decoded(owned(ALICE), 'transferOwnership', [{ name: 'o', type: 'address', value: SPENDER }]);
  decoded(settle(false), 'settle', settled('yes'));
  decoded(settle(true), 'settle', settled('True'));
  decoded(settle(true, 'n'), 'settle', settled('true', 'n', [ALICE, '5', 'True', '7']));
  decoded(nest, 'nest', [{ name: 'v', type: 'uint8[][][][][][][][][]',
    value: [[[[[[[[['1']]]]]]]]] }]);
  const addr = (name: string, value: Address) => ({ name, type: 'address', value });
  decoded(swap, 'swapOwner', [addr('prevOwner', ALICE), addr('newOwner', OWNER2),
    addr('oldOwner', SPENDER)]);
  decoded(pull, 'transferFrom', [addr('to', ALICE), addr('from', SPENDER),
    { name: 'value', type: 'uint256', value: '5' }]);
  decoded(owned(OWNER2), 'transferOwnership(address)', [{ name: 'newOwner', type: 'uint256',
    value: BigInt(OWNER2).toString() }]);
  decoded(owned(MODULE), 'grant', [{ name: 'ok', type: 'bool', value: 'maybe' }]);
  queues[SEP] = [queued({ to: MULTISEND, data: batch, operation: 1, nonce: 5 })];
  const { lines, data } = await cli();
  const root = decodedAt(data, 0);
  const wrong = 'the decoder answer does not match the data: ';
  const values = [`${wrong}its parameter values are not those of the data`, null, false];
  assert.deepEqual(root.calls?.map((c) => [c.error, c.method, c.checked]), [
    ['unknown method', null, false], [FAILED, null, false], [null, null, false], values,
    [`${wrong}the selector of "balanceOf(address)" is not 0x095ea7b3`, null, false],
    [null, 'swap', false], [`${wrong}its types or values do not encode`, null, false], values,
    [null, 'settle', false], [null, 'settle', true], [null, 'nest', false],
    [null, 'settle', false], [null, 'swapOwner', true], [null, 'transferFrom', true],
    [`${wrong}"transferOwnership(address)" is not a method name`, null, false],
    [`${wrong}the selector of "grant(bool)" is not 0xf2fde38b`, null, false], values,
    [null, 'changeThreshold', true]]);
  const named = (i: number) => [root.calls?.[i]?.paramNames,
    root.calls?.[i]?.parameters.map((p) => [p.name, p.value])];
  assert.deepEqual([named(12), named(13), named(17), named(9)], [
    ['local ABI', [['prevOwner', ALICE], ['oldOwner', OWNER2], ['newOwner', SPENDER]]],
    ['local ABI', [['from', ALICE], ['to', SPENDER], ['value', '5']]],
    ['local ABI', [['_threshold', '1']]], ['decoder, not checked', [
      ['legs', [[ALICE, '5', true], [SPENDER, '6', false]]], ['last', true], ['memo', 'm']]]]);
  assert.deepEqual([root.batchMismatch, root.checked, root.calls[1]?.amount?.units],
    [true, true, '0.000007']);
  assert.deepEqual(data.rows[0]?.warnings, ['8 call(s) are not fully decoded; each says why and ' +
    'shows its data', '4 call(s) are decoded by the service and not checked against their data; ' +
    'each says so', MISMATCH]);
  has(lines, [`WARNING ${MISMATCH}`, '    unknown method: selector 0xdeadbeef, 5 bytes',
    `    not decoded: ${FAILED}`, `    data: ${transfer(ALICE, 7n)}`, `  WARNING ${MISMATCH}`,
    '    swap (FULL_MATCH), not checked against the data: the CLI cannot encode its types or ' +
    'values', `      oldOwner (address): ${OWNER2}`, '      _threshold (uint256): 1',
    'Parameter names: 1 checked call(s) take ' +
    'them from the decoder service; the CLI checks the method, the types and the values ' +
    'against the data, not the names.']);
});

function assertCallsNotShown(four: Node, callOnly: Node) {
  let level: Node | null | undefined = four;
  for (let i = 0; i < 3; i++) level = level?.calls?.[0];
  assert.deepEqual([level?.batchError, level?.calls, callOnly.calls?.[0]?.calls],
    ['its calls are not shown: it is deeper than BATCH_DEPTH_MAX = 3', null, null]);
}

test('batches: an inner MultiSend batch splits to BATCH_DEPTH_MAX; a batch that does not decode',
  async () => {
    routes.set(`GET ${TS}/safes/${SAFE}/`, { status: 200, body: { ...INFO, modules: [MODULE] } });
    const inner = multiSend([{ to: TOKEN, data: approve(maxUint256) }, { to: MODULE },
      { to: SAFE, data: '0x12345678' }]);
    let deep = inner;
    for (let i = 0; i < 3; i++) deep = multiSend([{ to: MS141, data: deep, operation: 1 }]);
    const trailing = concat([multiSend(BATCH), '0x00']);
    queues[SEP] = [queued({ to: MS141, operation: 1, nonce: 5,
      data: multiSend([{ to: MULTISEND, data: inner, operation: 1 }]) }),
    queued({ to: MS141, data: deep, operation: 1, nonce: 6 }),
    queued({ to: MULTISEND, data: trailing, operation: 1, nonce: 7 }),
    queued({ to: NESTED[0], data: exec(MULTISEND, trailing, 1), nonce: 8 }),
    queued({ to: MULTISEND, operation: 1, nonce: 9,
      data: multiSend([{ to: MS141, data: inner, operation: 1 }]) }),
    queued({ to: NESTED[0], nonce: 10,
      data: exec(MS141, multiSend([{ to: MULTISEND, data: inner, operation: 1 }]), 1) })];
    const { lines, data } = await cli();
    const [one, four, top] = [decodedAt(data, 0), decodedAt(data, 1), decodedAt(data, 2)];
    const [nested, callOnly] = [decodedAt(data, 3), decodedAt(data, 4)];
    assert.deepEqual(one.calls?.[0]?.calls?.map((c) => [c.to, c.method]), [[TOKEN, 'approve'],
      [MODULE, null], [SAFE, null]]);
    assertCallsNotShown(four, callOnly);
    const risk = `call 1 approves ${SPENDER} for an unlimited amount of ${TOKEN}`;
    const at = 'call 1 of the batch';
    assert.deepEqual(data.rows.map((r) => r.risks), [[`${at}: ${risk}`],
      [`${at} > ${at} > ${at}: ${risk}`], [], [], [],
      [`nested Safe ${NESTED[0]} > ${at}: ${risk}`]]);
    assert.deepEqual([rowAt(data, 0).safeChanges, rowAt(data, 5).safeChanges], [[
      `${at} is a delegatecall to ${MULTISEND}`,
      `${at}: call 2 of the batch calls module ${MODULE} of the Safe`,
      `${at}: call 3 of the batch calls the Safe itself`],
    [`nested Safe ${NESTED[0]}: ${at} is a delegatecall to ${MULTISEND}`]]);
    assert.match(top.batchError ?? '', /^its calls are not shown: the batch does not decode /);
    assert.equal(nested.nested?.call?.batchError, top.batchError);
    assert.deepEqual(data.rows.map((r) => r.warnings.length), [0, 1, 1, 1, 0, 0]);
    has(lines, [`  WARNING ${String(top.batchError)}`, `  data: ${trailing}`,
      `      WARNING ${String(top.batchError)}`]);
  });

test('the requests of a run are bounded: the calls past the limit show raw', async (t) => {
  const batch = multiSend(BATCH);
  t.mock.method(process.stderr, 'write', () => true);
  const fetched = stubFetch();
  Object.assign(process.env, HOSTED);
  const [found, run] = [newFound(), { ...newRun(), left: 3 }];
  const root = await decodeTx({ chain: 'sep', chainId: SEP, run, deadline: 'late', safe: SAFE,
    trusted: [], signal: AbortSignal.timeout(60_000) },
  { to: MULTISEND, value: 0n, data: batch, operation: 1 }, found).finally(() => {
    fetched.mock.restore();
    for (const name of Object.keys(HOSTED)) delete process.env[name];
  });
  assert.deepEqual(root.calls?.map((c) => [c.to, c.error, c.data]), [[ALICE, null, '0x'],
    [TOKEN, LIMIT, BATCH[1]?.data], [SAFE, LIMIT, BATCH[2]?.data]]);
  assert.deepEqual([root.method, found.failed, run.left], ['multiSend', 2, 0]);
});
