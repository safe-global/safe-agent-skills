import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { MULTISIG, TO, clearSeen, routes, seen } from './stub.ts';
import {
  ARGS, BOTH, NOTHING, SEND, SEP, cli, fresh, proposals, queueRouteOf, stubChains,
} from './tx-propose-chains-helpers.ts';

let { chains, queues, executed } = fresh();
const queueRoute = queueRouteOf(() => queues);

/** The Safe on sep (nonce 5) and gno (nonce 9), with a delegate registered for every chain. */
function reset(): void {
  ({ chains, queues, executed } = fresh());
  stubChains(() => ({ chains, queues, executed }));
}
beforeEach(reset);

test('--chain simulates as --chains does: the estimate or not run in the summary; a revert ' +
  'refuses before any signature', async () => {
  const one = [...ARGS, '--chain', 'sep'];
  const good = await cli([...one, '--dry-run', '--json']);
  assert.deepEqual([good.code, good.out.data.summary.at(-1)], [0, 'Simulation: success, 3365 gas']);
  assert.ok(good.stderr.includes('  Simulation: success, 3365 gas\nsafe: to send, '), good.stderr);
  assert.doesNotMatch(good.stderr, /WARNING/);
  chains[SEP] = { nonce: 5, revert: true };
  for (const args of [[...one, ...SEND], [...one, '--dry-run', '--json']]) {
    clearSeen();
    const r = await cli(args);
    assert.deepEqual([r.code, r.out.error], [2, { code: 'refused', message: 'the transaction ' +
      `reverts in the simulation: sep: the call reverted without a reason. ${NOTHING}` }]);
    assert.ok(!seen.some((s) => s.body.includes('signatures')));
    assert.deepEqual(proposals(), []);
  }
  chains[SEP] = { nonce: 5, down: true };
  const down = await cli([...one, '--dry-run', '--json']);
  assert.equal(down.code, 0, down.stderr);
  assert.match(down.out.data.summary.at(-1), /^Simulation: not run: /);
  assert.match(down.stderr, /\nsafe: WARNING sep: the simulation did not run: /);
});

test('a revert refuses on --chains and --chain, also after pending proposals below the nonce ' +
  'of the plan, before --expect-hash or --expect-plan, and with a queue that cannot be read: the ' +
  'refusal names the pending nonces, and its JSON data holds them', async () => {
  const at = (nonce: string, byte: string) => ({ safeTxHash: `0x${byte.repeat(32)}`, nonce,
    to: TO, value: '0', data: '0x12345678', operation: 0 });
  const one = [...ARGS, '--chain', 'sep'];
  const revert = 'the call reverted without a reason';
  const pendingNote = (note: string) => ` The simulation ran on the current state; ${note}. If ` +
    'this transaction depends on them, put the calls in one batch with --from-file, or propose ' +
    'it after they execute.';
  const refusal = (below: number[]) => 'the transaction reverts in the simulation: sep: ' +
    `${revert}.${below.length === 0 ? '' : pendingNote('pending proposals below the nonce of ' +
      `the plan run first: sep at nonce(s) ${below.join(', ')}`)} ${NOTHING}`;
  const wrong = `0x${'ab'.repeat(32)}`;
  chains[SEP] = { nonce: 5, revert: true };
  const cases: [string[], object[], number[]][] = [
    [[...BOTH, ...SEND], [at('5', 'cd')], [5]],
    [[...BOTH, '--expect-plan', wrong, ...SEND], [at('5', 'cd')], [5]],
    [[...BOTH, '--dry-run', '--json'], [at('5', 'cd')], [5]],
    [[...one, ...SEND], [at('5', 'cd')], [5]],
    [[...one, '--expect-hash', wrong, ...SEND], [at('5', 'cd')], [5]],
    [[...one, '--nonce', '7', ...SEND], [at('5', 'cd'), at('5', 'ce'), at('6', 'cf')], [5, 6]],
    [[...one, '--nonce', '5', ...SEND], [at('5', 'cd')], []],
    [[...one, ...SEND], [], []],
    [[...BOTH, ...SEND], [], []]];
  for (const [args, queue, below] of cases) {
    queues[SEP] = queue;
    clearSeen();
    const r = await cli(args);
    const name = args.join(' ');
    assert.deepEqual([r.code, r.out.error, r.out.data], [2,
      { code: 'refused', message: refusal(below) },
      { reverts: [{ chain: 'sep', revert, pendingBelow: below }] }], `${name}\n${r.stderr}`);
    assert.deepEqual(proposals(), [], name);
    assert.ok(!seen.some((s) => s.body.includes('signatures')), name);
    assert.doesNotMatch(r.stderr, /WARNING/, name);
  }
  routes.set(`GET ${MULTISIG}/queue`, (request) => (request.url.includes('nonceOrder=asc') ?
    { status: 500, body: {} } : queueRoute(request)));
  clearSeen();
  const unread = await cli([...one, ...SEND]);
  const why = 'HTTP 500 after 1 attempt(s). Server error.';
  assert.deepEqual([unread.code, unread.out.error, unread.out.data], [2, { code: 'refused',
    message: `the transaction reverts in the simulation: sep: ${revert}.${pendingNote(
      `the pending proposals of sep could not be read (${why})`)} ${NOTHING}` },
  { reverts: [{ chain: 'sep', revert, pendingBelow: null, pendingUnread: why }] }],
  unread.stderr);
  assert.deepEqual(proposals(), []);
});
