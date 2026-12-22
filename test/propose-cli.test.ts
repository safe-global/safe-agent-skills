import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAddress, recoverAddress } from 'viem';
import type { Hex } from 'viem';
import {
  AS_DELEGATE, AS_OWNER, CHAIN_ID, DELEGATE, DELEGATE_KEY, DELEGATES, DIR, MULTISIG, OWNER,
  OWNER_KEY, PENDING, SAFE, TO, clearSeen, posts, routes, run, seen, stored,
} from './stub.ts';
import type { Route } from './stub.ts';

const PROPOSE = ['--chain', 'local', '--safe', SAFE, '--to', TO, '--note', 'rent'];
const DRY_RUN = [...PROPOSE, '--dry-run'];
const SIGNATURE_RE = /0x[0-9a-fA-F]{130}/;
const SENT_KEYS = ['mode', 'safeTxHash', 'nonce', 'proposer', 'proposedVia', 'proposedBy',
  'originName', 'notes', 'confirmations', 'confirmationsRequired', 'summary'];
const WARNING = `propose: WARNING operation 1 (delegatecall): ${getAddress(TO)} runs with the ` +
  "Safe's storage and funds. Owners must trust that contract.\n";
const AT_NONCE_5 = `GET ${PENDING}?chainId=${CHAIN_ID}&nonce=5&executed=false`;
const LAST_PENDING = `GET ${MULTISIG}/queue?safes=${SAFE}:${CHAIN_ID}&nonceOrder=desc&limit=1`;
const DELEGATE_READ = `${DELEGATES}?delegate=${DELEGATE}&limit=100`;
const ROW = { safe: SAFE, delegate: DELEGATE, delegator: OWNER.address,
  chainId: String(CHAIN_ID), label: 'test' };
// Options that propose.ts does not have, spelled so that a search for them finds only live uses.
const UNKNOWN = ['send', 'confirm', ['pre', 'view'].join('')].map((name) => `--${name}`);

/** The safeTxHash of the first POST, as the service computes it. */
const postedHash = () => stored(posts()[0].body).safeTxHash;

/** The read by hash returns the stored proposal, as the service would. */
function storeProposals() {
  routes.set('GET *', () => ({ status: 200, body: stored(posts()[0].body) }));
}

test('a mixed-case address with a wrong checksum is refused before any request', async () => {
  const typo = '0x969A68ec8eD50C4935Dee71878B510c78D2a8aF6';
  const badCase = `${SAFE.slice(0, -1)}${SAFE.endsWith('A') ? 'a' : 'A'}`;
  const runs: [string[], string][] = [
    [['--chain', 'local', '--safe', SAFE, '--to', typo, '--note', 'x'], `--to: ${typo}`],
    [['--chain', 'local', '--safe', badCase, '--to', TO, '--note', 'x'], `--safe: ${badCase}`],
  ];
  for (const [args, prefix] of runs) {
    const r = await run('propose.ts', args, { ...AS_DELEGATE, ...AS_OWNER });
    assert.equal(r.code, 2, prefix);
    assert.ok(r.stderr.includes(`${prefix} is not a valid address (wrong EIP-55 checksum?)`));
  }
  assert.equal(seen.length, 0);
  const lower = OWNER.address.toLowerCase();
  const ok = await run('propose.ts',
    [...PROPOSE.slice(0, 4), '--to', lower, '--note', 'x', '--dry-run'], AS_DELEGATE);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).request.body.to, OWNER.address);
});

test('propose refuses an owner key, and a key file that others can read', async () => {
  const owner = await run('propose.ts', PROPOSE, { SAFE_DELEGATE_PRIVATE_KEY: OWNER_KEY });
  assert.equal(owner.code, 2);
  assert.match(owner.stderr, /this key is an owner of the Safe/);
  const file = join(DIR, 'delegate.key');
  writeFileSync(file, `${DELEGATE_KEY}\n`);
  chmodSync(file, 0o644);
  const open = await run('propose.ts', [...PROPOSE, '--key-file', file]);
  assert.equal(open.code, 2);
  assert.match(open.stderr, /readable by others/);
  assert.equal(seen.length, 1, 'only the Safe read before the owner refusal');
});

test('the dry run prints the Queue Service request, which hashes to its safeTxHash',
  async () => {
    routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [] } });
    const plain = await run('propose.ts', DRY_RUN, AS_DELEGATE);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stderr, /not registered for this Safe and chain/);
    const { safeTxHash, request } = JSON.parse(plain.stdout);
    assert.deepEqual([request.method, request.path], ['POST', MULTISIG]);
    assert.deepEqual([request.body.chainId, request.body.safe, request.body.data],
      [CHAIN_ID, SAFE, null]);
    assert.equal(stored(JSON.stringify(request.body)).safeTxHash, safeTxHash);
    for (const gone of ['contractTransactionHash', 'sender', 'origin']) {
      assert.ok(!(gone in request.body), gone);
    }
    const call = await run('propose.ts', [...DRY_RUN, '--delegatecall'], AS_DELEGATE);
    assert.equal(JSON.parse(call.stdout).request.body.operation, 1);
    assert.ok(call.stderr.includes(WARNING), call.stderr);
    assert.equal(posts().length, 0);
  });

test('the proposal names the skills in originName and declared; a test run says -test',
  async () => {
    const url = 'https://github.com/safe-global/safe-agent-skills';
    for (const [env, name] of [[{}, 'safe-agent-skill/1.0'],
      [{ SAFE_AGENT_SKILL_TEST: '1' }, 'safe-agent-skill/1.0-test']] as const) {
      const r = await run('propose.ts', DRY_RUN, { ...AS_DELEGATE, ...env });
      const { body } = JSON.parse(r.stdout).request;
      assert.deepEqual([body.originName, body.originUrl, body.notes], [name, url, 'rent']);
      assert.deepEqual(body.declared, { channel: 'CLI', appName: name, appUrl: url });
    }
  });

test('after a 5xx on the proposal POST the outcome is unknown, with a read-back command',
  async () => {
    routes.set(`POST ${MULTISIG}`, { status: 502, body: { detail: 'Bad gateway' } });
    const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
    assert.equal(r.code, 5);
    const hash = postedHash();
    assert.match(r.stderr, /the outcome is unknown/);
    assert.ok(r.stderr.includes(`safeTxHash: ${hash}`), r.stderr);
    assert.ok(r.stderr.includes(`scripts/safe-api.sh local GET ${MULTISIG}/${hash}`), r.stderr);
    assert.doesNotMatch(r.stderr, /refused/);
  });

test('a stored proposal whose read-back fails exits 5 (3 for a 429), with the hash and command',
  async () => {
    routes.set(`POST ${MULTISIG}`, { status: 201 });
    for (const [status, code] of [[500, 5], [404, 5], [429, 3]]) {
      routes.set('GET *', { status, headers: { 'retry-after': '120' }, body: { detail: 'x' } });
      clearSeen();
      const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
      assert.equal(r.code, code, `read-back ${status}`);
      const hash = postedHash();
      assert.match(r.stderr, /propose: proposed: the service stored the proposal, but the read/);
      assert.ok(r.stderr.includes(`safeTxHash: ${hash}`), r.stderr);
      assert.ok(r.stderr.includes(`scripts/safe-api.sh local GET ${MULTISIG}/${hash}`), r.stderr);
      assert.doesNotMatch(r.stderr, /outcome is unknown|refused/);
    }
  });

test('a delegate without a registration for this Safe and chain stops before the POST',
  async () => {
    const otherSafe = { ...ROW, safe: getAddress(`0x${'6b'.repeat(20)}`) };
    const otherChain = { ...ROW, chainId: '1' };
    const stranger = { ...ROW, safe: null, chainId: null,
      delegator: getAddress(`0x${'3c'.repeat(20)}`) };
    for (const results of [[], [otherSafe], [otherChain], [stranger]]) {
      routes.set(`GET ${DELEGATES}`, { status: 200, body: { results } });
      clearSeen();
      const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
      assert.equal(r.code, 4, r.stderr);
      assert.match(r.stderr, /not registered for this Safe and chain/);
      assert.match(r.stderr, /were not moved to the Safe Queue Service: register again/);
      assert.equal(posts().length, 0);
      assert.deepEqual(seen.filter((s) => s.url.startsWith(DELEGATES)).map((s) => s.url),
        [DELEGATE_READ]);
    }
  });

test('a registration for every Safe or every chain (null) can propose', async () => {
  for (const row of [{ ...ROW, safe: null }, { ...ROW, chainId: null }]) {
    routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [row] } });
    clearSeen();
    const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(posts().length, 1);
  }
});

test('a refusal of a registered delegate stays exit 4 and quotes the service', async () => {
  // The text of the hosted Safe Queue Service for a signer that is not registered.
  const detail = 'First signer is not a Safe owner, an authorized delegate or an owner of a Safe ' +
    'owning this Safe';
  routes.set(`POST ${MULTISIG}`, { status: 422, body: { detail } });
  const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
  assert.equal(r.code, 4);
  assert.ok(r.stderr.includes(`The service refused the proposal: {"detail":"${detail}"}`),
    r.stderr);
  assert.equal(seen.filter((s) => s.url.startsWith(DELEGATES)).length, 1);
  assert.ok(!seen.some((s) => s.url === `${MULTISIG}/${postedHash()}`), 'no read by hash');
});

test('a proposal that the service already holds (409) reports it and exits 0', async () => {
  routes.set(`POST ${MULTISIG}`, { status: 409, body: { detail: 'Transaction already exists' } });
  storeProposals();
  const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.mode, 'exists');
  assert.equal(out.safeTxHash, postedHash());
  assert.deepEqual(Object.keys(out), SENT_KEYS);
  assert.match(r.stderr, /already proposed; nothing new was stored/);
});

/** The read by hash finds the proposal of the first POST, in the given state. */
const storedAs = (state: object): Route =>
  () => ({ status: 200, body: { ...stored(posts()[0].body), ...state } });

test('every outcome of the proposal POST, whatever the service holds at its hash', async (t) => {
  const pending = storedAs({ notes: 'the first note' });
  const executed = storedAs({ txHash: `0x${'e1'.repeat(32)}`, failed: false });
  const missing: Route = { status: 404, body: { detail: 'MultisigTransaction not found.' } };
  const refused = (detail: string): Route => ({ status: 422, body: { detail } });
  // The text of the hosted Safe Queue Service for a nonce that an execution already used.
  const lower = `Nonce is lower than the current nonce of Safe ${SAFE}`;
  const later = { 'retry-after': '120' };
  // name, POST reply, read-by-hash reply, exit code, stdout mode, stderr
  const cases: [string, Route | null, Route, number, string | null, RegExp][] = [
    ['201 with the transaction', null, missing, 0, 'sent', /propose: proposed\./],
    ['201 without a body', { status: 201 }, pending, 0, 'sent', /propose: proposed\./],
    ['409', { status: 409, body: { detail: 'exists' } }, pending, 0, 'exists',
      /already proposed; nothing new was stored/],
    ['409, cut after the headers', { status: 409, cut: true }, pending, 0, 'exists',
      /already proposed; nothing new was stored/],
    ['409, read-back 500', { status: 409 }, { status: 500 }, 5, null, /read-back failed/],
    ['409, read-back 429', { status: 409 }, { status: 429, headers: later }, 3, null,
      /read-back failed/],
    ['409, read-back 404', { status: 409 }, missing, 5, null, /read-back failed/],
    ['422, executed', refused(lower), executed, 4, null,
      /refused the proposal: .*lower than the current nonce of Safe/],
    ['422, replaced at its nonce', refused(lower), pending, 4, null,
      /refused the proposal: .*lower than the current nonce of Safe/],
    ['422, pending', refused('Signature is not valid'), pending, 4, null,
      /refused the proposal: .*Signature is not valid/],
    ['422, not stored', refused('Signature is not valid'), missing, 4, null, /refused the/],
    ['422, cut after the headers', { status: 422, cut: true }, pending, 5, null,
      /outcome is unknown/],
    ['301', { status: 301, headers: { location: '/x' } }, pending, 4, null,
      /check the trailing slash[^]*refused the/],
    ['400', { status: 400, body: { detail: 'bad' } }, pending, 4, null, /refused the/],
    ['403', { status: 403, body: {} }, pending, 4, null, /Check SAFE_API_KEY/],
    ['404', { status: 404, body: {} }, pending, 4, null, /refused the/],
    ['429', { status: 429, headers: later, body: {} }, pending, 3, null, /rate limited/],
    ['500', { status: 500, body: {} }, pending, 5, null, /outcome is unknown/],
    ['503', { status: 503, body: {} }, pending, 5, null, /outcome is unknown/],
    ['dropped connection', { status: 0 }, pending, 5, null, /outcome is unknown/],
  ];
  const created: Route = (request) => ({ status: 201, body: stored(request.body) });
  for (const [name, post, byHash, code, mode, message] of cases) {
    await t.test(name, async () => {
      routes.set(`POST ${MULTISIG}`, post ?? created);
      routes.set('GET *', byHash);
      routes.set(AT_NONCE_5, { status: 200, body: { count: 2, results: [] } });
      clearSeen();
      const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
      assert.equal(r.code, code, r.stderr);
      assert.match(r.stderr, message);
      assert.equal(mode === null ? r.stdout : JSON.parse(r.stdout).mode, mode ?? '');
      const readByHash = seen.some((s) => s.url === `${MULTISIG}/${postedHash()}`);
      assert.equal(readByHash, name.startsWith('409') || name === '201 without a body');
      if (mode === 'exists') {
        assert.equal(JSON.parse(r.stdout).notes, 'the first note', 'the stored note');
        assert.match(r.stderr, /WARNING 2 proposals have nonce 5/, 'same-nonce check');
      }
    });
  }
});

test('a proposal warns when another proposal has the same nonce', async () => {
  for (const count of [2, 1]) {
    routes.set(AT_NONCE_5, { status: 200, body: { count, results: [] } });
    const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
    assert.equal(r.code, 0, r.stderr);
    const warned = /WARNING (\d+) proposals have nonce 5; only one can execute/.exec(r.stderr);
    assert.equal(warned?.[1], count > 1 ? String(count) : undefined, `count ${count}`);
  }
});

test('a 429 on the proposal POST adds no message of its own', async () => {
  routes.set(`POST ${MULTISIG}`, { status: 429, headers: { 'retry-after': '120' },
    body: { detail: 'Request was throttled.' } });
  const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /rate limited/);
  assert.doesNotMatch(r.stderr, /^propose: (?!summary$)/m);
});

test('the dry run signs nothing: no POST, no signature field and no 65-byte signature',
  async () => {
    const r = await run('propose.ts', [...DRY_RUN, '--delegatecall'], AS_DELEGATE);
    assert.equal(r.code, 0, r.stderr);
    const dryRun = JSON.parse(r.stdout);
    assert.equal(dryRun.mode, 'dry-run');
    assert.equal(dryRun.delegate.status, 'registered');
    assert.ok(!('signatures' in dryRun.request.body));
    assert.doesNotMatch(r.stdout + r.stderr, /signature/i);
    assert.doesNotMatch(r.stdout + r.stderr, SIGNATURE_RE);
    assert.ok(r.stderr.includes(`${WARNING}propose: summary\n  Chain: local (`), r.stderr);
    assert.ok(r.stderr.endsWith('propose: dry run only; nothing was signed or sent.\n'));
    assert.equal(posts().length, 0);
  });

test('a proposal is sent by default, signed by the delegate, with its summary',
  async () => {
    const approve = `0x095ea7b3${'0'.repeat(64)}${'f'.repeat(64)}`;
    const r = await run('propose.ts', [...PROPOSE, '--data', approve], AS_DELEGATE);
    assert.equal(r.code, 0, r.stderr);
    const sent = JSON.parse(r.stdout);
    const posted = JSON.parse(posts()[0].body);
    assert.deepEqual(Object.keys(sent), SENT_KEYS);
    assert.deepEqual([sent.mode, sent.safeTxHash, sent.proposedVia, sent.proposedBy],
      ['sent', postedHash(), 'DELEGATE', DELEGATE]);
    assert.equal(sent.confirmationsRequired, 2, 'the threshold of the Safe');
    assert.ok(sent.summary.includes('Data: 68 bytes, selector 0x095ea7b3'));
    assert.ok(r.stderr.includes('propose: summary\n  Chain: local ('), r.stderr);
    assert.ok(!r.stderr.includes('WARNING'), r.stderr);
    assert.equal(posted.signatures.length, 1);
    const signer = await recoverAddress({ hash: postedHash(), signature: posted.signatures[0] });
    assert.equal(signer, DELEGATE);
  });

test('options that propose.ts does not have exit 2 before any request', async () => {
  const hash = `0x${'ab'.repeat(32)}`;
  for (const option of UNKNOWN) {
    const r = await run('propose.ts', [...PROPOSE, option, hash], AS_DELEGATE);
    assert.equal(r.code, 2, option);
    assert.ok(r.stderr.includes(`Unknown option '${option}'`), r.stderr);
  }
  assert.equal(seen.length, 0);
});

test('the summary names both self-hosted services and every nonce variant', async () => {
  const next = JSON.parse((await run('propose.ts', DRY_RUN, AS_DELEGATE)).stdout);
  const services = next.summary.filter((line: string) => / Service: /.test(line));
  assert.equal(services.length, 2, next.summary.join('\n'));
  assert.match(services[0], /^Transaction Service: http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(services[1], /^Queue Service: http:\/\/127\.0\.0\.1:\d+\/queue$/);
  assert.equal(next.summary.indexOf(services[1]) + 1, next.summary.length - 1, 'before Delegate');
  assert.ok(next.summary.includes('Nonce: 5 (next free)'));
  const given = await run('propose.ts', [...DRY_RUN, '--nonce', '7'], AS_DELEGATE);
  assert.ok(JSON.parse(given.stdout).summary.includes('Nonce: 7'));
  routes.set(AT_NONCE_5, { status: 200, body: { count: 1, results: [{ nonce: '5' }] } });
  const replaces = await run('propose.ts', [...DRY_RUN, '--nonce', '5'], AS_DELEGATE);
  assert.ok(JSON.parse(replaces.stdout).summary.includes('Nonce: 5 (REPLACES pending nonce 5)'));
  assert.match(replaces.stderr, /^ {2}Nonce: 5 \(REPLACES pending nonce 5\)$/m);
});

test('the service lines show the hosts, never the credentials or query of the URLs', async () => {
  const { stderr } = await run('propose.ts', DRY_RUN, AS_DELEGATE);
  const { host } = new URL(/Transaction Service: (\S+)/.exec(stderr)?.[1] ?? '');
  // safe-api.sh appends each path to the URL, so a fragment would cut it off; unit tests cover it.
  const env = { SAFE_TX_SERVICE_URL: `http://txuser:T5ECRET@${host}/?token=T0KEN`,
    SAFE_QUEUE_SERVICE_URL: `http://quser:Q5ECRET@${host}/queue?token=Q0KEN` };
  clearSeen();
  const r = await run('propose.ts', DRY_RUN, { ...AS_DELEGATE, ...env });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(seen.some((s) => s.url === `/api/v1/safes/${SAFE}/`), 'the Transaction Service URL');
  assert.ok(seen.some((s) => s.url.startsWith(DELEGATES)), 'the Queue Service URL');
  for (const secret of ['txuser', 'T5ECRET', 'T0KEN', 'quser', 'Q5ECRET', 'Q0KEN']) {
    assert.ok(!(r.stdout + r.stderr).includes(secret), secret);
  }
  const { summary } = JSON.parse(r.stdout);
  assert.ok(summary.includes(`Transaction Service: http://${host}`), summary.join('\n'));
  assert.ok(summary.includes(`Queue Service: http://${host}/queue`), summary.join('\n'));
  assert.ok(r.stderr.includes(`\n  Transaction Service: http://${host}\n` +
    `  Queue Service: http://${host}/queue\n`), r.stderr);
});

test('a self-hosted run with only one of the two service URLs stops before any POST',
  async () => {
    const txOnly = await run('propose.ts', PROPOSE, { ...AS_DELEGATE, SAFE_QUEUE_SERVICE_URL: '' });
    assert.equal(txOnly.code, 2);
    assert.match(txOnly.stderr, /set SAFE_QUEUE_SERVICE_URL to the Safe Queue Service too/);
    assert.ok(!seen.some((s) => s.url.startsWith('/queue')), 'no Queue Service request');
    clearSeen();
    const queueOnly = await run('propose.ts', PROPOSE,
      { ...AS_DELEGATE, SAFE_TX_SERVICE_URL: '', SAFE_API_KEY: 'k' });
    assert.equal(queueOnly.code, 2);
    assert.match(queueOnly.stderr, /works only together with SAFE_TX_SERVICE_URL/);
    assert.equal(seen.length, 0);
    assert.equal(posts().length, 0);
  });

test('another safeTxHash in the reply to the POST warns, and the read-back decides', async () => {
  const other = `0x${'ee'.repeat(32)}`;
  routes.set(`POST ${MULTISIG}`, { status: 201, body: { safeTxHash: other, confirmations: [] } });
  const lost = await run('propose.ts', PROPOSE, AS_DELEGATE);
  assert.equal(lost.code, 5, lost.stderr);
  assert.equal(lost.stdout, '');
  const warning = `propose: WARNING the service returned safeTxHash ${other}, not ${postedHash()}.`;
  assert.ok(lost.stderr.includes(warning), lost.stderr);
  assert.match(lost.stderr, /read-back failed\. Do not propose it again/);

  storeProposals();
  clearSeen();
  const found = await run('propose.ts', PROPOSE, AS_DELEGATE);
  assert.equal(found.code, 0, found.stderr);
  assert.ok(found.stderr.includes(warning), found.stderr);
  const { mode, safeTxHash } = JSON.parse(found.stdout);
  assert.deepEqual([mode, safeTxHash], ['sent', postedHash()]);
});

test('the returned hash matches in any case, and the same-nonce check uses the local nonce',
  async () => {
    const upper = (hash: Hex) => `0x${hash.slice(2).toUpperCase()}`;
    const created: Route = (request) => {
      const tx = stored(request.body);
      return { status: 201, body: { ...tx, safeTxHash: upper(tx.safeTxHash), nonce: '99' } };
    };
    const readBack: Route = () => {
      const tx = stored(posts()[0].body);
      return { status: 200, body: { ...tx, safeTxHash: upper(tx.safeTxHash), nonce: '99' } };
    };
    for (const post of [created, { status: 201 }, { status: 409 }]) {
      routes.set(`POST ${MULTISIG}`, post);
      routes.set('GET *', readBack);
      routes.set(AT_NONCE_5, { status: 200, body: { count: 2, results: [] } });
      clearSeen();
      const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).safeTxHash, upper(postedHash()));
      assert.doesNotMatch(r.stderr, /WARNING the service returned/);
      assert.match(r.stderr, /WARNING 2 proposals have nonce 5; only one can execute/);
      assert.ok(!seen.some((s) => s.url.includes('nonce=99')));
    }
  });

test('control and format characters from the service are escaped on stderr', async () => {
  const text = 'a\u202eb\u009bc\npropose: proposed.';
  routes.set(`POST ${MULTISIG}`, { status: 422, body: { detail: text } });
  const refused = await run('propose.ts', PROPOSE, AS_DELEGATE);
  assert.equal(refused.code, 4, refused.stderr);
  assert.ok(refused.stderr.includes(
    'refused the proposal: {"detail":"a\\u202eb\\x9bc\\npropose: proposed."}'), refused.stderr);
  routes.set(`POST ${MULTISIG}`, { status: 201, body: { safeTxHash: text } });
  const other = await run('propose.ts', PROPOSE, AS_DELEGATE);
  assert.equal(other.code, 5, other.stderr);
  assert.ok(other.stderr.includes(
    'returned safeTxHash a\\u202eb\\x9bc\\npropose: proposed., not 0x'), other.stderr);
});

test('a key file only its owner can read proposes as the delegate; others are refused',
  async () => {
    const file = join(DIR, 'mode.key');
    writeFileSync(file, `${DELEGATE_KEY}\n`);
    for (const mode of [0o640, 0o604]) {
      chmodSync(file, mode);
      const r = await run('propose.ts', [...PROPOSE, '--key-file', file]);
      assert.equal(r.code, 2, mode.toString(8));
      assert.match(r.stderr, /readable by others: chmod 600/);
    }
    assert.equal(seen.length, 0);
    chmodSync(file, 0o600);
    const ok = await run('propose.ts', [...PROPOSE, '--key-file', file]);
    assert.equal(ok.code, 0, ok.stderr);
    const posted = JSON.parse(posts()[0].body);
    const signer = await recoverAddress({ hash: postedHash(), signature: posted.signatures[0] });
    assert.equal(signer, DELEGATE);
    writeFileSync(file, '0x1234\n');
    clearSeen();
    const bad = await run('propose.ts', [...PROPOSE, '--key-file', file]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /set SAFE_DELEGATE_PRIVATE_KEY or pass --key-file/);
    assert.equal(seen.length, 0);
  });

test('the next nonce follows the highest pending nonce', async () => {
  routes.set(LAST_PENDING, { status: 200, body: { results: [{ nonce: '7' }] } });
  const r = await run('propose.ts', DRY_RUN, AS_DELEGATE);
  assert.equal(r.code, 0, r.stderr);
  const { summary, request } = JSON.parse(r.stdout);
  assert.ok(summary.includes('Nonce: 8 (next free)'));
  assert.equal(request.body.nonce, 8);
});

test('the dry run reports both delegate statuses', async () => {
  for (const [results, status] of [[[], 'not-registered'], [[ROW], 'registered']] as const) {
    routes.set(`GET ${DELEGATES}`, { status: 200, body: { results } });
    const r = await run('propose.ts', DRY_RUN, AS_DELEGATE);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).delegate.status, status);
  }
  assert.equal(posts().length, 0);
});

test('the Note line is the note as stored in notes, not the raw argument', async () => {
  const note = `Pay the rent\nfor ${'November '.repeat(25)}`;
  const r = await run('propose.ts', [...PROPOSE.slice(0, -1), note, '--dry-run'], AS_DELEGATE);
  assert.equal(r.code, 0, r.stderr);
  const { summary, request } = JSON.parse(r.stdout);
  const notes = request.body.notes;
  assert.ok(notes.endsWith('…') && !notes.includes('\n'), notes);
  assert.equal(Array.from(notes).length, 200);
  assert.ok(summary.includes(`Note (public): ${notes}`));
});

async function dryRunHash(args: string[]): Promise<Hex> {
  const r = await run('propose.ts', [...args, '--dry-run'], AS_DELEGATE);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout).safeTxHash;
}

test('--expect-hash sends only the transaction of the dry run', async () => {
  const hash = await dryRunHash(PROPOSE);
  const wrong = `0x${'ab'.repeat(32)}`;
  const bad = await run('propose.ts', [...PROPOSE, '--expect-hash', wrong], AS_DELEGATE);
  assert.equal(bad.code, 2, bad.stderr);
  assert.ok(bad.stderr.endsWith(`propose: the transaction is not the one of the dry run: ` +
    `--expect-hash is ${wrong}, it now hashes to ${hash} (nonce 5). Nothing was signed or sent. ` +
    'Run the dry run again and check its summary.\n'), bad.stderr);
  const dry = await run('propose.ts', [...DRY_RUN, '--expect-hash', wrong], AS_DELEGATE);
  assert.equal(dry.code, 2, dry.stderr);
  assert.match(dry.stderr, /not the one of the dry run/);
  assert.equal(posts().length, 0);
  for (const given of [hash, `0x${hash.slice(2).toUpperCase()}`]) {
    clearSeen();
    const r = await run('propose.ts', [...PROPOSE, '--expect-hash', given], AS_DELEGATE);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(postedHash(), hash);
  }
});

test('--expect-hash catches a nonce that moved after the dry run', async () => {
  const hash = await dryRunHash(PROPOSE);
  routes.set(LAST_PENDING, { status: 200, body: { results: [{ nonce: '5' }] } });
  const moved = await dryRunHash(PROPOSE);
  const r = await run('propose.ts', [...PROPOSE, '--expect-hash', hash], AS_DELEGATE);
  assert.equal(r.code, 2, r.stderr);
  assert.ok(r.stderr.includes(`--expect-hash is ${hash}, it now hashes to ${moved} (nonce 6). ` +
    'Nothing was signed or sent.'), r.stderr);
  assert.equal(posts().length, 0);
});

test('a malformed --expect-hash exits 2 before any request', async () => {
  for (const value of ['0x1234', 'ab'.repeat(32), `0x${'ab'.repeat(31)}`, `0x${'g'.repeat(64)}`,
    `0x${'ab'.repeat(33)}`, '']) {
    const r = await run('propose.ts', [...PROPOSE, '--expect-hash', value], AS_DELEGATE);
    assert.equal(r.code, 2, value);
    assert.ok(r.stderr.includes(`--expect-hash: ${value} is not a 32-byte hex safeTxHash`),
      r.stderr);
  }
  assert.equal(seen.length, 0);
});

test('the checks of a sending run come in order: hash, then registration', async () => {
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [] } });
  const wrong = `0x${'ab'.repeat(32)}`;
  const cases: [string[], RegExp, number][] = [
    [[...PROPOSE, '--expect-hash', wrong], /not the one of the dry run/, 2],
    [PROPOSE, /not registered for this Safe and chain/, 4],
  ];
  for (const [args, message, code] of cases) {
    const r = await run('propose.ts', args, AS_DELEGATE);
    assert.equal(r.code, code, r.stderr);
    assert.match(r.stderr.split('\n').at(-2) ?? '', message);
  }
  assert.equal(posts().length, 0);
});

test('the dry run names the flag of the sending run, and it sends it', async () => {
  const dry = await run('propose.ts', DRY_RUN, AS_DELEGATE);
  assert.equal(dry.code, 0, dry.stderr);
  const output = JSON.parse(dry.stdout);
  assert.deepEqual(Object.keys(output),
    ['mode', 'safeTxHash', 'summary', 'delegate', 'request', 'next']);
  assert.deepEqual(output.next, { expectHash: output.safeTxHash });
  assert.ok(dry.stderr.endsWith('propose: to send, run again without --dry-run and with ' +
    `--expect-hash ${output.safeTxHash}\npropose: dry run only; nothing was signed or sent.\n`),
  dry.stderr);
  assert.equal(posts().length, 0);
  const flags = /with (--expect-hash \S+)$/m.exec(dry.stderr)?.[1].split(' ') ?? [];
  assert.equal(flags.length, 2, dry.stderr);
  const r = await run('propose.ts', [...PROPOSE, ...flags], AS_DELEGATE);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(postedHash(), output.safeTxHash);
  assert.deepEqual(Object.keys(JSON.parse(r.stdout)), SENT_KEYS);
});

test('a delegatecall prints the warning before the summary, and is still sent', async () => {
  const args = [...PROPOSE, '--delegatecall'];
  const dry = await run('propose.ts', [...args, '--dry-run'], AS_DELEGATE);
  assert.equal(dry.code, 0, dry.stderr);
  assert.ok(dry.stderr.includes(`${WARNING}propose: summary\n`), dry.stderr);
  assert.equal(posts().length, 0);
  const r = await run('propose.ts', args, AS_DELEGATE);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stderr.includes(`${WARNING}propose: summary\n`), r.stderr);
  assert.equal(posts().length, 1);
  assert.equal(JSON.parse(posts()[0].body).operation, 1);
  assert.ok(JSON.parse(r.stdout).summary.includes('Operation: 1 (delegatecall)'));
});

test('a rejection at a pending nonce is sent without any extra option, and says REPLACES',
  async () => {
    routes.set(AT_NONCE_5, { status: 200, body: { count: 1, results: [{ nonce: '5' }] } });
    const args = ['--chain', 'local', '--safe', SAFE, '--to', SAFE, '--note', 'reject', '--nonce',
      '5'];
    const r = await run('propose.ts', args, AS_DELEGATE);
    assert.equal(r.code, 0, r.stderr);
    const posted = JSON.parse(posts()[0].body);
    assert.deepEqual([posted.to, posted.value, posted.data, posted.operation, posted.nonce],
      [SAFE, '0', null, 0, 5]);
    const { summary } = JSON.parse(r.stdout);
    assert.ok(summary.includes('Nonce: 5 (REPLACES pending nonce 5)'));
    assert.ok(r.stderr.includes('\n  Nonce: 5 (REPLACES pending nonce 5)\n'), r.stderr);
    assert.ok(!r.stderr.includes('WARNING operation'), r.stderr);
  });

test('a 200 read-back without the proposed transaction exits 5 and warns not to resend',
  async () => {
    const other: Route = () =>
      ({ status: 200, body: { ...stored(posts()[0].body), safeTxHash: `0x${'ee'.repeat(32)}` } });
    const cases: [string, Route, Route][] = [
      ['201 empty + GET {}', { status: 201 }, { status: 200, body: {} }],
      ['409 + GET {}', { status: 409 }, { status: 200, body: {} }],
      ['201 empty + GET another hash', { status: 201 }, other],
      ['409 + GET another hash', { status: 409 }, other],
      ['409 + GET a number as hash', { status: 409 }, { status: 200, body: { safeTxHash: 1 } }],
      ['201 empty + GET 200 empty', { status: 201 }, { status: 200 }],
      ['409 + GET 200 empty', { status: 409 }, { status: 200 }],
      ['201 empty + GET 200 array', { status: 201 }, { status: 200, body: [] }],
      ['409 + GET 200 array', { status: 409 }, { status: 200, body: [] }],
    ];
    for (const [name, post, byHash] of cases) {
      routes.set(`POST ${MULTISIG}`, post);
      routes.set('GET *', byHash);
      clearSeen();
      const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
      assert.equal(r.code, 5, name);
      assert.equal(r.stdout, '', name);
      assert.match(r.stderr, /proposed: the service stored the proposal, but the read-back failed/, name);
      assert.match(r.stderr, /Do not propose it again/, name);
      assert.ok(r.stderr.includes(`safeTxHash: ${postedHash()}`), name);
      assert.match(r.stderr, /Check: scripts\/safe-api\.sh local GET/, name);
    }
  });

test('an uncaught error after the proposal POST exits 5 and warns not to resend', async () => {
  routes.set(`POST ${MULTISIG}`, { status: 201 });
  routes.set('GET *', { status: 200, body: { pad: 'x'.repeat(1_200_000) } });
  clearSeen();
  const r = await run('propose.ts', PROPOSE, AS_DELEGATE);
  assert.equal(r.code, 5, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /the outcome is unknown: the proposal may be stored; do not send it again/);
  assert.ok(r.stderr.includes(`safeTxHash: ${postedHash()}`), r.stderr);
  assert.match(r.stderr, /Check: scripts\/safe-api\.sh local GET/);
});
