import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeFunctionData, getAddress, parseAbi } from 'viem';
import type { Address } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import { EXIT } from '../src/errors.ts';
import type { ErrorCode } from '../src/errors.ts';
import { brokenOwnerRule, ownerChange, ownerTx, readChange, readOwners } from '../src/owner.ts';
import type { OwnerChange, OwnerState } from '../src/owner.ts';
import './home.ts';

type Reply = { status?: number; body: unknown };
type Hit = { path: string; method?: string; params?: unknown[] };
type Flags = Record<string, string | true>;
type World = { chainId: unknown; block: string; code: string; version: Reply; owners: Reply;
  threshold: Reply };

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// OwnerManager of Safe 1.3.0 and 1.4.1 (contracts/base/OwnerManager.sol).
const SAFE_ABI = parseAbi([
  'function swapOwner(address prevOwner, address oldOwner, address newOwner)',
  'function addOwnerWithThreshold(address owner, uint256 _threshold)',
  'function removeOwner(address prevOwner, address owner, uint256 _threshold)',
  'function changeThreshold(uint256 _threshold)']);
const SAFE: Address = '0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
const SENTINEL: Address = '0x0000000000000000000000000000000000000001';
const ZERO: Address = '0x0000000000000000000000000000000000000000';
const CONFIG_PATH = '/api/v1/chains/11155111/';
const FLOOR = 'tx owner supports Safe 1.3.0 and later';
const BLOCK = 9059393n;
const at = (byte: string) => getAddress(`0x${byte.repeat(20)}`);
const A = at('a1');
const B = at('b2');
const C = at('c3');
const D = at('d4');
const word = (value: string) => value.slice(2).toLowerCase().padStart(64, '0');
const state = (owners: Address[], threshold: number): OwnerState =>
  ({ safe: SAFE, block: BLOCK, version: '1.4.1', owners, threshold });
const swapData = (prev: Address, old: Address, owner: Address) =>
  encodeFunctionData({ abi: SAFE_ABI, functionName: 'swapOwner', args: [prev, old, owner] });
const addData = (owner: Address, threshold: number) => encodeFunctionData({ abi: SAFE_ABI,
  functionName: 'addOwnerWithThreshold', args: [owner, BigInt(threshold)] });
const removeData = (prev: Address, owner: Address, threshold: number) => encodeFunctionData({
  abi: SAFE_ABI, functionName: 'removeOwner', args: [prev, owner, BigInt(threshold)] });
const thresholdData = (threshold: number) => encodeFunctionData({ abi: SAFE_ABI,
  functionName: 'changeThreshold', args: [BigInt(threshold)] });

const ok = (result: unknown): Reply => ({ body: { jsonrpc: '2.0', id: 1, result } });
const fail = (code: number, message: string, data?: string): Reply =>
  ({ body: { jsonrpc: '2.0', id: 1, error: { code, message, data } } });
const REVERTED = fail(3, 'execution reverted', '0x');
const version = (v: string) => ok(encodeAbiParameters([{ type: 'string' }], [v]));
const ownerList = (list: Address[]) => ok(encodeAbiParameters([{ type: 'address[]' }], [list]));
const thresholdOf = (n: bigint) => ok(encodeAbiParameters([{ type: 'uint256' }], [n]));
const fresh = (): World => ({ chainId: '0xaa36a7', block: '0x8a3c41', code: '0x60',
  version: version('1.4.1'), owners: ownerList([A, B, C]), threshold: thresholdOf(2n) });
const CALLS: Record<string, 'version' | 'owners' | 'threshold'> =
  { '0xffa1ad74': 'version', '0xa0e67e2b': 'owners', '0xe75235b8': 'threshold' };
const BAD: Reply = { status: 400, body: {} };

let world = fresh();
let hits: Hit[] = [];
let configs: Record<string, Reply> = {};

/** An eth_call at the block of eth_blockNumber; any other block tag, 'latest' too, fails. */
function ethCall([call, tag]: unknown[]): Reply {
  const data = typeof call === 'object' && call !== null && 'data' in call ? call.data : '';
  const name = CALLS[String(data)];
  return name === undefined || tag !== world.block ? BAD : world[name];
}

const METHODS: Record<string, (params: unknown[]) => Reply> = {
  eth_chainId: () => ok(world.chainId),
  eth_blockNumber: () => ok(world.block),
  eth_getCode: ([address]) => ok(address === SAFE ? world.code : '0x'),
  eth_call: ethCall,
};

function route(hit: Hit): Reply {
  if (hit.path.startsWith('/api/')) return configs[hit.path] ?? { status: 404, body: {} };
  const reply = METHODS[hit.method ?? ''];
  return reply === undefined ? BAD : reply(hit.params ?? []);
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  const rpc: { method?: string; params?: unknown[] } = text ? JSON.parse(text) : {};
  const hit = { path: req.url ?? '', ...rpc };
  hits.push(hit);
  const reply = route(hit);
  res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(reply.body));
}

const server = createServer((req, res) => { void handle(req, res); }).listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const host = new URL(origin).host;
const ep = { url: `${origin}/rpc`, host };

after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  [world, hits, configs] = [fresh(), [], {}];
  process.env.SAFE_AGENT_SKILL_TEST = '1';
});

async function owner(over: Flags) {
  const flags: Flags = { chain: 'sep', safe: SAFE, 'rpc-url': `${origin}/rpc`, ...over };
  const argv = Object.entries(flags).flatMap(([k, v]) => (v === true ? [`--${k}`] : [`--${k}`, v]));
  const io = { stdout: '', isTTY: false, out: (text: string) => { io.stdout += text; },
    err: (text: string) => { io.stdout += text; }, confirm: () => Promise.resolve(false) };
  const code = await main(['tx', 'owner', ...argv], COMMANDS, io);
  return { code, stdout: io.stdout };
}

/** Runs with --json; checks the error code, its exit code and the message start. */
async function fails(code: ErrorCode, start: string, over: Flags) {
  const r = await owner({ ...over, json: true });
  const { error } = JSON.parse(r.stdout);
  assert.deepEqual([r.code, error.code], [EXIT[code], code], start);
  assert.ok(error.message.startsWith(start), error.message);
}

test('swapOwner: prevOwner is the sentinel for the first owner, else the owner before', () => {
  const s = state([A, B, C], 2);
  const cases: [Address, Address, Address[]][] =
    [[A, SENTINEL, [D, B, C]], [B, A, [A, D, C]], [C, B, [A, B, D]]];
  for (const [old, prev, after] of cases) {
    const built = ownerChange(s, { swap: [old, D] });
    assert.equal(built.data, swapData(prev, old, D));
    assert.deepEqual([built.prevOwner, built.change], [prev, { method: 'swapOwner',
      args: { prevOwner: prev, oldOwner: old, newOwner: D }, ownersAfter: after,
      thresholdAfter: 2 }]);
  }
  assert.deepEqual(s, state([A, B, C], 2));
  assert.deepEqual(ownerChange(s, { swap: [B, D] }).summary, [
    `Change: swapOwner(prevOwner ${A}, oldOwner ${B}, newOwner ${D})`,
    `Owners before (3): ${A}, ${B}, ${C}`, `Owners after (3): ${A}, ${D}, ${C}`,
    'Threshold: 2 -> 2', `prevOwner: ${A} (the owner before ${B})`]);
  assert.equal(ownerChange(s, { swap: [A, D] }).summary.at(-1),
    `prevOwner: ${SENTINEL} (the sentinel: ${A} is the first owner)`);
});

const down = (from: number, to: number, count: number) =>
  `the threshold goes down from ${from} to ${to}: a transaction then needs the approval of only ` +
  `${to} of ${count} owner(s)`;

test('removeOwner: prevOwner by position; the threshold is kept, given or lowered', () => {
  const s = state([A, B, C], 2);
  const cases: [Address, Address, Address[]][] = [[A, SENTINEL, [B, C]], [B, A, [A, C]],
    [C, B, [A, B]]];
  for (const [old, prev, after] of cases) {
    for (const [wanted, threshold] of [[undefined, 2], [1, 1], [2, 2]] as const) {
      const built = ownerChange(s, { remove: old, threshold: wanted });
      assert.equal(built.data, removeData(prev, old, threshold));
      assert.deepEqual([built.prevOwner, built.change], [prev, { method: 'removeOwner',
        args: { prevOwner: prev, owner: old, _threshold: threshold }, ownersAfter: after,
        thresholdAfter: threshold }]);
      assert.equal(built.summary.length, 5);
      assert.deepEqual(built.warnings, threshold === 1 ? [down(2, 1, 2)] : []);
    }
  }
  assert.deepEqual(s, state([A, B, C], 2));
  const full = state([A, B, C], 3);
  const lowered = ownerChange(full, { remove: C });
  assert.equal(lowered.data, removeData(B, C, 2));
  assert.deepEqual(lowered.summary.slice(1), [`Owners before (3): ${A}, ${B}, ${C}`,
    `Owners after (2): ${A}, ${B}`, 'Threshold: 3 -> 2',
    `prevOwner: ${B} (the owner before ${C})`]);
  assert.deepEqual(lowered.warnings, [down(3, 2, 2)]);
  const last = ownerChange(state([A, B], 2), { remove: A });
  assert.deepEqual([last.data, last.warnings], [removeData(SENTINEL, A, 1), [down(2, 1, 1)]]);
  const given = ownerChange(full, { remove: C, threshold: 1 });
  assert.deepEqual([given.data, given.summary.length], [removeData(B, C, 1), 5]);
});

test('addOwnerWithThreshold: the new owner comes first; the threshold is kept or given', () => {
  for (const owners of [[A], [A, B, C]]) {
    const s = state(owners, 1);
    const top = owners.length + 1;
    const cases: [number | undefined, number][] = [[undefined, 1], [1, 1], [top, top]];
    for (const [wanted, threshold] of cases) {
      const built = ownerChange(s, { add: D, threshold: wanted });
      assert.equal(built.data, addData(D, threshold));
      assert.deepEqual([built.prevOwner, built.change], [null, { method: 'addOwnerWithThreshold',
        args: { owner: D, _threshold: threshold }, ownersAfter: [D, ...owners],
        thresholdAfter: threshold }]);
    }
    assert.deepEqual(s.owners, owners);
  }
  assert.deepEqual(ownerChange(state([A], 1), { add: D, threshold: 2 }).summary, [
    `Change: addOwnerWithThreshold(owner ${D}, _threshold 2)`, `Owners before (1): ${A}`,
    `Owners after (2): ${D}, ${A}`, 'Threshold: 1 -> 2']);
});

test('changeThreshold: from 1 to the owner count', () => {
  const s = state([A, B, C], 2);
  for (const threshold of [1, 3]) {
    const built = ownerChange(s, { threshold });
    assert.equal(built.data, thresholdData(threshold));
    assert.deepEqual([built.prevOwner, built.change], [null, { method: 'changeThreshold',
      args: { _threshold: threshold }, ownersAfter: [A, B, C], thresholdAfter: threshold }]);
    assert.deepEqual(built.warnings, threshold === 1 ? [down(2, 1, 3)] : []);
  }
  assert.deepEqual(ownerChange(s, { threshold: 3 }).summary, ['Change: changeThreshold(' +
    '_threshold 3)', `Owners before (3): ${A}, ${B}, ${C}`, `Owners after (3): ${A}, ${B}, ${C}`,
  'Threshold: 2 -> 3']);
});

test('a change that the Safe would revert is refused, with the reason', () => {
  const s = state([A, B, C], 2);
  const one = state([A], 1);
  const notOwner = (x: Address) => `${x} is not an owner of ${SAFE}`;
  const isNew = (x: Address, why: string) => `the new owner ${x} ${why}`;
  const zero = 'a threshold of 0: a Safe needs a threshold of at least 1';
  const above = (n: number, count: number) =>
    `a threshold of ${n} is above the ${count} owner(s) after the change`;
  const cases: [OwnerState, OwnerChange, string][] = [
    ...[D, ZERO, SENTINEL, SAFE].flatMap((x): [OwnerState, OwnerChange, string][] => [
      [s, { swap: [x, at('e5')] }, notOwner(x)], [s, { remove: x }, notOwner(x)],
      [one, { remove: x }, notOwner(x)]]),
    ...([[A, 'is already an owner'], [C, 'is already an owner'], [ZERO, 'is the zero address'],
      [SENTINEL, 'is the sentinel of the owner list'], [SAFE, 'is the Safe itself']] as const)
      .flatMap(([x, why]): [OwnerState, OwnerChange, string][] => [
        [s, { swap: [A, x] }, isNew(x, why)], [s, { add: x }, isNew(x, why)]]),
    [s, { threshold: 0 }, zero], [s, { add: D, threshold: 0 }, zero],
    [s, { remove: A, threshold: 0 }, zero], [s, { threshold: 4 }, above(4, 3)],
    [s, { add: D, threshold: 5 }, above(5, 4)], [s, { remove: A, threshold: 3 }, above(3, 2)],
    [one, { remove: A }, `${A} is the last owner: a Safe needs at least one owner`],
    [one, { remove: A, threshold: 1 }, `${A} is the last owner: a Safe needs at least one owner`],
    [s, { threshold: 2 }, 'the threshold is already 2: nothing to change']];
  for (const [st, change, message] of cases) {
    assert.throws(() => ownerChange(st, change), { code: 'refused', message }, message);
  }
});

test('ownerChange compares the addresses checksummed, whatever their case', () => {
  const low = (x: Address): Address => `0x${x.slice(2).toLowerCase()}`;
  const s = state([A, B, C], 2);
  const lower = { ...s, safe: low(SAFE), owners: [A, B, C].map(low) };
  const already = (x: Address) => `the new owner ${x} is already an owner`;
  const cases: [OwnerState, OwnerChange, string][] = [[s, { add: low(B) }, already(B)],
    [s, { swap: [A, low(C)] }, already(C)], [lower, { add: B }, already(B)],
    [lower, { swap: [low(A), SAFE] }, `the new owner ${SAFE} is the Safe itself`]];
  for (const [st, change, message] of cases) {
    assert.throws(() => ownerChange(st, change), { code: 'refused', message }, message);
  }
  const built = ownerChange(lower, { remove: low(B) });
  assert.deepEqual([built.data, built.prevOwner, built.change.ownersAfter, built.summary[1]],
    [removeData(A, B, 2), A, [A, C], `Owners before (3): ${A}, ${B}, ${C}`]);
});

test('readOwners: the code, VERSION() and the owners at one block', async () => {
  assert.deepEqual(await readOwners(ep, 'sep', SAFE), state([A, B, C], 2));
  const call = (data: string) => ['eth_call', [{ to: SAFE, data }, '0x8a3c41']];
  assert.deepEqual(hits.map((h) => [h.method, h.params]), [['eth_blockNumber', []],
    ['eth_getCode', [SAFE, '0x8a3c41']], call('0xffa1ad74'), call('0xa0e67e2b'),
    call('0xe75235b8')]);
  for (const v of ['1.3.0', '1.5.0', '2.0.0']) {
    world.version = version(v);
    assert.equal((await readOwners(ep, 'sep', SAFE)).version, v);
  }
});

test('tx owner refuses an RPC of another chain before it reads the Safe', async () => {
  world.chainId = '0x2105';
  await fails('refused', `the RPC ${host} serves chain 8453, not sep (11155111)`, { add: D });
  assert.deepEqual(hits.map((h) => h.method), ['eth_chainId']);
});

test('readOwners refuses no contract and a version below 1.3.0', async () => {
  [world, hits] = [{ ...fresh(), code: '0x' }, []];
  await assert.rejects(readOwners(ep, 'sep', SAFE),
    { code: 'refused', message: `no contract at ${SAFE} on sep` });
  assert.equal(hits.length, 2);
  for (const prefix of ['0xef0100', '0xEF0100']) {
    [world, hits] = [{ ...fresh(), code: `${prefix}${'ab'.repeat(20)}` }, []];
    await assert.rejects(readOwners(ep, 'sep', SAFE), { code: 'refused', message: `${SAFE} on ` +
      'sep is an account with an EIP-7702 delegation, not a Safe proxy: its key can act alone' });
    assert.equal(hits.length, 2);
  }
  const unreadable = `${SAFE} on sep has no readable VERSION(): ${FLOOR}`;
  const cases: [Reply, string][] = [[ok('0x'), unreadable],
    ...['1.2.0', '1.1.1', '0.9.9', 'v1.4.1', '1.3', '1.4.1+L2'].map((v): [Reply, string] =>
      [version(v), `${SAFE} on sep has Safe version "${v}": ${FLOOR}`])];
  for (const [reply, message] of cases) {
    [world, hits] = [{ ...fresh(), version: reply }, []];
    await assert.rejects(readOwners(ep, 'sep', SAFE), { code: 'refused', message });
    assert.equal(hits.length, 3);
  }
});

test('readOwners: an answer that breaks the rules of OwnerManager is a server error', async () => {
  const start = `${host} eth_call: unexpected answer:`;
  const list = `${start} getOwners() is not a list of distinct owners`;
  const abi = `${start} getOwners() or getThreshold() is not an ABI address[] or uint256`;
  const cases: [Partial<World>, string][] = [[{ owners: ownerList([]) }, list],
    [{ owners: ownerList([A, B, A]) }, list], [{ owners: ownerList([A, ZERO]) }, list],
    [{ owners: ownerList([SENTINEL, A]) }, list],
    [{ threshold: thresholdOf(0n) }, `${start} getThreshold() 0 is not from 1 to the 3 owner(s)`],
    [{ threshold: thresholdOf(4n) }, `${start} getThreshold() 4 is not from 1 to the 3 owner(s)`],
    [{ owners: ok('0x1234') }, abi], [{ threshold: ok('0x') }, abi],
    [{ owners: ok(7) }, `${host} eth_call getOwners(): not hex`],
    [{ block: 'nope' }, `${host} eth_blockNumber: not hex`]];
  for (const [over, message] of cases) {
    world = { ...fresh(), ...over };
    await assert.rejects(readOwners(ep, 'sep', SAFE), { code: 'server_error', message });
  }
});

test('readOwners: a revert or an EVM error of a call means no set-up Safe', async (t) => {
  const notSafe = (call: string, code: number, message: string) => `${SAFE} on sep is not a ` +
    `set-up Safe: ${call} failed (JSON-RPC error ${code}: "${message}")`;
  const reverted = 'execution reverted';
  const evm = 'EVM error: InvalidFEOpcode';
  const panic = `0x4e487b71${word('0x32')}`;
  const cases: [Partial<World>, string][] = [
    [{ owners: fail(3, reverted, panic) }, notSafe('getOwners()', 3, reverted)],
    [{ owners: fail(3, reverted) }, notSafe('getOwners()', 3, reverted)],
    [{ owners: fail(-32000, reverted) }, notSafe('getOwners()', -32000, reverted)],
    [{ owners: fail(-32003, evm) }, notSafe('getOwners()', -32003, evm)],
    [{ threshold: fail(-32003, evm) }, notSafe('getThreshold()', -32003, evm)],
    [{ version: REVERTED }, notSafe('VERSION()', 3, reverted)]];
  for (const [over, message] of cases) {
    world = { ...fresh(), ...over };
    await assert.rejects(readOwners(ep, 'sep', SAFE), { code: 'refused', message });
  }
  t.mock.method(Math, 'random', () => 0);
  world = { ...fresh(), owners: fail(-32000, 'header not found') };
  await assert.rejects(readOwners(ep, 'sep', SAFE), { code: 'server_error',
    message: `${host} eth_call -> block not found after 3 attempts. Wait, or use another RPC.` });
  world = { ...fresh(), owners: fail(-32003, evm) };
  await fails('refused', notSafe('getOwners()', -32003, evm), { threshold: '1' });
});

test('tx owner prints the summary and the Safe transaction; --json gives the data', async () => {
  const r = await owner({ remove: C });
  assert.deepEqual([r.code, r.stdout.split('\n')], [0, [
    `Safe ${SAFE} 1.4.1 on sep (11155111) at block 9059393, RPC ${host}`,
    `Change: removeOwner(prevOwner ${B}, owner ${C}, _threshold 2)`,
    `Owners before (3): ${A}, ${B}, ${C}`, `Owners after (2): ${A}, ${B}`, 'Threshold: 2 -> 2',
    `prevOwner: ${B} (the owner before ${C})`,
    `Safe transaction: to ${SAFE}, value 0 wei, operation 0 (call)`,
    `Data: 0xf8dc5dd9${word(B)}${word(C)}${word('0x2')}`, '']]);
  const j = await owner({ add: D.toLowerCase(), threshold: '3', json: true });
  assert.deepEqual([j.code, JSON.parse(j.stdout)], [0, { ok: true, data: { chain: 'sep',
    chainId: 11155111, safe: SAFE, block: '9059393', version: '1.4.1', owners: [A, B, C],
    threshold: 2,
    change: { method: 'addOwnerWithThreshold', args: { owner: D, _threshold: 3 },
      ownersAfter: [D, A, B, C], thresholdAfter: 3 }, warnings: [], prevOwner: null,
    safeTx: { to: SAFE, value: '0', data: `0x0d582f13${word(D)}${word('0x3')}`,
      operation: 0 } } }]);
  await fails('refused', 'the threshold is already 2: nothing to change', { threshold: '2' });
  [world.owners, world.threshold] = [ownerList([A]), thresholdOf(1n)];
  await fails('refused', `${A} is the last owner: a Safe needs at least one owner`, { remove: A });
});

test('a removal from a 2-of-2 Safe to a 1-of-1 Safe warns in text and JSON', async () => {
  [world.owners, world.threshold] = [ownerList([A, B]), thresholdOf(2n)];
  const { stdout } = await owner({ remove: B });
  assert.equal(stdout.split('\n')[1], `WARNING ${down(2, 1, 1)}.`);
  const { data } = JSON.parse((await owner({ remove: B, json: true })).stdout);
  assert.deepEqual([data.threshold, data.change.thresholdAfter, data.warnings],
    [2, 1, [down(2, 1, 1)]]);
});

test('bad input is a usage error, and nothing is sent', async () => {
  const one = 'give only one of --swap, --add and --remove';
  const pair = '--swap must be <old owner>:<new owner>';
  const digits = '--threshold must be a whole number of 1 to 9 digits';
  const mixed = '0x000000000000000000000000000000000000DeaD';
  const cases: [Flags, string][] = [[{}, 'give one of --swap, --add, --remove or --threshold'],
    [{ add: D, remove: A }, one], [{ swap: `${A}:${D}`, add: D }, one],
    [{ swap: `${A}:${D}`, threshold: '1' }, '--threshold combines with --add or --remove, ' +
      'not with --swap'],
    ...[A, `${A}:${D}:${B}`, ''].map((swap): [Flags, string] => [{ swap }, pair]),
    [{ swap: `${A}:0x1234` }, '--swap: 0x1234 is not a valid address'],
    [{ swap: `:${D}` }, '--swap:  is not a valid address'],
    [{ add: mixed }, `--add: ${mixed} is not a valid address`],
    [{ remove: 'nope' }, '--remove: nope is not a valid address'],
    ...['+1', '1.5', 'x', '', '0x2', '1234567890'].map((threshold): [Flags, string] =>
      [{ threshold }, digits]),
    [{ safe: '0x1234', add: D }, '--safe: 0x1234 is not a valid address'],
    [{ chain: 'nope', add: D }, 'unknown chain slug: "nope"'],
    [{ add: D, 'rpc-url': 'ftp://x' }, '--rpc-url must be an http(s):// URL']];
  for (const [flags, start] of cases) await fails('usage', start, flags);
  assert.equal(hits.length, 0);
});

test('without --rpc-url: the publicRpcUri of the Safe Config Service', async () => {
  configs[CONFIG_PATH] = { body: { publicRpcUri: { authentication: 'NO_AUTHENTICATION',
    value: `${origin}/rpc` } } };
  const r = await ownerTx({ chain: 'sep', safe: SAFE, threshold: '1' }, origin);
  assert.equal(r.text.at(-1), `Data: 0x694e80c3${word('0x1')}`);
  assert.deepEqual(hits.map((h) => h.path), [CONFIG_PATH, ...Array(6).fill('/rpc')]);
});

test('node src/cli.ts tx owner --json prints one JSON line', async () => {
  const child = spawn(process.execPath, [CLI, 'tx', 'owner', '--chain', 'sep', '--safe', SAFE,
    '--swap', `${A}:${D}`, '--rpc-url', `${origin}/rpc`, '--json'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += String(chunk)));
  assert.deepEqual(await once(child, 'close'), [0, null]);
  const data = `0xe318b52b${word(SENTINEL)}${word(A)}${word(D)}`;
  assert.equal(stdout, `{"ok":true,"data":{"chain":"sep","chainId":11155111,"safe":"${SAFE}",` +
    `"block":"9059393","version":"1.4.1","owners":["${A}","${B}","${C}"],"threshold":2,` +
    '"change":{"method":' +
    `"swapOwner","args":{"prevOwner":"${SENTINEL}","oldOwner":"${A}","newOwner":"${D}"},` +
    `"ownersAfter":["${D}","${B}","${C}"],"thresholdAfter":2},"warnings":[],` +
    `"prevOwner":"${SENTINEL}",` +
    `"safeTx":{"to":"${SAFE}","value":"0","data":"${data}","operation":0}}}\n`);
});

test('brokenOwnerRule rejects empty, duplicate, zero/sentinel/safe, and bad threshold', () => {
  assert.equal(brokenOwnerRule([A, B], 2n, SAFE), null);
  const badOwnerLists: Address[][] = [[], [A, A.toLowerCase() as Address], [A, ZERO],
    [SENTINEL, A], [SAFE, A], [SAFE.toLowerCase() as Address, A]];
  for (const list of badOwnerLists) {
    assert.match(brokenOwnerRule(list, 1n, SAFE) ?? '', /distinct owners/);
  }
  assert.match(brokenOwnerRule([A, B], 0n, SAFE) ?? '', /not from 1 to the 2/);
  assert.match(brokenOwnerRule([A, B], 3n, SAFE) ?? '', /not from 1 to the 2/);
});

test('readOwners rejects a corrupted RPC returning the Safe itself as an owner', async () => {
  world.owners = ownerList([SAFE, A]);
  world.threshold = thresholdOf(1n);
  await assert.rejects(
    () => readOwners({ url: `${origin}/rpc`, host: new URL(origin).host }, 'sep', SAFE),
    (err: unknown) =>
      err instanceof Error && 'code' in err && err.code === 'server_error'
      && /distinct owners/.test(err.message),
  );
});

test('readChange parses swap, add, remove, and threshold and rejects invalid combinations', () => {
  assert.deepEqual(readChange({ swap: `${A}:${D}` }), { swap: [A, D] });
  assert.deepEqual(readChange({ add: D }), { add: D, threshold: undefined });
  assert.deepEqual(readChange({ add: D, threshold: '3' }), { add: D, threshold: 3 });
  assert.deepEqual(readChange({ remove: A, threshold: '1' }), { remove: A, threshold: 1 });
  assert.deepEqual(readChange({ threshold: '2' }), { threshold: 2 });
  assert.throws(() => readChange({}), { code: 'usage' });
  assert.throws(() => readChange({ add: D, remove: A }), { code: 'usage' });
  assert.throws(() => readChange({ swap: `${A}:${D}`, threshold: '2' }), { code: 'usage' });
});
