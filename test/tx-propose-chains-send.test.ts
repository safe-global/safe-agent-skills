import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { proposeOnChains } from '../src/chains-propose.ts';
import type { Io } from '../src/cli.ts';
import { CliError } from '../src/errors.ts';
import type { Tx } from '../src/guard.ts';
import { DELEGATE_KEY, MULTISIG, OWNER, SAFE, TO, clearSeen, routes, stored } from './stub.ts';
import type { Reply, Route } from './stub.ts';
import {
  ARGS, BOTH, GNO, SEND, SEP, cli, digest, fresh, hashOf, inProcess, link, proposals, row, sentTo,
  stubChains,
} from './tx-propose-chains-helpers.ts';

let { chains, queues, executed } = fresh();

/** The Safe on sep (nonce 5) and gno (nonce 9), with a delegate registered for every chain. */
function reset(): void {
  ({ chains, queues, executed } = fresh());
  stubChains(() => ({ chains, queues, executed }));
}
beforeEach(reset);

const failOnSep = (reply: Reply): Route => (request) => (JSON.parse(request.body).chainId ===
  SEP ? reply : { status: 201, body: stored(request.body) });
const outcomes = (r: { out: { data: { rows: { outcome: string }[] } } }) =>
  r.out.data.rows.map((row) => row.outcome);

test('send outcomes: final 429 stops, 5xx unknown, 422 failed, 409 exists', async () => {
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 429, headers: { 'retry-after': '120' } }));
  const limited = await cli([...BOTH, ...SEND]);
  const [sep = '', gno = ''] = limited.out.error.message.split('\n');
  assert.deepEqual([limited.code, limited.out.error.code, sentTo(), outcomes(limited)],
    [3, 'rate_limited', [[SEP, 5]], ['failed', 'not sent']]);
  assert.deepEqual({ ...limited.out.data, rows: [] }, { mode: 'proposed', safe: SAFE, rows: [],
    absent: [], planDigest: digest([[GNO, hashOf(GNO, 9)], [SEP, hashOf(SEP, 5)]]) });
  assert.match(sep, /^sep: failed, nonce 5, safeTxHash 0x[0-9a-f]{64}, simulation success/);
  assert.match(gno, /^gno: not sent, nonce 9, .*, the run stopped after a final rate limit/);
  clearSeen();
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 500, body: {} }));
  const unknown = await cli([...BOTH, ...SEND]);
  const [first = '', second = ''] = unknown.out.error.message.split('\n');
  assert.deepEqual([unknown.code, sentTo(), outcomes(unknown)],
    [5, [[SEP, 5], [GNO, 9]], ['unknown', 'sent']]);
  assert.ok(first.startsWith('sep: unknown, nonce 5, ') && first.includes('Run it again only ' +
    `with --chain sep --nonce 5 --expect-hash ${hashOf(SEP, 5)} in place of --chains and ` +
    '--expect-plan: a stored proposal'), first);
  assert.match(second, /^gno: sent, nonce 9, /);
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 422, body: { detail: 'Bad signature' } }));
  const rejected = await cli([...BOTH, ...SEND]);
  assert.deepEqual([rejected.code, rejected.out.error.code, outcomes(rejected)],
    [4, 'rejected', ['failed', 'sent']]);
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 409, body: { detail: 'exists' } }));
  routes.set(`GET ${MULTISIG}/${hashOf(SEP, 5)}`, () => ({ status: 200, body:
    stored(proposals().find((s) => JSON.parse(s.body).chainId === SEP)?.body ?? '') }));
  const exists = await cli([...BOTH, ...SEND]);
  assert.deepEqual([exists.code, outcomes(exists)], [0, ['exists', 'sent']], exists.stderr);
});

test('a read-back failure after a stored proposal keeps its outcome and code', async () => {
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 201 }));
  routes.set(`GET ${MULTISIG}/${hashOf(SEP, 5)}`,
    { status: 429, headers: { 'retry-after': '120' } });
  const sent = await cli([...BOTH, ...SEND]);
  assert.deepEqual([sent.code, sent.out.error.code, sentTo(), outcomes(sent)],
    [3, 'rate_limited', [[SEP, 5]], ['sent', 'not sent']]);
  assert.match(sent.out.data.rows[0].error, /^stored; the read-back failed: 429 Too Many /);
  clearSeen();
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 409 }));
  routes.set(`GET ${MULTISIG}/${hashOf(SEP, 5)}`, { status: 404 });
  const exists = await cli([...BOTH, ...SEND]);
  assert.deepEqual([exists.code, exists.out.error.code, sentTo(), outcomes(exists)],
    [5, 'server_error', [[SEP, 5], [GNO, 9]], ['exists', 'sent']]);
  assert.match(exists.out.data.rows[0].error, /^stored; the read-back failed: HTTP 404 /);
});

test('a rerun finds the pending copy and proposes nothing new on that chain', async () => {
  const hash = hashOf(SEP, 5);
  const copy = { safeTxHash: hash, nonce: '5', to: getAddress(TO), value: '0', data: null,
    operation: 0, safeTxGas: 0, baseGas: '0', gasPrice: '0', gasToken: zeroAddress,
    refundReceiver: null };
  queues[SEP] = [copy];
  const r = await cli([...BOTH, ...SEND]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out.data.rows[0], { chain: 'sep', chainId: SEP, nonce: 5, safeTxHash: hash,
    simulation: null, delegate: null, safeChanges: [], risks: [], outcome: 'pending',
    link: link('sep', hash) });
  assert.deepEqual(sentTo(), [[GNO, 9]]);
  clearSeen();
  const other = await cli([...BOTH, '--data', '0x12345678', ...SEND]);
  assert.deepEqual([other.code, sentTo()], [0, [[SEP, 6], [GNO, 9]]]);
  const variants = [{ value: '1' }, { operation: 1 }, { to: OWNER.address },
    { gasPrice: '1000000000' }, { refundReceiver: OWNER.address }];
  for (const variant of variants) {
    queues[SEP] = [{ ...copy, safeTxHash: `0x${'cd'.repeat(32)}`, ...variant }];
    const dry = await cli([...ARGS, '--chains', 'sep', '--dry-run', '--json']);
    const [sep] = dry.out.data.rows;
    assert.deepEqual([variant, sep.outcome, sep.nonce], [variant, 'not sent', 6]);
  }
});

test('PROPOSE_DEADLINE_MS stops the run between two chains; the rest is not sent', async (t) => {
  const tx: Tx = { to: getAddress(TO), value: 0n, data: '0x', operation: 0 };
  const items = [{ chain: 'sep', chainId: SEP, shortName: 'sep', tx },
    { chain: 'gno', chainId: GNO, shortName: 'gno', tx }];
  const io: Io = { isTTY: false, out: () => undefined, err: () => undefined,
    confirm: () => Promise.resolve(false) };
  const options = { safe: SAFE, note: 'rent', absent: [], deadlineMs: 1000,
    delegate: privateKeyToAccount(DELEGATE_KEY), dryRun: false, allowSafeChanges: false };
  const now = Date.now.bind(Date);
  let skew = 0;
  t.mock.method(Date, 'now', () => now() + skew);
  routes.set(`POST ${MULTISIG}`, (request) => {
    skew = 60_000;
    return { status: 201, body: stored(request.body) };
  });
  const failure = await inProcess(t, () => proposeOnChains(items, options,
    { io, json: true, yes: true }).catch((error: unknown) => error));
  const simulation = { status: 'success', estimate: 3365n };
  assert.ok(failure instanceof CliError, String(failure));
  assert.deepEqual([failure.code, sentTo(), failure.data], ['network_error', [[SEP, 5]], {
    mode: 'proposed', safe: SAFE, absent: [], planDigest: digest([[GNO, hashOf(GNO, 9)],
      [SEP, hashOf(SEP, 5)]]), rows: [{ ...row('sep', SEP, 5, 'sent'), simulation },
      { ...row('gno', GNO, 9, 'not sent'), simulation, error: 'PROPOSE_DEADLINE_MS = 1000 ms ' +
        'passed since the first send. Run the dry run again and send with its new plan digest: ' +
        'it proposes nothing new where this run left a pending proposal' }] }]);
});
