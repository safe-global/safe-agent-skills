import { beforeEach, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1';
import { concat, encodeFunctionData, encodePacked, getAddress, keccak256, parseAbi,
  recoverAddress, size, stringToBytes, zeroAddress }
  from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { batchItems } from '../src/batch-propose.ts';
import { MULTISEND_ABI, parseBatch } from '../src/build.ts';
import { CHAINS } from '../src/chains.ts';
import { proposeOnChains } from '../src/chains-propose.ts';
import type { Item } from '../src/chains-propose.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { BATCH_CONTRACTS } from '../src/deployments.ts';
import { CliError } from '../src/errors.ts';
import type { Tx } from '../src/guard.ts';
import { viemRpcs } from '../src/lookup.ts';
import { ownerItems } from '../src/owner-propose.ts';
import { safeTxHash } from '../src/proposal.ts';
import {
  AS_DELEGATE, DELEGATE, DELEGATE_KEY, DELEGATES, DIR, MULTISIG, OWNER, SAFE, TO, clearSeen,
  routes, rpcRoute, runCli, seen, serviceEnv, stored, stubFetch,
} from './stub.ts';
import type { Chain, Reply, Route, Seen } from './stub.ts';

const [SEP, GNO, BASESEP] = [11155111, 100, 84532];
const HOSTED = { ...AS_DELEGATE, SAFE_TX_SERVICE_URL: '', SAFE_QUEUE_SERVICE_URL: '',
  SAFE_API_KEY: 'test-key' };
const ARGS = ['tx', 'propose', '--safe', SAFE, '--to', TO, '--note', 'rent'];
const BOTH = [...ARGS, '--chains', 'sep,gno'];
const SEND = ['--yes', '--json'];
const NOTHING = 'Nothing was signed or sent.';

let chains: Record<number, Chain> = {};
let queues: Record<number, object[]> = {};
/** The executed transactions of the Safe on each chain, newest first. */
let executed: Record<number, object[]> = {};

const hashOf = (chainId: number, nonce: number) => safeTxHash({ to: getAddress(TO), value: 0n,
  data: '0x', operation: 0, nonce: BigInt(nonce) }, SAFE, chainId, '1.4.1');
const link = (shortName: string, hash: string) => 'https://app.safe.global/transactions/tx?' +
  `safe=${shortName}:${SAFE}&id=multisig_${SAFE}_${hash}`;
const digest = (pairs: [number, Hex][]) => keccak256(stringToBytes(JSON.stringify(pairs)));
const row = (chain: string, chainId: number, nonce: number, outcome: string) => ({ chain, chainId,
  nonce, safeTxHash: hashOf(chainId, nonce), simulation: { status: 'success', estimate: '3365' },
  delegate: 'registered', safeChanges: [], risks: [], outcome,
  link: link(chain, hashOf(chainId, nonce)) });
const proposals = () => seen.filter((s) => s.method === 'POST' && s.url === MULTISIG);
const proposed = () => proposals().map((s) => JSON.parse(s.body) as
  { chainId: number; nonce: number; signatures: Hex[]; to: Address; data: Hex | null });
const sentTo = () => proposed().map((b) => [b.chainId, b.nonce]);

function queueRoute(request: Seen): Reply {
  const query = new URLSearchParams(request.url.split('?')[1]);
  const items = queues[Number(query.get('safes')?.split(':')[1])] ?? [];
  const results = query.get('nonceOrder') === 'desc' ? items.toReversed() : items;
  return { status: 200, body: { count: items.length, next: null, results } };
}

/** The Safe as the Transaction Service shows it: api in place of the chain state. */
function safeBody(c: Chain) {
  const api: NonNullable<Chain['api']> = c.api ?? {};
  return { nonce: String(api.nonce ?? c.nonce), threshold: api.threshold ?? c.threshold ?? 1,
    owners: api.owners ?? c.owners ?? [OWNER.address], version: '1.4.1',
    modules: api.modules ?? [], guard: zeroAddress, fallbackHandler: zeroAddress };
}

const safeInfo = (id: number): Route => () => {
  const c = chains[id];
  if (c === undefined) return { status: 404, body: { detail: 'Not found.' } };
  return { status: 200, body: safeBody(c) };
};

/** The Safe on sep (nonce 5) and gno (nonce 9), with a delegate registered for every chain. */
function reset(): void {
  chains = { [SEP]: { nonce: 5 }, [GNO]: { nonce: 9 } };
  queues = {};
  executed = {};
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [{ safe: SAFE,
    delegate: DELEGATE, delegator: OWNER.address, chainId: null, label: 'test' }] } });
  routes.set(`GET ${MULTISIG}/queue`, queueRoute);
  routes.set('POST *', rpcRoute(() => chains));
  for (const [slug, id] of Object.entries(CHAINS)) {
    routes.set(`GET /tx-service/${slug}/api/v1/about/ethereum-rpc/`,
      { status: 200, body: { chain_id: id } });
    routes.set(`GET /tx-service/${slug}/api/v1/safes/${SAFE}/`, safeInfo(id));
    routes.set(`GET /tx-service/${slug}/api/v1/safes/${SAFE}/multisig-transactions/`,
      () => ({ status: 200, body: { next: null, results: executed[id] ?? [] } }));
  }
}
beforeEach(reset);

async function cli(args: string[], env: Record<string, string> = HOSTED) {
  const r = await runCli(args, env);
  assert.match(r.stdout, /^[^\n]+\n$/, r.stderr);
  return { ...r, out: JSON.parse(r.stdout) };
}

test('--chains all: one proposal on each chain of the Safe, each with its own nonce', async () => {
  const r = await cli([...ARGS, '--chains', 'all', ...SEND]);
  assert.equal(r.code, 0, r.stderr);
  const absent = Object.keys(CHAINS).filter((slug) => slug !== 'sep' && slug !== 'gno');
  assert.deepEqual(r.out.data, { mode: 'proposed', safe: SAFE, absent,
    rows: [row('gno', GNO, 9, 'sent'), row('sep', SEP, 5, 'sent')],
    planDigest: digest([[GNO, hashOf(GNO, 9)], [SEP, hashOf(SEP, 5)]]) });
  assert.deepEqual(sentTo(), [[GNO, 9], [SEP, 5]]);
  for (const b of proposed()) {
    const signature = b.signatures[0] ?? '0x';
    assert.equal(await recoverAddress({ hash: hashOf(b.chainId, b.nonce), signature }), DELEGATE);
  }
});

test('each refusal comes before any signature or POST, and names its chains', async () => {
  const toSafe = [...BOTH.map((arg) => (arg === TO ? SAFE : arg)), '--data', '0x12345678'];
  const notOnGno = () => routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [
    { safe: SAFE, delegate: DELEGATE, delegator: OWNER.address, chainId: String(SEP) }] } });
  const cases: [string[], () => unknown, string, string][] = [
    [[...BOTH, '--chain', 'sep'], () => 0, 'usage', 'give either --chain <slug> or --chains'],
    [ARGS, () => 0, 'usage', 'missing --chain or --chains. There is no default chain'],
    [[...BOTH, '--nonce', '5'], () => 0, 'usage', '--chains takes no --nonce: each chain'],
    [[...BOTH, '--expect-hash', `0x${'ab'.repeat(32)}`], () => 0, 'usage',
      '--chains takes no --expect-hash'],
    [[...ARGS, '--chains', 'all'], () => (chains[GNO] = { nonce: 9, down: true }), 'refused',
      'the lookup failed on gno: gno: '],
    [[...ARGS, '--chains', 'sep,basesep'], () => 0, 'refused',
      `the Safe is absent on basesep. ${NOTHING}`],
    [[...ARGS, '--chains', 'all'], () => (chains = {}), 'refused',
      `the Safe is deployed on none of the chains. ${NOTHING}`],
    [BOTH, () => {
      chains[GNO] = { nonce: 9, down: true };
      routes.set(`GET /tx-service/gno/api/v1/safes/${SAFE}/`, { status: 404 });
    }, 'rejected', 'gno: HTTP 404 after 1 attempt(s).'],
    [BOTH, () => (chains[GNO] = { nonce: 9, revert: true }), 'refused', 'the transaction ' +
      `reverts in the simulation: gno: the call reverted without a reason. ${NOTHING}`],
    [BOTH, notOnGno, 'rejected', 'gno: The delegate is not registered for this Safe and chain'],
    [toSafe, () => 0, 'refused', 'this transaction can change the Safe: sep: calls the Safe'],
    [BOTH, () => routes.set('GET /tx-service/gno/api/v1/about/ethereum-rpc/',
      { status: 200, body: { chain_id: 1 } }), 'refused',
    `gno: the Transaction Service serves chain 1, not gno (100)\n${NOTHING}`],
  ];
  for (const [args, setup, code, start] of cases) {
    reset();
    setup();
    clearSeen();
    const r = await cli([...args, ...SEND]);
    assert.deepEqual([r.code, r.out.error.code], [code === 'rejected' ? 4 : 2, code], start);
    assert.ok(r.out.error.message.startsWith(start), r.out.error.message);
    assert.ok(!seen.some((s) => s.body.includes('signatures')), start);
    assert.deepEqual(proposals(), [], start);
  }
  clearSeen();
  const self = await cli([...BOTH, ...SEND], AS_DELEGATE);
  assert.deepEqual([self.code, self.out.error.code, seen.length], [2, 'usage', 0]);
  assert.match(self.out.error.message, /^--chains needs the hosted Safe API/);
});

test('no --chain and no --chains: the chains of the Safe in the error; nothing is sent',
  async () => {
    const head = 'missing --chain or --chains. There is no default chain: a Safe can have the ' +
      'same address on several chains.';
    const choose = 'Choose one chain with --chain <slug>, or several with --chains ' +
      '<slug,slug> or --chains all.';
    const r = await cli([...ARGS, '--dry-run', '--json']);
    assert.deepEqual([r.code, r.out.error], [2, { code: 'usage',
      message: [head, `${SAFE} is deployed on gno, sep.`, choose].join('\n') }]);
    routes.set('GET /config/api/v1/chains/', { status: 500, body: {} });
    const failed = await cli([...ARGS, ...SEND]);
    assert.deepEqual([failed.code, failed.out.error.message.split('\n')], [2, [head,
      `The chains of ${SAFE} could not be read: no chain list from the Safe Config Service ` +
      '(safe-config.safe.global): HTTP 500', choose]]);
    assert.deepEqual(seen.filter((s) => s.method !== 'GET' && !s.url.startsWith('/rpc/')), []);
  });

test('a dry run prints every row and the plan digest; --expect-plan sends only that plan',
  async () => {
    const dry = await cli([...BOTH, '--dry-run', '--json']);
    const plan = digest([[GNO, hashOf(GNO, 9)], [SEP, hashOf(SEP, 5)]]);
    assert.deepEqual([dry.code, dry.out.data], [0, { mode: 'dry-run', safe: SAFE, absent: [],
      rows: [row('sep', SEP, 5, 'not sent'), row('gno', GNO, 9, 'not sent')], planDigest: plan,
      next: { expectPlan: plan } }]);
    assert.ok(dry.stderr.includes('safe: to send, run again without --dry-run and with ' +
      `--expect-plan ${plan}\n`), dry.stderr);
    assert.ok(dry.stderr.includes(`safe: plan\n  chain  nonce  ${'safeTxHash'.padEnd(66)}  ` +
      `${'simulation'.padEnd(17)}  delegate\n  sep    5      ${hashOf(SEP, 5)}  success, 3365 ` +
      'gas  registered\n'), dry.stderr);
    chains[SEP] = { nonce: 6 };
    const moved = await cli([...BOTH, '--expect-plan', plan, ...SEND]);
    assert.deepEqual([moved.code, moved.out.error.code, proposals()], [2, 'refused', []]);
    assert.ok(moved.out.error.message.startsWith('the plan is not the one of the dry run: ' +
      `--expect-plan is ${plan}, the plan is now 0x`), moved.out.error.message);
    chains[SEP] = { nonce: 5 };
    const sent = await cli([...BOTH, '--expect-plan', plan, ...SEND]);
    assert.deepEqual([sent.code, sentTo()], [0, [[SEP, 5], [GNO, 9]]]);
  });

const failOnSep = (reply: Reply): Route => (request) => (JSON.parse(request.body).chainId ===
  SEP ? reply : { status: 201, body: stored(request.body) });
const outcomes = (r: { out: { data: { rows: { outcome: string }[] } } }) =>
  r.out.data.rows.map((row) => row.outcome);

test('send outcomes: final 429 stops, 5xx unknown, 422 failed, 409 exists', async () => {
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 429, headers: { 'retry-after': '120' } }));
  const limited = await cli([...BOTH, ...SEND]);
  const [sep = '', gno = ''] = limited.out.error.message.split('\n');
  assert.deepEqual([limited.code, limited.out.error.code, sentTo(), outcomes(limited)],
    [3, 'rate_limited', [[SEP, 5]], ['failed', 'not sent']]);
  assert.deepEqual({ ...limited.out.data, rows: [] }, { mode: 'proposed', safe: SAFE, rows: [],
    absent: [], planDigest: digest([[GNO, hashOf(GNO, 9)], [SEP, hashOf(SEP, 5)]]) });
  assert.match(sep, /^sep: failed, nonce 5, safeTxHash 0x[0-9a-f]{64}, simulation success/);
  assert.match(gno, /^gno: not sent, nonce 9, .*, the run stopped after a final rate limit/);
  clearSeen();
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 500, body: {} }));
  const unknown = await cli([...BOTH, ...SEND]);
  const [first = '', second = ''] = unknown.out.error.message.split('\n');
  assert.deepEqual([unknown.code, sentTo(), outcomes(unknown)],
    [5, [[SEP, 5], [GNO, 9]], ['unknown', 'sent']]);
  assert.ok(first.startsWith('sep: unknown, nonce 5, ') && first.includes('Run it again only ' +
    `with --chain sep --nonce 5 --expect-hash ${hashOf(SEP, 5)} in place of --chains and ` +
    '--expect-plan: a stored proposal'), first);
  assert.match(second, /^gno: sent, nonce 9, /);
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 422, body: { detail: 'Bad signature' } }));
  const rejected = await cli([...BOTH, ...SEND]);
  assert.deepEqual([rejected.code, rejected.out.error.code, outcomes(rejected)],
    [4, 'rejected', ['failed', 'sent']]);
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 409, body: { detail: 'exists' } }));
  routes.set(`GET ${MULTISIG}/${hashOf(SEP, 5)}`, () => ({ status: 200, body:
    stored(proposals().find((s) => JSON.parse(s.body).chainId === SEP)?.body ?? '') }));
  const exists = await cli([...BOTH, ...SEND]);
  assert.deepEqual([exists.code, outcomes(exists)], [0, ['exists', 'sent']], exists.stderr);
});

test('a read-back failure after a stored proposal keeps its outcome and code', async () => {
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 201 }));
  routes.set(`GET ${MULTISIG}/${hashOf(SEP, 5)}`,
    { status: 429, headers: { 'retry-after': '120' } });
  const sent = await cli([...BOTH, ...SEND]);
  assert.deepEqual([sent.code, sent.out.error.code, sentTo(), outcomes(sent)],
    [3, 'rate_limited', [[SEP, 5]], ['sent', 'not sent']]);
  assert.match(sent.out.data.rows[0].error, /^stored; the read-back failed: 429 Too Many /);
  clearSeen();
  routes.set(`POST ${MULTISIG}`, failOnSep({ status: 409 }));
  routes.set(`GET ${MULTISIG}/${hashOf(SEP, 5)}`, { status: 404 });
  const exists = await cli([...BOTH, ...SEND]);
  assert.deepEqual([exists.code, exists.out.error.code, sentTo(), outcomes(exists)],
    [5, 'server_error', [[SEP, 5], [GNO, 9]], ['exists', 'sent']]);
  assert.match(exists.out.data.rows[0].error, /^stored; the read-back failed: HTTP 404 /);
});

test('a named chain whose lookup failed gets its plan from the service', async () => {
  chains[GNO] = { nonce: 9, down: true };
  const r = await cli([...BOTH, ...SEND]);
  assert.deepEqual([r.code, sentTo(), r.out.data.rows[1].simulation.status],
    [0, [[SEP, 5], [GNO, 9]], 'not run']);
  assert.match(r.stderr, /\nsafe: WARNING gno: the simulation did not run: /);
});

test('a rerun finds the pending copy and proposes nothing new on that chain', async () => {
  const hash = hashOf(SEP, 5);
  const copy = { safeTxHash: hash, nonce: '5', to: getAddress(TO), value: '0', data: null,
    operation: 0, safeTxGas: 0, baseGas: '0', gasPrice: '0', gasToken: zeroAddress,
    refundReceiver: null };
  queues[SEP] = [copy];
  const r = await cli([...BOTH, ...SEND]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out.data.rows[0], { chain: 'sep', chainId: SEP, nonce: 5, safeTxHash: hash,
    simulation: null, delegate: null, safeChanges: [], risks: [], outcome: 'pending',
    link: link('sep', hash) });
  assert.deepEqual(sentTo(), [[GNO, 9]]);
  clearSeen();
  const other = await cli([...BOTH, '--data', '0x12345678', ...SEND]);
  assert.deepEqual([other.code, sentTo()], [0, [[SEP, 6], [GNO, 9]]]);
  const variants = [{ value: '1' }, { operation: 1 }, { to: OWNER.address },
    { gasPrice: '1000000000' }, { refundReceiver: OWNER.address }];
  for (const variant of variants) {
    queues[SEP] = [{ ...copy, safeTxHash: `0x${'cd'.repeat(32)}`, ...variant }];
    const dry = await cli([...ARGS, '--chains', 'sep', '--dry-run', '--json']);
    const [sep] = dry.out.data.rows;
    assert.deepEqual([variant, sep.outcome, sep.nonce], [variant, 'not sent', 6]);
  }
});

/** Runs fn in this process, with the stub as the hosted API and the Safe Config Service. */
async function inProcess<T>(t: TestContext, fn: () => Promise<T>): Promise<T> {
  t.mock.method(process.stderr, 'write', () => true);
  const fetched = stubFetch();
  Object.assign(process.env, HOSTED);
  try {
    return await fn();
  } finally {
    fetched.mock.restore();
    for (const name of Object.keys(HOSTED)) delete process.env[name];
  }
}

test('the delegate signs each chain only after the confirmation', async (t) => {
  const events: string[] = [];
  const sign = secp256k1.sign.bind(secp256k1);
  t.mock.method(secp256k1, 'sign', (...args: Parameters<typeof sign>) => {
    events.push('signed');
    return sign(...args);
  });
  for (const yes of [false, true]) {
    events.length = 0;
    const io: Io = { isTTY: true, out: () => undefined, err: () => undefined,
      confirm: () => Promise.resolve(events.push('asked') > 0 && yes) };
    const code = await inProcess(t, () => main(BOTH, COMMANDS, io));
    assert.deepEqual([code, events],
      [yes ? 0 : 2, yes ? ['asked', 'signed', 'signed'] : ['asked']]);
  }
});

test('PROPOSE_DEADLINE_MS stops the run between two chains; the rest is not sent', async (t) => {
  const tx: Tx = { to: getAddress(TO), value: 0n, data: '0x', operation: 0 };
  const items = [{ chain: 'sep', chainId: SEP, shortName: 'sep', tx },
    { chain: 'gno', chainId: GNO, shortName: 'gno', tx }];
  const io: Io = { isTTY: false, out: () => undefined, err: () => undefined,
    confirm: () => Promise.resolve(false) };
  const options = { safe: SAFE, note: 'rent', absent: [], deadlineMs: 1000,
    delegate: privateKeyToAccount(DELEGATE_KEY), dryRun: false, allowSafeChanges: false };
  const now = Date.now.bind(Date);
  let skew = 0;
  t.mock.method(Date, 'now', () => now() + skew);
  routes.set(`POST ${MULTISIG}`, (request) => {
    skew = 60_000;
    return { status: 201, body: stored(request.body) };
  });
  const failure = await inProcess(t, () => proposeOnChains(items, options,
    { io, json: true, yes: true }).catch((error: unknown) => error));
  const simulation = { status: 'success', estimate: 3365n };
  assert.ok(failure instanceof CliError, String(failure));
  assert.deepEqual([failure.code, sentTo(), failure.data], ['network_error', [[SEP, 5]], {
    mode: 'proposed', safe: SAFE, absent: [], planDigest: digest([[GNO, hashOf(GNO, 9)],
      [SEP, hashOf(SEP, 5)]]), rows: [{ ...row('sep', SEP, 5, 'sent'), simulation },
      { ...row('gno', GNO, 9, 'not sent'), simulation, error: 'PROPOSE_DEADLINE_MS = 1000 ms ' +
        'passed since the first send. Run the dry run again and send with its new plan digest: ' +
        'it proposes nothing new where this run left a pending proposal' }] }]);
});

const fill = (x: string) => getAddress(`0x${x.repeat(20)}`);
const [A, B, C, D] = [OWNER.address, fill('b2'), fill('c3'), fill('d4')];
const SENTINEL: Address = '0x0000000000000000000000000000000000000001';
const SAFE_ABI = parseAbi(['function swapOwner(address, address, address)',
  'function addOwnerWithThreshold(address, uint256)', 'function changeThreshold(uint256)']);
const OWNERS = ['tx', 'propose', '--safe', SAFE, '--note', 'rent', '--allow-safe-changes'];
const TWO = [...OWNERS, '--chains', 'sep,gno'];
const THREE = [...OWNERS, '--chains', 'sep,gno,basesep'];
const swapData = (prev: Address) =>
  encodeFunctionData({ abi: SAFE_ABI, functionName: 'swapOwner', args: [prev, B, D] });
const thresholdData = encodeFunctionData({ abi: SAFE_ABI, functionName: 'changeThreshold',
  args: [2n] });
const TRANSFER = encodeFunctionData({ abi: parseAbi(['function transfer(address, uint256)']),
  functionName: 'transfer', args: [D, 1n] });
const posted = () => proposed().map((b) => [b.chainId, b.nonce, b.to, b.data]);

test('a swap on 3 chains: each proposal has the prevOwner and the nonce of its chain', async () => {
  chains = { [SEP]: { nonce: 5, owners: [A, B, C] },
    [GNO]: { nonce: 9, owners: [B, C, A], api: { owners: [A, B, C] } },
    [BASESEP]: { nonce: 2, owners: [A, C, B] } };
  const swap = [...THREE, '--swap-owner', `${B}:${D}`];
  const dry = await cli([...swap, '--dry-run', '--json']);
  const hash = (id: number, nonce: number, prev: Address) => safeTxHash({ to: SAFE, value: 0n,
    data: swapData(prev), operation: 0, nonce: BigInt(nonce) }, SAFE, id, '1.4.1');
  const owner = (id: number, nonce: number, prevOwner: Address) => ({ method: 'swapOwner',
    block: String(id), safeNonce: String(nonce), prevOwner, ownersBefore: chains[id]?.owners,
    thresholdBefore: 1, thresholdAfter: 1,
    ownersAfter: chains[id]?.owners?.map((x) => (x === B ? D : x)) });
  const want: [string, number, number, Address][] =
    [['sep', SEP, 5, A], ['gno', GNO, 9, SENTINEL], ['basesep', BASESEP, 2, C]];
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(dry.out.data.rows.map((r: { chain: string; nonce: number; safeTxHash: Hex;
    owner: unknown }) => [r.chain, r.nonce, r.safeTxHash, r.owner]), want.map(([chain, id, n, p]) =>
    [chain, n, hash(id, n, p), owner(id, n, p)]));
  assert.equal(dry.out.data.planDigest, digest([[GNO, hash(GNO, 9, SENTINEL)],
    [BASESEP, hash(BASESEP, 2, C)], [SEP, hash(SEP, 5, A)]]));
  assert.deepEqual(proposals(), []);
  assert.doesNotMatch(dry.stderr, /WARNING the owners/);
  const sent = await cli([...swap, '--expect-plan', dry.out.data.planDigest, ...SEND]);
  assert.equal(sent.code, 0, sent.stderr);
  assert.deepEqual(posted(), want.map(([, id, n, p]) => [id, n, SAFE, swapData(p)]));
});

test('a chain that already has the change is unchanged; the others are proposed', async () => {
  chains = { [SEP]: { nonce: 5, owners: [A, B] }, [GNO]: { nonce: 9, owners: [A, D] },
    [BASESEP]: { nonce: 2, owners: [B, A] } };
  const swap = await cli([...THREE, '--swap-owner', `${B}:${D}`, ...SEND]);
  assert.deepEqual([swap.code, sentTo()], [0, [[SEP, 5], [BASESEP, 2]]], swap.stderr);
  assert.deepEqual(swap.out.data.rows[1], { chain: 'gno', chainId: GNO, nonce: null,
    safeTxHash: null, simulation: null, delegate: null, safeChanges: [], risks: [],
    outcome: 'unchanged', link: null, owner: { method: null, block: String(GNO), safeNonce: '9',
      prevOwner: null, ownersBefore: [A, D], ownersAfter: [A, D], thresholdBefore: 1,
      thresholdAfter: 1 } });
  chains = { [SEP]: { nonce: 5, owners: [A, B, C], threshold: 1 },
    [GNO]: { nonce: 9, owners: [A, B, C], threshold: 2 },
    [BASESEP]: { nonce: 2, owners: [A, B, C], threshold: 3 } };
  clearSeen();
  const t = await cli([...THREE, '--threshold', '2', ...SEND]);
  assert.deepEqual([t.code, posted(), t.out.data.rows.map((r: { outcome: string }) => r.outcome)],
    [0, [[SEP, 5, SAFE, thresholdData], [BASESEP, 2, SAFE, thresholdData]],
      ['sent', 'unchanged', 'sent']], t.stderr);
  assert.deepEqual(t.out.data.rows.map((r: { owner: { thresholdBefore: number;
    thresholdAfter: number } }) => [r.owner.thresholdBefore, r.owner.thresholdAfter]),
  [[1, 2], [2, 2], [3, 2]]);
  const warning = t.stderr.indexOf('safe: WARNING the owners or the threshold differ between ' +
    'the chains');
  assert.ok(warning >= 0 && warning < t.stderr.indexOf('safe: owners of sep at block'), t.stderr);
  for (const id of [SEP, GNO, BASESEP]) {
    const chain = chains[id];
    assert.ok(chain, `no stub chain ${id}`);
    chains[id] = { ...chain, threshold: 2 };
  }
  const none = await cli([...THREE, '--threshold', '2', '--dry-run', '--json']);
  const outcomes = none.out.data.rows.map((r: { outcome: string }) => r.outcome);
  assert.deepEqual([none.code, none.out.data.next, outcomes],
    [0, undefined, ['unchanged', 'unchanged', 'unchanged']], none.stderr);
  assert.ok(none.stderr.includes('safe: nothing to propose; nothing was signed or sent.\n'));
  assert.doesNotMatch(none.stderr + none.stdout, /to send/);
});

type Refusal = [string[], () => unknown, string];

/** The options that an owner change refuses: a conflict with a call, no change or a bad one. */
function optionRefusals(add: string[]): Refusal[] {
  const mix = (other: string[], owner: string[]) => [...TWO, ...other, ...owner];
  const conflict = (flag: string, owner: string) => `--${flag} does not combine with --${owner}`;
  return [
    [mix(['--to', TO], ['--add-owner', D]), () => 0, conflict('to', 'add-owner')],
    [mix(['--value', '1'], ['--threshold', '2']), () => 0, conflict('value', 'threshold')],
    [mix(['--data', '0x'], ['--swap-owner', `${B}:${D}`]), () => 0, conflict('data',
      'swap-owner')],
    [mix(['--delegatecall'], ['--remove-owner', B]), () => 0, conflict('delegatecall',
      'remove-owner')],
    [TWO, () => 0, 'give --to, --from-file, or one of --swap-owner, --add-owner, ' +
      '--remove-owner and --threshold'],
    [[...add, '--remove-owner', B], () => 0, 'give only one of --swap-owner, --add-owner and ' +
      '--remove-owner'],
    [[...TWO, '--swap-owner', B], () => 0, '--swap-owner must be <old owner>:<new owner>'],
    [[...TWO, '--add-owner', 'zz--remove!'], () => 0, '--add-owner is not an address with a ' +
      'valid checksum: zz--remove!'],
    [[...TWO, '--swap-owner', `${B}:${D}`, '--threshold', '1'], () => 0, '--threshold ' +
      'combines with --add-owner or --remove-owner, not with --swap-owner'],
  ];
}

/** A change that makes the proposer key an owner, refused with the chains where it would. */
function proposerRefusals(add: string[], each: string): Refusal[] {
  const proposer = (chain: string) => `the change makes the proposer key ${DELEGATE} an owner ` +
    `of the Safe on ${chain}; use another address`;
  return [
    [[...TWO, '--add-owner', DELEGATE], () => 0, `${each}sep: ${proposer('sep')}; gno: ` +
      `${proposer('gno')}. ${NOTHING}`],
    [[...TWO, '--swap-owner', `${A}:${DELEGATE}`], () => 0, `${each}sep: ${proposer('sep')}; ` +
      `gno: ${proposer('gno')}. ${NOTHING}`],
    [[...OWNERS, '--chain', 'sep', '--add-owner', DELEGATE], () => 0, proposer('sep')],
    [add, () => (chains = { [SEP]: { nonce: 5, owners: [A] }, [GNO]: { nonce: 9,
      owners: [A, D, DELEGATE] } }), `${each}gno: ${proposer('gno')}. ${NOTHING}`],
  ];
}

test('an owner change refuses before any signature: options, owners, reads, guard, queue',
  async () => {
    const [H, H2] = [`0x${'ab'.repeat(32)}`, `0x${'ef'.repeat(32)}`];
    const queued = (nonce: number, to: string, data: Hex, operation: number | null = 0,
      hash = H) => ({ safeTxHash: hash, nonce: String(nonce), to, value: '0', data, operation });
    const pending = (id: number, ...rows: object[]) => (queues[id] = rows);
    const inner = encodeFunctionData({ abi: SAFE_ABI, functionName: 'addOwnerWithThreshold',
      args: [D, 1n] });
    const packed = encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'],
      [0, SAFE, 0n, 68n, inner]);
    const batch = encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend',
      args: [packed] });
    const [multiSend = ''] = BATCH_CONTRACTS.keys();
    const module = getAddress(`0x${'e5'.repeat(20)}`);
    const first = (n: number, hash = H) => `a pending proposal at nonce ${n} (hash ${hash}) can ` +
      'change the owners or the threshold first: execute or reject it, then run again';
    const each = 'the owner change cannot be proposed on each chain: ';
    const disagree = 'the RPC and the Transaction Service disagree on ';
    const stubHost = new URL(serviceEnv().SAFE_TX_SERVICE_URL).host;
    const viemGno = viemRpcs().get(GNO) ?? { host: '', url: '' };
    const add = [...TWO, '--add-owner', D];
    const swap = [...TWO, '--swap-owner', `${B}:${D}`];
    const cases: Refusal[] = [
      ...optionRefusals(add),
      [swap, () => (chains = { [SEP]: { nonce: 5, owners: [A, B] }, [GNO]: { nonce: 9,
        owners: [A, C] } }), `${each}gno: ${B} is not an owner of ${SAFE}. ${NOTHING} To leave ` +
        'a chain out, name the other chains with --chains.'],
      [swap, () => (chains = { [SEP]: { nonce: 5, owners: [A, B] }, [GNO]: { nonce: 9,
        owners: [A, B, D] } }), `${each}gno: the new owner ${D} is already an owner. `],
      [[...add, '--threshold', '2'], () => (chains = { [SEP]: { nonce: 5, owners: [A, B] },
        [GNO]: { nonce: 9, owners: [A, D] } }), `${each}gno: the new owner ${D} is already an ` +
        'owner. '],
      [[...TWO, '--remove-owner', B, '--threshold', '2'], () => (chains = { [SEP]: { nonce: 5,
        owners: [A, B, C] }, [GNO]: { nonce: 9, owners: [A, C] } }), `${each}gno: ${B} is not an ` +
        `owner of ${SAFE}. `],
      [[...TWO, '--threshold', '1'], () => (chains[GNO] = { nonce: 9, down: true }),
        `${each}gno: the owners could not be read: ${stubHost} eth_chainId -> HTTP 500: not a ` +
        `JSON-RPC answer. Check the RPC URL.; ${viemGno.host} eth_chainId -> network error: a ` +
        `real request: ${viemGno.url}. ${NOTHING} To leave a chain out, name the other chains ` +
        'with --chains.'],
      [swap, () => (chains = { [SEP]: { nonce: 5, owners: [A, C] }, [GNO]: { nonce: 9,
        down: true } }), `${each}sep: ${B} is not an owner of ${SAFE}; gno: the owners could not ` +
        'be read: '],
      [add.filter((arg) => arg !== '--allow-safe-changes'), () => 0, 'this transaction can ' +
        'change the Safe: sep: calls the Safe'],
      [add, () => pending(SEP, queued(5, SAFE, thresholdData)), `sep: ${first(5)}\n${NOTHING}`],
      [add, () => pending(SEP, queued(5, TO, TRANSFER), queued(6, SAFE, thresholdData, 0, H2)),
        `sep: ${first(6, H2)}\n${NOTHING}`],
      [add, () => pending(SEP, queued(5, TO, '0x12345678', 2)), `sep: ${first(5)}\n${NOTHING}`],
      [add, () => pending(SEP, queued(5, TO, '0x12345678', null)), `sep: ${first(5)}\n${NOTHING}`],
      [add, () => pending(SEP, queued(5, SAFE, thresholdData), queued(6, SAFE, inner, 0, H2)),
        `sep: ${first(5)}\n${NOTHING}`],
      [add, () => {
        chains[SEP] = { nonce: 5, api: { modules: [module] } };
        pending(SEP, queued(5, module, '0x12345678'), queued(6, SAFE, inner, 0, H2));
      }, `sep: ${first(5)}\n${NOTHING}`],
      [add, () => pending(GNO, queued(9, multiSend, batch, 1)), `gno: ${first(9)}\n${NOTHING}`],
      [[...OWNERS, '--chain', 'sep', '--threshold', '2'], () => {
        chains[SEP] = { nonce: 5, owners: [A, B] };
        pending(SEP, queued(5, SAFE, thresholdData));
      }, first(5)],
      [add, () => routes.set(`GET ${MULTISIG}/queue`, { status: 200, body: { next: 'more',
        results: [] } }), 'sep: the queue holds more than QUEUE_ROWS_MAX = 100 proposals'],
      [add, () => (chains[SEP] = { nonce: 5, owners: [A, B], api: { nonce: 6, threshold: 2 } }),
        `sep: ${disagree}sep: nonce 5 at block ${SEP}, 6 in the service; threshold 1 at block ` +
        `${SEP}, 2 in the service; run again in a minute\n${NOTHING}`],
      [add, () => (chains[GNO] = { nonce: 9, api: { owners: [A, B] } }),
        `gno: ${disagree}gno: owners `],
      [[...OWNERS, '--chain', 'sep', '--threshold', '2'], () => (chains[SEP] = { nonce: 5,
        owners: [A, B], api: { nonce: 6 } }), `${disagree}sep: nonce 5 at block ${SEP}, 6 in the ` +
        'service; run again in a minute'],
      [[...TWO, '--threshold', '2'], () => (chains = { [SEP]: { nonce: 5, owners: [A, B],
        threshold: 2, api: { threshold: 1 } }, [GNO]: { nonce: 9, owners: [A, B] } }),
      `sep: ${disagree}sep: threshold 2 at block ${SEP}, 1 in the service; run again in a ` +
        `minute\n${NOTHING}`],
      [add, () => (chains[SEP] = { nonce: 6, api: { nonce: 5 } }), `sep: ${disagree}sep: ` +
        `nonce 6 at block ${SEP}, 5 in the service; run again in a minute\n${NOTHING}`],
      [[...add, '--dry-run'], () => {
        chains[SEP] = { nonce: 5, owners: [A, B], threshold: 1, api: { nonce: 6, threshold: 2 } };
        pending(SEP, queued(6, SAFE, inner));
      }, `sep: ${disagree}sep: nonce 5 at block ${SEP}, 6 in the service; threshold 1 at block ` +
        `${SEP}, 2 in the service; run again in a minute\n${NOTHING}`],
      ...proposerRefusals(add, each),
    ];
    for (const [args, setup, start] of cases) {
      reset();
      setup();
      clearSeen();
      const r = await cli([...args, ...SEND]);
      assert.deepEqual([r.code, r.out.error.code], [2, start.startsWith('-') ||
        start.startsWith('give') ? 'usage' : 'refused'], start);
      assert.ok(r.out.error.message.startsWith(start), r.out.error.message);
      assert.ok(!r.out.error.message.includes('--rpc-url'), r.out.error.message);
      assert.ok(!seen.some((s) => s.body.includes('signatures')), start);
      assert.deepEqual(proposals(), [], start);
    }
  });

test('a pending transfer below does not refuse; the text asks to check a kept threshold',
  async () => {
    queues[SEP] = [{ safeTxHash: `0x${'cd'.repeat(32)}`, nonce: '5', to: TO, value: '0',
      data: TRANSFER, operation: 0 }];
    const r = await runCli([...TWO, '--add-owner', D, '--yes'], HOSTED);
    const lines = r.stdout.split('\n');
    assert.deepEqual([r.code, sentTo()], [0, [[SEP, 6], [GNO, 9]]], r.stderr);
    assert.match(lines[0] ?? '', /^sep: sent, nonce 6, safeTxHash 0x[0-9a-f]{64}, simulation /);
    assert.ok(lines[0]?.includes(' gas, block 11155111, threshold 1 -> 1, https:'), lines[0]);
    const note = 'Check the threshold before you execute on sep, gno: addOwnerWithThreshold ' +
      'and removeOwner set it again to its value at the block of the plan, and undo a change ' +
      'of the threshold executed before them.';
    assert.equal(lines[2], note);
    const one = await cli([...OWNERS, '--chain', 'sep', '--add-owner', D, '--dry-run', '--json']);
    const data = encodeFunctionData({ abi: SAFE_ABI, functionName: 'addOwnerWithThreshold',
      args: [D, 1n] });
    assert.deepEqual([one.code, one.out.data.safeTxHash, one.out.data.summary.slice(0, 2)], [0,
      safeTxHash({ to: SAFE, value: 0n, data, operation: 0, nonce: 6n }, SAFE, SEP, '1.4.1'),
      [`Owners of ${SAFE} on sep at block ${SEP}`, `Change: addOwnerWithThreshold(owner ${D}, ` +
        '_threshold 1)']], one.stderr);
    assert.ok(one.out.data.summary.includes(note.replace('sep, gno', 'sep')), one.stderr);
    queues[SEP] = [{ safeTxHash: `0x${'cd'.repeat(32)}`, nonce: '5', to: SAFE, value: '0',
      data: thresholdData, operation: 0 }];
    const same = await cli([...OWNERS, '--chain', 'sep', '--nonce', '5', '--add-owner', D,
      '--dry-run', '--json']);
    assert.deepEqual([same.code, same.out.data?.mode], [0, 'dry-run'], same.stderr);
    chains = { [SEP]: { nonce: 5, owners: [A, B], threshold: 2 },
      [GNO]: { nonce: 9, owners: [B, A], threshold: 2 },
      [BASESEP]: { nonce: 2, owners: [A, B, C], threshold: 2 } };
    queues = {};
    const kept = await runCli([...THREE, '--remove-owner', B, '--dry-run'], HOSTED);
    assert.match(kept.stdout, /^Check the threshold before you execute on basesep: /m,
      kept.stderr);
  });

const QUIET: Io = { isTTY: false, out: () => undefined, err: () => undefined,
  confirm: () => Promise.resolve(false) };

/** fn, with the default RPC of viem of chainId sent to /viem/<chainId> of the stub. */
async function viaViem<T>(chainId: number, fn: () => Promise<T>): Promise<T> {
  const url = viemRpcs().get(chainId)?.url;
  const to = `${serviceEnv().SAFE_TX_SERVICE_URL}/viem/${chainId}`;
  const stubbed = globalThis.fetch;
  globalThis.fetch = ((input: string, init?: RequestInit) =>
    stubbed(input === url ? to : input, init)) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = stubbed;
  }
}

test('owner reads past their deadline refuse the run and name the chain', { timeout: 15_000 },
  async (t) => {
    chains[GNO] = { nonce: 9, hang: true };
    const where = [{ chain: 'sep', chainId: SEP, shortName: 'sep' },
      { chain: 'gno', chainId: GNO, shortName: 'gno' }];
    const viem = viemRpcs().get(GNO);
    const failure = await inProcess(t, () => ownerItems(QUIET, where, { safe: SAFE,
      change: { threshold: 1 }, proposer: DELEGATE }, 501).catch((error: unknown) => error));
    assert.ok(failure instanceof CliError, String(failure));
    assert.equal(failure.message, 'the owner change cannot be proposed on each chain: gno: the ' +
      `owners could not be read: ${new URL(serviceEnv().SAFE_TX_SERVICE_URL).host}: half of ` +
      `OWNER_READ_DEADLINE_MS = 501 ms passed; ${String(viem?.host)} eth_chainId -> network ` +
      `error: a real request: ${String(viem?.url)}. Nothing was signed or sent. To leave a ` +
      'chain out, name the other chains with --chains.');
  });

test('the owner reads try the default RPC of viem after the public RPC fails', async (t) => {
  chains[GNO] = { nonce: 9, down: true };
  const where = [{ chain: 'gno', chainId: GNO, shortName: 'gno' }];
  const items = await inProcess(t, () => viaViem(GNO, () =>
    ownerItems(QUIET, where, { safe: SAFE, change: { add: D }, proposer: DELEGATE })));
  const data = encodeFunctionData({ abi: SAFE_ABI, functionName: 'addOwnerWithThreshold',
    args: [D, 1n] });
  assert.deepEqual(items.map((i) => [i.chain, i.tx?.data, i.owner?.block, i.owner?.safeNonce]),
    [['gno', data, String(GNO), '9']]);
  assert.deepEqual(seen.filter((s) => s.body.includes('"eth_chainId"')).map((s) => s.url),
    [`/rpc/${GNO}`, `/viem/${GNO}`]);
});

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

test('--chain simulates as --chains does: the estimate or not run in the summary; a revert ' +
  'refuses before any signature', async () => {
  const one = [...ARGS, '--chain', 'sep'];
  const good = await cli([...one, '--dry-run', '--json']);
  assert.deepEqual([good.code, good.out.data.summary.at(-1)], [0, 'Simulation: success, 3365 gas']);
  assert.ok(good.stderr.includes('  Simulation: success, 3365 gas\nsafe: to send, '), good.stderr);
  assert.doesNotMatch(good.stderr, /WARNING/);
  chains[SEP] = { nonce: 5, revert: true };
  for (const args of [[...one, ...SEND], [...one, '--dry-run', '--json']]) {
    clearSeen();
    const r = await cli(args);
    assert.deepEqual([r.code, r.out.error], [2, { code: 'refused', message: 'the transaction ' +
      `reverts in the simulation: sep: the call reverted without a reason. ${NOTHING}` }]);
    assert.ok(!seen.some((s) => s.body.includes('signatures')));
    assert.deepEqual(proposals(), []);
  }
  chains[SEP] = { nonce: 5, down: true };
  const down = await cli([...one, '--dry-run', '--json']);
  assert.equal(down.code, 0, down.stderr);
  assert.match(down.out.data.summary.at(-1), /^Simulation: not run: /);
  assert.match(down.stderr, /\nsafe: WARNING sep: the simulation did not run: /);
});

const lower = (value: unknown) => String(value).toLowerCase();
const callData = ([call]: unknown[]) =>
  (typeof call === 'object' && call !== null && 'data' in call ? String(call.data) : '');
/** Each RPC call of the simulation of a call to TO, in its order. */
const SIMULATION_CALLS: Record<string, NonNullable<Chain['hangCall']>> = {
  eth_chainId: (method) => method === 'eth_chainId',
  'eth_getCode of the Safe': (method, [address]) =>
    method === 'eth_getCode' && lower(address) === lower(SAFE),
  'VERSION()': (method, params) => method === 'eth_call' &&
    callData(params).startsWith('0xffa1ad74'),
  eth_getStorageAt: (method) => method === 'eth_getStorageAt',
  'eth_getCode of the accessor': (method, [address]) =>
    method === 'eth_getCode' && ![SAFE, TO].map(lower).includes(lower(address)),
  'eth_getCode of the target': (method, [address]) =>
    method === 'eth_getCode' && lower(address) === lower(TO),
  simulateAndRevert: (method, params) => method === 'eth_call' &&
    callData(params).startsWith('0xb4faba09'),
};

test('a simulation past SIMULATION_DEADLINE_MS is not run, with a warning, on --chains and ' +
  '--chain, whichever of its RPC calls hangs; the run is sent', { timeout: 60_000 }, async (t) => {
  const tx: Tx = { to: getAddress(TO), value: 0n, data: '0x', operation: 0 };
  let err = '';
  const io: Io = { ...QUIET, err: (text) => void (err += text) };
  const run = () => inProcess(t, () => viaViem(SEP, () => proposeOnChains(
    [{ chain: 'sep', chainId: SEP, shortName: 'sep', tx }],
    { safe: SAFE, note: 'rent', absent: [], simulationDeadlineMs: 501, dryRun: false,
      delegate: privateKeyToAccount(DELEGATE_KEY), allowSafeChanges: false },
    { io, json: true, yes: true })));
  const [stub, viem] = [new URL(serviceEnv().SAFE_TX_SERVICE_URL).host, viemRpcs().get(SEP)];
  const limit = 'SIMULATION_DEADLINE_MS = 501 ms passed';
  const cases: [string, Chain][] = [['the public RPC', { nonce: 5, hang: true }],
    ...Object.entries(SIMULATION_CALLS).map(([name, hangCall]): [string, Chain] =>
      [name, { nonce: 5, hangCall }])];
  for (const [name, chain] of cases) {
    chains[SEP] = chain;
    err = '';
    clearSeen();
    const start = performance.now();
    await run();
    assert.ok(performance.now() - start < 3000, `${name}: the simulation waited past its deadline`);
    assert.deepEqual(sentTo(), [[SEP, 5]], name);
    const warnings = err.split('\n').filter((line) => line.includes('WARNING'));
    assert.deepEqual(warnings, chain.hangCall === undefined ? [] : ['safe: WARNING sep: the ' +
      `simulation did not run: ${stub}: half of ${limit}; ${String(viem?.host)}: ${limit}`],
    name);
  }
  chains[SEP] = { nonce: 5, hang: true };
  clearSeen();
  const one = await cli([...ARGS, '--chain', 'sep', ...SEND]);
  const why = `${stub}: half of SIMULATION_DEADLINE_MS = 20000 ms passed; ` +
    `${String(viem?.host)} eth_chainId -> network error: a real request: ${String(viem?.url)}`;
  assert.deepEqual([one.code, one.out.data.mode, one.out.data.summary.at(-1), sentTo()],
    [0, 'sent', `Simulation: not run: ${why}`, [[SEP, 5]]], one.stderr);
  assert.ok(one.stderr.includes(`\nsafe: WARNING sep: the simulation did not run: ${why}\n`),
    one.stderr);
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

test('a revert refuses on --chains and --chain, also after pending proposals below the nonce ' +
  'of the plan, before --expect-hash or --expect-plan, and with a queue that cannot be read: the ' +
  'refusal names the pending nonces, and its JSON data holds them', async () => {
  const at = (nonce: string, byte: string) => ({ safeTxHash: `0x${byte.repeat(32)}`, nonce,
    to: TO, value: '0', data: '0x12345678', operation: 0 });
  const one = [...ARGS, '--chain', 'sep'];
  const revert = 'the call reverted without a reason';
  const pendingNote = (note: string) => ` The simulation ran on the current state; ${note}. If ` +
    'this transaction depends on them, put the calls in one batch with --from-file, or propose ' +
    'it after they execute.';
  const refusal = (below: number[]) => 'the transaction reverts in the simulation: sep: ' +
    `${revert}.${below.length === 0 ? '' : pendingNote('pending proposals below the nonce of ' +
      `the plan run first: sep at nonce(s) ${below.join(', ')}`)} ${NOTHING}`;
  const wrong = `0x${'ab'.repeat(32)}`;
  chains[SEP] = { nonce: 5, revert: true };
  const cases: [string[], object[], number[]][] = [
    [[...BOTH, ...SEND], [at('5', 'cd')], [5]],
    [[...BOTH, '--expect-plan', wrong, ...SEND], [at('5', 'cd')], [5]],
    [[...BOTH, '--dry-run', '--json'], [at('5', 'cd')], [5]],
    [[...one, ...SEND], [at('5', 'cd')], [5]],
    [[...one, '--expect-hash', wrong, ...SEND], [at('5', 'cd')], [5]],
    [[...one, '--nonce', '7', ...SEND], [at('5', 'cd'), at('5', 'ce'), at('6', 'cf')], [5, 6]],
    [[...one, '--nonce', '5', ...SEND], [at('5', 'cd')], []],
    [[...one, ...SEND], [], []],
    [[...BOTH, ...SEND], [], []]];
  for (const [args, queue, below] of cases) {
    queues[SEP] = queue;
    clearSeen();
    const r = await cli(args);
    const name = args.join(' ');
    assert.deepEqual([r.code, r.out.error, r.out.data], [2,
      { code: 'refused', message: refusal(below) },
      { reverts: [{ chain: 'sep', revert, pendingBelow: below }] }], `${name}\n${r.stderr}`);
    assert.deepEqual(proposals(), [], name);
    assert.ok(!seen.some((s) => s.body.includes('signatures')), name);
    assert.doesNotMatch(r.stderr, /WARNING/, name);
  }
  routes.set(`GET ${MULTISIG}/queue`, (request) => (request.url.includes('nonceOrder=asc') ?
    { status: 500, body: {} } : queueRoute(request)));
  clearSeen();
  const unread = await cli([...one, ...SEND]);
  const why = 'HTTP 500 after 1 attempt(s). Server error.';
  assert.deepEqual([unread.code, unread.out.error, unread.out.data], [2, { code: 'refused',
    message: `the transaction reverts in the simulation: sep: ${revert}.${pendingNote(
      `the pending proposals of sep could not be read (${why})`)} ${NOTHING}` },
  { reverts: [{ chain: 'sep', revert, pendingBelow: null, pendingUnread: why }] }],
  unread.stderr);
  assert.deepEqual(proposals(), []);
});
