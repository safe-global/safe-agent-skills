import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync }
  from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getAddress, hashTypedData, recoverTypedDataAddress, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { PrivateKeyAccount } from 'viem/accounts';
import { COMMANDS, ask, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { delegateTypedData, totpAt } from '../src/delegate.ts';
import {
  AS_DELEGATE, CHAIN_ID, DELEGATE, DELEGATES, DIR, OWNER, OWNER_KEY, SAFE, clearSeen, routes,
  runCli, seen, serviceEnv,
} from './stub.ts';
import type { Reply, Route, Seen } from './stub.ts';

const SCOPE = ['--chain', 'local', '--safe', SAFE];
const ABOUT = '/api/v1/about/ethereum-rpc/';
const STRANGER = privateKeyToAccount(generatePrivateKey());
// A mixed-case address with a wrong EIP-55 checksum.
const TYPO = '0x969A68ec8eD50C4935Dee71878B510c78D2a8aF6';
const ROW = { safe: SAFE, delegate: DELEGATE, delegator: OWNER.address,
  chainId: String(CHAIN_ID), label: 'test' };
const LISTED = { delegate: DELEGATE, delegator: OWNER.address, label: 'test', chainId: CHAIN_ID,
  safe: SAFE, delegatorIsOwner: true };
const READ_BACK = `${DELEGATES}?safe=${SAFE}&delegate=${DELEGATE}&limit=100`;
const REMOVE = ['proposer', 'remove', ...SCOPE, '--delegator', OWNER.address];
// hashTypedData of the --all-chains typed data below, checked by hand-written EIP-712 encoding.
const PINNED = '0xc76b3679af9eef1891d04fd6f8f981713b85549e7df650b5b42cfc8c1aba4c15';

type Signing = { chainId?: number; delegate?: Address; hours?: number; signer?: PrivateKeyAccount };

/** An owner signature of the add typed data for this hour, or `hours` from it. */
const sign = (o: Signing = {}) => (o.signer ?? OWNER).signTypedData(delegateTypedData(
  o.delegate ?? DELEGATE, totpAt(Date.now() / 1000) + (o.hours ?? 0), o.chainId ?? CHAIN_ID, SAFE));

const add = (signature: string, ...more: string[]) => ['proposer', 'add', ...SCOPE,
  '--delegator', OWNER.address, '--signature', signature, ...more];

const sent = (method: string) => seen.filter((s) => s.method === method);

function bodyOf(method: string) {
  const [request] = sent(method);
  assert.ok(request, `no ${method}`);
  return JSON.parse(request.body);
}

/** Runs the CLI with --json and parses its one stdout line. */
async function cli(args: string[], env: Record<string, string> = AS_DELEGATE) {
  const r = await runCli([...args, '--json'], env);
  assert.match(r.stdout, /^[^\n]+\n$/, r.stderr);
  return { ...r, out: JSON.parse(r.stdout) };
}

/** Runs main() as in a terminal; answer is what the user types, [] for the end of the input. */
async function inTerminal(args: string[], answer: string[]) {
  let stderr = '';
  const screen = new PassThrough().on('data', (chunk: Buffer) => { stderr += String(chunk); });
  const io: Io = { isTTY: true, out: () => {}, err: (text) => { stderr += text; },
    confirm: (question) => ask(question, Readable.from(answer), screen) };
  const env = { ...serviceEnv(), ...AS_DELEGATE };
  Object.assign(process.env, env);
  const statusLines = mock.method(process.stderr, 'write', () => true);
  try {
    const code = await main(args, COMMANDS, io);
    return { code, stderr };
  } finally {
    statusLines.mock.restore();
    for (const name of Object.keys(env)) delete process.env[name];
  }
}

/** The proposer key signs its removal in this hour or, if the hour changed, the previous one. */
async function removedBy(signature: Hex, chainId: number) {
  const now = totpAt(Date.now() / 1000);
  return Promise.all([now, now - 1].map((totp) => recoverTypedDataAddress(
    { ...delegateTypedData(DELEGATE, totp, chainId, SAFE, 'delete'), signature })));
}

test('new-key: a new 0600 key file, a 0700 directory, the address only; it never replaces',
  async () => {
    const parent = join(DIR, 'home', '.safe-agent');
    const [out, second] = [join(parent, 'delegate.key'), join(parent, 'second.key')];
    const made = await cli(['proposer', 'new-key', '--out', out], {});
    const key = readFileSync(out, 'utf8').trim() as Hex;
    const address = privateKeyToAccount(key).address;
    assert.deepEqual([made.code, made.out.data], [0, { address }]);
    assert.deepEqual([statSync(parent).mode & 0o777, statSync(out).mode & 0o777], [0o700, 0o600]);
    const text = await runCli(['proposer', 'new-key', '--out', second], {});
    const other = readFileSync(second, 'utf8').trim() as Hex;
    assert.deepEqual([text.stdout, text.stderr], [`${privateKeyToAccount(other).address}\n`, '']);
    const again = await cli(['proposer', 'new-key', '--out', out], {});
    assert.deepEqual([again.code, again.out.error], [2, { code: 'refused', message: `${out} ` +
      'exists. An existing key file is never replaced: choose another --out path.' }]);
    assert.equal(readFileSync(out, 'utf8').trim(), key);
    for (const r of [made, text, again]) {
      for (const k of [key, other]) assert.ok(!(r.stdout + r.stderr).includes(k.slice(2)));
    }
    const shared = join(DIR, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    assert.equal((await cli(['proposer', 'new-key', '--out', join(shared, 'k')], {})).code, 0);
    assert.equal(statSync(shared).mode & 0o777, 0o755);
    assert.equal(seen.length, 0);
  });

test('typed-data: the proposer from the key or --delegate; --all-chains signs chainId 0',
  async () => {
    const r = await cli(['proposer', 'typed-data', ...SCOPE]);
    assert.equal(r.code, 0, r.stderr);
    const { typedData, ...rest } = r.out.data;
    const totp: number = typedData.message.totp;
    assert.ok([0, 1].includes(totpAt(Date.now() / 1000) - totp), String(totp));
    assert.deepEqual(rest, { delegate: DELEGATE, chainId: CHAIN_ID, safe: SAFE,
      deadline: (totp + 2) * 3600 });
    assert.deepEqual([typedData.primaryType, typedData.domain, typedData.message], ['Delegate',
      { name: 'Safe Queue Service', version: '1.0', chainId: CHAIN_ID, safe: SAFE },
      { delegateAddress: DELEGATE, totp, action: 'add' }]);
    const all = await cli(['proposer', 'typed-data', ...SCOPE, '--delegate', STRANGER.address,
      '--all-chains'], {});
    const { data } = all.out;
    assert.deepEqual([data.delegate, data.chainId, data.typedData.domain.chainId],
      [STRANGER.address, 0, 0]);
    assert.deepEqual(seen.map((s) => s.url), [ABOUT], '--all-chains reads nothing');
    const text = await runCli(['proposer', 'typed-data', ...SCOPE], AS_DELEGATE);
    const at = text.stdout.lastIndexOf('\nSign with');
    const shown = JSON.parse(text.stdout.slice(0, at));
    assert.equal(text.stdout.slice(0, at), JSON.stringify(shown, null, 2));
    assert.deepEqual([shown.types, shown.domain], [typedData.types, typedData.domain]);
    const shownTotp: number = shown.message.totp;
    const until = new Date((shownTotp + 2) * 3600_000).toISOString()
      .replace('.000Z', 'Z');
    assert.equal(text.stdout.slice(at + 1), 'Sign with eth_signTypedData_v4 as an owner of ' +
      `${SAFE}. Valid until ${until}.\n`);
    const both = await cli(['proposer', 'typed-data', ...SCOPE, '--delegate', DELEGATE,
      '--key-file', 'k']);
    assert.deepEqual([both.code, both.out.error], [2, { code: 'usage',
      message: '--delegate and --key-file both name the proposer: give one' }]);
  });

test('the typed data for every chain hashes to a pinned EIP-712 hash', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 1, 12, 34, 56) });
  let stdout = '';
  const io: Io = { isTTY: false, out: (text) => { stdout += text; }, err: () => {},
    confirm: () => Promise.resolve(false) };
  try {
    const code = await main(['proposer', 'typed-data', '--chain', 'sep', '--safe', SAFE,
      '--delegate', getAddress(`0x${'d1'.repeat(20)}`), '--all-chains', '--json'], COMMANDS, io);
    assert.equal(code, 0, stdout);
  } finally {
    mock.timers.reset();
  }
  const { data } = JSON.parse(stdout);
  assert.deepEqual([data.typedData.message.totp, data.deadline], [498924, 1796133600]);
  assert.equal(hashTypedData(data.typedData), PINNED);
});

test('add checks the signature, then the owners, then registers and reads back', async () => {
  const signature = await sign();
  const r = await cli([...add(signature), '--yes']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out.data, { mode: 'registered', rows: [LISTED] });
  assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), [`GET ${ABOUT}`,
    `GET /api/v1/safes/${SAFE}/`, `POST ${DELEGATES}`, `GET ${READ_BACK}`]);
  assert.deepEqual(bodyOf('POST'), { delegate: DELEGATE, delegator: OWNER.address, signature,
    label: 'safe-cli', chainId: CHAIN_ID, safe: SAFE });
  assert.ok(r.stderr.includes(`safe: summary\n  Proposer: ${DELEGATE}\n  Safe: ${SAFE}\n  Chain: ` +
    `local (${CHAIN_ID})\n  Owner: ${OWNER.address}\n  Label: safe-cli\n`), r.stderr);
  const v = Number.parseInt(signature.slice(-2), 16) - 27;
  clearSeen();
  const low = await cli([...add(`${signature.slice(0, -2)}0${v}`), '--yes']);
  assert.deepEqual([low.code, bodyOf('POST').signature], [0, signature], 'v 0/1 is sent as 27/28');
});

test('a registration that the read-back does not show gets a warning', async () => {
  const signature = await sign();
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [] } });
  const r = await cli([...add(signature), '--yes']);
  assert.deepEqual([r.code, r.out.data], [0, { mode: 'registered', rows: [] }]);
  const check = 'Check with: safe proposer list --chain local --safe ' +
    `${SAFE} --delegate ${DELEGATE}`;
  assert.ok(r.stderr.includes(`safe: WARNING the read-back shows no registration of ${DELEGATE}` +
    `. ${check}\n`), r.stderr);
  routes.set(`GET ${DELEGATES}`, { status: 200, body: 'not an object' });
  const bad = await cli([...add(signature), '--yes']);
  assert.deepEqual([bad.code, bad.out.error.message], [5, 'the service holds the registration, ' +
    `but the read-back failed. ${check}\nthe service gave no list of the registrations of this ` +
    'Safe: the HTTP 200 body has no results array']);
});

test('--all-chains: the owner signs the typed-data output; the body has chainId 0', async () => {
  const typed = await cli(['proposer', 'typed-data', ...SCOPE, '--all-chains']);
  const signature = await OWNER.signTypedData(typed.out.data.typedData);
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [{ ...ROW, chainId: null }] } });
  const label = '\u{1F600}'.repeat(50);
  const r = await cli([...add(signature, '--all-chains', '--label', label), '--yes']);
  assert.deepEqual([r.code, r.out.data], [0,
    { mode: 'registered', rows: [{ ...LISTED, chainId: null }] }]);
  assert.deepEqual(bodyOf('POST'), { delegate: DELEGATE, delegator: OWNER.address, signature,
    label, chainId: 0, safe: SAFE });
  const text = await runCli([...add(signature, '--all-chains'), '--yes'], AS_DELEGATE);
  assert.equal(text.stdout, `${DELEGATE} by ${OWNER.address} on every chain, label "test"\n` +
    `Registered: ${DELEGATE} may propose to ${SAFE} on every chain. It has no expiry: safe ` +
    'proposer remove ends it.\n');
});

test('a signature that the service would refuse is refused before the owner check', async () => {
  const left = 3_600_000 - (Date.now() % 3_600_000);
  if (left < 20_000) await sleep(left);
  const recovers = (address: string) => new RegExp(`it recovers to ${address}\\)\\. Nothing was`);
  const cases: [string, Hex, string[], RegExp][] = [
    ['another delegate', await sign({ delegate: STRANGER.address }), [],
      new RegExp(`^the signature does not recover to ${OWNER.address} for this delegate, Safe`)],
    ['another signer', await sign({ signer: STRANGER }), [], recovers(STRANGER.address)],
    ['one chain, sent for every chain', await sign(), ['--all-chains'],
      new RegExp(`Sign the output of "safe proposer typed-data --chain local --safe ${SAFE} ` +
        `--delegate ${DELEGATE} --all-chains" with ${OWNER.address}\\.$`)],
    ['every chain, sent for one chain', await sign({ chainId: 0 }), [],
      new RegExp(`--delegate ${DELEGATE}" with`)],
    ['the next hour', await sign({ hours: 1 }), [],
      /^the signature is for the next UTC hour .* Check the system clock/],
    ['two hours ago', await sign({ hours: -2 }), [], /^the signature expired at \S+Z\. Nothing/],
  ];
  for (const [name, signature, more, message] of cases) {
    clearSeen();
    const r = await cli([...add(signature, ...more), '--yes']);
    assert.deepEqual([r.code, r.out.error.code], [2, 'refused'], name);
    assert.match(r.out.error.message, message, name);
    assert.deepEqual(seen.map((s) => s.url), [ABOUT], name);
  }
  const good = await sign();
  const control = (code: string) =>
    `--label has a control or format character (U+${code}): write plain text`;
  const usage: [string[], string][] = [[add('0x12'), '--signature is 65 bytes of 0x-prefixed hex'],
    [add(good.slice(0, 130)), '--signature is 65 bytes of 0x-prefixed hex'],
    [add(good, '--label', 'x'.repeat(51)), '--label has more than 50 characters'],
    [add(good, '--label', 'ok\nFAKE'), control('000A')],
    [add(good, '--label', 'ok\u202eevil'), control('202E')],
    [add(good, '--label', 'ok\u2028FAKE'), control('2028')],
    [add(good, '--label', 'ok\u2029FAKE'), control('2029')],
    [['proposer', 'typed-data', ...SCOPE, '--delegate', TYPO],
      `--delegate: ${TYPO} is not a valid address (wrong EIP-55 checksum?)`]];
  clearSeen();
  for (const [args, message] of usage) {
    const r = await cli([...args, '--yes']);
    assert.deepEqual([r.code, r.out.error], [2, { code: 'usage', message }]);
  }
  assert.equal(seen.length, 0);
});

test('add refuses a delegator that does not own the Safe, and a proposer key that owns it',
  async () => {
    const stranger = await cli(['proposer', 'add', ...SCOPE, '--delegator', STRANGER.address,
      '--signature', await sign({ signer: STRANGER }), '--yes']);
    assert.deepEqual([stranger.code, stranger.out.error], [2, { code: 'refused', message:
      `${STRANGER.address} is not an owner of ${SAFE} on local (owners: ${OWNER.address}). ` +
      'Nothing was sent. Sign with one of these owners.' }]);
    const file = join(DIR, 'owner.key');
    writeFileSync(file, `${OWNER_KEY}\n`, { mode: 0o600 });
    const owner = await cli([...add(await sign({ delegate: OWNER.address }), '--key-file', file),
      '--yes'], {});
    assert.deepEqual([owner.code, owner.out.error], [2, { code: 'refused', message: 'the ' +
      `proposer ${OWNER.address} is an owner of the Safe. A proposer key must not own the Safe; ` +
      'owners use Safe{Wallet}. Nothing was sent.' }]);
    assert.equal(sent('POST').length, 0);
    assert.equal(seen.filter((s) => s.url === `/api/v1/safes/${SAFE}/`).length, 2);
  });

test('no code path of src/ reads an owner key', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(join(src, file), 'utf8');
    for (const word of ['--owner-key', 'owner-key-env', 'TEST_OWNER_KEY']) {
      assert.ok(!text.includes(word), `src/${file} has ${word}`);
    }
  }
});

test('every outcome of the registration POST and of the read-back', async (t) => {
  const signature = await sign();
  const rows: Route = { status: 200, body: { results: [ROW] } };
  const later = { 'retry-after': '120' };
  const check = 'Check with: safe proposer list --chain local --safe ' +
    `${SAFE} --delegate ${DELEGATE}`;
  const unknown = `the outcome is unknown: the service may have stored the registration. ${check}` +
    '\n';
  const unread = `the service holds the registration, but the read-back failed. ${check}\n`;
  const clock = 'The signature passed the local check, so the clocks probably differ. Check ' +
    'the system clock, and sign again after the hour starts.';
  // name, POST reply, read-back reply, exit code, mode or error code, start of the message
  const cases: [string, Route, Route, number, string, string][] = [
    ['201', { status: 201 }, rows, 0, 'registered', ''],
    ['409', { status: 409, body: { detail: 'exists' } }, rows, 0, 'exists', ''],
    ['422', { status: 422, body: { signature: ['bad'] } }, rows, 4, 'rejected',
      'registration refused: HTTP 422 after 1 attempt(s). Rejected: the response body says why. ' +
      `{"signature":["bad"]} ${clock}`],
    ['400', { status: 400, body: { label: ['long'] } }, rows, 4, 'rejected',
      'registration refused: HTTP 400 after 1 attempt(s). Rejected: the response body says why. ' +
      '{"label":["long"]}'],
    ['429', { status: 429, headers: later, body: {} }, rows, 3, 'rate_limited', '429 Too Many'],
    ['500', { status: 500, body: {} }, rows, 5, 'server_error', unknown],
    ['dropped connection', { status: 0 }, rows, 5, 'network_error', unknown],
    ['201, read-back 500', { status: 201 }, { status: 500 }, 5, 'server_error', unread],
    ['201, read-back 429', { status: 201 }, { status: 429, headers: later }, 3, 'rate_limited',
      unread],
  ];
  for (const [name, post, readBack, code, outcome, message] of cases) {
    await t.test(name, async () => {
      routes.set(`POST ${DELEGATES}`, post);
      routes.set(`GET ${DELEGATES}`, readBack);
      clearSeen();
      const r = await cli([...add(signature), '--yes']);
      const { data, error } = r.out;
      const ok: boolean = r.out.ok;
      assert.deepEqual([r.code, ok ? data.mode : error.code], [code, outcome], r.stdout);
      assert.ok(ok ? data.rows.length === 1 : error.message.startsWith(message), error?.message);
      if (outcome === 'rejected') assert.equal(error.message, message);
      assert.equal(sent('POST').length, 1);
      assert.equal(seen.some((s) => s.url === READ_BACK), ok || message === unread, 'read-back');
    });
  }
});

test('in text mode a failed read-back of add keeps the lines of the 429', async () => {
  routes.set(`GET ${DELEGATES}`, { status: 429, headers: { 'retry-after': '120' } });
  const args = [...add(await sign()), '--yes'];
  const { message } = (await cli(args)).out.error;
  assert.ok(message.includes('\n429 Too Many Requests'), message);
  const text = await runCli(args, AS_DELEGATE);
  // The "Retry after" line holds the time of the run.
  const stamp = (s: string) => s.replace(/\(\d{4}-\d\d-\d\dT[\d:]+Z\)/g, '(T)');
  assert.ok(stamp(text.stderr).endsWith(`safe: ${stamp(message)}\n`), text.stderr);
});

test('list keeps this Safe or every Safe, on this chain or every chain; it marks non-owners',
  async () => {
    const other = getAddress(`0x${'6b'.repeat(20)}`);
    const all = [ROW, { ...ROW, label: 'all\nFAKE', chainId: null }, { ...ROW, chainId: '1' },
      { ...ROW, safe: other }, { ...ROW, safe: null, label: null, chainId: null },
      { ...ROW, safe: null, chainId: '1' },
      { ...ROW, delegator: STRANGER.address, label: 'old', chainId: null },
      { ...ROW, safe: null, delegator: STRANGER.address, chainId: null }];
    // As the service: a chainId filter is an exact match, so it drops the rows for every chain.
    routes.set(`GET ${DELEGATES}`, (request: Seen) => {
      const chainId = new URL(request.url, 'http://stub').searchParams.get('chainId');
      const results = all.filter((row) => chainId === null || row.chainId === chainId);
      return { status: 200, body: { results } };
    });
    const r = await cli(['proposer', 'list', ...SCOPE], {});
    assert.deepEqual(r.out.data, { rows: [LISTED,
      { ...LISTED, label: 'all\nFAKE', chainId: null },
      { ...LISTED, delegator: STRANGER.address, label: 'old', chainId: null,
        delegatorIsOwner: false },
      { ...LISTED, safe: null, label: null, chainId: null }], complete: true });
    await cli(['proposer', 'list', ...SCOPE, '--delegate', DELEGATE], {});
    const byOwner = `${DELEGATES}?delegator=${OWNER.address}`;
    assert.deepEqual(sent('GET').map((s) => s.url).filter((url) => url.startsWith(DELEGATES)),
      [`${DELEGATES}?safe=${SAFE}&limit=100`, `${byOwner}&limit=100`, READ_BACK,
        `${byOwner}&delegate=${DELEGATE}&limit=100`]);
    const text = await runCli(['proposer', 'list', ...SCOPE]);
    const by = `${DELEGATE} by`;
    assert.equal(text.stdout, `${by} ${OWNER.address} on chain ${CHAIN_ID}, label "test"\n` +
      `${by} ${OWNER.address} on every chain, label "all\\nFAKE"\n` +
      `${by} ${STRANGER.address} on every chain, label "old" (inactive: ${STRANGER.address} is ` +
      `not an owner)\n${by} ${OWNER.address} on every chain, every Safe\n`);
    routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [], next: 'more' } });
    const none = await runCli(['proposer', 'list', ...SCOPE]);
    assert.equal(none.stdout, 'Not every registration was checked.\n');
    for (const what of ['this Safe', `owner ${OWNER.address}`]) {
      assert.ok(none.stderr.includes(`safe: WARNING only 0 registrations of ${what} are read; ` +
        'the service has more.\n'), none.stderr);
    }
    assert.deepEqual((await cli(['proposer', 'list', ...SCOPE], {})).out.data,
      { rows: [], complete: false });
  });

test('list reads the registrations for every Safe of at most 20 owners', async () => {
  const owners = Array.from({ length: 21 },
    (_, i) => getAddress(`0x${(i + 1).toString(16).padStart(40, '0')}`));
  routes.set(`GET /api/v1/safes/${SAFE}/`, { status: 200, body: { owners } });
  const r = await cli(['proposer', 'list', ...SCOPE], {});
  assert.deepEqual(r.out.data, { rows: [{ ...LISTED, delegatorIsOwner: false }],
    complete: false });
  assert.deepEqual(sent('GET').map((s) => s.url).filter((url) => url.includes('delegator=')),
    owners.slice(0, 20).map((owner) => `${DELEGATES}?delegator=${owner}&limit=100`));
  assert.ok(r.stderr.includes('safe: WARNING only the registrations for every Safe of the first ' +
    '20 of 21 owners are read.\n'), r.stderr);
  const text = await runCli(['proposer', 'list', ...SCOPE]);
  assert.ok(text.stdout.endsWith(' is not an owner)\nNot every registration was checked.\n'),
    text.stdout);
});

test('the zero address as --safe, which means every Safe, is a usage error', async () => {
  const zero = ['--chain', 'local', '--safe', zeroAddress];
  const runs = [['proposer', 'typed-data', ...zero, '--all-chains'], ['proposer', 'list', ...zero],
    ['proposer', 'add', ...zero, '--delegator', OWNER.address, '--signature', await sign()],
    ['proposer', 'remove', ...zero, '--delegator', OWNER.address]];
  for (const args of runs) {
    const r = await cli([...args, '--yes']);
    assert.deepEqual([r.code, r.out.error], [2, { code: 'usage', message: '--safe is the zero ' +
      'address, which means every Safe: name one Safe' }], args[1]);
  }
  assert.equal(seen.length, 0);
});

test('remove: the proposer key signs its own removal, for one chain or every chain', async () => {
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [] } });
  for (const [more, chainId] of [[[], CHAIN_ID], [['--all-chains'], 0]] as const) {
    clearSeen();
    const r = await cli([...REMOVE, ...more, '--yes']);
    assert.deepEqual([r.code, r.out.data], [0, { mode: 'removed', delegate: DELEGATE,
      delegator: OWNER.address, chainId, remaining: [], complete: true }], r.stderr);
    const { signature, ...body } = bodyOf('DELETE');
    assert.deepEqual(body, { delegate: DELEGATE, delegator: OWNER.address, chainId, safe: SAFE });
    assert.ok((await removedBy(signature, chainId)).includes(DELEGATE), String(chainId));
    assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), [`GET ${ABOUT}`,
      `GET /api/v1/safes/${SAFE}/`, `DELETE ${DELEGATES}`, `GET ${READ_BACK}`,
      `GET ${DELEGATES}?delegator=${OWNER.address}&delegate=${DELEGATE}&limit=100`]);
  }
});

test('remove names each registration that remains on this chain, also after a 404', async () => {
  routes.set(`GET ${DELEGATES}`, { status: 200,
    body: { results: [{ ...ROW, chainId: null }, { ...ROW, chainId: '1' }] } });
  const command = `safe proposer remove --chain local --safe ${SAFE} --delegator ${OWNER.address}`;
  const warning = `WARNING ${DELEGATE} by ${OWNER.address} on every chain, label "test" remains. ` +
    `Remove it with: ${command} --all-chains`;
  const r = await cli([...REMOVE, '--yes']);
  assert.deepEqual([r.code, r.out.data.remaining], [0, [{ ...LISTED, chainId: null }]], r.stderr);
  assert.ok(r.stderr.endsWith(`safe: ${warning}\n`), r.stderr);
  const text = await runCli([...REMOVE, '--yes'], AS_DELEGATE);
  assert.equal(text.stdout, 'Removed the registration on local, but 1 other registration(s) of ' +
    `${DELEGATE} for ${SAFE} remain.\n`);
  routes.set(`DELETE ${DELEGATES}`, { status: 404, body: { detail: 'Not found.' } });
  const none = await cli([...REMOVE, '--yes']);
  assert.deepEqual([none.code, none.out.error.code], [4, 'rejected']);
  assert.equal(none.out.error.message, `nothing to remove: no registration of ${DELEGATE} by ` +
    `${OWNER.address} for ${SAFE} on local ({"detail":"Not found."}).\n${warning}`);
  assert.deepEqual(none.out.data, { remaining: [{ ...LISTED, chainId: null }], complete: true });
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [ROW] } });
  const all = await cli([...REMOVE, '--all-chains', '--yes']);
  assert.equal(all.code, 4);
  assert.ok(all.out.error.message.endsWith(`\nWARNING ${DELEGATE} by ${OWNER.address} on chain ` +
    `${CHAIN_ID}, label "test" remains. Remove it with: ${command}`), all.out.error.message);
});

test('remove warns about a registration for every Safe, which this CLI cannot remove',
  async () => {
    routes.set(`GET /api/v1/safes/${SAFE}/`, { status: 200,
      body: { owners: [OWNER.address, STRANGER.address] } });
    routes.set(`GET ${DELEGATES}`, (request: Seen) => {
      const by = new URL(request.url, 'http://stub').searchParams.get('delegator');
      const rows = [{ ...ROW, safe: null, delegator: STRANGER.address, chainId: null }];
      return { status: 200, body: { results: by === STRANGER.address ? rows : [] } };
    });
    const remaining = [{ ...LISTED, delegator: STRANGER.address, safe: null, chainId: null }];
    const warning = `WARNING ${DELEGATE} by ${STRANGER.address} on every chain, every Safe, ` +
      `label "test" remains and still lets ${DELEGATE} propose to ${SAFE}. This CLI cannot ` +
      'remove a registration for every Safe.';
    const r = await cli([...REMOVE, '--yes']);
    assert.deepEqual([r.code, r.out.data.remaining, r.out.data.complete], [0, remaining, true],
      r.stderr);
    assert.ok(r.stderr.endsWith(`safe: ${warning}\n`), r.stderr);
    routes.set(`DELETE ${DELEGATES}`, { status: 404, body: { detail: 'Not found.' } });
    const none = await cli([...REMOVE, '--yes']);
    assert.deepEqual([none.code, none.out.data], [4, { remaining, complete: true }]);
    assert.ok(none.out.error.message.endsWith(`.\n${warning}`), none.out.error.message);
  });

test('remove fails when the read-back of the registrations for every Safe fails', async () => {
  routes.set(`GET ${DELEGATES}`, (request: Seen) => (request.url.includes('delegator=')
    ? { status: 500, body: {} } : { status: 200, body: { results: [] } }));
  const r = await cli([...REMOVE, '--yes']);
  assert.deepEqual([r.code, r.out.error.message.split('. Check')[0]],
    [5, 'the service removed the registration, but the read-back failed']);
});

test('a 200 without a results array fails the read-back: {}, [], a string, an empty body',
  async () => {
    const bodies: [string, Reply, string][] = [
      ['{}', { status: 200, body: {} }, 'delegator='],
      ['[]', { status: 200, body: [] }, 'delegator='],
      ['a string', { status: 200, body: '<html>challenge</html>' }, 'delegator='],
      ['an empty body', { status: 200 }, 'delegator='],
      ['{} for this Safe', { status: 200, body: {} }, 'safe=']];
    for (const [name, reply, query] of bodies) {
      routes.set(`GET ${DELEGATES}`, (request: Seen) =>
        (request.url.includes(query) ? reply : { status: 200, body: { results: [] } }));
      const r = await cli([...REMOVE, '--yes']);
      const what = query === 'safe=' ? 'this Safe' : `owner ${OWNER.address}`;
      assert.deepEqual([r.code, r.out.error.code], [5, 'server_error'], name);
      assert.ok(r.out.error.message.startsWith('the service removed the registration, but the ' +
        'read-back failed.'), name);
      assert.ok(r.out.error.message.endsWith(`\nthe service gave no list of the registrations of ${
        what}: the HTTP 200 body has no results array`), r.out.error.message);
    }
  });

test('remove with more than 20 owners never says that the key may no longer propose',
  async () => {
    const owners = Array.from({ length: 21 },
      (_, i) => getAddress(`0x${(i + 1).toString(16).padStart(40, '0')}`));
    routes.set(`GET /api/v1/safes/${SAFE}/`, { status: 200, body: { owners } });
    routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [] } });
    const check = `safe proposer list --chain local --safe ${SAFE} --delegate ${DELEGATE}`;
    const text = await runCli([...REMOVE, '--yes'], AS_DELEGATE);
    assert.deepEqual([text.code, text.stdout], [0, 'Removed the registration on local. Not every ' +
      `registration of the proposer was checked. Check with: ${check}\n`]);
    assert.ok(text.stderr.includes('of the first 20 of 21 owners are read.\n'), text.stderr);
    const r = await cli([...REMOVE, '--yes']);
    assert.deepEqual([r.code, r.out.data.remaining, r.out.data.complete], [0, [], false]);
    routes.set(`DELETE ${DELEGATES}`, { status: 404, body: { detail: 'Not found.' } });
    const none = await cli([...REMOVE, '--yes']);
    assert.deepEqual([none.code, none.out.data], [4, { remaining: [], complete: false }]);
    assert.ok(none.out.error.message.endsWith(').\nNot every registration of the proposer was ' +
      'checked.'), none.out.error.message);
  });

test('remove pages by the rows received: a service that caps limit at 50', async () => {
  routes.set(`GET /api/v1/safes/${SAFE}/`, { status: 200,
    body: { owners: [OWNER.address, STRANGER.address] } });
  const other = (i: number) => ({ ...ROW, safe: getAddress(`0x${(0x9000 + i).toString(16)
    .padStart(40, '0')}`), delegator: STRANGER.address, chainId: null });
  const rows = [...Array.from({ length: 60 }, (_, i) => other(i)),
    { ...ROW, safe: null, delegator: STRANGER.address, chainId: null },
    ...Array.from({ length: 59 }, (_, i) => other(100 + i))];
  routes.set(`GET ${DELEGATES}`, (request: Seen) => {
    const q = new URL(request.url, 'http://stub').searchParams;
    if (q.get('delegator') !== STRANGER.address) return { status: 200, body: { results: [] } };
    const offset = Number(q.get('offset') ?? 0);
    const end = offset + Math.min(Number(q.get('limit')), 50);
    return { status: 200, body: { results: rows.slice(offset, end),
      next: end < rows.length ? `https://elsewhere.example/next?offset=${end}` : null } };
  });
  const r = await cli([...REMOVE, '--yes']);
  assert.deepEqual([r.code, r.out.data.remaining, r.out.data.complete], [0,
    [{ ...LISTED, delegator: STRANGER.address, safe: null, chainId: null }], true], r.stderr);
  const byStranger = `${DELEGATES}?delegator=${STRANGER.address}&delegate=${DELEGATE}&limit=100`;
  assert.deepEqual(sent('GET').map((s) => s.url).filter((url) => url.includes(STRANGER.address)),
    [byStranger, `${byStranger}&offset=50`, `${byStranger}&offset=100`]);
});

test('a cut read is not complete: 5 pages of one owner, or a page with a next but no rows',
  async () => {
    routes.set(`GET /api/v1/safes/${SAFE}/`, { status: 200,
      body: { owners: [OWNER.address, STRANGER.address] } });
    const row = { ...ROW, safe: null, delegator: STRANGER.address, chainId: null };
    // A service that ignores offset: page 1 again, with a next, on the every-Safe read only.
    routes.set(`GET ${DELEGATES}`, (request: Seen) => ({ status: 200,
      body: request.url.includes(`delegator=${STRANGER.address}`)
        ? { results: [row], next: 'more' } : { results: [] } }));
    const r = await cli([...REMOVE, '--yes']);
    assert.deepEqual([r.code, r.out.data.remaining.length, r.out.data.complete], [0, 5, false]);
    assert.ok(r.stderr.includes(`safe: WARNING only 5 registrations of owner ${STRANGER.address} ` +
      'are read; the service has more.\n'), r.stderr);
    const byStranger = `delegator=${STRANGER.address}&delegate=${DELEGATE}&limit=100`;
    assert.deepEqual(sent('GET').map((s) => s.url).filter((url) => url.includes(byStranger))
      .map((url) => url.split(byStranger)[1]), ['', '&offset=1', '&offset=2', '&offset=3',
      '&offset=4']);
    routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [], next: 'more' } });
    clearSeen();
    const cut = await runCli([...REMOVE, '--yes'], AS_DELEGATE);
    assert.equal(cut.code, 0);
    assert.ok(cut.stdout.startsWith('Removed the registration on local. Not every registration'),
      cut.stdout);
    assert.ok(cut.stderr.includes('safe: WARNING only 0 registrations of this Safe are read; the ' +
      'service has more.\n'), cut.stderr);
    assert.deepEqual(sent('GET').map((s) => s.url).filter((url) => url.includes('safe=')),
      [READ_BACK]);
  });

test('a row without a safe key is a malformed answer: remove and list fail', async () => {
  const row = { delegate: DELEGATE, delegator: OWNER.address, chainId: null, label: 'x' };
  routes.set(`GET ${DELEGATES}`, (request: Seen) => ({ status: 200,
    body: { results: request.url.includes('delegator=') ? [row] : [] } }));
  const why = `the service gave a registration of owner ${OWNER.address} whose safe is not an ` +
    'address or null';
  const r = await cli([...REMOVE, '--yes']);
  assert.deepEqual([r.code, r.out.error.code], [5, 'server_error']);
  assert.ok(r.out.error.message.startsWith('the service removed the registration, but the ' +
    'read-back failed.'), r.out.error.message);
  assert.ok(r.out.error.message.endsWith(`\n${why}`), r.out.error.message);
  const listed = await cli(['proposer', 'list', ...SCOPE], {});
  assert.deepEqual([listed.code, listed.out.error], [5, { code: 'server_error', message: why }]);
});

test('a Safe that the Transaction Service does not know on --chain is rejected', async () => {
  routes.set(`GET /api/v1/safes/${SAFE}/`, { status: 404, body: { detail: 'Not found.' } });
  for (const args of [['proposer', 'list', ...SCOPE], REMOVE, add(await sign())]) {
    const r = await cli([...args, '--yes']);
    assert.deepEqual([r.code, r.out.error], [4,
      { code: 'rejected', message: `the Safe ${SAFE} is not known on local` }], args[1]);
  }
  assert.equal(sent('POST').length + sent('DELETE').length, 0);
});

test('remove refuses a proposer key that owns the Safe before it signs', async () => {
  const file = join(DIR, 'owner.key');
  writeFileSync(file, `${OWNER_KEY}\n`, { mode: 0o600 });
  const r = await cli([...REMOVE, '--key-file', file, '--yes'], {});
  assert.deepEqual([r.code, r.out.error], [2, { code: 'refused', message: 'the proposer ' +
    `${OWNER.address} is an owner of the Safe. A proposer key must not own the Safe; owners use ` +
    'Safe{Wallet}. Nothing was signed or sent.' }]);
  assert.equal(sent('DELETE').length, 0);
});

test('remove: a 404 is nothing to remove; a 5xx leaves the outcome unknown', async () => {
  routes.set(`DELETE ${DELEGATES}`, { status: 404, body: { detail: 'Not found.' } });
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [] } });
  const one = await cli([...REMOVE, '--yes']);
  const searched = `${DELEGATE} by ${OWNER.address} for ${SAFE} on`;
  assert.deepEqual([one.code, one.out.error], [4, { code: 'rejected', message: 'nothing to ' +
    `remove: no registration of ${searched} local ({"detail":"Not found."}).` }]);
  const all = await cli([...REMOVE, '--all-chains', '--yes']);
  assert.equal(all.out.error.message, `nothing to remove: no registration of ${searched} every ` +
    'chain ({"detail":"Not found."}).');
  routes.set(`GET ${DELEGATES}`, { status: 500, body: {} });
  const unread = await cli([...REMOVE, '--yes']);
  assert.deepEqual([unread.code, unread.out.error.message.split('. Check')[0]],
    [5, 'the service removed nothing (HTTP 404), but the read-back failed']);
  routes.set(`DELETE ${DELEGATES}`, { status: 500, body: {} });
  const lost = await cli([...REMOVE, '--yes']);
  assert.deepEqual([lost.code, lost.out.error.code], [5, 'server_error']);
  assert.ok(lost.out.error.message.startsWith('the outcome is unknown: the service may have ' +
    `removed the registration. Check with: safe proposer list --chain local --safe ${SAFE} ` +
    `--delegate ${DELEGATE}\n`), lost.out.error.message);
  const text = await runCli([...REMOVE, '--yes'], AS_DELEGATE);
  assert.ok(text.stderr.endsWith(`safe: ${String(lost.out.error.message)}\n`), text.stderr);
});

test('add and remove ask first: only y sends; n and the end of the input refuse', async () => {
  const signature = await sign();
  const question = (verb: string) =>
    `${verb} ${DELEGATE} as a proposer of ${SAFE} on local? [y/N] `;
  const cases: [string[], string[], string, number][] = [[add(signature), ['y\n'], 'POST', 1],
    [add(signature), ['n\n'], 'POST', 0], [add(signature), [], 'POST', 0],
    [REMOVE, ['yes\n'], 'DELETE', 1], [REMOVE, ['n\n'], 'DELETE', 0], [REMOVE, [], 'DELETE', 0]];
  for (const [args, answer, method, writes] of cases) {
    clearSeen();
    const r = await inTerminal(args, answer);
    const label = `${method} ${JSON.stringify(answer)}`;
    assert.deepEqual([r.code, sent(method).length], [writes ? 0 : 2, writes], label);
    const asked = r.stderr.indexOf(question(method === 'POST' ? 'Register' : 'Remove'));
    assert.ok(r.stderr.indexOf(`safe: summary\n  Proposer: ${DELEGATE}\n`) < asked, r.stderr);
    assert.ok(asked > 0, r.stderr);
    const refused = r.stderr.endsWith('safe: not confirmed; nothing was signed or sent\n');
    assert.equal(refused, writes === 0, label);
  }
  const piped = await cli(add(signature));
  assert.deepEqual([piped.code, piped.out.error.code, sent('POST').length], [2, 'refused', 0]);
});
