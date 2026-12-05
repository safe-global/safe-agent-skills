import { beforeEach, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1';
import { encodeAbiParameters, getAddress, keccak256, parseAbiParameters, recoverAddress,
  stringToBytes, toHex, zeroAddress } from 'viem';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { safeTxHash } from '../scripts/propose.ts';
import { CHAINS } from '../src/chains.ts';
import { proposeOnChains } from '../src/chains-propose.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { CliError } from '../src/errors.ts';
import type { Tx } from '../src/guard.ts';
import {
  AS_DELEGATE, DELEGATE, DELEGATE_KEY, DELEGATES, MULTISIG, OWNER, SAFE, TO, clearSeen, routes,
  runCli, seen, stored, stubFetch,
} from './stub.ts';
import type { Reply, Route, Seen } from './stub.ts';

/** A chain where the Safe is deployed; down: its RPC fails; revert: the simulation reverts. */
type Chain = { nonce: number; revert?: boolean; down?: boolean };

const [SEP, GNO] = [11155111, 100];
const HOSTED = { ...AS_DELEGATE, SAFE_TX_SERVICE_URL: '', SAFE_QUEUE_SERVICE_URL: '',
  SAFE_API_KEY: 'test-key' };
const ARGS = ['tx', 'propose', '--safe', SAFE, '--to', TO, '--note', 'rent'];
const BOTH = [...ARGS, '--chains', 'sep,gno'];
const SEND = ['--yes', '--json'];
const SINGLETON = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762';
const ACCESSOR = '0x3d4BA2E0884aa488718476ca2FB8Efc291A46199';
const NOTHING = 'Nothing was signed or sent.';
const VIEWS: Record<string, (c: Chain) => Hex> = {
  '0xffa1ad74': () => encodeAbiParameters(parseAbiParameters('string'), ['1.4.1']),
  '0xa0e67e2b': () => encodeAbiParameters(parseAbiParameters('address[]'), [[OWNER.address]]),
  '0xe75235b8': () => encodeAbiParameters(parseAbiParameters('uint256'), [1n]),
  '0xaffed0e0': (c) => encodeAbiParameters(parseAbiParameters('uint256'), [BigInt(c.nonce)]),
  '0xcc2f8452': () => encodeAbiParameters(parseAbiParameters('address[], address'),
    [[], '0x0000000000000000000000000000000000000001']),
};

let chains: Record<number, Chain> = {};
let queues: Record<number, object[]> = {};

const word = (n: bigint) => n.toString(16).padStart(64, '0');
const ok = (result: unknown): Reply => ({ status: 200, body: { jsonrpc: '2.0', id: 1, result } });
/** The revert data of simulateAndRevert: 3365 gas, and success or a revert without data. */
const simulated = (success: boolean) =>
  `0x${[1n, 0x80n, 0xd25n, success ? 1n : 0n, 0x60n, 0n].map(word).join('')}`;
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
const proposed = () => proposals().map((s) =>
  JSON.parse(s.body) as { chainId: number; nonce: number; signatures: Hex[] });
const sentTo = () => proposed().map((b) => [b.chainId, b.nonce]);

function ethCall(c: Chain | undefined, call: unknown): Reply {
  const data = typeof call === 'object' && call !== null && 'data' in call ? String(call.data) : '';
  if (!data.startsWith('0xb4faba09')) return ok(VIEWS[data.slice(0, 10)]?.(c ?? { nonce: 0 }));
  return { status: 200, body: { jsonrpc: '2.0', id: 1,
    error: { code: 3, message: 'execution reverted', data: simulated(!c?.revert) } } };
}

const METHODS: Record<string, (c: Chain | undefined, id: number, params: unknown[]) => Reply> = {
  eth_chainId: (_c, id) => ok(toHex(id)),
  eth_blockNumber: () => ok('0x10'),
  eth_getCode: (c, _id, [address]) => ok(c !== undefined && [SAFE, ACCESSOR]
    .some((a) => a.toLowerCase() === String(address).toLowerCase()) ? '0x60' : '0x'),
  eth_getStorageAt: (_c, _id, [, slot]) =>
    ok(`0x${'0'.repeat(24)}${(slot === '0x0' ? SINGLETON : zeroAddress).slice(2)}`),
  eth_call: (c, _id, [call]) => ethCall(c, call),
};

/** The JSON-RPC of /rpc/<chainId>: the Safe exists on the chains of `chains` only. */
function rpcRoute(request: Seen): Reply {
  const id = Number(/^\/rpc\/(\d+)$/.exec(request.url)?.[1]);
  const c = chains[id];
  if (c?.down) return { status: 500, body: {} };
  const { method, params = [] } = JSON.parse(request.body) as
    { method: string; params?: unknown[] };
  return METHODS[method]?.(c, id, params) ?? { status: 404, body: {} };
}

function queueRoute(request: Seen): Reply {
  const query = new URLSearchParams(request.url.split('?')[1]);
  const items = queues[Number(query.get('safes')?.split(':')[1])] ?? [];
  const results = query.get('nonceOrder') === 'desc' ? items.toReversed() : items;
  return { status: 200, body: { count: items.length, next: null, results } };
}

const safeInfo = (id: number): Route => () => {
  const c = chains[id];
  if (c === undefined) return { status: 404, body: { detail: 'Not found.' } };
  return { status: 200, body: { nonce: String(c.nonce), threshold: 1, owners: [OWNER.address],
    version: '1.4.1', modules: [], guard: zeroAddress, fallbackHandler: zeroAddress } };
};

/** The Safe on sep (nonce 5) and gno (nonce 9), with a delegate registered for every chain. */
function reset(): void {
  chains = { [SEP]: { nonce: 5 }, [GNO]: { nonce: 9 } };
  queues = {};
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [{ safe: SAFE,
    delegate: DELEGATE, delegator: OWNER.address, chainId: null, label: 'test' }] } });
  routes.set(`GET ${MULTISIG}/queue`, queueRoute);
  routes.set('POST *', rpcRoute);
  for (const [slug, id] of Object.entries(CHAINS)) {
    routes.set(`GET /tx-service/${slug}/api/v1/about/ethereum-rpc/`,
      { status: 200, body: { chain_id: id } });
    routes.set(`GET /tx-service/${slug}/api/v1/safes/${SAFE}/`, safeInfo(id));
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
    [ARGS, () => 0, 'usage', 'give either --chain <slug> or --chains'],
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

test('a dry run prints every row and the plan digest; --expect-plan sends only that plan',
  async () => {
    const dry = await cli([...BOTH, '--dry-run', '--json']);
    const plan = digest([[GNO, hashOf(GNO, 9)], [SEP, hashOf(SEP, 5)]]);
    assert.deepEqual([dry.code, dry.out.data], [0, { mode: 'dry-run', safe: SAFE, absent: [],
      rows: [row('sep', SEP, 5, 'not sent'), row('gno', GNO, 9, 'not sent')], planDigest: plan,
      next: { expectPlan: plan } }]);
    assert.ok(dry.stderr.includes(`safe: to send, run again without --dry-run and with ` +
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
      confirm: async () => events.push('asked') > 0 && yes };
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
    confirm: async () => false };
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
