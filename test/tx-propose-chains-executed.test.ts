import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { proposeOnChains } from '../src/chains-propose.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import type { Tx } from '../src/guard.ts';
import { DELEGATE_KEY, OWNER, SAFE, TO, clearSeen, routes, seen } from './stub.ts';
import type { Reply } from './stub.ts';
import {
  ARGS, BOTH, D, GNO, OWNERS, QUIET, SEND, SEP, cli, fresh, inProcess, sentTo, stubChains,
} from './tx-propose-chains-helpers.ts';

let { chains, queues, executed } = fresh();

/** The Safe on sep (nonce 5) and gno (nonce 9), with a delegate registered for every chain. */
function reset(): void {
  ({ chains, queues, executed } = fresh());
  stubChains(() => ({ chains, queues, executed }));
}
beforeEach(reset);

const EXECUTED = { to: getAddress(TO), value: '0', data: null, operation: 0, nonce: '7',
  executionDate: '2026-12-01T10:00:00Z', transactionHash: `0x${'e7'.repeat(32)}`,
  isExecuted: true };
const COPY = { nonce: 7, executionDate: EXECUTED.executionDate,
  transactionHash: EXECUTED.transactionHash };
const copyWarning = (chain: string) => `safe: WARNING ${chain}: an identical transaction was ` +
  `executed at nonce 7 (${COPY.executionDate}, ${COPY.transactionHash}); check that it must run ` +
  'again\n';

test('an executed copy on one of two chains: a WARNING first, executedBefore in its row, and ' +
  'both chains proposed after the confirmation', async (t) => {
  // Each one differs from the transaction in one field: none is a copy.
  const others = [{ value: '1' }, { operation: 1 }, { to: OWNER.address },
    { data: '0x12345678' }].map((variant) => ({ ...EXECUTED, nonce: '8', ...variant }));
  executed[SEP] = others;
  executed[GNO] = [...others, EXECUTED];
  const dry = await cli([...BOTH, '--dry-run', '--json']);
  const [sep, gno] = dry.out.data.rows;
  assert.deepEqual([dry.code, 'executedBefore' in sep, gno.executedBefore], [0, false, COPY]);
  assert.ok(seen.some((s) => s.url === `/tx-service/gno/api/v1/safes/${SAFE}/` +
    'multisig-transactions/?executed=true&ordering=-nonce&limit=20'), 'the history query');
  assert.deepEqual(dry.stderr.match(/WARNING/g), ['WARNING'], dry.stderr);
  const warning = dry.stderr.indexOf(copyWarning('gno'));
  assert.ok(warning >= 0 && warning < dry.stderr.indexOf('safe: summary'), dry.stderr);
  let err = '';
  let asked = '';
  const io: Io = { isTTY: true, out: () => undefined, err: (text) => void (err += text),
    confirm: () => {
      asked = err;
      return Promise.resolve(true);
    } };
  const code = await inProcess(t, () => main(BOTH, COMMANDS, io));
  assert.deepEqual([code, asked.includes(copyWarning('gno')), sentTo()],
    [0, true, [[SEP, 5], [GNO, 9]]]);
  executed[GNO] = [{ ...EXECUTED, data: '0xabcdef12' }];
  const upper = await cli([...BOTH, '--data', '0xABCDEF12', '--dry-run', '--json']);
  assert.deepEqual([upper.code, upper.out.data.rows[1].executedBefore], [0, COPY], upper.stderr);
});

const UNREAD = 'safe: WARNING sep: the executed transactions of the Safe could not be read, so ' +
  'an executed copy of this transaction is not seen: ';

test('a failed read of the executed transactions is one warning line; the run goes on',
  async () => {
    const cases: [Reply, RegExp][] = [[{ status: 500, body: {} }, /^HTTP 500 after 1 attempt/],
      [{ status: 200, body: {} }, /^no results list$/]];
    for (const [reply, why] of cases) {
      routes.set(`GET /tx-service/sep/api/v1/safes/${SAFE}/multisig-transactions/`, reply);
      const r = await cli([...BOTH, '--dry-run', '--json']);
      const warnings = r.stderr.split('\n').filter((line) => line.includes('WARNING'));
      assert.deepEqual([r.code, warnings.length], [0, 1], r.stderr);
      assert.ok(warnings[0]?.startsWith(UNREAD), r.stderr);
      assert.match(warnings[0]?.slice(UNREAD.length) ?? '', why);
    }
  });

test('a read of the executed transactions that hangs ends at its deadline in one warning line',
  { timeout: 15_000 }, async (t) => {
    routes.set(`GET /tx-service/sep/api/v1/safes/${SAFE}/multisig-transactions/`,
      { status: 200, hang: true });
    const tx: Tx = { to: getAddress(TO), value: 0n, data: '0x', operation: 0 };
    let err = '';
    const io: Io = { ...QUIET, err: (text) => void (err += text) };
    const start = performance.now();
    const result = await inProcess(t, () => proposeOnChains(
      [{ chain: 'sep', chainId: SEP, shortName: 'sep', tx }],
      { safe: SAFE, note: 'rent', absent: [], historyDeadlineMs: 500, dryRun: true,
        delegate: privateKeyToAccount(DELEGATE_KEY), allowSafeChanges: false },
      { io, json: true, yes: true }));
    assert.ok(performance.now() - start < 5000, 'the read waited past its deadline');
    assert.deepEqual(err.split('\n').filter((line) => line.includes('WARNING')),
      [`${UNREAD}HISTORY_DEADLINE_MS = 500 ms passed`]);
    const { data } = result;
    assert.ok(typeof data === 'object' && data !== null && 'mode' in data);
    assert.equal(data.mode, 'dry-run');
  });

test('an owner change reads no executed transactions, with --chains or --chain', async () => {
  for (const mode of [['--chains', 'sep,gno'], ['--chain', 'sep']]) {
    clearSeen();
    const r = await cli([...OWNERS, ...mode, '--add-owner', D, '--dry-run', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!seen.some((s) => s.url.includes('executed=true')), mode.join(' '));
  }
});

test('--chain: an executed copy warns first and is in the JSON of the dry run and the send',
  async () => {
    executed[SEP] = [EXECUTED];
    const one = [...ARGS, '--chain', 'sep'];
    const dry = await cli([...one, '--dry-run', '--json']);
    const warning = dry.stderr.indexOf(copyWarning('sep'));
    assert.deepEqual([dry.code, dry.out.data.executedBefore], [0, COPY]);
    assert.ok(warning >= 0 && warning < dry.stderr.indexOf('safe: summary'), dry.stderr);
    const sent = await cli([...one, ...SEND]);
    assert.deepEqual([sent.code, sent.out.data.mode, sent.out.data.executedBefore, sentTo()],
      [0, 'sent', COPY, [[SEP, 5]]]);
  });
