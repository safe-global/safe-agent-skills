import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, erc20Abi, getAddress, maxUint256, zeroAddress } from 'viem';
import { toSafeTx } from '../src/build.ts';
import { AS_DELEGATE, OWNER, SAFE, TO, clearSeen, posts, routes, runCli, seen } from './stub.ts';
import {
  BASE, DRY_RUN, NEEDS_FLAG, SEND, cli, firstPost, inTerminal, withTo,
} from './tx-propose-helpers.ts';

const SELF = 'calls the Safe itself: it can change the owners, the threshold, the modules, the ' +
  'guard, the fallback handler or the singleton';
const SELF_DATA = ['--data', '0x12345678'];

test('a change of the Safe needs --allow-safe-changes: --yes and a terminal refuse it first',
  async () => {
    for (const to of [SAFE, SAFE.toLowerCase()]) {
      clearSeen();
      const r = await cli([...withTo(SEND, to), ...SELF_DATA]);
      assert.deepEqual([r.code, r.out.error], [2, { code: 'refused', message: 'this transaction ' +
        `can change the Safe: ${SELF}. Nothing was signed or sent. If the owners want this ` +
        'change, run again with --allow-safe-changes.' }]);
      assert.ok(r.stderr.includes(`safe: WARNING ${SELF}\nsafe: summary\n`), r.stderr);
      assert.deepEqual([seen.length > 0, posts().length], [true, 0]);
    }
    const asked = await inTerminal([...withTo(BASE, SAFE), ...SELF_DATA], ['y\n']);
    assert.deepEqual([asked.code, asked.asked, posts().length], [2, 0, 0]);
    const sent = await cli([...withTo(SEND, SAFE), ...SELF_DATA, '--allow-safe-changes']);
    assert.deepEqual([sent.code, sent.out.data.mode, JSON.parse(firstPost().body).to],
      [0, 'sent', SAFE]);
    const rej = await cli(withTo(SEND, SAFE));
    assert.deepEqual([rej.code, rej.stderr.includes('WARNING')], [0, false], rej.stderr);
  });

test('a dry run of a change of the Safe exits 0 and lists it in safeChanges', async () => {
  const r = await cli([...withTo(DRY_RUN, SAFE), ...SELF_DATA]);
  assert.deepEqual([r.code, r.out.data.safeChanges, r.out.data.risks], [0, [SELF], []]);
  assert.ok(r.stderr.endsWith(`--expect-hash ${String(r.out.data.safeTxHash)} ${NEEDS_FLAG}\n` +
    'safe: dry run only; nothing was signed or sent.\n'), r.stderr);
  const text = await runCli([...withTo([...BASE, '--dry-run'], SAFE), ...SELF_DATA], AS_DELEGATE);
  assert.ok(text.stdout.endsWith(` ${NEEDS_FLAG}.\n`), text.stdout);
  assert.deepEqual((await cli(DRY_RUN)).out.data.safeChanges, []);
  assert.equal(posts().length, 0);
});

test('a dry run with --allow-safe-changes does not ask for --allow-safe-changes', async () => {
  const r = await cli([...withTo(DRY_RUN, SAFE), ...SELF_DATA, '--allow-safe-changes']);
  assert.deepEqual([r.code, r.out.data.safeChanges], [0, [SELF]]);
  assert.ok(r.stderr.endsWith(`--expect-hash ${String(r.out.data.safeTxHash)}\n` +
    'safe: dry run only; nothing was signed or sent.\n'), r.stderr);
  assert.equal(posts().length, 0);
});

test('a tx build batch is proposed as is; an unlimited approval warns and never refuses',
  async () => {
    const token = getAddress(`0x${'1c'.repeat(20)}`);
    const run = (amount: bigint, args: string[]) => {
      const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve',
        args: [getAddress(TO), amount] });
      const tx = toSafeTx([{ to: getAddress(TO), value: 1n, data: '0x', method: null, args: null },
        { to: token, value: 0n, data, method: 'approve', args: null }],
      '0x9641d764fc13c8B624c04430C7356C1C7C8102e2');
      return cli([...withTo(args, tx.to), '--data', tx.data, '--delegatecall']);
    };
    const batch = 'safe: batch of 2 calls through MultiSendCallOnly 1.4.1\n';
    const plain = await run(1000n, SEND);
    assert.deepEqual([plain.code, plain.out.data.mode, plain.out.data.risks], [0, 'sent', []]);
    assert.ok(plain.stderr.includes(`${batch}safe: summary\n`), plain.stderr);
    assert.doesNotMatch(plain.stderr, /WARNING/);
    const risk = `call 2 approves ${getAddress(TO)} for an unlimited amount of ${token}`;
    for (const args of [SEND, [...SEND, '--allow-safe-changes'], DRY_RUN]) {
      const r = await run(maxUint256, args);
      assert.deepEqual([r.code, r.out.data.risks, r.out.data.summary.slice(-2)],
        [0, [risk], [`Risk: ${risk}`, 'Simulation: success, 3365 gas']], r.stderr);
      assert.ok(r.stderr.includes(`${batch}safe: WARNING ${risk}\nsafe: summary\n`), r.stderr);
    }
  });

test('a call to a module, a guard or the fallback handler of the Safe needs the flag',
  async () => {
    const fill = (b: string) => getAddress(`0x${b.repeat(20)}`);
    const [module, guardAddress, handler, moduleGuard] = [fill('a1'), fill('b2'), fill('c3'),
      fill('d4')];
    const info = { nonce: '5', threshold: 2, owners: [OWNER.address], version: '1.4.1',
      modules: [module], guard: guardAddress, fallbackHandler: handler, moduleGuard };
    const serve = (body: object) =>
      routes.set(`GET /api/v1/safes/${SAFE}/`, { status: 200, body });
    serve(info);
    for (const [to, role] of [[module, 'module'], [guardAddress.toLowerCase(), 'guard'],
      [handler, 'fallback handler'], [moduleGuard, 'module guard']] as const) {
      const r = await cli(withTo(SEND, to));
      assert.deepEqual([r.code, r.out.error.message.split('. Nothing')[0], posts().length], [2,
        `this transaction can change the Safe: calls ${role} ${getAddress(to)} of the Safe`, 0]);
    }
    const failing: [string, object][] = [['no modules', { ...info, modules: undefined }],
      ['no modules', { ...info, modules: [module, null] }],
      ['no guard', { ...info, guard: undefined }],
      ['no fallbackHandler', { ...info, fallbackHandler: undefined }],
      ['no moduleGuard', { ...info, version: '1.5.0', moduleGuard: undefined }],
      ['no moduleGuard', { ...info, version: '1.5.0+L2', moduleGuard: undefined }],
      ['a guard that is not an address', { ...info, guard: 'nope' }]];
    for (const [what, body] of failing) {
      serve(body);
      const r = await cli(withTo(SEND, TO));
      assert.deepEqual([r.code, r.out.error, posts().length],
        [5, { code: 'server_error', message: `the service gave ${what}` }, 0]);
    }
    serve({ ...info, version: '1.4.1', modules: [zeroAddress], guard: null, fallbackHandler: null,
      moduleGuard: undefined });
    const none = await cli(withTo(SEND, zeroAddress));
    assert.deepEqual([none.code, posts().length], [0, 1], none.stderr);
  });
