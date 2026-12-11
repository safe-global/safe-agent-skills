import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { concat, encodeFunctionData, encodePacked, getAddress, size, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { batchItems } from '../src/batch-propose.ts';
import { MULTISEND_ABI, parseBatch } from '../src/build.ts';
import { CHAINS } from '../src/chains.ts';
import type { Item } from '../src/chains-propose.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { CliError } from '../src/errors.ts';
import { viemRpcs } from '../src/lookup.ts';
import { safeTxHash } from '../src/proposal.ts';
import { DIR, SAFE, TO, clearSeen, seen, serviceEnv } from './stub.ts';
import {
  BASESEP, D, GNO, NOTHING, QUIET, SEND, SEP, TRANSFER, cli, fresh, inProcess, link, proposals,
  stubChains, thresholdData, viaViem,
} from './tx-propose-chains-helpers.ts';

let { chains, queues, executed } = fresh();

/** The Safe on sep (nonce 5) and gno (nonce 9), with a delegate registered for every chain. */
function reset(): void {
  ({ chains, queues, executed } = fresh());
  stubChains(() => ({ chains, queues, executed }));
}
beforeEach(reset);

const DEAD = getAddress('0x000000000000000000000000000000000000dEaD');
const TO_C = getAddress(TO);
// MultiSendCallOnly 1.4.1 and 1.3.0 of the evm flavour.
const [M141, M130] = ['0x9641d764fc13c8B624c04430C7356C1C7C8102e2',
  '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D'] as const;
type Sent = { to: Address; value: string; data: Hex };
const CALLS: Sent[] = [{ to: DEAD, value: '0', data: '0x' },
  { to: TO_C, value: '1', data: TRANSFER }, { to: DEAD, value: '0', data: '0x12345678' }];
const BATCH = ['tx', 'propose', '--safe', SAFE, '--note', 'rent'];
let files = 0;

/** A Transaction Builder file of the calls for the chain; from: its createdFromSafeAddress. */
function batchFile(chainId: number, calls: Sent[], from: string = SAFE): string {
  const path = join(DIR, `batch-${files++}.json`);
  writeFileSync(path, JSON.stringify({ version: '1.0', chainId: String(chainId),
    meta: { createdFromSafeAddress: from }, transactions: calls.map((c) =>
      ({ ...c, contractMethod: null, contractInputsValues: null })) }));
  return path;
}

const fromFiles = (...paths: string[]) => paths.flatMap((path) => ['--from-file', path]);
/** multiSend(bytes) of the calls, each packed as operation 0, to, value, data size and data. */
const multiSendOf = (calls: Sent[]) => encodeFunctionData({ abi: MULTISEND_ABI,
  functionName: 'multiSend', args: [concat(calls.map((c) => encodePacked(['uint8', 'address',
    'uint256', 'uint256', 'bytes'], [0, c.to, BigInt(c.value), BigInt(size(c.data)), c.data])))],
}).toLowerCase() as Hex;
const sentTxs = () => proposals().map((s) => {
  const b = JSON.parse(s.body) as { chainId: number; nonce: number; to: Address; value: string;
    data: Hex | null; operation: number };
  return [b.chainId, b.nonce, b.to, b.value, b.data, b.operation];
});

test('--from-file: 3 calls on each chain go through the MultiSendCallOnly of the Safe version ' +
  'of that chain, after one confirmation', async (t) => {
  chains[GNO] = { nonce: 9, version: '1.3.0' };
  const args = [...BATCH, '--chains', 'sep,gno', ...fromFiles(batchFile(GNO, CALLS),
    batchFile(SEP, CALLS))];
  const dry = await cli([...args, '--dry-run', '--json']);
  const calls = CALLS.map((c) => ({ ...c, method: null, args: null }));
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(dry.out.data.rows.map((r: { chain: string; calls: unknown;
    multiSend: unknown }) => [r.chain, r.calls, r.multiSend]),
  [['sep', calls, M141], ['gno', calls, M130]]);
  assert.ok(dry.stderr.includes(`safe: the file for gno\n  Safe ${SAFE} on gno (100), 3 ` +
    'call(s):\n'), dry.stderr);
  assert.ok(dry.stderr.includes(`  Safe transaction: to ${M130} (MultiSendCallOnly 1.3.0, evm ` +
    'flavour), value 0 wei, operation 1 (delegatecall)\n'), dry.stderr);
  assert.doesNotMatch(dry.stderr, /calls differ/);
  const asked: string[] = [];
  const io: Io = { isTTY: true, out: () => undefined, err: () => undefined,
    confirm: (question) => Promise.resolve(asked.push(question) > 0) };
  assert.equal(await inProcess(t, () => main(args, COMMANDS, io)), 0);
  const data = multiSendOf(CALLS);
  assert.deepEqual([asked.length, sentTxs()],
    [1, [[SEP, 5, M141, '0', data, 1], [GNO, 9, M130, '0', data, 1]]]);
});

test('--from-file: one call is proposed as it is; --chain takes one file, for its chain',
  async () => {
    const one: Sent[] = [{ to: TO_C, value: '7', data: '0x12345678' }];
    const r = await cli([...BATCH, '--chains', 'sep,gno', ...fromFiles(batchFile(SEP, one),
      batchFile(GNO, one, DEAD)), ...SEND]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(sentTxs(), [[SEP, 5, TO_C, '7', '0x12345678', 0],
      [GNO, 9, TO_C, '7', '0x12345678', 0]]);
    assert.deepEqual(r.out.data.rows.map((row: { multiSend: unknown }) => row.multiSend),
      [null, null]);
    assert.ok(r.stderr.includes(`safe: gno: warning: meta.createdFromSafeAddress is ${DEAD}, ` +
      `not --safe ${SAFE}\n`), r.stderr);
    const single = await cli([...BATCH, '--chain', 'gno', ...fromFiles(batchFile(GNO, CALLS)),
      '--dry-run', '--json']);
    const { body } = single.out.data.request;
    assert.deepEqual([single.code, body.to, body.data, body.operation, body.nonce],
      [0, M141, multiSendOf(CALLS), 1, 9], single.stderr);
    assert.equal(single.out.data.summary[0], `Safe ${SAFE} on gno (100), 3 call(s):`);
  });

test('--from-file refuses before any signature or POST, and names each chain', async () => {
  const [sep, gno] = [batchFile(SEP, CALLS), batchFile(GNO, CALLS)];
  const toSafe = batchFile(SEP, [...CALLS, { to: SAFE, value: '0', data: thresholdData }]);
  const numeric = join(DIR, 'numeric-chain-id.json');
  writeFileSync(numeric, JSON.stringify({ chainId: SEP, transactions: [] }));
  const max = Object.keys(CHAINS).length;
  const both = [...BATCH, '--chains', 'sep,gno'];
  const run = (slugs: string) => ` Give one --from-file for each chain of the run (${slugs}), ` +
    'or name the chains with --chains.';
  const cases: [string[], string][] = [
    [[...both, ...fromFiles(sep)], `no --from-file for gno. ${NOTHING}${run('sep, gno')}`],
    [[...BATCH, '--chains', 'all', ...fromFiles(sep)],
      `no --from-file for gno. ${NOTHING}${run('gno, sep')}`],
    [[...both, ...fromFiles(sep, gno, batchFile(BASESEP, CALLS))], 'a --from-file for basesep ' +
      `(84532), which is not a chain of the run. ${NOTHING}`],
    [[...both, ...fromFiles(sep, gno, sep)], 'two --from-file for sep (11155111): give one ' +
      'file for each chain'],
    [[...both, ...fromFiles('-', gno, '-')], '--from-file - is given more than once'],
    [[...both, ...fromFiles(sep, gno), '--to', TO], '--to does not combine with --from-file'],
    [[...both, ...fromFiles(sep, gno), '--add-owner', D], '--add-owner does not combine with ' +
      '--from-file'],
    [[...both, ...fromFiles(sep, gno), '--value', '1'], '--value does not combine with ' +
      '--from-file'],
    [[...both, ...fromFiles(sep, gno), '--data', '0x12'], '--data does not combine with ' +
      '--from-file'],
    [[...both, ...fromFiles(sep, gno), '--delegatecall'], '--delegatecall does not combine with ' +
      '--from-file'],
    [[...both, ...fromFiles(...Array.from({ length: max + 1 }, () => sep))], '--from-file: ' +
      `more than FILES_MAX = ${max} files, one for each chain`],
    [[...both, ...fromFiles(numeric, gno)], `--from-file ${numeric}: chainId: not a chain ID ` +
      'as a string of digits'],
    [[...BATCH, '--chain', 'sep', ...fromFiles(sep, gno)], '--chain takes one --from-file'],
    [[...BATCH, '--chain', 'sep', ...fromFiles(gno)], 'the file is for chain 100, not sep ' +
      '(11155111). Nothing was built.'],
    [[...both, ...fromFiles(toSafe, gno)], 'this transaction can change the Safe: sep: call 4 ' +
      'of the batch calls the Safe itself. '],
  ];
  for (const [args, start] of cases) {
    clearSeen();
    const r = await cli([...args, ...SEND]);
    const code = /^(-|two)/.test(start) ? 'usage' : 'refused';
    assert.deepEqual([r.code, r.out.error.code], [2, code], start);
    assert.ok(r.out.error.message.startsWith(start), r.out.error.message);
    assert.ok(!seen.some((s) => s.body.includes('signatures')), start);
    assert.deepEqual(proposals(), [], start);
    if (code === 'usage') assert.deepEqual(seen, [], start);
  }
});

test('--from-file: a WARNING says first that the calls differ between the chains: a value, the ' +
  'order, or the data', async () => {
  const variants = [CALLS.map((c, i) => (i === 1 ? { ...c, value: '2' } : c)), CALLS.toReversed(),
    CALLS.map((c, i): Sent => (i === 2 ? { ...c, data: '0xabcdef01' } : c))];
  for (const other of variants) {
    const r = await cli([...BATCH, '--chains', 'sep,gno', ...fromFiles(batchFile(SEP, CALLS),
      batchFile(GNO, other)), '--dry-run', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stderr.startsWith('safe: WARNING the calls differ between the chains: check ' +
      'the calls of each chain.\nsafe: the file for sep\n'), r.stderr);
  }
});

test('--from-file: each file is read once; a file that changes after the summary is not ' +
  'proposed', async (t) => {
  const [sep, gno] = [batchFile(SEP, CALLS), batchFile(GNO, CALLS)];
  const other = (chainId: number) => JSON.stringify({ version: '1.0', chainId: String(chainId),
    transactions: [{ to: D, value: '9', data: '0xdeadbeef' }] });
  const events: string[] = [];
  const rewrite = (event: string) => {
    writeFileSync(sep, other(SEP));
    writeFileSync(gno, other(GNO));
    events.push(event);
  };
  const io: Io = { isTTY: true, out: () => undefined,
    err: (text) => {
      if (text.startsWith('safe: the file for ')) rewrite(text.trim());
    },
    confirm: () => {
      rewrite('confirm');
      return Promise.resolve(true);
    } };
  const code = await inProcess(t, () => main([...BATCH, '--chains', 'sep,gno',
    ...fromFiles(sep, gno)], COMMANDS, io));
  const data = multiSendOf(CALLS);
  assert.deepEqual([code, events], [0, ['safe: the file for sep', 'safe: the file for gno',
    'confirm']]);
  assert.deepEqual(sentTxs(), [[SEP, 5, M141, '0', data, 1], [GNO, 9, M141, '0', data, 1]]);
});

test('--from-file: the dry run asks for --allow-safe-changes only when the run lacks it',
  async () => {
    const args = [...BATCH, '--chains', 'sep,gno', ...fromFiles(batchFile(SEP, [...CALLS,
      { to: SAFE, value: '0', data: thresholdData }]), batchFile(GNO, CALLS)), '--dry-run',
    '--json'];
    const without = await cli(args);
    const allowed = await cli([...args, '--allow-safe-changes']);
    const plan: string = without.out.data.planDigest;
    assert.deepEqual([without.code, allowed.code, allowed.out.data.planDigest], [0, 0, plan]);
    assert.ok(without.stderr.includes(`--expect-plan ${plan} and --allow-safe-changes, which a ` +
      'change of the Safe needs\n'), without.stderr);
    assert.ok(allowed.stderr.includes(`--expect-plan ${plan}\n`), allowed.stderr);
  });

test('--from-file: the simulation uses the default RPC of viem when the public RPC fails, so a ' +
  'revert there refuses the run', async (t) => {
  chains[GNO] = { nonce: 9, down: true, revert: true };
  let stdout = '';
  const io: Io = { ...QUIET, out: (text) => void (stdout += text) };
  const code = await inProcess(t, () => viaViem(GNO, () => main([...BATCH, '--chains',
    'sep,gno', ...fromFiles(batchFile(SEP, CALLS), batchFile(GNO, CALLS)), '--yes', '--json'],
  COMMANDS, io)));
  const { error } = JSON.parse(stdout) as { error?: { code: string; message: string } };
  assert.deepEqual([code, error?.code, proposals()], [2, 'refused', []], stdout);
  assert.ok(error?.message.startsWith('the transaction reverts in the simulation: gno: '),
    error?.message);
  assert.ok(seen.some((s) => s.url === `/viem/${GNO}` && s.body.includes('0xb4faba09')));
});

test('--from-file: the MultiSendCallOnly comes from the default RPC of viem when the public RPC ' +
  'fails; with both down the run refuses and names both errors', async (t) => {
  chains[GNO] = { nonce: 9, down: true };
  const args = [...BATCH, '--chains', 'sep,gno', ...fromFiles(batchFile(SEP, CALLS),
    batchFile(GNO, CALLS))];
  let stdout = '';
  const io: Io = { ...QUIET, out: (text) => void (stdout += text) };
  const code = await inProcess(t, () => viaViem(GNO, () =>
    main([...args, '--dry-run', '--json'], COMMANDS, io)));
  assert.equal(code, 0, stdout);
  const rows: { chain: string; multiSend: string }[] = JSON.parse(stdout).data.rows;
  assert.deepEqual(rows.map((r) => [r.chain, r.multiSend]), [['sep', M141], ['gno', M141]]);
  assert.ok(seen.some((s) => s.url === `/viem/${GNO}` && s.body.includes('"eth_getCode"') &&
    s.body.includes(M141)));
  clearSeen();
  const down = await cli([...args, ...SEND]);
  const viem = viemRpcs().get(GNO);
  assert.deepEqual([down.code, down.out.error.code, proposals()], [2, 'refused', []]);
  assert.equal(down.out.error.message, 'gno: the MultiSendCallOnly of the Safe could not be ' +
    `found on gno: ${new URL(serviceEnv().SAFE_TX_SERVICE_URL).host} eth_chainId -> HTTP 500: ` +
    `not a JSON-RPC answer. Check the RPC URL.; ${String(viem?.host)} eth_chainId -> network ` +
    `error: a real request: ${String(viem?.url)}\n${NOTHING}`);
  assert.ok(!down.out.error.message.includes('--rpc-url'));
  assert.ok(!seen.some((s) => s.body.includes('signatures')));
});

test('--from-file: a rerun finds the pending copy of the batch on one chain and proposes it on ' +
  'the other', async () => {
  const data = multiSendOf(CALLS);
  const hash = safeTxHash({ to: M141, value: 0n, data, operation: 1, nonce: 5n }, SAFE, SEP,
    '1.4.1');
  queues[SEP] = [{ safeTxHash: hash, nonce: '5', to: M141, value: '0', data, operation: 1,
    safeTxGas: 0, baseGas: '0', gasPrice: '0', gasToken: zeroAddress, refundReceiver: null }];
  const r = await cli([...BATCH, '--chains', 'sep,gno', ...fromFiles(batchFile(SEP, CALLS),
    batchFile(GNO, CALLS)), ...SEND]);
  assert.equal(r.code, 0, r.stderr);
  const [sep, gno] = r.out.data.rows;
  assert.deepEqual([sep.outcome, sep.nonce, sep.safeTxHash, sep.link, sep.multiSend],
    ['pending', 5, hash, link('sep', hash), M141]);
  assert.deepEqual([gno.outcome, gno.nonce, gno.multiSend], ['sent', 9, M141]);
  assert.deepEqual(sentTxs(), [[GNO, 9, M141, '0', data, 1]]);
});

test('--from-file: a public RPC that hangs in the MultiSendCallOnly search gives way to the ' +
  'default RPC of viem within the deadline; with both hung the run refuses and names the chain',
{ timeout: 15_000 }, async (t) => {
  const where = [{ chain: 'gno', chainId: GNO, shortName: 'gno' }];
  const batches = [parseBatch(readFileSync(batchFile(GNO, CALLS), 'utf8'))];
  const search = () => inProcess(t, () => viaViem(GNO, () =>
    batchItems(QUIET, where, SAFE, batches, 501).catch((error: unknown) => error)));
  chains[GNO] = { nonce: 9, hang: true };
  let start = performance.now();
  const items = await search();
  assert.ok(performance.now() - start < 2000, 'the search waited past its deadline');
  assert.ok(Array.isArray(items), String(items));
  assert.deepEqual(items.map((i: Item) => [i.chain, i.batch?.multiSend]), [['gno', M141]]);
  assert.ok(seen.some((s) => s.url === `/viem/${GNO}` && s.body.includes('"eth_getCode"')));
  chains[GNO] = { nonce: 9, hang: true, hangViem: true };
  start = performance.now();
  const failure = await search();
  assert.ok(performance.now() - start < 2000, 'the search waited past its deadline');
  assert.ok(failure instanceof CliError, String(failure));
  const limit = 'MULTISEND_DEADLINE_MS = 501 ms passed';
  assert.deepEqual(failure.lines, ['gno: the MultiSendCallOnly of the Safe could not be found on ' +
    `gno: ${new URL(serviceEnv().SAFE_TX_SERVICE_URL).host}: half of ${limit}; ` +
    `${String(viemRpcs().get(GNO)?.host)}: ${limit}`, NOTHING]);
});
