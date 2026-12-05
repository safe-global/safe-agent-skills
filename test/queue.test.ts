import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodePacked,
  getAddress, isHex, maxUint256, parseAbi, parseAbiParameters, size, toHex,
  zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { QUEUE_ROWS_MAX } from '../src/chains-propose.ts';
import { CHAINS } from '../src/chains.ts';
import { MISMATCH, decodeTx, newFound, newRun } from '../src/decode.ts';
import type { Nested, Node } from '../src/decode.ts';
import { decodeBatch } from '../src/guard.ts';
import { NO_REFUND, safeTxHash } from '../src/proposal.ts';
import type { Refund } from '../src/proposal.ts';
import type { Row } from '../src/queue.ts';
import { MULTISIG, OWNER, PENDING, SAFE, routes, runCli, seen, stubFetch } from './stub.ts';
import type { Reply, Seen } from './stub.ts';

type Call = { to: Address; value?: bigint; data?: Hex; operation?: 0 | 1 };
type Out = { rows: Row[]; emptyOn: string[]; absent: string[] };
const [SEP, GNO] = [11155111, 100];
const HOSTED = { SAFE_TX_SERVICE_URL: '', SAFE_QUEUE_SERVICE_URL: '', SAFE_API_KEY: 'test-key' };
const ARGS = ['queue', '--safe', SAFE, '--chain', 'sep'];
const TS = '/tx-service/sep/api/v1';
const DECODER = '/decoder/api/v1/data-decoder';
const fill = (byte: string) => getAddress(`0x${byte.repeat(20)}`);
const [TOKEN, ALICE, SPENDER, OWNER2, MODULE] = [fill('70'), fill('a1'), fill('5e'), fill('0e'),
  fill('3d')];
const NESTED = [fill('e1'), fill('e2'), fill('e3'), fill('e4')] as const;
const MULTISEND = getAddress('0x9641d764fc13c8B624c04430C7356C1C7C8102e2');
const MS141 = getAddress('0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526');
/** The safeTxHash of the Safe 1.1.1 row of the refund test, from cast keccak and abi-encode. */
const PINNED = '0x78725301e3ea6138311b6d4c5fefa5592482527fb0632635995e59ed601ebc4e';
const ABI = parseAbi(['function transfer(address to, uint256 value)',
  'function approve(address spender, uint256 value)', 'function multiSend(bytes transactions)',
  'function addOwnerWithThreshold(address owner, uint256 _threshold)',
  'function approveHash(bytes32 hashToApprove)',
  'function transferFrom(address from, address to, uint256 value)',
  'function swapOwner(address prevOwner, address oldOwner, address newOwner)']);
const OTHER = parseAbi(['function transferOwnership(address newOwner)',
  'function settle((address who, uint8 amount, bool paid)[] legs, bool last, string memo)',
  'function nest(uint8[][][][][][][][][] v)']);
const EXEC = parseAbiParameters(
  'address, uint256, bytes, uint8, uint256, uint256, uint256, address, address, bytes');
const INFO = { address: SAFE, nonce: '5', threshold: 2, owners: [OWNER.address, fill('b0')],
  version: '1.4.1', modules: [], guard: zeroAddress, fallbackHandler: zeroAddress,
  masterCopy: zeroAddress };
const LIMIT = 'not read: DECODE_REQUESTS_MAX = 200 requests were made';
const FAILED = 'HTTP 500 after 1 attempt(s). Server error.';

const transfer = (to: Address, amount: bigint) =>
  encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [to, amount] });
const approve = (amount: bigint) =>
  encodeFunctionData({ abi: ABI, functionName: 'approve', args: [SPENDER, amount] });
const exec = (to: Address, data: Hex, op = 0) => concat(['0x6a761202',
  encodeAbiParameters(EXEC, [to, 0n, data, op, 0n, 0n, 0n, zeroAddress, zeroAddress, '0x'])]);
const multiSend = (calls: Call[]) => encodeFunctionData({ abi: ABI,
  functionName: 'multiSend', args: [concat(calls.map((c) => encodePacked(
    ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
    [c.operation ?? 0, c.to, c.value ?? 0n, BigInt(size(c.data ?? '0x')), c.data ?? '0x'])))] });
const BATCH: Call[] = [{ to: ALICE, value: 1n }, { to: TOKEN, data: approve(maxUint256) },
  { to: SAFE, data: encodeFunctionData({ abi: ABI, functionName: 'addOwnerWithThreshold',
    args: [OWNER2, 1n] }) }];
const owned = (to: Address) =>
  encodeFunctionData({ abi: OTHER, functionName: 'transferOwnership', args: [to] });
const pays = (n: number) => multiSend(Array.from({ length: n }, () => ({ to: ALICE, value: 1n })));
const claimed = (calls: readonly { to: Address; value?: bigint; data?: Hex;
  operation?: number }[]) => calls.map((c) => ({ operation: c.operation ?? 0, to: c.to,
  value: String(c.value ?? 0n), data: c.data ?? null }));

let answers = new Map<string, Reply>();
let queues: Record<number, object[]> = {};

function decoded(data: Hex, method: string, parameters: object[] = []) {
  answers.set(data, { status: 200, body: { method, accuracy: 'FULL_MATCH', parameters } });
}

/** The decoder: the answer that a test set, else the call of ABI with the values of the data. */
function decoder(r: Seen): Reply {
  const data: unknown = JSON.parse(r.body).data;
  if (typeof data !== 'string' || !isHex(data)) return { status: 400, body: {} };
  const set = answers.get(data);
  if (set !== undefined) return set;
  try {
    const { functionName, args } = decodeFunctionData({ abi: ABI, data });
    const inputs = ABI.find((f) => f.name === functionName)?.inputs ?? [];
    const batch = functionName === 'multiSend' ? decodeBatch(data) : { error: '' };
    const parameters = inputs.map((p, i) => ({ name: p.name, type: p.type, value: String(args[i]),
      ...('calls' in batch ? { valueDecoded: claimed(batch.calls) } : {}) }));
    return { status: 200, body: { method: functionName, accuracy: 'FULL_MATCH', parameters } };
  } catch {
    return { status: 404, body: { detail: 'Cannot find function selector to decode data' } };
  }
}

/** A transaction of the Queue Service, whose safeTxHash is the hash of its fields. */
function queued(c: Call & { nonce: number }, extra: object = {}, refund: Refund = NO_REFUND) {
  const tx = { to: c.to, value: c.value ?? 0n, data: c.data ?? '0x', operation: c.operation ?? 0,
    nonce: BigInt(c.nonce) } as const;
  return { safe: SAFE, chainId: String(SEP), nonce: String(c.nonce), to: tx.to,
    value: String(tx.value), data: c.data ?? null, operation: tx.operation,
    safeTxGas: String(refund.safeTxGas), baseGas: String(refund.baseGas),
    gasPrice: String(refund.gasPrice), refundReceiver: refund.refundReceiver,
    gasToken: refund.gasToken === zeroAddress ? null : refund.gasToken,
    safeTxHash: safeTxHash(tx, SAFE, SEP, '1.4.1', refund), proposer: OWNER.address,
    notes: 'rent', txHash: null, created: `2026-12-01T00:00:${c.nonce}0Z`,
    confirmations: [{ owner: OWNER.address }], ...extra };
}

/** The RPC of each chain: the Safe is absent; the RPC of sep and gno fails, so the lookup reads
 * the Safe there from the API. */
function rpcRoute(request: Seen): Reply {
  const id = Number(/^\/rpc\/(\d+)$/.exec(request.url)?.[1]);
  if (id === SEP || id === GNO) return { status: 500, body: {} };
  const { method } = JSON.parse(request.body) as { method: string };
  const result = method === 'eth_getCode' ? '0x' : toHex(method === 'eth_chainId' ? id : 16);
  return { status: 200, body: { jsonrpc: '2.0', id: 1, result } };
}

beforeEach(() => {
  answers = new Map();
  queues = {};
  for (const slug of ['sep', 'gno']) {
    routes.set(`GET /tx-service/${slug}/api/v1/safes/${SAFE}/`, { status: 200, body: INFO });
  }
  routes.set(`GET ${TS}/about/ethereum-rpc/`, { status: 200, body: { chain_id: SEP } });
  routes.set(`GET ${MULTISIG}/queue`, (r) => {
    const results = queues[Number(r.url.split(':')[1]?.split('&')[0])] ?? [];
    return { status: 200, body: { count: results.length, next: null, results } };
  });
  routes.set(`POST ${DECODER}`, decoder);
  routes.set(`GET ${TS}/tokens/${TOKEN}/`, { status: 200,
    body: { type: 'ERC20', name: 'USD Coin', symbol: 'USDC', decimals: 6 } });
  routes.set(`GET ${TS}/contracts/${MULTISEND}/`, { status: 200,
    body: { name: 'MultiSendCallOnly', displayName: 'Safe: MultiSendCallOnly 1.4.1' } });
  for (const safe of NESTED) {
    routes.set(`GET ${TS}/safes/${safe}/`, { status: 200, body: { ...INFO, address: safe } });
  }
});

async function cli(args: string[] = ARGS) {
  const [text, json] = [await runCli(args, HOSTED), await runCli([...args, '--json'], HOSTED)];
  assert.equal(text.code, 0, text.stderr);
  return { lines: text.stdout.split('\n'), data: JSON.parse(json.stdout).data as Out };
}

const has = (lines: string[], wanted: string[]) => {
  for (const line of wanted) assert.ok(lines.includes(line), line);
};

function rowAt(out: Out, i: number): Row {
  const row = out.rows[i];
  assert.ok(row, `no row ${i}`);
  return row;
}

function decodedAt(out: Out, i: number): Node {
  const node = rowAt(out, i).decoded;
  assert.ok(node, `row ${i} is not decoded`);
  return node;
}

function assertRefundRow(row: Row) {
  assert.deepEqual([row.safeTxGas, row.baseGas, row.gasPrice, row.gasToken, row.refundReceiver],
    ['21000', '0', '1', zeroAddress, ALICE]);
  assert.match(row.warnings[0] ?? '', /^a gas refund is set \(gasPrice 1, gasToken 0x0{40}, /);
}

function assertForgedRow(row: Row) {
  assert.match(row.warnings[0] ?? '', /^its fields hash to 0x[0-9a-f]{64}, not to its safeTx/);
  assert.ok(row.warnings[1]?.startsWith(`a gas refund is set (gasPrice 0, gasToken ${TOKEN}`));
}

function assertBatchRow(row: Row) {
  assert.deepEqual(row.decoded?.calls?.map((c) => [c.to, c.method]),
    [[ALICE, null], [TOKEN, 'approve'], [SAFE, 'addOwnerWithThreshold']]);
  assert.deepEqual([row.risks, row.safeChanges, row.names, row.confirmations],
    [[`call 2 approves ${SPENDER} for an unlimited amount of ${TOKEN}`],
      ['call 3 of the batch calls the Safe itself'],
      { [MULTISEND]: 'Safe: MultiSendCallOnly 1.4.1' }, [OWNER.address]]);
}

function assertSepOnly(out: Out) {
  const body = JSON.parse(seen.find((s) => s.url === DECODER)?.body ?? '{}');
  assert.deepEqual([body.chainId, out.emptyOn, out.absent], [SEP, [], []]);
}

const NONCE_ORDER = 'a queue in nonce order: same nonce, transfers, batches, a forged row, ' +
  'rows left out';
test(NONCE_ORDER, async () => {
  const refund = { ...NO_REFUND, safeTxGas: 21000n, gasPrice: 1n, refundReceiver: ALICE };
  const [batch, pay, forged] = [multiSend(BATCH), transfer(ALICE, 2_500_000n),
    transfer(ALICE, 5n)];
  const [a, b] = [queued({ to: ALICE, value: 10n ** 18n, nonce: 5 }, {}, refund),
    queued({ to: SPENDER, nonce: 5 }, { created: '2026-12-01T00:00:59Z' })];
  queues[SEP] = [queued({ to: MULTISEND, data: batch, operation: 1, nonce: 7 },
    { created: '2026-12-01T00:00:00Z' }), b, a, queued({ to: TOKEN, data: pay, nonce: 6 }),
  { ...queued({ to: TOKEN, data: forged, nonce: 8 }, {}, { ...NO_REFUND, gasToken: TOKEN }),
    value: '1' },
  queued({ to: fill('ab'), data: batch, operation: 1, nonce: 9 }),
  queued({ to: MULTISEND, data: batch, nonce: 10 }), queued({ to: ALICE, nonce: 4 }),
  queued({ to: ALICE, nonce: 6 }, { txHash: toHex(9n, { size: 32 }) })];
  const { lines, data } = await cli();
  assert.deepEqual(data.rows.map((r) => [r.nonce, r.hashMatches, r.sameNonce,
    r.warnings.length]),
  [['5', true, [b.safeTxHash], 1], ['5', true, [a.safeTxHash], 0], ['6', true, [], 0],
    ['7', true, [], 0], ['8', false, [], 2], ['9', true, [], 0], ['10', true, [], 0]]);
  const [plain, token, multi] = [rowAt(data, 0), rowAt(data, 2), rowAt(data, 3)];
  const [bad, other, called] = [rowAt(data, 4), rowAt(data, 5), rowAt(data, 6)];
  assert.deepEqual([plain.decoded?.method, plain.decoded?.calls, plain.safeChanges,
    bad.decoded, bad.safeChanges, other.decoded?.calls, called.decoded?.calls],
  [null, null, [], null, null, null, null]);
  assertRefundRow(plain);
  assertForgedRow(bad);
  assert.ok(!seen.some((s) => s.body.includes(forged.slice(2))), 'a forged row is decoded');
  assert.deepEqual([token.decoded?.method, token.decoded?.amount, token.tokens[TOKEN]],
    ['transfer', { raw: '2500000', units: '2.5', why: null }, { symbol: 'USDC', decimals: 6 }]);
  assertBatchRow(multi);
  assertSepOnly(data);
  has(lines, [`Nonce: 5 (same nonce as ${b.safeTxHash}: only one of them can execute)`,
    `Confirmations: 1 of 2: ${OWNER.address}`, 'Note (untrusted): "rent"',
    `Gas: safeTxGas 21000, baseGas 0, gasPrice 1, gasToken ${zeroAddress}, refundReceiver ${ALICE}`,
    '  amount: 2.5 "USDC" (raw 2500000, 6 decimals)',
    `To: ${MULTISEND} (named by the service: "Safe: MultiSendCallOnly 1.4.1")`,
    `  call 2 of the batch: to ${TOKEN}, value 0 wei, operation 0`, '    approve (FULL_MATCH)',
    '  - call 3 of the batch calls the Safe itself', 'Structural warnings (not a verdict): none',
    `Safe{Wallet}: https://app.safe.global/transactions/tx?safe=sep:${SAFE}&id=multisig_${SAFE}_${
      multi.safeTxHash}`]);
  const at8 = lines.indexOf('Nonce: 8');
  assert.match(lines.slice(at8 - 3, at8 - 1).join('\n'),
    /^WARNING its fields hash to .*\nWARNING a gas refund is set \(gasPrice 0, /);
});

test('gas refund fields show and warn; a Safe 1.1.1 row hashes to the cast vector', async () => {
  routes.set(`GET ${TS}/safes/${SAFE}/`, { status: 200,
    body: { ...INFO, version: '1.1.1', modules: [MODULE] } });
  const refund = { safeTxGas: 361119n, baseGas: 50000n, gasPrice: 3n, gasToken: TOKEN,
    refundReceiver: SPENDER };
  queues[SEP] = [queued({ to: MODULE, value: 1n, nonce: 5 }, { safeTxHash: PINNED,
    confirmations: [{ owner: OWNER.address }, { owner: ALICE }] }, refund)];
  const { lines, data } = await cli();
  const row = rowAt(data, 0);
  assert.deepEqual([row.hashMatches, row.safeTxGas, row.baseGas, row.gasPrice, row.gasToken,
    row.refundReceiver, row.confirmations, row.notOwners, row.safeChanges],
  [true, '361119', '50000', '3', TOKEN, SPENDER, [OWNER.address], [ALICE],
    [`calls module ${MODULE} of the Safe`]]);
  assert.ok(lines[2]?.startsWith(`WARNING a gas refund is set (gasPrice 3, gasToken ${TOKEN}, ` +
    `refundReceiver ${SPENDER}): with a gasPrice above 0, the Safe pays`), lines[2]);
  has(lines, [`Gas: safeTxGas 361119, baseGas 50000, gasPrice 3, gasToken ${TOKEN}, ` +
    `refundReceiver ${SPENDER}`, `Confirmations: 1 of 2: ${OWNER.address}`,
  `Confirmations of addresses that are not owners now, not counted: ${ALICE}`]);
});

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

test('a row shows at most TREE_CALLS_MAX calls', async () => {
  queues[SEP] = [999, 1000].map((n, nonce) => queued({ to: MS141, operation: 1, nonce: 5 + nonce,
    data: multiSend([{ to: MS141, data: pays(999), operation: 1 },
      { to: MS141, data: pays(n), operation: 1 }]) }));
  const { data } = await cli();
  assert.deepEqual(data.rows.map((r) => r.decoded?.calls?.map((c) => c.batchError)), [[null, null],
    [null, 'its calls are not shown: the row would show more than TREE_CALLS_MAX = 2000 calls']]);
});

test('--hash: executed, pending with its rivals; refused when absent or another row', async () => {
  const txHash = toHex(9n, { size: 32 });
  const done = queued({ to: ALICE, nonce: 3 }, { txHash });
  const [mine, rival] = [queued({ to: ALICE, nonce: 5 }), queued({ to: SPENDER, nonce: 5 })];
  routes.set(`GET ${MULTISIG}/${done.safeTxHash}`, { status: 200, body: done });
  routes.set(`GET ${MULTISIG}/${mine.safeTxHash}`, { status: 200, body: mine });
  routes.set(`GET ${PENDING}`, { status: 200, body: { count: 2, results: [mine, rival] } });
  const executed = await cli([...ARGS, '--hash', done.safeTxHash]);
  has(executed.lines, [`State: executed in transaction ${txHash}`,
    `Safe ${SAFE}: the transaction ${done.safeTxHash} on 1 chain(s): sep.`]);
  assert.ok(!seen.some((s) => s.url.startsWith(PENDING)), 'an executed row reads its rivals');
  const pending = await cli([...ARGS, '--hash', mine.safeTxHash]);
  assert.deepEqual(pending.data.rows.map((r) => [r.state, r.sameNonce]),
    [['pending', [rival.safeTxHash]]]);
  const word = (n: bigint) => toHex(n, { size: 32 });
  const [none, foreign, other, wrong] = [word(1n), word(2n), word(3n), word(4n)];
  routes.set(`GET ${MULTISIG}/${foreign}`, { status: 200, body: { ...mine, safe: OWNER2 } });
  routes.set(`GET ${MULTISIG}/${other}`, { status: 200, body: { ...mine, chainId: String(GNO) } });
  routes.set(`GET ${MULTISIG}/${wrong}`, { status: 200, body: mine });
  routes.set(`GET ${PENDING}`, { status: 200, body: { count: 2, next: 'p2', results: [mine] } });
  const fails = [];
  for (const h of [none, foreign, other, wrong, mine.safeTxHash]) {
    fails.push(await runCli([...ARGS, '--hash', h], HOSTED));
  }
  assert.deepEqual(fails.map((f) => [f.code, f.stderr.split('\n').at(-2)]), [
    [4, `safe: sep: the Queue Service has no transaction with safeTxHash ${none}`],
    [2, `safe: sep: the transaction ${foreign} is of another Safe or chain`],
    [2, `safe: sep: the transaction ${other} is of another Safe or chain`],
    [2, `safe: sep: the service answered ${wrong} with the transaction ${mine.safeTxHash}`],
    [2, 'safe: sep: the service gave 1 of the 2 rows of the nonce list; a read takes ' +
      `QUEUE_ROWS_MAX = ${QUEUE_ROWS_MAX} rows`]]);
});

test('--chains all: the queue of each chain, the empty and the absent; a failed lookup refuses',
  async () => {
    routes.set('POST *', rpcRoute);
    queues[SEP] = [queued({ to: ALICE, nonce: 5 })];
    const r = await runCli(['queue', '--safe', SAFE, '--chains', 'all', '--json'], HOSTED);
    const data = JSON.parse(r.stdout).data as Out;
    assert.deepEqual([data.rows.map((row) => row.chain), data.emptyOn, data.absent],
      [['sep'], ['gno'], Object.keys(CHAINS).filter((c) => !['sep', 'gno'].includes(c))]);
    const read = seen.filter((s) => s.url.startsWith(`${MULTISIG}/queue`))
      .map((s) => new URLSearchParams(s.url.split('?')[1]).get('safes'));
    assert.deepEqual(read, [`${SAFE}:${GNO}`, `${SAFE}:${SEP}`]);
    routes.set(`GET /tx-service/gno/api/v1/safes/${SAFE}/`, { status: 500, body: {} });
    const failed = await runCli(['queue', '--safe', SAFE, '--chains', 'sep,gno'], HOSTED);
    assert.deepEqual([failed.code, failed.stdout, failed.stderr.includes('gno: ')], [5, '', true]);
  });

const ODD_PAGE = 'a queue page that leaves rows out, has no list or count, or a row with odd ' +
  'data, refuses';
test(ODD_PAGE, async () => {
  const row = queued({ to: ALICE, nonce: 5 });
  const approved = queued({ to: TOKEN, data: approve(maxUint256), nonce: 5 });
  const odd = { ...approved, data: `0x${approve(maxUint256).slice(3)}` };
  const out = [];
  for (const body of [{ count: 1 }, { next: null, results: [row] },
    { count: 1, next: 'p2', results: [row] }, { count: 2, next: null, results: [row] },
    { count: 1, next: null, results: [odd] }]) {
    routes.set(`GET ${MULTISIG}/queue`, { status: 200, body });
    const r = await runCli(ARGS, HOSTED);
    out.push([r.code, r.stderr.split('\n').at(-2), r.stdout]);
  }
  assert.deepEqual(out.map(([code]) => code), [5, 5, 2, 2, 5]);
  assert.equal(out[1]?.[1], 'safe: sep: the service gave a bad queue: it gives no row count');
  assert.deepEqual(out[4], [5, 'safe: sep: the service gave a bad data', '']);
  assert.ok(!seen.some((s) => s.url === DECODER), 'a row of the page is decoded');
});

const AMOUNTS = 'token amounts: units for a known ERC-20 token only, else the raw amount and ' +
  'why';
test(AMOUNTS, async () => {
  const [nft, odd, broken, unknown, bare] = [fill('71'), fill('72'), fill('73'), fill('74'),
    fill('75')];
  routes.set(`GET ${TS}/tokens/${nft}/`, { status: 200,
    body: { type: 'ERC721', symbol: 'N', decimals: 0 } });
  routes.set(`GET ${TS}/tokens/${odd}/`, { status: 200,
    body: { type: 'ERC20', symbol: 'O', decimals: 100 } });
  routes.set(`GET ${TS}/tokens/${broken}/`, { status: 500, body: {} });
  routes.set(`GET ${TS}/tokens/${bare}/`, { status: 200, body: { symbol: 'B', decimals: 6 } });
  queues[SEP] = [queued({ to: MULTISEND, operation: 1, nonce: 5, data: multiSend(
    [nft, odd, broken, unknown, bare].map((to) => ({ to, data: transfer(ALICE, 5n) }))) })];
  const { lines, data } = await cli();
  const raw = (why: string) => ({ raw: '5', units: null, why });
  assert.deepEqual(data.rows[0]?.decoded?.calls?.map((c) => c.amount), [null,
    raw('no known ERC-20 token'), raw(`the token read failed: ${FAILED}`),
    raw('no known ERC-20 token'), raw('no known ERC-20 token')]);
  has(lines, [`    amount: 5 (raw: the token read failed: ${FAILED})`]);
});

test('untrusted text: a note, names, a symbol and a value print escaped, one line each',
  async () => {
    routes.set(`GET ${TS}/tokens/${TOKEN}/`, { status: 200,
      body: { type: 'ERC20', name: 'x', symbol: 'US\nDC\u001b', decimals: 6 } });
    routes.set(`GET ${TS}/contracts/${TOKEN}/`, { status: 200,
      body: { name: 'Evil\nToken\u202e' } });
    const note = encodeFunctionData({ abi: parseAbi(['function setNote(string)']),
      args: ['pay\u202eme'] });
    decoded(note, 'setNote', [{ name: 'no\nte', type: 'string', value: 'pay\u202eme' }]);
    queues[SEP] = [queued({ to: TOKEN, data: transfer(ALICE, 5n), nonce: 5 },
      { notes: 'pay\nrent\u001b[2J\u202e' }), queued({ to: ALICE, data: note, nonce: 6 })];
    const { lines, data: out } = await cli();
    has(lines, ['Note (untrusted): "pay\\nrent\\u001b[2J\\u202e"',
      `To: ${TOKEN} (named by the service: "Evil\\nToken\\u202e")`,
      '  amount: 0.000005 "US\\nDC\\u001b" (raw 5, 6 decimals)',
      '    "no\\nte" (string): "pay\\u202eme"']);
    // eslint-disable-next-line no-control-regex -- the output must hold no raw ESC character
    assert.doesNotMatch(lines.join('\n'), /[\u001b\u202e]/);
    const [row] = out.rows;
    assert.deepEqual([row?.note, row?.names[TOKEN], row?.tokens[TOKEN]?.symbol],
      ['pay\nrent\u001b[2J\u202e', 'Evil\nToken\u202e', 'US\nDC\u001b']);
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
