import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { encodeFunctionData, erc20Abi, getAddress, maxUint256, recoverAddress, zeroAddress }
  from 'viem';
import type { Hex } from 'viem';
import { toSafeTx } from '../src/build.ts';
import { COMMANDS, ask, main, processIo } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { VERSION } from '../src/version.ts';
import {
  AS_DELEGATE, CHAIN_ID, DELEGATE, DELEGATE_KEY, DELEGATES, DIR, MULTISIG, OWNER, OWNER_KEY,
  PENDING, SAFE, TO, clearSeen, posts, routes, runCli, seen, serviceEnv, stored, stubFetch,
} from './stub.ts';
import type { Route, Seen } from './stub.ts';

const BASE = ['tx', 'propose', '--chain', 'local', '--safe', SAFE, '--to', TO, '--note', 'rent'];
const SEND = [...BASE, '--yes', '--json'];
const DRY_RUN = [...BASE, '--dry-run', '--json'];
const SENT_KEYS = ['mode', 'safeTxHash', 'nonce', 'proposer', 'proposedVia', 'proposedBy',
  'originName', 'notes', 'confirmations', 'confirmationsRequired', 'summary', 'risks', 'link'];
const linkTo = (hash: string) =>
  `https://app.safe.global/transactions/tx?safe=local:${SAFE}&id=multisig_${SAFE}_${hash}`;
const AT_NONCE_5 = `GET ${PENDING}?chainId=${CHAIN_ID}&nonce=5&executed=false`;
const ROW = { safe: SAFE, delegate: DELEGATE, delegator: OWNER.address,
  chainId: String(CHAIN_ID), label: 'test' };
const WRONG = `0x${'ab'.repeat(32)}`;
const REFUSED = 'tx propose writes. A run with --json or without a terminal needs --yes.';
const QUESTION = 'Propose this transaction? [y/N] ';
const SELF = 'calls the Safe itself: it can change the owners, the threshold, the modules, the ' +
  'guard, the fallback handler or the singleton';
const NEEDS_FLAG = 'and --allow-safe-changes, which a change of the Safe needs';
const SELF_DATA = ['--data', '0x12345678'];
const withTo = (args: string[], to: string) =>
  args.map((arg, i) => (args[i - 1] === '--to' ? to : arg));

function firstPost(): Seen {
  const [post] = posts();
  assert.ok(post, 'no POST');
  return post;
}

const postedHash = (): Hex => stored(firstPost().body).safeTxHash;

/** Runs node src/cli.ts with --json among the arguments and parses its one stdout line. */
async function cli(args: string[], env: Record<string, string> = AS_DELEGATE) {
  const r = await runCli(args, env);
  assert.match(r.stdout, /^[^\n]+\n$/, r.stderr);
  return { ...r, out: JSON.parse(r.stdout) };
}

/** Runs main() as in a terminal; answer is what the user types, [] for the end of the input. */
async function inTerminal(args: string[], answer: string[], isTTY = true) {
  const io = { stdout: '', stderr: '' };
  const screen = new PassThrough().on('data', (chunk: Buffer) => { io.stderr += String(chunk); });
  const terminal: Io = { isTTY, out: (text) => { io.stdout += text; },
    err: (text) => { io.stderr += text; },
    confirm: (question) => ask(question, Readable.from(answer), screen) };
  const env = { ...serviceEnv(), ...AS_DELEGATE };
  Object.assign(process.env, env);
  const statusLines = mock.method(process.stderr, 'write', () => true);
  const fetched = stubFetch();
  try {
    const code = await main(args, COMMANDS, terminal);
    return { code, ...io, asked: io.stderr.split(QUESTION).length - 1 };
  } finally {
    statusLines.mock.restore();
    fetched.mock.restore();
    for (const name of Object.keys(env)) delete process.env[name];
  }
}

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

test('every outcome of the proposal POST and of the read-back', async (t) => {
  const pending: Route = () =>
    ({ status: 200, body: { ...stored(firstPost().body), notes: 'the first note' } });
  const missing: Route = { status: 404, body: { detail: 'Not found.' } };
  const moved: Route = () => ({ status: 200, body: { ...stored(firstPost().body),
    notes: 'the first note', safeTxHash: `0x${'ee'.repeat(32)}` } });
  const later = { 'retry-after': '120' };
  const unknown = /^the outcome is unknown: the service may have stored the proposal\./;
  const unread = /^proposed: the service stored the proposal, but the read-back failed\. Do not/;
  // name, POST reply, read-by-hash reply, exit code, mode or error code, stderr or message
  const cases: [string, Route | null, Route, number, string, RegExp][] = [
    ['201 with the transaction', null, missing, 0, 'sent', /\nsafe: proposed\. Owners confirm/],
    ['201 without a body', { status: 201 }, pending, 0, 'sent', /\nsafe: proposed\./],
    ['409', { status: 409, body: { detail: 'exists' } }, pending, 0, 'exists',
      /\nsafe: already proposed; nothing new was stored\.\n/],
    ['409, read-back with another hash', { status: 409 }, moved, 0, 'exists',
      /\nsafe: WARNING the service returned safeTxHash 0xe{64}, not 0x/],
    ['409, read-back 500', { status: 409 }, { status: 500 }, 5, 'server_error', unread],
    ['409, read-back 429', { status: 409 }, { status: 429, headers: later }, 3, 'rate_limited',
      unread],
    ['409, read-back 404', { status: 409 }, missing, 5, 'server_error', unread],
    ['409, read-back dropped', { status: 409 }, { status: 0 }, 5, 'network_error', unread],
    ['422', { status: 422, body: { detail: 'Signature is not valid' } }, pending, 4, 'rejected',
      /The service refused the proposal: \{"detail":"Signature is not valid"\}$/],
    ['429', { status: 429, headers: later, body: {} }, pending, 3, 'rate_limited', /rate limited/],
    ['500', { status: 500, body: {} }, pending, 5, 'server_error', unknown],
    ['dropped connection', { status: 0 }, pending, 5, 'network_error', unknown],
  ];
  const created: Route = (request) => ({ status: 201, body: stored(request.body) });
  for (const [name, post, byHash, code, outcome, message] of cases) {
    await t.test(name, async () => {
      routes.set(`POST ${MULTISIG}`, post ?? created);
      routes.set('GET *', byHash);
      routes.set(AT_NONCE_5, { status: 200, body: { count: 2, results: [] } });
      clearSeen();
      const r = await cli(SEND);
      assert.equal(r.code, code, r.stdout);
      const { ok, data, error } = r.out;
      const [mode, text] = ok ? [data.mode, r.stderr] : [error.code, error.message];
      assert.equal(mode, outcome);
      assert.match(text, message);
      const hash = postedHash();
      const readByHash = seen.some((s) => s.url === `${MULTISIG}/${hash}`);
      assert.equal(readByHash, name.startsWith('409') || name === '201 without a body');
      const check = `  safeTxHash: ${hash}\n  Safe{Wallet}: ${linkTo(hash)}\n  Check: GET ` +
        `${MULTISIG}/${hash}\n`;
      assert.equal(!ok && error.message.includes(check), message === unknown || message === unread);
      const rerun = `Run it again only with --nonce 5 --expect-hash ${hash} in place of any`;
      assert.equal(!ok && error.message.includes(rerun), message === unknown);
      assert.equal(r.stderr.includes('WARNING 2 proposals have nonce 5'), ok, 'same-nonce check');
      assert.equal(r.stderr.includes('returned safeTxHash'), name.endsWith('another hash'));
      if (outcome === 'exists') assert.equal(data.notes, 'the first note', 'the stored note');
    });
  }
});

test('an unknown outcome on a chain with no shortName prints no Safe{Wallet} line', async () => {
  routes.set(`POST ${MULTISIG}`, { status: 500, body: {} });
  routes.set('GET /config/api/v1/chains/', { status: 200, body: { next: null, results: [] } });
  const r = await cli(SEND);
  assert.equal(r.code, 5, r.stdout);
  const hash = postedHash();
  const { message } = r.out.error;
  assert.ok(message.includes(`  safeTxHash: ${hash}\n  Check: GET ${MULTISIG}/${hash}\n`), message);
  assert.ok(!message.includes('Safe{Wallet}:'), message);
});

test('in text mode an unknown outcome and a failed read-back keep their lines', async () => {
  // The "Retry after" line holds the time of the run.
  const stamp = (text: string) => text.replace(/\(\d{4}-\d\d-\d\dT[\d:]+Z\)/g, '(T)');
  const cases: [Route, Route, string][] = [
    [{ status: 500, body: {} }, { status: 404 }, '\n  200: it is proposed. 404: it is not.\n'],
    [{ status: 409 }, { status: 429, headers: { 'retry-after': '120' } }, '\n429 Too Many'],
  ];
  for (const [post, byHash, line] of cases) {
    routes.set(`POST ${MULTISIG}`, post);
    routes.set('GET *', byHash);
    const { message } = (await cli(SEND)).out.error;
    assert.ok(message.includes(line), message);
    const text = await runCli([...BASE, '--yes'], AS_DELEGATE);
    assert.ok(stamp(text.stderr).endsWith(`\nsafe: ${stamp(message)}\n`), text.stderr);
  }
});

test('after an unknown outcome, the printed rerun gives exists or refuses another tx', async () => {
  routes.set(`POST ${MULTISIG}`, { status: 504, body: {} });
  const first = await cli(SEND);
  const hash = postedHash();
  const printed = /--nonce \d+ --expect-hash 0x[0-9a-f]{64}/.exec(first.out.error.message);
  const rerun = printed?.[0].split(' ') ?? [];
  assert.deepEqual([first.code, rerun], [5, ['--nonce', '5', '--expect-hash', hash]]);
  routes.set(`GET ${MULTISIG}/queue`, { status: 200, body: { results: [{ nonce: '5' }] } });
  const plain = (await cli(DRY_RUN)).out.data;
  assert.deepEqual([plain.request.body.nonce, plain.safeTxHash === hash], [6, false]);
  routes.set(AT_NONCE_5, { status: 200, body: { count: 1, results: [{ nonce: '5' }] } });
  routes.set(`POST ${MULTISIG}`, { status: 409, body: { detail: 'exists' } });
  routes.set('GET *', () => ({ status: 200, body: stored(firstPost().body) }));
  const again = await cli([...SEND, ...rerun]);
  const [, second] = posts();
  assert.ok(second, again.stdout);
  assert.deepEqual([again.code, again.out.data.mode, JSON.parse(second.body).nonce,
    stored(second.body).safeTxHash], [0, 'exists', 5, hash]);
  const other = await cli([...SEND, '--value', '1', ...rerun]);
  assert.deepEqual([other.code, other.out.error.code, posts().length], [2, 'refused', 2]);
});

test('a sent proposal: its JSON, the signature of the delegate, and the warnings', async () => {
  routes.set(AT_NONCE_5, { status: 200, body: { count: 1, results: [] } });
  const r = await cli(SEND);
  assert.equal(r.code, 0, r.stderr);
  const { data } = r.out;
  assert.deepEqual(Object.keys(data), SENT_KEYS);
  assert.deepEqual([data.mode, data.safeTxHash, data.proposedBy, data.confirmations,
    data.confirmationsRequired, data.link], ['sent', postedHash(), DELEGATE, 0, 2,
    linkTo(postedHash())]);
  const { signatures, originName } = JSON.parse(firstPost().body);
  assert.equal(await recoverAddress({ hash: postedHash(), signature: signatures[0] }), DELEGATE);
  assert.equal(originName, `safe-cli/${VERSION}`);
  assert.doesNotMatch(r.stderr, /WARNING/);
  routes.set(AT_NONCE_5, { status: 200, body: { results: [] } });
  assert.doesNotMatch((await cli(SEND)).stderr, /WARNING/, 'a listing without count is 0');
  const other = `0x${'ee'.repeat(32)}`;
  routes.set(`POST ${MULTISIG}`,
    { status: 201, body: { safeTxHash: other, nonce: '99', confirmations: [] } });
  routes.set(AT_NONCE_5, { status: 500, body: {} });
  clearSeen();
  const m = await cli(SEND);
  assert.equal(m.code, 0, m.stderr);
  assert.ok(m.stderr.includes(`safe: WARNING the service returned safeTxHash ${other}, not ` +
    `${postedHash()}. Check the proposal in Safe{Wallet} before anyone confirms it.\n`), m.stderr);
  assert.match(m.stderr, /\nsafe: could not list the proposals with nonce 5: HTTP 500 after/);
  routes.set(AT_NONCE_5, { status: 429, headers: { 'retry-after': '120' }, body: {} });
  assert.match((await cli(SEND)).stderr, new RegExp('\\nsafe: could not list the proposals ' +
    'with nonce 5: 429 Too Many Requests after 1 attempt\\(s\\): rate limited\\.\\n' +
    'Retry-After: 120\\n'));
});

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

const listReads = () => seen.filter((s) => s.url.startsWith('/config/api/v1/chains/?')).length;

test('--chain reads the chain list once, also with --from-file; a list that fails or hangs ' +
  'leaves the simulation not run and refuses nothing', { timeout: 60_000 }, async () => {
  const file = join(DIR, 'two-calls.json');
  writeFileSync(file, JSON.stringify({ chainId: String(CHAIN_ID), transactions: [
    { to: TO, value: '0', data: '0x' }, { to: TO, value: '1', data: '0x' }] }));
  const batch = await cli(['tx', 'propose', '--chain', 'local', '--safe', SAFE, '--from-file',
    file, '--note', 'rent', '--dry-run', '--json']);
  assert.deepEqual([batch.code, batch.out.data.request.body.operation,
    batch.out.data.summary.at(-1), listReads()], [0, 1, 'Simulation: success, 3365 gas', 1],
  batch.stderr);
  for (const list of [{ status: 500, body: {} }, { status: 200, hang: true }]) {
    routes.set('GET /config/api/v1/chains/', list);
    clearSeen();
    const r = await cli(SEND);
    assert.deepEqual([r.code, r.out.data.mode, r.out.data.link, listReads()],
      [0, 'sent', null, 1], r.stderr);
    assert.match(r.out.data.summary.at(-1),
      /^Simulation: not run: no public RPC: no chain list from the Safe Config Service/);
    assert.match(r.stderr, /\nsafe: WARNING local: the simulation did not run: /);
  }
});
