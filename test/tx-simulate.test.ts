import { after, afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { concat, decodeFunctionData, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi,
  parseAbiParameters, size, toHex, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import { rpcOption } from '../src/command-input.ts';
import { FIRST_OWNER_SLOT, SENTINEL } from '../src/deployments.ts';
import { CliError, EXIT } from '../src/errors.ts';
import type { ErrorCode } from '../src/errors.ts';
import { decodeBatch, encodeBatch } from '../src/guard.ts';
import { endpoint, rpc } from '../src/rpc.ts';
import { codeAt, resultOf, versionOf } from '../src/safe-read.ts';
import {
  checkGuard, firstFailure, pinpointBatch, resolveSafeSimContext, simulate, simulateWithContext,
} from '../src/simulate.ts';
import { VERSION } from '../src/version.ts';
import './home.ts';

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };
type Hit = { path: string; headers: IncomingHttpHeaders; method?: string; params?: unknown[] };
type Flags = Record<string, string | true>;

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const SAFE = '0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
const EOA = '0x000000000000000000000000000000000000dEaD';
const ACCESSORS = ['0x3d4BA2E0884aa488718476ca2FB8Efc291A46199',
  '0x59AD6735bCd8152B84860Cb256dD9e96b85F69Da', '0x727a77a074D1E6c4530e814F89E618a3298FC044',
  '0x07EfA797c55B5DdE3698d876b277aBb6B893654C', '0xdd35026932273768A3e31F4efF7313B5B7A7199d',
  '0x4191E2e12E8BC5002424CE0c51f9947b02675a44'];
const [EVM, ZK] = [ACCESSORS.slice(0, 4), ACCESSORS.slice(4)];
const SAFE_L2_1_4_1 = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762';
const ZK_SINGLETONS = ['0xB00ce5CCcdEf57e539ddcEd01DF43a13855d9910',
  '0x1727c2c531cf966f902E5927b98490fDFb3b2b70', '0xC35F063962328aC65cED5D4c3fC5dEf8dec68dFa',
  '0x610fcA2e0279Fa1F8C00c8c2F71dF522AD469380'];
const MULTISENDS = ['0xA238CBeb142c10Ef7Ad8442C6D1f9E89e07e7761',
  '0x998739BFdAAdde7C933B942a68053933098f9EDa', '0x0dFcccB95225ffB03c6FBB2559B530C2B7C8A912',
  '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', '0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B',
  '0xf220D3b4DFb23C4ade8C88E526C1353AbAcbC38F', '0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526',
  '0x309D0B190FeCCa8e1D5D8309a16F7e3CB133E885', '0x9641d764fc13c8B624c04430C7356C1C7C8102e2',
  '0x0408EF011960d02349d50286D20531229BCef773', '0x8D29bE29923b68abfDD21e541b9374737B49cdAD'];
const MSCO_1_5_0 = '0xA83c336B20401Af773B6219BA5027174338D1836';
const MSCO_1_4_1 = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';
const WETH = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const UA = `safe-cli/${VERSION} (+https://github.com/safe-global/safe-agent-skills; test)`;
const PUBLIC_UA = `safe-cli/${VERSION} (+https://github.com/safe-global/safe-agent-skills)`;
const SECRET = 'not-a-real-secret';
const CONFIG_PATH = '/api/v1/chains/11155111/';
const REASON = 'ERC20: transfer amount exceeds balance';
const NO_REASON = 'Result: would revert: the call reverted without a reason';
const BATCH = 'a call in the batch reverted; MultiSend 1.1.1, 1.3.0 and 1.4.1 do not return its ' +
  'reason';
const FROM_1_3_0 = 'simulateAndRevert exists from Safe 1.3.0';
const NOT_URL = 'publicRpcUri is not an http(s) URL';

const word = (n: bigint) => n.toString(16).padStart(64, '0');
const hex = (words: string[]): Hex => `0x${words.join('')}`;
const words = (...w: string[]) => hex(w.map((x) => word(BigInt(`0x${x}`))));
// Raw error.data of simulateAndRevert on Sepolia: Safe 1.4.1 SAFE, SimulateTxAccessor 1.4.1.
const S1 = words('1', '80', 'd25', '1', '60', '0'); // call EOA, value 0, data 0x: success
const S2 = hex([word(1n), word(0x120n), word(0x47bbn), word(0n), word(0x60n), word(0x84n),
  '08c379a000000000000000000000000000000000000000000000000000000000',
  '0000002000000000000000000000000000000000000000000000000000000000',
  '0000002645524332303a207472616e7366657220616d6f756e74206578636565',
  '64732062616c616e636500000000000000000000000000000000000000000000', word(0n)]);
const S3 = words('1', '80', '304d', '0', '60', '0'); // 1 wei to EOA from a Safe with 0 ETH
const S6 = words('1', '80', '5689', '0', '60', '0'); // MultiSendCallOnly 1.3.0, USDC transfer
// The eth_call data that gave S1 on Sepolia.
const S1_CALLDATA = `0xb4faba09${word(BigInt(ACCESSORS[0] ?? ''))}${word(0x40n)}${
  word(0xa4n)}1c5fb211${word(0xdeadn)}${word(0n)}${word(0x80n)}${word(0n)}${word(0n)}${
  '0'.repeat(56)}`;
const slot = (address: string) => `0x${'0'.repeat(24)}${address.slice(2)}`;

let world: { chainId: unknown; slot: unknown; code: string[]; version: Reply; simulation: Reply;
  codeError?: string; delegated?: string; block?: string; simulate?: (hit: Hit) => Reply };
let queue: Reply[] = [];
let hits: Hit[] = [];
let configs: Record<string, Reply> = {};
let stderr: string[] = [];

const ok = (result: unknown): Reply => ({ body: { jsonrpc: '2.0', id: 1, result } });
const fail = (code: number, message: string, data?: unknown): Reply =>
  ({ body: { jsonrpc: '2.0', id: 1, error: { code, message, data } } });
const reverted = (data: unknown) => fail(3, 'execution reverted', data);
const version = (v: string) => ok(encodeAbiParameters([{ type: 'string' }], [v]));
const errorString = (reason: string) =>
  concat(['0x08c379a0', encodeAbiParameters([{ type: 'string' }], [reason])]);
/** The error.data of a simulation whose inner call reverted with returnData; estimate 9. */
const failed = (returnData: Hex): Hex => {
  const inner = encodeAbiParameters(parseAbiParameters('uint256, bool, bytes'),
    [9n, false, returnData]);
  return concat([toHex(1n, { size: 32 }), toHex(size(inner), { size: 32 }), inner]);
};
const callData = (h: Hit | undefined) => {
  const call = h?.params?.[0];
  return typeof call === 'object' && call !== null && 'data' in call ? String(call.data) : '';
};
const isSimulation = (h: Hit) => callData(h).startsWith('0xb4faba09');
// 0x, simulateAndRevert selector and 3 words, simulate selector and 3 words: 2+8+192+8+192.
const opWord = (h: Hit | undefined) => callData(h).slice(402, 466);

function getCode(first: unknown): Reply {
  if (first === world.codeError) return fail(-32602, 'bad');
  if (first === world.delegated) return ok(`0xef0100${SAFE_L2_1_4_1.slice(2)}`);
  return ok(world.code.includes(String(first)) ? '0x60' : '0x');
}

/** The answer by JSON-RPC method; any other method is an eth_call. */
const METHODS = new Map<string, (first: unknown) => Reply>([
  ['eth_chainId', () => ok(world.chainId)],
  ['eth_getStorageAt', () => ok(world.slot)],
  ['eth_getCode', getCode],
  ['eth_blockNumber', () => ok(world.block)],
]);

function rpcReply(hit: Hit): Reply {
  const queued = queue.shift();
  if (queued !== undefined) return queued;
  const [first] = hit.params ?? [];
  const reply = METHODS.get(hit.method ?? '');
  if (reply !== undefined) return reply(first);
  if (JSON.stringify(first).includes('0xffa1ad74')) return world.version;
  return world.simulate === undefined ? world.simulation : world.simulate(hit);
}

function route(hit: Hit): Reply {
  if (hit.path.startsWith('/api/')) return configs[hit.path] ?? { status: 404, body: {} };
  if (!hit.path.startsWith('/rpc')) return { status: 403, body: { error: 'Blocked' } };
  return rpcReply(hit);
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  const rpc: { method?: string; params?: unknown[] } = text ? JSON.parse(text) : {};
  const hit = { path: req.url ?? '', headers: req.headers, ...rpc };
  hits.push(hit);
  const reply = route(hit);
  res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers });
  res.end(reply.text ?? JSON.stringify(reply.body));
}

const server = createServer((req, res) => { void handle(req, res); }).listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const host = new URL(origin).host;

after(() => { server.closeAllConnections(); server.close(); });
afterEach(() => { mock.restoreAll(); });
beforeEach(() => {
  world = { chainId: '0xaa36a7', slot: slot(SAFE_L2_1_4_1), code: [SAFE, ...ACCESSORS],
    version: version('1.4.1'), simulation: reverted(S1) };
  [queue, hits, configs, stderr] = [[], [], {}, []];
  delete process.env.SAFE_API_KEY;
  process.env.SAFE_AGENT_SKILL_TEST = '1';
  mock.method(process.stderr, 'write', (chunk: string) => stderr.push(chunk) > 0);
});

async function sim(over: Flags = {}) {
  const flags: Flags = { chain: 'sep', safe: SAFE, to: EOA, 'rpc-url': `${origin}/rpc`, ...over };
  const argv = Object.entries(flags).flatMap(([k, v]) => (v === true ? [`--${k}`] : [`--${k}`, v]));
  const io = { stdout: '', isTTY: false, out: (text: string) => { io.stdout += text; },
    err: (text: string) => { io.stdout += text; }, confirm: () => Promise.resolve(false) };
  const code = await main(['tx', 'simulate', ...argv], COMMANDS, io);
  return { code, lines: io.stdout.split('\n') };
}

async function json(over: Flags = {}) {
  const r = await sim({ ...over, json: true });
  const { data, error } = JSON.parse(r.lines[0] ?? '');
  return { exit: r.code, data, code: error?.code, message: error?.message };
}

/** Runs with --json; checks the error code, its exit code, the message start and no secret. */
async function fails(code: ErrorCode, start: string, over: Flags = {}) {
  const r = await json(over);
  assert.deepEqual([r.exit, r.code], [EXIT[code], code], start);
  assert.ok(r.message.startsWith(start) && !r.message.includes(SECRET), r.message);
}

test('success on Sepolia: the calldata sent there, the text and the headers', async () => {
  process.env.SAFE_API_KEY = SECRET;
  assert.deepEqual(await sim(), { code: 0, lines: [
    `Safe ${SAFE} 1.4.1 on sep (11155111), RPC ${host}`, 'Result: would succeed',
    'Estimate: 3365 gas for the inner call only, without the signature checks and the ' +
    'execTransaction overhead.', 'Guards do not run in a simulation.', ''] });
  assert.deepEqual(hits.map((h) => [h.path, h.method, h.params]), [
    ['/rpc', 'eth_chainId', []], ['/rpc', 'eth_getCode', [SAFE, 'latest']],
    ['/rpc', 'eth_call', [{ to: SAFE, data: '0xffa1ad74' }, 'latest']],
    ['/rpc', 'eth_getStorageAt', [SAFE, '0x0', 'latest']],
    ['/rpc', 'eth_getCode', [ACCESSORS[0], 'latest']], ['/rpc', 'eth_getCode', [EOA, 'latest']],
    ['/rpc', 'eth_call', [{ to: SAFE, data: S1_CALLDATA }, 'latest']]]);
  assert.ok(!JSON.stringify(hits).includes(SECRET));
  assert.deepEqual([...new Set(hits.map((h) => [h.headers['user-agent'],
    h.headers['content-type']].join()))], [`${PUBLIC_UA},application/json`]);
});

test('a revert gives its reason, a panic code, raw data or no reason, with exit 0', async () => {
  const panic = concat(['0x4e487b71', toHex(0x11n, { size: 32 })]);
  const [injected, long] = ['x\nResult: would succeed', 'r'.repeat(1500)];
  const longRaw: Hex = `0x${'ab'.repeat(750)}`;
  const cases: [Reply, unknown, string][] = [
    [reverted(S2), { reason: REASON }, JSON.stringify(REASON)],
    [fail(3, 'execution reverted: \u0000\u0001junk', S2), { reason: REASON }, `"${REASON}"`],
    [reverted(failed(errorString(injected))), { reason: injected }, '"x\\nResult: would succeed"'],
    [reverted(failed(errorString(long))), { reason: long },
      `"${'r'.repeat(1000)}"... (cut, 1500 characters)`],
    [reverted(failed(panic)), { panic: '0x11' }, 'panic 0x11'],
    [reverted(failed('0xdeadbeef')), { raw: '0xdeadbeef' }, 'revert data 0xdeadbeef'],
    [reverted(failed(longRaw)), { raw: longRaw },
      `revert data ${longRaw.slice(0, 1000)}... (cut, 1502 characters)`],
    [reverted(S3), { raw: '0x' }, 'the call reverted without a reason'],
    [fail(-32015, 'VM execution error.', S3), { raw: '0x' }, 'the call reverted without a reason']];
  for (const [simulation, revert, text] of cases) {
    world.simulation = simulation;
    assert.deepEqual((await json()).data.revert, revert);
    const r = await sim();
    assert.deepEqual([r.code, r.lines.length, r.lines[1]], [0, 5, `Result: would revert: ${text}`]);
    assert.ok(!r.lines.some((line) => line.startsWith('Result: would succeed')), text);
  }
  world.simulation = reverted(S6);
  for (const to of MULTISENDS) {
    assert.equal((await sim({ to, delegatecall: true })).lines[1], `${NO_REASON}; ${BATCH}`);
    assert.equal(opWord(hits.at(-1)), word(1n));
  }
  assert.equal((await sim({ to: MSCO_1_5_0, delegatecall: true })).lines[1], NO_REASON);
  assert.equal((await sim({ to: MULTISENDS[0] ?? '' })).lines[1], NO_REASON);
  assert.equal(opWord(hits.at(-1)), word(0n));
});

test('a target with no code: data or a delegatecall warns, a transfer does not', async () => {
  const warning = (what: string) =>
    `WARNING the target ${EOA} has no code on sep: the call ${what}.`;
  const nothing = warning('does nothing');
  const data = '0xa9059cbb';
  // A delegatecall never sends its value.
  const cases: [Flags, string[], string | null][] = [[{ data }, [], nothing],
    [{ data, value: '7' }, [], warning('runs no code and only sends 7 wei')],
    [{ delegatecall: true }, [], nothing], [{ delegatecall: true, value: '7' }, [], nothing],
    [{}, [], null], [{ data: '0x', value: '7' }, [], null], [{ data }, [EOA], null],
    [{ data, value: '7' }, [EOA], null], [{ delegatecall: true }, [EOA], null]];
  for (const [flags, code, warns] of cases) {
    world.code = [SAFE, ...ACCESSORS, ...code];
    assert.equal((await json(flags)).data.targetHasCode, code.length > 0);
    const r = await sim(flags);
    assert.deepEqual(r.lines.slice(1, -3), ['Result: would succeed', ...(warns ? [warns] : [])]);
  }
  [world.codeError, hits] = [EOA, []];
  await fails('rejected', `${host} eth_getCode -> JSON-RPC error -32602: "bad"`, { data });
  assert.deepEqual(hits.at(-1)?.params, [EOA, 'latest']);
  assert.equal(hits.filter(isSimulation).length, 0);
});

test('refused before the simulation: no contract, VERSION() below 1.3.0, chain ID', async () => {
  const at = `${SAFE} on sep`;
  const unreadable = `${at} has no readable VERSION(): ${FROM_1_3_0}`;
  const notSafe = (code: number, message: string) =>
    `${at} is not a set-up Safe: VERSION() failed (JSON-RPC error ${code}: "${message}")`;
  const cases: [Reply, string][] = [[reverted('0x'), notSafe(3, 'execution reverted')],
    [fail(-32000, 'execution reverted'), notSafe(-32000, 'execution reverted')],
    [fail(-32003, 'EVM error: InvalidFEOpcode'), notSafe(-32003, 'EVM error: InvalidFEOpcode')],
    [ok('0x'), unreadable], [ok('0x1234'), unreadable],
    ...['1.1.1', '1.2.0', '0.9.9', 'v1.4.1', '1.3', '1.4.1+L2'].map((v): [Reply, string] =>
      [version(v), `${at} has Safe version "${v}": ${FROM_1_3_0}`]),
    [version('9'.repeat(1500)),
      `${at} has Safe version "${'9'.repeat(1000)}"... (cut, 1500 characters)`]];
  for (const [reply, start] of cases) {
    world.version = reply;
    await fails('refused', start);
  }
  world.version = fail(-32603, 'internal error');
  await fails('rejected', `${host} eth_call -> JSON-RPC error -32603: "internal error"`);
  world.code = [];
  await fails('refused', `no contract at ${SAFE} on sep`);
  world.delegated = SAFE;
  await fails('refused', `${at} is an account with an EIP-7702 delegation, not a Safe proxy`);
  world.delegated = undefined;
  assert.equal(hits.filter(isSimulation).length, 0);
  world.code = [SAFE, ...ACCESSORS];
  for (const v of ['1.3.0', '1.5.0', '2.0.0']) {
    world.version = version(v);
    assert.equal((await json()).data.version, v);
  }
  [world.chainId, hits] = ['0x2105', []];
  await fails('refused', `the RPC ${host} serves chain 8453, not sep (11155111)`);
  assert.equal(hits.length, 1);
});

test('the accessor: the first with code of the flavour of the singleton, or refused', async () => {
  const evm = [SAFE_L2_1_4_1, `0x${'12'.repeat(20)}`, `0x${'0'.repeat(40)}`];
  const cases: [string, string, string, string[], string[]][] = [
    ...evm.map((s): [string, string, string, string[], string[]] => ['sep', '0xaa36a7', s, EVM, ZK]),
    ...ZK_SINGLETONS.map((s): [string, string, string, string[], string[]] =>
      ['zksync', '0x144', s.toLowerCase(), ZK, EVM])];
  for (const [chain, chainId, singleton, own, other] of cases) {
    world.chainId = chainId;
    world.slot = slot(singleton);
    for (const [i, accessor] of own.entries()) {
      [world.code, hits] = [[SAFE, ...other, accessor], []];
      assert.equal((await json({ chain })).data.accessor, accessor);
      const asked = hits.filter((h) => h.method === 'eth_getCode').map((h) => h.params?.[0]);
      assert.deepEqual(asked, [SAFE, ...own.slice(0, i + 1), EOA]);
      assert.ok(callData(hits.at(-1)).includes(accessor.slice(2).toLowerCase()));
    }
    [world.code, hits] = [[SAFE, ...other], []];
    const flavour = own === ZK ? 'zksync' : 'evm';
    const r = await json({ chain });
    assert.deepEqual([r.exit, r.code], [2, 'refused']);
    assert.ok(r.message.startsWith(`no SimulateTxAccessor for a Safe of the ${flavour} flavour ` +
      `on ${chain}: no code at ${own.join(', ')}`), r.message);
    assert.equal(hits.filter(isSimulation).length, 0);
  }
  // zkSync singleton on Sepolia is refused even when zkSync accessor has bytecode
  [world.chainId, world.slot, world.code, hits] =
    ['0xaa36a7', slot(ZK_SINGLETONS[0] ?? ''), [SAFE, ...ZK], []];
  const crossChain = await json({ chain: 'sep' });
  assert.deepEqual([crossChain.exit, crossChain.code], [2, 'refused']);
  assert.ok(crossChain.message.includes('none deployed on chain 11155111'), crossChain.message);
  assert.equal(hits.filter(isSimulation).length, 0);
});

test('strict decode: any other answer of simulateAndRevert is a server error', async () => {
  const cases: [Reply, string][] = [[ok('0x'), 'the call did not revert'],
    [fail(3, 'execution reverted'), 'no hex revert data'], [fail(3, S1), 'no hex revert data'],
    [reverted('nothex'), 'no hex revert data'],
    [reverted(S1.slice(0, 66)), 'the revert data is shorter than 64 bytes'],
    [reverted(words('0', '80', 'd25', '1', '60', '0')), 'the delegatecall to the accessor failed'],
    [reverted(words('2', '80', 'd25', '1', '60', '0')), 'the delegatecall to the accessor failed'],
    [reverted(words('1', '0')), 'the length word 0 is below 128'],
    [reverted(`${S1}${word(0n)}`), 'the length word 128 is below 128 or does not match the 160'],
    [reverted(words('1', '80', 'd25', '2', '60', '0')), 'the payload is not (uint256, bool'],
    [reverted(words('1', '80', 'd25', '1', '1000', '0')), 'the payload is not']];
  for (const [simulation, why] of cases) {
    world.simulation = simulation;
    await fails('server_error', `unexpected answer from simulateAndRevert: ${why}`);
  }
  for (const bad of [`0x${'1'.repeat(64)}`, `0x${'0'.repeat(40)}`, `${slot(SAFE_L2_1_4_1)}0`, 7]) {
    world.slot = bad;
    await fails('server_error', `${host} eth_getStorageAt: slot 0x0 is not an address`);
  }
  for (const chainId of ['0x', 'nonsense', 7]) {
    world.chainId = chainId;
    await fails('server_error', `${host} eth_chainId: not hex`);
  }
});

test('a rate limit is retried up to 3 attempts with backoff, then rate_limited', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const start = performance.now();
  queue = [{ status: 429, text: 'Too Many Requests' }, fail(-32000, 'rate limit exceeded')];
  assert.equal((await sim()).code, 0);
  assert.ok(performance.now() - start >= 3000);
  assert.deepEqual(stderr, [`safe: ${host} eth_chainId -> rate limited; retry in 1.000s\n`,
    `safe: ${host} eth_chainId -> rate limited; retry in 2.000s\n`]);
  queue = [fail(15, 'a'), fail(-32005, 'b'), fail(-32011, 'c'), ok('0xaa36a7')];
  await fails('rate_limited', `${host} eth_chainId -> rate limited after 3 attempts. Wait, or ` +
    'use another RPC.');
  assert.equal(queue.length, 1);
  [queue, stderr] = [[{ status: 429, text: 'x' }], []];
  await rpc({ url: `${origin}/rpc`, host: 'a\u001b[2J\u202eb' }, 'eth_chainId', []);
  assert.deepEqual(stderr,
    ['safe: a\\x1b[2J\\u202eb eth_chainId -> rate limited; retry in 1.000s\n']);
  queue = [fail(-32000, 'Request limit reached', '0x')];
  assert.equal((await sim()).code, 0);
  const reverts: [number, string][] =
    [[3, 'rate limit'], [-32000, 'execution reverted: rate limit']];
  for (const [code, message] of reverts) {
    [hits, stderr] = [[], []];
    world.simulation = fail(code, message, failed(errorString('rate limit')));
    assert.deepEqual((await json()).data.revert, { reason: 'rate limit' });
    assert.deepEqual([hits.length, stderr], [7, []]);
  }
});

test('without --rpc-url: publicRpcUri of the Safe Config Service, never rpcUri', async () => {
  const values = { chain: 'sep', safe: SAFE, to: EOA };
  const blocked = { authentication: 'NO_AUTHENTICATION', value: `${origin}/blocked/` };
  const config = (publicRpcUri: unknown): Reply => ({ body: { chainId: '11155111',
    rpcUri: blocked, safeAppsRpcUri: blocked, publicRpcUri } });
  const rpcPath = `/rpc/public?key=${SECRET}`;
  const good = { authentication: 'NO_AUTHENTICATION', value: origin + rpcPath };
  configs[CONFIG_PATH] = config(good);
  assert.deepEqual((await simulate(values, origin)).data, { chain: 'sep', chainId: 11155111,
    safe: SAFE, version: '1.4.1', rpcHost: host, accessor: ACCESSORS[0], targetHasCode: false,
    executable: null, success: true, estimate: 3365n, revert: null });
  assert.deepEqual(hits.map((h) => h.path), [CONFIG_PATH, ...Array(7).fill(rpcPath)]);
  assert.equal(hits[0]?.headers['user-agent'], UA);
  const failures: [Reply | undefined, string][] = [[undefined, 'HTTP 404'],
    [{ text: 'not json' }, 'no publicRpcUri'], [config(null), 'no publicRpcUri'],
    [{ ...config(good), status: 500 }, 'HTTP 500'],
    [config({ authentication: 'API_KEY_PATH', value: origin }), 'it needs authentication'],
    [config({ authentication: 'NO_AUTHENTICATION', value: 'wss://x' }), NOT_URL],
    [config({ authentication: 'NO_AUTHENTICATION', value: 7 }), NOT_URL]];
  for (const [reply, why] of failures) {
    configs = reply === undefined ? {} : { [CONFIG_PATH]: reply };
    await assert.rejects(simulate(values, origin), { code: 'network_error', message: 'no public ' +
      `RPC for chain 11155111 from the Safe Config Service (${host}): ${why}. Pass --rpc-url.` });
  }
});

test('bad input is a usage error, and nothing is sent', async () => {
  const cases: [Flags, string][] = [
    ...['nope', 'SEP', '__proto__', 'toString'].map((chain): [Flags, string] =>
      [{ chain }, `unknown chain slug: "${chain}". Known slugs: eth, oeth, xdc,`]),
    [{ safe: '0x1234' }, '--safe: 0x1234 is not a valid address'],
    [{ to: '0x000000000000000000000000000000000000DeaD' }, '--to: 0x000000000000000000000000000000000000DeaD is not a valid address'],
    ...['+1', '0x10', '1.5', '1e18', '', (2n ** 256n).toString()].map((value): [Flags, string] =>
      [{ value }, '--value must be a whole number of wei, from 0 to 2^256 - 1']),
    ...['0x1', 'abcd', '0xzz'].map((data): [Flags, string] => [{ data }, '--data must be 0x']),
    ...['ftp://x', 'http://', `https://user:${SECRET}@example.com/`, 'not a url'].map(
      (url): [Flags, string] => [{ 'rpc-url': url }, '--rpc-url must be an http(s):// URL ' +
        'with a host and no user name or password'])];
  for (const [flags, start] of cases) await fails('usage', start, flags);
  assert.equal(hits.length, 0);
  const max = await json({ value: (2n ** 256n - 1n).toString(), safe: SAFE.toLowerCase() });
  assert.deepEqual([max.exit, max.data.safe], [0, SAFE]);
  assert.ok(callData(hits.at(-1)).includes('f'.repeat(64)));
});

test('transport errors name the RPC host, never its path, query or answer body', async (t) => {
  const line = `${host} eth_chainId ->`;
  const cases: [Reply, ErrorCode, string][] = [
    [{ status: 500, text: SECRET }, 'server_error', `${line} HTTP 500: not a JSON-RPC answer.`],
    [{ status: 301, headers: { location: `${origin}/rpc` } }, 'rejected', `${line} HTTP 301:`],
    [{ text: 'x'.repeat(10 * 1024 * 1024 + 1) }, 'server_error', `${line} HTTP 200: the ` +
      'response body is over MAX_BODY_BYTES = 10485760 bytes; the rest was not read'],
    [fail(-32602, 'invalid'), 'rejected', `${line} JSON-RPC error -32602: "invalid"`]];
  for (const [reply, code, start] of cases) {
    [queue, hits] = [[reply], []];
    await fails(code, start, { 'rpc-url': `${origin}/rpc/${SECRET}?key=${SECRET}` });
    assert.equal(hits.length, 1);
  }
  await fails('network_error', '127.0.0.1:1 eth_chainId -> network error: fetch failed: bad port',
    { 'rpc-url': `http://127.0.0.1:1/${SECRET}?key=${SECRET}` });
  const limits: number[] = [];
  const timedOut = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    limits.push(ms);
    return AbortSignal.abort(timedOut);
  });
  await fails('network_error', `${line} network error: The operation was aborted due to timeout`);
  assert.deepEqual(limits, [60_000]);
});

test('node src/cli.ts tx simulate --json prints one JSON line; a revert exits 0', async () => {
  world.simulation = reverted(S2);
  const child = spawn(process.execPath, [CLI, 'tx', 'simulate', '--chain', 'sep', '--safe', SAFE,
    '--to', EOA, '--rpc-url', `${origin}/rpc`, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += String(chunk)));
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.equal(stdout, `{"ok":true,"data":{"chain":"sep","chainId":11155111,"safe":"${SAFE}",` +
    `"version":"1.4.1","rpcHost":"${host}","accessor":"${String(ACCESSORS[0])}",` +
    '"targetHasCode":false,' +
    `"executable":false,"success":false,"estimate":"18363","revert":{"reason":"${REASON}"}}}\n`);
});

test('exported helpers: rpcOption, resultOf, codeAt, versionOf, resolveSafeSimContext',
  async () => {
    const ep = endpoint(`${origin}/rpc`);
    assert.ok(ep !== null);
    assert.equal(rpcOption({}), null);
    assert.equal(rpcOption({ 'rpc-url': `${origin}/rpc` })?.host, host);
    assert.throws(() => rpcOption({ 'rpc-url': 'ftp://bad' }), CliError);
    assert.equal(resultOf(ep, 'eth_getCode', { result: '0x60' }), '0x60');
    assert.throws(() => resultOf(ep, 'eth_getCode', { result: 'not-hex' }), CliError);
    assert.equal(await codeAt(ep, SAFE), '0x60');
    assert.equal(versionOf({ result: encodeAbiParameters([{ type: 'string' }], ['1.4.1']) }),
      '1.4.1');
    assert.equal(versionOf({ result: '0x' }), null);
    const tx = { to: EOA as Address, value: 0n, data: '0x' as Hex, operation: 0 as const };
    const ctx = await resolveSafeSimContext(ep, SAFE, 'sep');
    assert.equal(ctx.version, '1.4.1');
    assert.equal((await simulateWithContext(ep, tx, ctx)).success, true);
  });

const GUARD: Address = '0x4444444444444444444444444444444444444444';
const OWNER: Address = '0x5555555555555555555555555555555555555555';
const GUARD_CHECK = parseAbi(['function checkTransaction(address to, uint256 value, bytes data, ' +
  'uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, ' +
  'address refundReceiver, bytes signatures, address msgSender)']);
/** The answers of checkGuard() when a guard with code is installed. */
const guardAnswers = (reply: Reply) => [ok(slot(GUARD)), ok('0x60'), ok(slot(OWNER)), reply];

test('checkGuard: no guard, no code, a guard that allows and one that reverts', async () => {
  const ep = endpoint(`${origin}/rpc`);
  assert.ok(ep !== null);
  const tx = { to: EOA as Address, value: 3n, data: '0x12' as Hex, operation: 0 as const };
  queue = [ok(slot(zeroAddress))];
  assert.deepEqual(await checkGuard(ep, SAFE, tx),
    { guard: null, allowed: true, executor: null, revertText: null });
  queue = [ok(slot(GUARD)), ok('0x')];
  assert.deepEqual(await checkGuard(ep, SAFE, tx), { guard: GUARD, allowed: false,
    executor: null, revertText: `guard ${GUARD} has no contract code` });

  [queue, hits] = [guardAnswers(ok('0x')), []];
  assert.deepEqual(await checkGuard(ep, SAFE, tx),
    { guard: GUARD, allowed: true, executor: OWNER, revertText: null });
  // The first owner is owners[SENTINEL] of the mapping at slot 2, and the guard sees it as the
  // sender of the transaction.
  assert.equal(FIRST_OWNER_SLOT, keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }], [SENTINEL, 2n])));
  assert.deepEqual(hits[2]?.params, [SAFE, FIRST_OWNER_SLOT, 'latest']);
  assert.deepEqual(decodeFunctionData({ abi: GUARD_CHECK, data: callData(hits[3]) as Hex }).args,
    [EOA, 3n, '0x12', 0, 0n, 0n, 0n, zeroAddress, zeroAddress, '0x', OWNER]);

  // A revert is no denial: real signatures or another owner can pass.
  const reverts: [Reply, string][] = [
    [reverted(errorString('blocked by guard')), '"blocked by guard"'],
    [reverted(concat(['0x4e487b71', toHex(0x11n, { size: 32 })])), 'panic 0x11'],
    [reverted('0xdeadbeef'), 'revert data 0xdeadbeef'],
    [fail(3, 'guard denied', '0x'), '"guard denied"']];
  for (const [reply, revertText] of reverts) {
    queue = guardAnswers(reply);
    assert.deepEqual(await checkGuard(ep, SAFE, tx),
      { guard: GUARD, allowed: null, executor: OWNER, revertText });
  }
});

test('--check-guard: the result says what the guard lets the simulation know', async () => {
  const start = (simulation: Hex) => [ok('0xaa36a7'), ok('0x60'), version('1.4.1'),
    ok(slot(SAFE_L2_1_4_1)), ok('0x60'), ok('0x'), reverted(simulation)];
  const deny = reverted(errorString('blocked by guard'));
  const check = `Guard ${GUARD}: checkTransaction for the owner ${OWNER} with empty signatures`;
  const allows = `${check} allows it; checkAfterExecution did not run.`;
  const reverts = `${check} REVERTED ("blocked by guard"); with real signatures or another owner ` +
    'it may pass.';
  const stopped = `Result: would revert at the guard: guard ${GUARD} has no contract code`;
  const each = `Guard ${GUARD}: each transaction reverts.`;
  const cases: [Hex, Reply[], boolean | null, string[], string][] = [
    [S1, [ok(slot(zeroAddress))], true, ['Result: would succeed'], 'Guard: none installed.'],
    [S1, guardAnswers(ok('0x')), null, ['Result: would succeed'], allows],
    [S1, guardAnswers(deny), null, ['Result: unknown: the inner call would succeed, but the ' +
      'guard reverted in this check.'], reverts],
    [S1, [ok(slot(GUARD)), ok('0x')], false, [stopped, 'Inner call without the guard: succeeds'],
      each],
    [S2, [ok(slot(zeroAddress))], false, [`Result: would revert: "${REASON}"`],
      'Guard: none installed.'],
    [S2, guardAnswers(ok('0x')), false, [`Result: would revert: "${REASON}"`], allows],
    [S2, guardAnswers(deny), false, [`Result: would revert: "${REASON}"`], reverts],
    [S2, [ok(slot(GUARD)), ok('0x')], false,
      [stopped, `Inner call without the guard: reverts: "${REASON}"`], each]];
  for (const [simulation, guardReplies, executable, result, line] of cases) {
    queue = [...start(simulation), ...guardReplies];
    const { code, lines } = await sim({ 'check-guard': true });
    assert.deepEqual([code, lines.slice(1, 1 + result.length)], [0, result]);
    assert.ok(lines.includes(line), lines.join('\n'));
    queue = [...start(simulation), ...guardReplies];
    const { exit, data } = await json({ 'check-guard': true });
    assert.deepEqual([exit, data.executable, data.success], [0, executable, simulation === S1]);
  }
});

const MS_ABI = parseAbi(['function multiSend(bytes transactions)']);
const pack = (op: 0 | 1, to: Address, value: bigint, data: Hex) =>
  concat([toHex(op, { size: 1 }), to, toHex(value, { size: 32 }),
    toHex(size(data), { size: 32 }), data]);
const batchOf = (calls: Hex[]) => encodeFunctionData({ abi: MS_ABI, functionName: 'multiSend',
  args: [concat(['0x', ...calls])] });

/** A node that runs a batch in order on a Safe that holds some WETH: a call with a value wraps it,
 * one with data sends that amount. Before the block of the batch, the Safe holds nothing. */
const BLOCK = '0x10';
const SIMULATE = parseAbi([
  'function simulateAndRevert(address targetContract, bytes calldataPayload)',
  'function simulate(address to, uint256 value, bytes data, uint8 operation)']);
const send = (amount: bigint) => pack(0, WETH, 0n, toHex(amount, { size: 32 }));
const wrap = (amount: bigint) => pack(0, WETH, amount, '0x');
function runInOrder(held: bigint,
  calls: { value: bigint; data: Hex; operation: number }[]): boolean {
  let balance = held;
  for (const { value, data, operation } of calls) {
    balance += value - (data === '0x' ? 0n : BigInt(data));
    if (balance < 0n || operation === 1) return false;
  }
  return true;
}
function batchNode(held: bigint, returnsReason: boolean) {
  return ({ params }: Hit): Reply => {
    const outer = decodeFunctionData({ abi: SIMULATE, data: callData({ params } as Hit) as Hex });
    const inner = decodeFunctionData({ abi: SIMULATE, data: outer.args[1] as Hex });
    const [, value, data, operation] = inner.args as [Address, bigint, Hex, number];
    const batch = operation === 1 ? decodeBatch(data) : { calls: [{ value, data, operation }] };
    assert.ok('calls' in batch);
    if (runInOrder(params?.[1] === BLOCK ? held : 0n, batch.calls)) return reverted(S1);
    return reverted(failed(operation === 1 && !returnsReason ? '0x' : errorString(REASON)));
  };
}

test('encodeBatch gives the calldata from which decodeBatch reads the same calls', () => {
  const calls = [{ operation: 0, to: WETH as Address, value: 5n, data: '0x' as Hex },
    { operation: 1, to: zeroAddress, value: 0n, data: '0x1234abcd' as Hex }];
  const packed = [pack(0, WETH, 5n, '0x'), pack(1, zeroAddress, 0n, '0x1234abcd')];
  for (const count of [0, 1, 2]) {
    const data = encodeBatch(calls.slice(0, count));
    assert.equal(data, batchOf(packed.slice(0, count)).toLowerCase());
    assert.deepEqual(decodeBatch(data), { calls: calls.slice(0, count) });
  }
});

test('--pinpoint-batch finds the first call that fails when the calls run in order', async () => {
  const at = `(${WETH}) is the first that reverts when the calls run in order, at block 16`;
  const silent = `${at}; the MultiSend does not return the reason.`;
  const label = 'Batch call breakdown: call';
  // [held, calls, index, whether that call alone succeeds]
  const cases: [bigint, Hex[], number, boolean][] = [
    [5n, [wrap(5n), send(10n), send(5n)], 3, true], // Alone, call 2 fails and call 3 passes.
    [2n, [send(2n), send(2n), send(2n)], 2, true], // Alone, no call fails.
    [0n, [send(1n), wrap(9n), send(1n)], 1, false], [0n, [send(1n)], 1, false],
    [0n, [wrap(1n), wrap(1n), wrap(1n), send(4n), wrap(9n)], 4, false]];
  world.code = [...world.code, MSCO_1_5_0, MSCO_1_4_1];
  world.block = BLOCK;
  for (const [held, calls, index, alone] of cases) {
    const flags: Flags = { delegatecall: true, 'pinpoint-batch': true, data: batchOf(calls) };
    world.simulate = batchNode(held, true);
    let r = await sim({ ...flags, to: MSCO_1_5_0 });
    assert.ok(r.lines.includes(`${label} ${index} of ${calls.length} ${at}: "${REASON}"`),
      r.lines.join('\n'));
    world.simulate = batchNode(held, false);
    r = await sim({ ...flags, to: MSCO_1_4_1 });
    const line = r.lines.indexOf(`${label} ${index} of ${calls.length} ${silent}`);
    assert.equal(r.lines[line + 1], `  Alone at that block, call ${index} ${alone
      ? 'succeeds: the calls before it make it revert.' : `reverts: "${REASON}"`}`);
    const { data } = await json({ ...flags, to: MSCO_1_4_1 });
    assert.deepEqual(data.batchPinpoint, { status: 'found', callCount: calls.length, block: '16',
      index, to: WETH, revertText: null,
      alone: { success: alone, revertText: alone ? null : `"${REASON}"` } });
  }
});

test('firstFailure finds each failing call with a logarithmic number of runs', async () => {
  for (let callCount = 0; callCount <= 33; callCount++) {
    assert.equal(await firstFailure(callCount, () => Promise.resolve({ success: true })), null);
    for (let first = 1; first <= callCount; first++) {
      const counts: number[] = [];
      const found = await firstFailure(callCount, (count) => {
        counts.push(count);
        return Promise.resolve({ success: count < first, count });
      });
      assert.deepEqual(found, { index: first, failed: { success: false, count: first } });
      assert.ok(counts.length <= 1 + Math.ceil(Math.log2(callCount)), `${counts}`);
    }
  }
});

test('an extra that was asked for and did not run says why, in text and JSON', async () => {
  const breakdown = 'Batch call breakdown';
  const cases: [Hex, Flags, 'diff' | 'batchPinpoint', string, string][] = [
    [S2, { diff: true }, 'diff', 'Simulated effects (eth_simulateV1)',
      'the inner call reverts, so it has no effects'],
    [S1, { 'pinpoint-batch': true }, 'batchPinpoint', breakdown,
      'the inner call succeeds, so there is no failing call to find'],
    [S2, { 'pinpoint-batch': true }, 'batchPinpoint', breakdown,
      'the transaction is not a delegatecall to a MultiSend'],
    [S2, { 'pinpoint-batch': true, delegatecall: true }, 'batchPinpoint', breakdown,
      `${EOA} is not an official MultiSend on sep`],
    [S2, { 'pinpoint-batch': true, delegatecall: true, to: MSCO_1_5_0, data: '0x12345678' },
      'batchPinpoint', breakdown, 'the batch does not decode: the calldata starts with ' +
      '0x12345678, not the multiSend(bytes) selector 0x8d80ff0a']];
  for (const [simulation, flags, field, label, reason] of cases) {
    world.simulation = reverted(simulation);
    const { code, lines } = await sim(flags);
    assert.equal(code, 0);
    assert.ok(lines.includes(`${label}: skipped: ${reason}.`), lines.join('\n'));
    assert.deepEqual((await json(flags)).data[field], { status: 'skipped', reason });
  }
});

test('pinpointBatch: other chains, an inner delegatecall, and a batch that succeeds by now',
  async () => {
    const ep = endpoint(`${origin}/rpc`);
    assert.ok(ep !== null);
    const data = batchOf([pack(0, EOA, 0n, '0x'), pack(1, zeroAddress, 0n, '0x1234')]);
    const tx = { to: MSCO_1_5_0 as Address, value: 0n, data, operation: 1 as const };
    const ctx = await resolveSafeSimContext(ep, SAFE, 'sep');

    // An official zkSync MultiSendCallOnly that is not deployed on Sepolia is no batch there.
    const zkOnly = '0x0408EF011960d02349d50286D20531229BCef773';
    assert.deepEqual(await pinpointBatch(ep, { ...tx, to: zkOnly }, ctx),
      { status: 'skipped', reason: `${zkOnly} is not an official MultiSend on sep` });

    // MultiSend 1.5.0 sends a call to the zero address to the Safe.
    [hits, world.block, world.simulate] = [[], BLOCK, batchNode(0n, false)];
    assert.deepEqual(await pinpointBatch(ep, tx, ctx), { status: 'found', callCount: 2, block: '16',
      index: 2, to: SAFE, alone: null,
      revertText: 'MultiSendCallOnly rejects an inner delegatecall (operation 1)' });
    // The context is reused, and each simulation reads the same block.
    assert.deepEqual(hits.map((h) => h.method), ['eth_blockNumber', 'eth_call', 'eth_call']);
    assert.ok(hits.slice(1).every((h) => h.params?.[1] === BLOCK));

    world.simulate = undefined;
    assert.deepEqual(await pinpointBatch(ep, tx, ctx),
      { status: 'skipped', reason: 'the batch succeeds at block 16' });
    world.simulation = reverted(failed('0x'));
    assert.deepEqual(await pinpointBatch(ep, { ...tx, data: batchOf([]) }, ctx),
      { status: 'skipped', reason: 'the batch has no calls' });
  });
