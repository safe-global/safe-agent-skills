import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAddress } from 'viem';
import { processIo } from '../src/cli.ts';
import { VERSION } from '../src/version.ts';
import {
  AS_DELEGATE, CHAIN_ID, DELEGATE, DELEGATE_KEY, DELEGATES, DIR, MULTISIG, OWNER, OWNER_KEY, SAFE,
  TO, clearSeen, posts, routes, runCli, seen, serviceEnv, stored,
} from './stub.ts';
import {
  AT_NONCE_5, BASE, DRY_RUN, NEEDS_FLAG, QUESTION, SEND, cli, firstPost, inTerminal, linkTo,
  postedHash, withTo,
} from './tx-propose-helpers.ts';

const ROW = { safe: SAFE, delegate: DELEGATE, delegator: OWNER.address,
  chainId: String(CHAIN_ID), label: 'test' };
const WRONG = `0x${'ab'.repeat(32)}`;
const REFUSED = 'tx propose writes. A run with --json or without a terminal needs --yes.';

test('without a terminal a send needs --yes, also with --json; a dry run does not', async () => {
  const text = await runCli(BASE, AS_DELEGATE);
  assert.deepEqual([text.code, text.stdout, text.stderr], [2, '', `safe: ${REFUSED}\n`]);
  const json = await cli([...BASE, '--json']);
  assert.deepEqual([json.code, json.out], [2,
    { ok: false, error: { code: 'refused', message: REFUSED } }]);
  assert.equal(seen.length, 0, 'nothing was read');
  const dry = await cli(DRY_RUN);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(posts().length, 0);
});

test('stdin a terminal but stderr not: a send without --yes is refused before any request',
  async () => {
    const saved = { stdin: process.stdin.isTTY, stderr: process.stderr.isTTY };
    Object.assign(process.stdin, { isTTY: true });
    Object.assign(process.stderr, { isTTY: false });
    const { isTTY } = processIo();
    Object.assign(process.stdin, { isTTY: saved.stdin });
    Object.assign(process.stderr, { isTTY: saved.stderr });
    const r = await inTerminal(BASE, ['y\n'], isTTY);
    assert.deepEqual([r.code, r.stderr, r.asked, seen.length], [2, `safe: ${REFUSED}\n`, 0, 0]);
  });

test('in a terminal only y or yes sends; n, an empty line and the end of input refuse',
  async () => {
    const cases: [string[], boolean][] = [[['y\n'], true], [['Yes \n'], true], [['n\n'], false],
      [['\n'], false], [['yess\n'], false], [[], false]];
    for (const [answer, sends] of cases) {
      clearSeen();
      const r = await inTerminal(BASE, answer);
      const label = JSON.stringify(answer);
      assert.deepEqual([r.code, r.asked, posts().length], [sends ? 0 : 2, 1, sends ? 1 : 0], label);
      const summary = r.stderr.indexOf('safe: summary\n  Chain: local (31337)\n');
      assert.ok(summary >= 0 && summary < r.stderr.indexOf(QUESTION), r.stderr);
      const refused = r.stderr.endsWith('safe: not confirmed; nothing was signed or sent\n');
      assert.equal(refused, !sends, label);
      assert.equal(r.stdout.includes('\nProposed: safeTxHash 0x'), sends, label);
    }
  });

test('in a terminal neither --yes nor a dry run asks; stdout holds the summary and the result',
  async () => {
    const sent = await inTerminal([...BASE, '--yes'], ['n\n']);
    const dry = await inTerminal([...BASE, '--dry-run'], ['n\n']);
    assert.deepEqual([sent.code, sent.asked, dry.code, dry.asked, posts().length], [0, 0, 0, 0, 1]);
    const lines = sent.stdout.trimEnd().split('\n');
    assert.deepEqual([lines[0], lines.at(-4), lines.at(-3), lines.at(-1)], ['Chain: local (31337)',
      'Delegate: The delegate is registered for this Safe and chain.',
      'Simulation: success, 3365 gas', `Safe{Wallet}: ${linkTo(postedHash())}`]);
    assert.ok(lines.includes('Note (public): rent'), sent.stdout);
    assert.match(lines.at(-2) ?? '', /^Proposed: safeTxHash 0x[0-9a-f]{64}, 0 of 2 confirmations/);
    assert.ok(dry.stdout.endsWith('\nDry run only; nothing was signed or sent. To send, run ' +
      `again without --dry-run and with --expect-hash ${postedHash()}.\n`), dry.stdout);
  });

test('a dry run in a terminal prints its summary line by line on stdout and stderr', async () => {
  const hash = '0x02d4a4a749771fbef774a82ce6bc3edded068889d73bfffc22124782c8f0d3a3';
  const { SAFE_TX_SERVICE_URL: service, SAFE_QUEUE_SERVICE_URL: queue } = serviceEnv();
  const summary = ['Chain: local (31337)', `Safe: ${SAFE}`, `To: ${TO}`,
    'Value: 0 wei (0 in the native coin)', 'Data: none', 'Operation: 0 (call)',
    'Nonce: 5 (next free)', 'Note (public): rent', `safeTxHash: ${hash}`,
    `Transaction Service: ${service}`, `Queue Service: ${queue}`,
    'Delegate: The delegate is registered for this Safe and chain.',
    'Simulation: success, 3365 gas'];
  const next = `run again without --dry-run and with --expect-hash ${hash}`;
  assert.deepEqual(await inTerminal([...BASE, '--dry-run'], []), { code: 0, asked: 0,
    stdout: [...summary, `Dry run only; nothing was signed or sent. To send, ${next}.`, '']
      .join('\n'),
    stderr: ['safe: summary', ...summary.map((line) => `  ${line}`), `safe: to send, ${next}`,
      'safe: dry run only; nothing was signed or sent.', ''].join('\n') });
});

test('a bad option value is a usage error before any request', async () => {
  const at = (option: string, value: string) =>
    SEND.map((arg, i) => (SEND[i - 1] === option ? value : arg));
  const badCase = `${SAFE.slice(0, -1)}${SAFE.endsWith('A') ? 'a' : 'A'}`;
  const cases: [string[], string][] = [
    [[...SEND, '--value', '1.5'], '--value is a whole number of wei'],
    [[...SEND, '--value', String(2n ** 256n)], '--value is over 2^256 - 1 wei'],
    [[...SEND, '--data', '0x1'], '--data is 0x-prefixed hex bytes'],
    [[...SEND, '--expect-hash', '0x12'], '--expect-hash: 0x12 is not a 32-byte hex safeTxHash'],
    [at('--safe', badCase), `--safe: ${badCase} is not a valid address (wrong EIP-55 checksum?)`],
    [at('--note', 'a\u202eb'),
      '--note has an invisible or control character (U+202E): write plain text'],
    [at('--note', ' '), '--note is empty: describe the transaction in one line'],
    [[...BASE.slice(0, -2), '--yes', '--json'], 'missing required option: --note'],
  ];
  for (const [args, message] of cases) {
    const r = await cli(args);
    assert.deepEqual([r.code, r.out.error], [2, { code: 'usage', message }]);
  }
  const outOfRange = [`0x${'0'.repeat(64)}`, `0x${'f'.repeat(64)}`];
  for (const env of [{}, ...outOfRange.map((key) => ({ SAFE_DELEGATE_PRIVATE_KEY: key }))]) {
    assert.deepEqual((await cli(SEND, env)).out.error, { code: 'usage', message: 'set ' +
      'SAFE_DELEGATE_PRIVATE_KEY or pass --key-file <path> (from safe proposer new-key)' });
  }
  assert.equal(seen.length, 0);
  const low = await cli([...SEND, '--nonce', '4']);
  assert.deepEqual([low.code, low.out.error.code], [2, 'usage']);
  assert.match(low.out.error.message, /^--nonce must be a whole number from 5/);
  assert.equal(posts().length, 0);
});

test('an owner key is refused after the Safe read, also in a dry run and with lower-case owners',
  async () => {
    routes.set(`GET /api/v1/safes/${SAFE}/`, { status: 200, body: { nonce: '5', threshold: 2,
      owners: [OWNER.address.toLowerCase()], version: '1.4.1' } });
    for (const args of [SEND, DRY_RUN]) {
      clearSeen();
      const owner = await cli(args, { SAFE_DELEGATE_PRIVATE_KEY: OWNER_KEY });
      assert.deepEqual([owner.code, owner.out.error.code], [2, 'refused']);
      assert.match(owner.out.error.message, /^this key is an owner of the Safe\. safe tx/);
      assert.deepEqual(seen.map((s) => s.url), [`/api/v1/safes/${SAFE}/`]);
    }
  });

test('the key file must be mode 0600', async () => {
  const file = join(DIR, 'cli.key');
  writeFileSync(file, `${DELEGATE_KEY}\n`);
  chmodSync(file, 0o640);
  const open = await cli([...SEND, '--key-file', file], {});
  assert.deepEqual([open.code, open.out.error.code], [2, 'usage']);
  assert.match(open.out.error.message, /readable by others: chmod 600/);
  assert.equal(posts().length, 0);
  chmodSync(file, 0o600);
  const ok = await cli([...SEND, '--key-file', file], {});
  assert.deepEqual([ok.code, ok.out.data.mode, ok.out.data.proposedBy], [0, 'sent', DELEGATE]);
});

test('the dry run prints the request as safe-cli, signs nothing and sends nothing', async () => {
  const marked = { ...AS_DELEGATE, SAFE_AGENT_SKILL_TEST: '1' };
  const r = await cli([...DRY_RUN, '--delegatecall'], marked);
  assert.equal(r.code, 0, r.stderr);
  const { data } = r.out;
  assert.deepEqual(Object.keys(data), ['mode', 'safeTxHash', 'summary', 'safeChanges', 'risks',
    'delegate', 'request', 'next']);
  assert.deepEqual([data.mode, data.next, data.delegate.status],
    ['dry-run', { expectHash: data.safeTxHash }, 'registered']);
  const { body } = data.request;
  assert.deepEqual([data.request.method, data.request.path, body.operation], ['POST', MULTISIG, 1]);
  assert.deepEqual([body.chainId, body.safe, body.data], [CHAIN_ID, SAFE, null]);
  for (const gone of ['contractTransactionHash', 'sender', 'origin']) assert.ok(!(gone in body));
  assert.equal(stored(JSON.stringify(body)).safeTxHash, data.safeTxHash);
  const name = `safe-cli/${VERSION}-test`;
  const url = 'https://github.com/safe-global/safe-agent-skills';
  assert.deepEqual([body.originName, body.originUrl, body.notes, body.declared],
    [name, url, 'rent', { channel: 'CLI', appName: name, appUrl: url }]);
  assert.doesNotMatch(r.stdout + r.stderr, /signature/i);
  const foreign = `delegatecall to ${getAddress(TO)}, which is not an official MultiSend: that ` +
    'code runs as the Safe and can change it';
  assert.deepEqual([data.safeChanges, data.risks], [[foreign], []]);
  assert.ok(r.stderr.includes(`safe: WARNING ${foreign}\nsafe: summary\n  Chain: local (31337)\n`),
    r.stderr);
  assert.ok(r.stderr.endsWith('safe: to send, run again without --dry-run and with ' +
    `--expect-hash ${String(data.safeTxHash)} ${NEEDS_FLAG}\nsafe: dry run only; nothing was ` +
    'signed or sent.\n'), r.stderr);
  assert.equal(posts().length, 0);
});

test('--expect-hash sends only the transaction of the dry run', async () => {
  const hash: string = (await cli(DRY_RUN)).out.data.safeTxHash;
  for (const args of [[...SEND, '--expect-hash', WRONG], [...DRY_RUN, '--expect-hash', WRONG]]) {
    const r = await cli(args);
    assert.deepEqual([r.code, r.out.error], [2, { code: 'refused', message: 'the transaction ' +
      `is not the one of the dry run: --expect-hash is ${WRONG}, it now hashes to ${hash} ` +
      '(nonce 5). Nothing was signed or sent. Run the dry run again and check its summary.' }]);
  }
  const asked = await inTerminal([...BASE, '--expect-hash', WRONG], ['y\n']);
  assert.deepEqual([asked.code, asked.asked, posts().length], [2, 0, 0]);
  const r = await cli([...SEND, '--expect-hash', `0x${hash.slice(2).toUpperCase()}`]);
  assert.equal(r.out.data.mode, 'sent', r.stderr);
  assert.equal(postedHash(), hash);
});

test('a delegate without a registration for this Safe, chain and owners is rejected',
  async () => {
    const stranger = getAddress(`0x${'3c'.repeat(20)}`);
    const rows = [[], [{ ...ROW, safe: getAddress(`0x${'6b'.repeat(20)}`) }],
      [{ ...ROW, chainId: '1' }], [{ ...ROW, safe: null, chainId: null, delegator: stranger }]];
    for (const results of rows) {
      routes.set(`GET ${DELEGATES}`, { status: 200, body: { results } });
      const r = await cli(SEND);
      assert.deepEqual([r.code, r.out.error.code], [4, 'rejected'], JSON.stringify(results));
      assert.match(r.out.error.message,
        /^The delegate is not registered for this Safe and chain.*: register again\.$/);
    }
    const wrong = await cli([...SEND, '--expect-hash', WRONG]);
    assert.deepEqual([wrong.code, wrong.out.error.code], [2, 'refused'], 'the hash comes first');
    const dry = await cli(DRY_RUN);
    assert.deepEqual([dry.code, dry.out.data.delegate.status], [0, 'not-registered']);
    assert.equal(posts().length, 0);
  });

test('--nonce: a free nonce is given; a pending one is REPLACED, also by a rejection', async () => {
  const given = await cli([...DRY_RUN, '--nonce', '7']);
  assert.ok(given.out.data.summary.includes('Nonce: 7'), given.stderr);
  routes.set(AT_NONCE_5, { status: 200, body: { count: 1, results: [{ nonce: '5' }] } });
  const r = await cli([...withTo(SEND, SAFE), '--nonce', '5']);
  assert.equal(r.code, 0, r.stderr);
  const posted = JSON.parse(firstPost().body);
  assert.deepEqual([posted.to, posted.value, posted.data, posted.operation, posted.nonce],
    [SAFE, '0', null, 0, 5]);
  assert.ok(r.out.data.summary.includes('Nonce: 5 (REPLACES pending nonce 5)'));
  assert.ok(r.stderr.includes('\n  Nonce: 5 (REPLACES pending nonce 5)\n'), r.stderr);
});
