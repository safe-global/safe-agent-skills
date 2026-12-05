import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recoverAddress } from 'viem';
import { VERSION } from '../src/version.ts';
import {
  AS_DELEGATE, DELEGATE, MULTISIG, clearSeen, posts, routes, runCli, seen, stored,
} from './stub.ts';
import type { Route } from './stub.ts';
import {
  AT_NONCE_5, BASE, DRY_RUN, SEND, cli, firstPost, linkTo, postedHash,
} from './tx-propose-helpers.ts';

const SENT_KEYS = ['mode', 'safeTxHash', 'nonce', 'proposer', 'proposedVia', 'proposedBy',
  'originName', 'notes', 'confirmations', 'confirmationsRequired', 'summary', 'risks', 'link'];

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
