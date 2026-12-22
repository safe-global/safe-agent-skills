import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { recoverTypedDataAddress } from 'viem';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { delegateTypedData, totpAt } from '../scripts/sign-delegate.ts';
import type { DelegateAction } from '../scripts/sign-delegate.ts';
import {
  AS_DELEGATE, AS_OWNER, CHAIN_ID, DELEGATE, DELEGATES, DIR, OWNER, SAFE, clearSeen, posts, routes,
  run, seen,
} from './stub.ts';
import type { Route } from './stub.ts';

const SUBMIT = ['submit', '--chain', 'local', '--safe', SAFE, '--delegate', DELEGATE];
const ROW = { safe: SAFE, delegate: DELEGATE, delegator: OWNER.address,
  chainId: String(CHAIN_ID), label: 'test' };

/** The signers for this hour and the previous one: the script may have signed before the hour
 * changed. */
async function signersOf(signature: Hex, action: DelegateAction = 'add') {
  const now = totpAt(Date.now() / 1000);
  return Promise.all([now, now - 1].map((totp) => recoverTypedDataAddress(
    { ...delegateTypedData(DELEGATE, totp, CHAIN_ID, SAFE, action), signature })));
}

test('new-key creates a missing parent with mode 0700 and never replaces a key file', async () => {
  const parent = join(DIR, 'home', '.safe-agent');
  const out = join(parent, 'delegate.key');
  const made = await run('sign-delegate.ts', ['new-key', '--out', out]);
  assert.equal(made.code, 0, made.stderr);
  const key = readFileSync(out, 'utf8').trim() as Hex;
  assert.equal(made.stdout.trim(), privateKeyToAccount(key).address);
  assert.ok(!made.stdout.includes(key.slice(2)));
  assert.equal(statSync(parent).mode & 0o777, 0o700);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const again = await run('sign-delegate.ts', ['new-key', '--out', out]);
  assert.equal(again.code, 2);
  assert.match(again.stderr, /exists\. An existing key file is never replaced/);
  assert.equal(readFileSync(out, 'utf8').trim(), key);
  const shared = join(DIR, 'shared');
  mkdirSync(shared);
  chmodSync(shared, 0o755);
  assert.equal((await run('sign-delegate.ts', ['new-key', '--out', join(shared, 'k')])).code, 0);
  assert.equal(statSync(shared).mode & 0o777, 0o755);
});

test('submit registers the delegate for one Safe on one chain, with no expiry', async () => {
  const r = await run('sign-delegate.ts', [...SUBMIT, '--owner-key-env', 'TEST_OWNER_KEY'],
    AS_OWNER);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /Registered: .* The registration has no expiry/);
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].url, DELEGATES);
  const body = JSON.parse(posts()[0].body);
  assert.deepEqual(Object.keys(body).sort(),
    ['chainId', 'delegate', 'delegator', 'label', 'safe', 'signature']);
  assert.deepEqual([body.safe, body.chainId, body.delegator], [SAFE, CHAIN_ID, OWNER.address]);
  assert.ok((await signersOf(body.signature)).includes(OWNER.address));
});

test('submit by a key that does not own the Safe is refused before the POST', async () => {
  routes.set(`GET /api/v1/safes/${SAFE}/`, { status: 200, body: { owners: ['a\nb\u202ec'] } });
  const r = await run('sign-delegate.ts', [...SUBMIT, '--owner-key-env', 'TEST_OWNER_KEY'],
    { TEST_OWNER_KEY: generatePrivateKey() });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /is not an owner of .*\(owners: a\\nb\\u202ec\)\. Nothing was sent/);
  assert.equal(posts().length, 0);
});

test('every outcome of the registration POST, with and without a stored registration',
  async (t) => {
    const rows: Route = { status: 200, body: { results: [ROW] } };
    const none: Route = { status: 200, body: { results: [] } };
    const broken: Route = { status: 500, body: {} };
    const refused = (detail: string): Route => ({ status: 422, body: { detail } });
    // name, POST reply, read-back reply, exit code, stdout, stderr
    const cases: [string, Route, Route, number, string, RegExp][] = [
      ['201', { status: 201 }, rows, 0, JSON.stringify([ROW]), /Registered: /],
      ['201, read-back 500', { status: 201 }, broken, 0, '[]',
        /could not read the[^]*Registered: /],
      ['409', { status: 409, body: { detail: 'exists' } }, rows, 0, JSON.stringify([ROW]),
        /Already registered: /],
      ['409, cut after the headers', { status: 409, cut: true }, rows, 0, JSON.stringify([ROW]),
        /Already registered: /],
      ['409, read-back 500', { status: 409 }, broken, 0, '[]', /could not read[^]*Already regi/],
      ['422, stored', refused('Invalid signature'), rows, 4, '',
        /registration refused: .*Check the system clock/],
      ['422, not stored', refused('Delegate and delegator are the same'), none, 4, '',
        /registration refused: \{"detail":"Delegate and delegator are the same"\}$/m],
      ['422, cut after the headers', { status: 422, cut: true }, rows, 5, '',
        /outcome is unknown/],
      ['301', { status: 301, headers: { location: '/x' } }, rows, 4, '',
        /check the trailing slash[^]*registration refused: /],
      ['400', { status: 400, body: { detail: 'bad' } }, rows, 4, '', /registration refused: /],
      ['403', { status: 403, body: {} }, rows, 4, '', /Check SAFE_API_KEY/],
      ['404', { status: 404, body: {} }, rows, 4, '', /registration refused: /],
      ['429', { status: 429, headers: { 'retry-after': '120' }, body: {} }, rows, 3, '',
        /rate limited/],
      ['500', { status: 500, body: {} }, rows, 5, '', /outcome is unknown/],
      ['502', { status: 502, body: {} }, rows, 5, '', /outcome is unknown/],
      ['dropped connection', { status: 0 }, rows, 5, '', /outcome is unknown/],
    ];
    const query = `${DELEGATES}?delegate=${DELEGATE}&safe=${SAFE}`;
    for (const [name, post, readBack, code, stdout, message] of cases) {
      await t.test(name, async () => {
        routes.set(`POST ${DELEGATES}`, post);
        routes.set(`GET ${DELEGATES}`, readBack);
        clearSeen();
        const r = await run('sign-delegate.ts', [...SUBMIT, '--owner-key-env', 'TEST_OWNER_KEY'],
          AS_OWNER);
        assert.equal(r.code, code, r.stderr);
        assert.equal(r.stdout.trim(), stdout);
        assert.match(r.stderr, message);
        if (code === 3) assert.doesNotMatch(r.stderr, /refused/);
        assert.equal(posts().length, 1);
        const readAfter = seen.some((s) => s.url === query);
        assert.equal(readAfter, name.startsWith('201') || name.startsWith('409'));
      });
    }
  });

test('remove sends a delete signed by the delegate key for this Safe and chain', async () => {
  const r = await run('sign-delegate.ts', ['remove', '--chain', 'local', '--safe', SAFE,
    '--delegator', OWNER.address], AS_DELEGATE);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /Removed: /);
  const removal = seen.filter((s) => s.method === 'DELETE');
  assert.equal(removal.length, 1);
  const body = JSON.parse(removal[0].body);
  assert.deepEqual([body.delegate, body.delegator, body.chainId, body.safe],
    [DELEGATE, OWNER.address, CHAIN_ID, SAFE]);
  assert.ok((await signersOf(body.signature, 'delete')).includes(DELEGATE));
});

const UNKNOWN_REMOVAL =
  /the outcome is unknown: the service may have removed the registration\.$/m;

test('every outcome of the removal DELETE', async (t) => {
  const cases: [string, Route, number, RegExp][] = [
    ['204', { status: 204 }, 0, /Removed: /],
    ['404', { status: 404, body: { detail: 'No matching delegates found' } }, 4,
      /nothing to remove: no registration .* on chain 31337 \({"detail":"No matching dele.*"}\)\./],
    ['404, cut after the headers', { status: 404, cut: true }, 5, /outcome is unknown/],
    ['301', { status: 301, headers: { location: '/x' } }, 4,
      /check the trailing slash[^]*removal refused: /],
    ['422', { status: 422, body: { detail: 'Invalid signature' } }, 4,
      /removal refused: \{"detail":"Invalid signature"\}/],
    ['400', { status: 400, body: { detail: 'bad' } }, 4, /removal refused: /],
    ['403', { status: 403, body: {} }, 4, /Check SAFE_API_KEY[^]*removal refused/],
    ['429', { status: 429, headers: { 'retry-after': '120' }, body: {} }, 3, /rate limited/],
    ['422, control characters', { status: 422, body: { detail: 'a\u202eb\u009bc' } }, 4,
      /removal refused: \{"detail":"a\\u202eb\\x9bc"\}/],
    ['500', { status: 500, body: {} }, 5, UNKNOWN_REMOVAL],
    ['dropped connection', { status: 0 }, 5, UNKNOWN_REMOVAL],
    // More output than api() accepts from the child: it throws after the DELETE was sent.
    ['200 with an oversized body', { status: 200, body: 'x'.repeat(1_200_000) }, 5,
      /outcome is unknown: the service may have removed the registration \(.*ENOBUFS\)\.$/m],
  ];
  for (const [name, reply, code, message] of cases) {
    await t.test(name, async () => {
      routes.set(`DELETE ${DELEGATES}`, reply);
      const r = await run('sign-delegate.ts', ['remove', '--chain', 'local', '--safe', SAFE,
        '--delegator', OWNER.address], AS_DELEGATE);
      assert.equal(r.code, code, r.stderr);
      assert.match(r.stderr, message);
      if (code !== 0) assert.doesNotMatch(r.stderr, /Removed: /);
      if (code === 3 || code === 5) assert.doesNotMatch(r.stderr, /refused/);
    });
  }
});

test('submit sends a signature with v = 0 or 1 as v = 27 or 28', async () => {
  const signature = await OWNER.signTypedData(
    delegateTypedData(DELEGATE, totpAt(Date.now() / 1000), CHAIN_ID, SAFE));
  const low = `${signature.slice(0, -2)}${signature.endsWith('1b') ? '00' : '01'}`;
  const r = await run('sign-delegate.ts', [...SUBMIT, '--delegator', OWNER.address,
    '--signature', low]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(posts()[0].body).signature, signature);
});

test('a mixed-case address with a wrong checksum is refused before any request', async () => {
  const typo = '0x969A68ec8eD50C4935Dee71878B510c78D2a8aF6';
  const runs: [string, string[], string][] = [
    ['sign-delegate.ts', ['submit', '--chain', 'local', '--safe', SAFE, '--delegate', typo,
      '--owner-key-env', 'TEST_OWNER_KEY'], `--delegate: ${typo}`],
  ];
  for (const [script, args, prefix] of runs) {
    const r = await run(script, args, { ...AS_DELEGATE, ...AS_OWNER });
    assert.equal(r.code, 2, prefix);
    assert.ok(r.stderr.includes(`${prefix} is not a valid address (wrong EIP-55 checksum?)`));
  }
  assert.equal(seen.length, 0);
});

test('submit sends no signature from an old hour or from the next hour', async () => {
  const left = 3600 - ((Date.now() / 1000) % 3600);
  if (left < 15) await sleep(left * 1000 + 1000);
  const now = totpAt(Date.now() / 1000);
  const cases: [number, RegExp][] = [[now - 3, /expired at/], [now + 1, /Check the system clock/]];
  for (const [totp, message] of cases) {
    const signature = await OWNER.signTypedData(delegateTypedData(DELEGATE, totp, CHAIN_ID, SAFE));
    const r = await run('sign-delegate.ts',
      [...SUBMIT, '--delegator', OWNER.address, '--signature', signature]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, message);
  }
  assert.equal(posts().length, 0);
});

test('submit handles malformed read-back and uncaught post-write errors safely', async () => {
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: 'not-an-array' } });
  const badList = await run('sign-delegate.ts', [...SUBMIT, '--owner-key-env', 'TEST_OWNER_KEY'],
    AS_OWNER);
  assert.equal(badList.code, 0, badList.stderr);
  assert.equal(badList.stdout.trim(), '[]');
  assert.match(badList.stderr, /could not read the registration back/);

  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [null] } });
  const nullRow = await run('sign-delegate.ts', [...SUBMIT, '--owner-key-env', 'TEST_OWNER_KEY'],
    AS_OWNER);
  assert.equal(nullRow.code, 0, nullRow.stderr);
  assert.equal(nullRow.stdout.trim(), '[]');

  routes.set(`GET ${DELEGATES}`, { status: 200, body: { pad: 'x'.repeat(1_200_000) } });
  const boom = await run('sign-delegate.ts', [...SUBMIT, '--owner-key-env', 'TEST_OWNER_KEY'],
    AS_OWNER);
  assert.equal(boom.code, 5, boom.stderr);
  assert.match(boom.stderr,
    /the outcome is unknown: the service may have stored the registration; do not register again/);
});
