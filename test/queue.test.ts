import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, maxUint256, parseAbi, toHex, zeroAddress } from 'viem';
import { QUEUE_ROWS_MAX } from '../src/chains-propose.ts';
import { CHAINS } from '../src/chains.ts';
import { NO_REFUND } from '../src/proposal.ts';
import type { Row } from '../src/queue.ts';
import { MULTISIG, OWNER, PENDING, SAFE, routes, runCli, seen } from './stub.ts';
import type { Reply, Seen } from './stub.ts';
import {
  ALICE, ARGS, BATCH, DECODER, FAILED, GNO, HOSTED, INFO, MODULE, MS141, MULTISEND, OWNER2, SEP,
  SPENDER, TOKEN, TS, approve, cli, decoded, fill, has, multiSend, queued, queues, rowAt, transfer,
} from './queue-helpers.ts';
import type { Out } from './queue-helpers.ts';

/** The safeTxHash of the Safe 1.1.1 row of the refund test, from cast keccak and abi-encode. */
const PINNED = '0x78725301e3ea6138311b6d4c5fefa5592482527fb0632635995e59ed601ebc4e';
const pays = (n: number) => multiSend(Array.from({ length: n }, () => ({ to: ALICE, value: 1n })));

/** The RPC of each chain: the Safe is absent; the RPC of sep and gno fails, so the lookup reads
 * the Safe there from the API. */
function rpcRoute(request: Seen): Reply {
  const id = Number(/^\/rpc\/(\d+)$/.exec(request.url)?.[1]);
  if (id === SEP || id === GNO) return { status: 500, body: {} };
  const { method } = JSON.parse(request.body) as { method: string };
  const result = method === 'eth_getCode' ? '0x' : toHex(method === 'eth_chainId' ? id : 16);
  return { status: 200, body: { jsonrpc: '2.0', id: 1, result } };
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
