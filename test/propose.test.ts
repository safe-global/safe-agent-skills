import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import {
  attribution, buildNote, dataLine, delegateStatus, explainRefusal, nextNonce, nonceLine,
  rowsByOwners, rowsForChain, rowsForSafe, safeTxHash, serviceLines, serviceName, summaryLines,
  valueLine, wantedNonce,
} from '../scripts/propose.ts';
import type { DelegateRow, SafeTx, Summary } from '../scripts/propose.ts';
import type { Hex } from 'viem';

// Sepolia Safe 1.4.1, nonce 9, read from GET /api/v2/safes/{SAFE}/multisig-transactions/.
const SAFE = '0x4994065bC5CcA8a373dF6353e461e9144703B816';
const TX: SafeTx = {
  to: '0x1375A61e0d2640b904b844Ae53a7990b3317Ab52', value: 0n, operation: 0, nonce: 9n,
  data: ('0x095ea7b3000000000000000000000000c92e8bdf79f0507f65a392b0ab4667716bfe0110' +
    'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff') as Hex,
};
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const row = (safe: string | null, chainId: string | null, delegator = OWNER): DelegateRow =>
  ({ safe, delegator, chainId });

test('safeTxHash of a real Sepolia transaction equals the API value', () => {
  const api = '0xa9b6436a284907066328041ef5568051d848ac89f4989517aa019d82c34e4447';
  assert.equal(safeTxHash(TX, SAFE, 11155111, '1.4.1'), api);
  assert.equal(safeTxHash(TX, SAFE, 11155111, '1.3.0+L2'), api);
});

test('a Safe before 1.3.0 hashes without the chain ID (cast vector)', () => {
  const cast = '0x0aad7ea9198968a95bdb88a3870f94e7c306cb4450d7229e41e8704eef6673e2';
  assert.equal(safeTxHash(TX, SAFE, 11155111, '1.1.1'), cast);
});

test('a Safe version that does not parse gets no hash', () => {
  for (const version of ['unknown', '1.3', 'v1.3.0', '', null]) {
    assert.throws(() => safeTxHash(TX, SAFE, 11155111, version), /unknown Safe version/);
  }
});

test('the next nonce follows the pending queue', () => {
  assert.equal(nextNonce(10, null), 10);
  assert.equal(nextNonce(10, 12), 13);
  assert.equal(nextNonce(10, 8), 10);
});

test('--nonce is a whole number from the Safe nonce up, with no loss of precision', () => {
  assert.equal(wantedNonce('5', 5), 5);
  assert.equal(wantedNonce('9007199254740991', 5), 9007199254740991);
  for (const bad of ['4', '0x10', '-1', '1.5', '9007199254740992', '99999999999999999999']) {
    assert.throws(() => wantedNonce(bad, 5), /whole number from 5/, bad);
  }
});

test('the note is at most 200 characters on one line, and an empty note is refused', () => {
  assert.equal(buildNote('  pay\n the  rent '), 'pay the rent');
  const long = buildNote('é"'.repeat(200));
  assert.equal(Array.from(long).length, 200);
  assert.ok(long.endsWith('…'));
  assert.equal(buildNote('x'.repeat(200)), 'x'.repeat(200));
  assert.throws(() => buildNote(' \n '), /--note is empty/);
});

test('attribution names the skills, and a test run adds -test to both names', () => {
  const url = 'https://github.com/safe-global/safe-agent-skills';
  assert.deepEqual(attribution(false), { originName: 'safe-agent-skill/1.0', originUrl: url,
    declared: { channel: 'CLI', appName: 'safe-agent-skill/1.0', appUrl: url } });
  const test = attribution(true);
  assert.equal(test.originName, 'safe-agent-skill/1.0-test');
  assert.equal(test.declared.appName, 'safe-agent-skill/1.0-test');
});

test('only rows for this Safe, this chain and an owner count as a registration', () => {
  const rows = (...all: DelegateRow[]) =>
    rowsByOwners(rowsForChain(rowsForSafe(all, SAFE), 11155111), [OWNER.toLowerCase()]);
  assert.equal(rows(row(SAFE.toLowerCase(), '11155111')).length, 1);
  assert.equal(rows(row(null, '11155111'), row(SAFE, null)).length, 2);
  assert.equal(rows(row('0x0000000000000000000000000000000000000001', null)).length, 0);
  assert.equal(rows(row(SAFE, '1')).length, 0);
  assert.equal(rows(row(SAFE, null, '0x0000000000000000000000000000000000000002')).length, 0);
  assert.equal(delegateStatus([]).kind, 'not-registered');
  assert.match(delegateStatus([]).message, /were not moved to the Safe Queue Service/);
  assert.equal(delegateStatus([row(SAFE, '11155111')]).kind, 'registered');
});

test('a refusal quotes the service, and adds the registration hint only without one', () => {
  const body = { detail: 'First signer is not a Safe owner, an authorized delegate or an owner ' +
    'of a Safe owning this Safe' };
  const registered = explainRefusal(body, [row(SAFE, '11155111')]);
  assert.equal(registered.kind, 'rejected');
  assert.equal(registered.message, `The service refused the proposal: ${JSON.stringify(body)}`);
  const missing = explainRefusal(body, []);
  assert.equal(missing.kind, 'not-registered');
  assert.match(missing.message, /refused the proposal: .*not registered for this Safe and chain/);
});

/** buildNote refuses the note with the message that names the code point. */
function refusesNote(note: string, code: string) {
  const message = `--note has an invisible or control character (U+${code}): write plain text`;
  assert.throws(() => buildNote(note), (error: Error) => error.message === message, code);
}

test('a note with a control character is refused, and tab and newline still fold', () => {
  assert.equal(buildNote('pay\tthe\r\nrent'), 'pay the rent');
  const cases: [string, string][] = [['\x1b[31m', '001B'], ['a\x00', '0000'], ['a\x7f', '007F'],
    ['a\x85', '0085'], ['a\v', '000B'], ['a\u202Eb', '202E'], ['a\u2066b', '2066'],
    ['ok\u2069\x1b', '2069']];
  for (const [note, code] of cases) {
    refusesNote(note, code);
  }
  assert.equal(buildNote('Zahlung für Miete €'), 'Zahlung für Miete €');
});

test('a note with an invisible, private-use or unassigned character is refused', () => {
  const cases: [string, string][] = [['a\u200Bb', '200B'], ['a\u200Cb', '200C'],
    ['a\u200Db', '200D'], ['a\u200Eb', '200E'], ['a\u200Fb', '200F'], ['a\u061Cb', '061C'],
    ['a\u2060b', '2060'], ['a\u2064b', '2064'], ['a\u00ADb', '00AD'], ['a\u{E0001}b', 'E0001'],
    ['a\u{E0041}b', 'E0041'], ['a\u{E007F}b', 'E007F'], ['a\uFEFFb', 'FEFF'], ['a\uE000b', 'E000'],
    ['a\u{F0000}b', 'F0000'], ['a\u0378b', '0378'], ['a\uFFFFb', 'FFFF']];
  for (const [note, code] of cases) {
    refusesNote(note, code);
  }
  assert.equal(buildNote('Zahlung für Miete € 日本 ✓'), 'Zahlung für Miete € 日本 ✓');
});

test('a note with a variation selector or a blank filler is refused', () => {
  const cases: [string, string][] = [['a\uFE00b', 'FE00'], ['a\uFE0Fb', 'FE0F'],
    ['a\u{E0100}b', 'E0100'], ['a\u{E01EF}b', 'E01EF'], ['a\u3164b', '3164'], ['a\u115Fb', '115F'],
    ['a\u1160b', '1160'], ['a\u2800b', '2800'], ['a\u034Fb', '034F'], ['a\uFFA0b', 'FFA0']];
  for (const [note, code] of cases) {
    refusesNote(note, code);
  }
  const plain = 'Überweisung an die Kasse, ½ Anteil – 日本 한국어 ⠁ ✓';
  assert.equal(buildNote(plain), plain);
});

test('the service is named by origin and path, without credentials, query or fragment', () => {
  assert.equal(serviceName('http://127.0.0.1:8000'), 'http://127.0.0.1:8000');
  assert.equal(serviceName('https://svc:S3CRET@tx.example.org/base/?token=T0KEN#frag'),
    'https://tx.example.org/base');
  assert.equal(serviceName('http://user@[::1]:8000/?k=v'), 'http://[::1]:8000');
  for (const bad of ['not a url', 'ftp://user:pw@host/', 'javascript:alert(1)', '']) {
    assert.equal(serviceName(bad), '(not shown: not an http(s) URL)', bad);
  }
});

test('the summary lines show value, data and nonce in plain words', () => {
  assert.equal(valueLine(0n), 'Value: 0 wei (0 in the native coin)');
  assert.equal(valueLine(1000000000000000n),
    'Value: 1000000000000000 wei (0.001 in the native coin)');
  assert.equal(dataLine('0x'), 'Data: none');
  assert.equal(dataLine('0x0102'), 'Data: 2 bytes, no selector');
  assert.equal(dataLine(TX.data), 'Data: 68 bytes, selector 0x095ea7b3');
  assert.equal(nonceLine(6n, 'next'), 'Nonce: 6 (next free)');
  assert.equal(nonceLine(5n, 'given'), 'Nonce: 5');
  assert.equal(nonceLine(5n, 'replaces'), 'Nonce: 5 (REPLACES pending nonce 5)');
});

test('the skill says that the note is public, and no example note has personal details', () => {
  const root = new URL('../', import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
  assert.ok(read('skills/propose-transaction.md').includes('The note is public and permanent.'));
  const skills = readdirSync(new URL('skills/', root)).map((name) => `skills/${name}`);
  // Built from parts so that this file does not contain them.
  const forbidden = [['Al', 'ice'].join(''), ['in', 'voice 42'].join('')];
  for (const path of [...skills, 'README.md', 'scripts/propose.ts']) {
    const text = read(path).toLowerCase();
    for (const word of forbidden) assert.ok(!text.includes(word.toLowerCase()), `${path}: ${word}`);
  }
});

function summary(tx: SafeTx): Summary {
  return { chain: 'sep', chainId: 11155111, safe: SAFE, tx, nonceKind: 'next', note: 'pay',
    hash: safeTxHash(tx, SAFE, 11155111, '1.4.1'),
    delegate: 'The delegate is registered for this Safe and chain.' };
}

test('the summary lists the facts in order, and the services only when they are set', () => {
  const tx: SafeTx = { ...TX, operation: 1 };
  const plain = [
    'Chain: sep (11155111)', `Safe: ${SAFE}`, `To: ${TX.to}`, 'Value: 0 wei (0 in the native coin)',
    'Data: 68 bytes, selector 0x095ea7b3', 'Operation: 1 (delegatecall)', 'Nonce: 9 (next free)',
    'Note (public): pay', `safeTxHash: ${safeTxHash(tx, SAFE, 11155111, '1.4.1')}`,
    'Delegate: The delegate is registered for this Safe and chain.',
  ];
  assert.deepEqual(summaryLines(summary(tx)), plain);
  assert.deepEqual(summaryLines({ ...summary(tx), services: [] }), plain);
  const services = ['Transaction Service: http://127.0.0.1:8000', 'Queue Service: http://q'];
  assert.deepEqual(summaryLines({ ...summary(tx), services }),
    [...plain.slice(0, -1), ...services, plain.at(-1)]);
});

test('the service lines name each self-hosted service that is set, without secrets', () => {
  const tx = 'http://u:S3CRET@127.0.0.1:8000/?token=T0KEN';
  const queue = 'https://q.example.org/queue/#frag';
  assert.deepEqual(serviceLines(undefined, undefined), []);
  assert.deepEqual(serviceLines('', ''), []);
  assert.deepEqual(serviceLines(tx, queue), ['Transaction Service: http://127.0.0.1:8000',
    'Queue Service: https://q.example.org/queue']);
  assert.deepEqual(serviceLines(tx, undefined), ['Transaction Service: http://127.0.0.1:8000']);
  assert.deepEqual(serviceLines(undefined, queue), ['Queue Service: https://q.example.org/queue']);
});
