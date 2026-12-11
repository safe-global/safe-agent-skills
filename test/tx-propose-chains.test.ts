import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1';
import { recoverAddress } from 'viem';
import { CHAINS } from '../src/chains.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import {
  AS_DELEGATE, DELEGATE, DELEGATES, OWNER, SAFE, TO, clearSeen, routes, seen,
} from './stub.ts';
import {
  ARGS, BOTH, GNO, NOTHING, SEND, SEP, cli, digest, fresh, hashOf, inProcess, proposals, proposed,
  row, sentTo, stubChains,
} from './tx-propose-chains-helpers.ts';

let { chains, queues, executed } = fresh();

/** The Safe on sep (nonce 5) and gno (nonce 9), with a delegate registered for every chain. */
function reset(): void {
  ({ chains, queues, executed } = fresh());
  stubChains(() => ({ chains, queues, executed }));
}
beforeEach(reset);

test('--chains all: one proposal on each chain of the Safe, each with its own nonce', async () => {
  const r = await cli([...ARGS, '--chains', 'all', ...SEND]);
  assert.equal(r.code, 0, r.stderr);
  const absent = Object.keys(CHAINS).filter((slug) => slug !== 'sep' && slug !== 'gno');
  assert.deepEqual(r.out.data, { mode: 'proposed', safe: SAFE, absent,
    rows: [row('gno', GNO, 9, 'sent'), row('sep', SEP, 5, 'sent')],
    planDigest: digest([[GNO, hashOf(GNO, 9)], [SEP, hashOf(SEP, 5)]]) });
  assert.deepEqual(sentTo(), [[GNO, 9], [SEP, 5]]);
  for (const b of proposed()) {
    const signature = b.signatures[0] ?? '0x';
    assert.equal(await recoverAddress({ hash: hashOf(b.chainId, b.nonce), signature }), DELEGATE);
  }
});

test('each refusal comes before any signature or POST, and names its chains', async () => {
  const toSafe = [...BOTH.map((arg) => (arg === TO ? SAFE : arg)), '--data', '0x12345678'];
  const notOnGno = () => routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [
    { safe: SAFE, delegate: DELEGATE, delegator: OWNER.address, chainId: String(SEP) }] } });
  const cases: [string[], () => unknown, string, string][] = [
    [[...BOTH, '--chain', 'sep'], () => 0, 'usage', 'give either --chain <slug> or --chains'],
    [ARGS, () => 0, 'usage', 'missing --chain or --chains. There is no default chain'],
    [[...BOTH, '--nonce', '5'], () => 0, 'usage', '--chains takes no --nonce: each chain'],
    [[...BOTH, '--expect-hash', `0x${'ab'.repeat(32)}`], () => 0, 'usage',
      '--chains takes no --expect-hash'],
    [[...ARGS, '--chains', 'all'], () => (chains[GNO] = { nonce: 9, down: true }), 'refused',
      'the lookup failed on gno: gno: '],
    [[...ARGS, '--chains', 'sep,basesep'], () => 0, 'refused',
      `the Safe is absent on basesep. ${NOTHING}`],
    [[...ARGS, '--chains', 'all'], () => (chains = {}), 'refused',
      `the Safe is deployed on none of the chains. ${NOTHING}`],
    [BOTH, () => {
      chains[GNO] = { nonce: 9, down: true };
      routes.set(`GET /tx-service/gno/api/v1/safes/${SAFE}/`, { status: 404 });
    }, 'rejected', 'gno: HTTP 404 after 1 attempt(s).'],
    [BOTH, () => (chains[GNO] = { nonce: 9, revert: true }), 'refused', 'the transaction ' +
      `reverts in the simulation: gno: the call reverted without a reason. ${NOTHING}`],
    [BOTH, notOnGno, 'rejected', 'gno: The delegate is not registered for this Safe and chain'],
    [toSafe, () => 0, 'refused', 'this transaction can change the Safe: sep: calls the Safe'],
    [BOTH, () => routes.set('GET /tx-service/gno/api/v1/about/ethereum-rpc/',
      { status: 200, body: { chain_id: 1 } }), 'refused',
    `gno: the Transaction Service serves chain 1, not gno (100)\n${NOTHING}`],
  ];
  for (const [args, setup, code, start] of cases) {
    reset();
    setup();
    clearSeen();
    const r = await cli([...args, ...SEND]);
    assert.deepEqual([r.code, r.out.error.code], [code === 'rejected' ? 4 : 2, code], start);
    assert.ok(r.out.error.message.startsWith(start), r.out.error.message);
    assert.ok(!seen.some((s) => s.body.includes('signatures')), start);
    assert.deepEqual(proposals(), [], start);
  }
  clearSeen();
  const self = await cli([...BOTH, ...SEND], AS_DELEGATE);
  assert.deepEqual([self.code, self.out.error.code, seen.length], [2, 'usage', 0]);
  assert.match(self.out.error.message, /^--chains needs the hosted Safe API/);
});

test('no --chain and no --chains: the chains of the Safe in the error; nothing is sent',
  async () => {
    const head = 'missing --chain or --chains. There is no default chain: a Safe can have the ' +
      'same address on several chains.';
    const choose = 'Choose one chain with --chain <slug>, or several with --chains ' +
      '<slug,slug> or --chains all.';
    const r = await cli([...ARGS, '--dry-run', '--json']);
    assert.deepEqual([r.code, r.out.error], [2, { code: 'usage',
      message: [head, `${SAFE} is deployed on gno, sep.`, choose].join('\n') }]);
    routes.set('GET /config/api/v1/chains/', { status: 500, body: {} });
    const failed = await cli([...ARGS, ...SEND]);
    assert.deepEqual([failed.code, failed.out.error.message.split('\n')], [2, [head,
      `The chains of ${SAFE} could not be read: no chain list from the Safe Config Service ` +
      '(safe-config.safe.global): HTTP 500', choose]]);
    assert.deepEqual(seen.filter((s) => s.method !== 'GET' && !s.url.startsWith('/rpc/')), []);
  });

test('a dry run prints every row and the plan digest; --expect-plan sends only that plan',
  async () => {
    const dry = await cli([...BOTH, '--dry-run', '--json']);
    const plan = digest([[GNO, hashOf(GNO, 9)], [SEP, hashOf(SEP, 5)]]);
    assert.deepEqual([dry.code, dry.out.data], [0, { mode: 'dry-run', safe: SAFE, absent: [],
      rows: [row('sep', SEP, 5, 'not sent'), row('gno', GNO, 9, 'not sent')], planDigest: plan,
      next: { expectPlan: plan } }]);
    assert.ok(dry.stderr.includes('safe: to send, run again without --dry-run and with ' +
      `--expect-plan ${plan}\n`), dry.stderr);
    assert.ok(dry.stderr.includes(`safe: plan\n  chain  nonce  ${'safeTxHash'.padEnd(66)}  ` +
      `${'simulation'.padEnd(17)}  delegate\n  sep    5      ${hashOf(SEP, 5)}  success, 3365 ` +
      'gas  registered\n'), dry.stderr);
    chains[SEP] = { nonce: 6 };
    const moved = await cli([...BOTH, '--expect-plan', plan, ...SEND]);
    assert.deepEqual([moved.code, moved.out.error.code, proposals()], [2, 'refused', []]);
    assert.ok(moved.out.error.message.startsWith('the plan is not the one of the dry run: ' +
      `--expect-plan is ${plan}, the plan is now 0x`), moved.out.error.message);
    chains[SEP] = { nonce: 5 };
    const sent = await cli([...BOTH, '--expect-plan', plan, ...SEND]);
    assert.deepEqual([sent.code, sentTo()], [0, [[SEP, 5], [GNO, 9]]]);
  });

test('the delegate signs each chain only after the confirmation', async (t) => {
  const events: string[] = [];
  const sign = secp256k1.sign.bind(secp256k1);
  t.mock.method(secp256k1, 'sign', (...args: Parameters<typeof sign>) => {
    events.push('signed');
    return sign(...args);
  });
  for (const yes of [false, true]) {
    events.length = 0;
    const io: Io = { isTTY: true, out: () => undefined, err: () => undefined,
      confirm: () => Promise.resolve(events.push('asked') > 0 && yes) };
    const code = await inProcess(t, () => main(BOTH, COMMANDS, io));
    assert.deepEqual([code, events],
      [yes ? 0 : 2, yes ? ['asked', 'signed', 'signed'] : ['asked']]);
  }
});
