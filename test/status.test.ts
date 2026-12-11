import { after, afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, getAddress, maxUint256, parseAbiParameters, toHex,
  zeroAddress } from 'viem';
import type { Address } from 'viem';
import { CHAINS } from '../src/chains.ts';
import { COMMANDS, main } from '../src/cli.ts';
import { MAX_PARALLEL_CHAINS, lookup, viemRpcs } from '../src/lookup.ts';
import { rpc } from '../src/rpc.ts';
import { CONFIG_HOME } from './home.ts';

type Hit = { path: string; headers: IncomingHttpHeaders; text: string; method?: string;
  params?: unknown[] };
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>;
  delayMs?: number };
/** rpc: one reply to every RPC request of the chain; slow: a method whose answers wait 1 s;
 * behind: the count of the next reads at a block that answer "block not found". */
type Chain = { chainId?: string; code: boolean; version: string | null; owners: Address[];
  threshold: bigint; nonce: bigint; singleton: Address; guard: Address; modules: Address[];
  next: Address; delayMs?: number; rpc?: Reply; slow?: string; behind?: number };

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const CONFIG = 'https://safe-config.safe.global';
const API = 'https://api.safe.global';
const PAGE_1 = '/api/v1/chains/?limit=100';
const PAGE_2 = '/api/v1/chains/?limit=100&offset=100';
const ABOUT = '/tx-service/sep/api/v1/about/';
const SECRET = 'not-a-real-api-key';
const SAFE = '0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
const fill = (byte: string) => getAddress(`0x${byte.repeat(20)}`);
const [A, B, C, GUARD, M1, M2] = [fill('aa'), fill('bb'), fill('cc'), fill('dd'), fill('e1'),
  fill('e2')];
const SENTINEL = getAddress('0x0000000000000000000000000000000000000001');
const SAFE_L2_1_4_1 = getAddress('0x29fcB43b46531BcA003ddC8FCB67FFE91900C762');
const ZKSYNC_SAFE_L2_1_3_0 = getAddress('0x1727c2c531cf966f902E5927b98490fDFb3b2b70');
const ABSENT: Chain = { code: false, version: null, owners: [], threshold: 0n, nonce: 0n,
  singleton: zeroAddress, guard: zeroAddress, modules: [], next: SENTINEL };
const DEPLOYED: Chain = { ...ABSENT, code: true, version: '1.4.1', owners: [A, B],
  threshold: 1n, singleton: SAFE_L2_1_4_1 };
const API_SAFE = { address: SAFE, nonce: '1', threshold: 1, owners: [A],
  masterCopy: SAFE_L2_1_4_1, modules: [], guard: zeroAddress, version: '1.4.1' };
const BLOCK = 21_000_000n;
const word = (n: bigint) => n.toString(16).padStart(64, '0');
const ok = (result: unknown): Reply => ({ body: { jsonrpc: '2.0', id: 1, result } });
const REVERTED: Reply = { body: { jsonrpc: '2.0', id: 1,
  error: { code: 3, message: 'execution reverted', data: '0x' } } };
const FAILED: Reply = { status: 500, body: {} };
const ABOUTS: Record<string, Reply> = { xdc: { status: 404, body: {} }, mantle: FAILED };
const OFF: Chain = { ...ABSENT, rpc: { status: 403, body: { error: 'Blocked' } } };
const VIEWS: Record<string, (c: Chain) => Reply> = {
  '0xffa1ad74': (c) => (c.version === null ? REVERTED :
    ok(encodeAbiParameters(parseAbiParameters('string'), [c.version]))),
  '0xa0e67e2b': (c) => ok(encodeAbiParameters(parseAbiParameters('address[]'), [c.owners])),
  '0xe75235b8': (c) => ok(encodeAbiParameters(parseAbiParameters('uint256'), [c.threshold])),
  '0xaffed0e0': (c) => ok(encodeAbiParameters(parseAbiParameters('uint256'), [c.nonce])),
  [`0xcc2f8452${word(1n)}${word(10n)}`]: (c) => (c.version === '1.0.0' ? ok('0x') :
    ok(encodeAbiParameters(parseAbiParameters('address[], address'), [c.modules, c.next]))),
  '0xb2494df3': (c) => ok(encodeAbiParameters(parseAbiParameters('address[]'), [c.modules])),
};

let chains: Record<number, Chain> = {};
let seconds: Record<number, Chain> = {};
let pages: Record<string, Reply> = {};
let about: Reply = {};
let apis: Record<string, Reply> = {};
let hits: Hit[] = [];
let active = new Map<string, number>();
let maxActive = 0;

const slot = (address: Address) => `0x${'0'.repeat(24)}${address.slice(2)}`;
const callData = (first: unknown) => (typeof first === 'object' && first !== null &&
  'data' in first ? String(first.data) : '');

const METHODS: Record<string, (id: number, c: Chain, params: unknown[]) => Reply> = {
  eth_chainId: (id, c) => ok(c.chainId ?? toHex(id)),
  eth_blockNumber: () => ok(toHex(BLOCK)),
  eth_getCode: (_, c) => ok(c.code ? '0x60' : '0x'),
  eth_getStorageAt: (_, c, [, at]) => ok(slot(at === '0x0' ? c.singleton : c.guard)),
  eth_call: (_, c, [call]) => VIEWS[callData(call)]?.(c) ?? REVERTED,
};

function atBlock(c: Chain, params: unknown[]): Reply | undefined {
  // Each read after eth_blockNumber names its block: 'latest' could mix the states of 2 blocks.
  if (params.length > 0 && params.at(-1) !== toHex(BLOCK)) return FAILED;
  if (params.length > 0 && c.behind) {
    c.behind -= 1;
    return { headers: { 'retry-after': '0' }, body: { jsonrpc: '2.0', id: 1,
      error: { code: -32001, message: `block not found: ${toHex(BLOCK)}` } } };
  }
  return undefined;
}

function answer(id: number, c: Chain, hit: Hit): Reply {
  if (c.rpc !== undefined) return c.rpc;
  const params = hit.params ?? [];
  return atBlock(c, params) ?? METHODS[hit.method ?? '']?.(id, c, params) ?? REVERTED;
}

const ABOUT_RE = /^\/tx-service\/([a-z0-9-]+)\/api\/v1\/about\/$/;
const API_RE = new RegExp(`^/tx-service/([a-z0-9-]+)/api/v1/safes/${SAFE}/$`);

function txService(path: string): Reply | undefined {
  if (path === ABOUT) return about;
  const served = ABOUT_RE.exec(path)?.[1];
  if (served !== undefined) return ABOUTS[served] ?? { body: {} };
  const api = API_RE.exec(path)?.[1];
  if (api !== undefined) return apis[api] ?? { status: 404, body: { detail: 'Not found.' } };
  return undefined;
}

const delayOf = (c: Chain, method: string | undefined) =>
  (c.slow && method === c.slow ? 1000 : c.delayMs ?? 0);

async function rpcReply(hit: Hit, kind: string | undefined, id: number): Promise<Reply> {
  active.set(hit.path, (active.get(hit.path) ?? 0) + 1);
  maxActive = Math.max(maxActive, [...active.values()].filter((n) => n > 0).length);
  // Read once: a late request must not read the next test. A second RPC is off by default.
  const c = kind === 'rpc' ? chains[id] ?? ABSENT : seconds[id] ?? OFF;
  await sleep(delayOf(c, hit.method));
  active.set(hit.path, (active.get(hit.path) ?? 1) - 1);
  return answer(id, c, hit);
}

async function route(hit: Hit): Promise<Reply> {
  const service = txService(hit.path);
  if (service !== undefined) return service;
  if (hit.path.startsWith('/api/')) return pages[hit.path] ?? { status: 404, body: {} };
  const [, kind, digits] = /^\/(rpc|second)\/(\d+)$/.exec(hit.path) ?? [];
  const id = Number(digits);
  if (!Number.isInteger(id)) return { status: 403, body: { error: 'Blocked' } };
  return await rpcReply(hit, kind, id);
}

async function serve(req: IncomingMessage, res: ServerResponse) {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  const rpc: { method?: string; params?: unknown[] } = text ? JSON.parse(text) : {};
  const hit = { path: req.url ?? '', headers: req.headers, text, ...rpc };
  hits.push(hit);
  const reply = await route(hit);
  await sleep(reply.delayMs ?? 0);
  res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers });
  res.end(JSON.stringify(reply.body));
}

// rpc() sends one request at a time per host, so the chains get their RPCs on several ports.
const servers = Array.from({ length: 16 }, () => createServer((req, res) => {
  void serve(req, res);
}).listen(0, '127.0.0.1'));
await Promise.all(servers.map((s) => once(s, 'listening')));
const origins = servers.map((s) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`);
const origin = origins[0] ?? '';
const rpcOrigin = (id: number) => origins[Object.values(CHAINS).indexOf(id) % origins.length];
const hostOf = (id: number) => new URL(rpcOrigin(id) ?? '').host;
const VIEM = viemRpcs();
const SECONDS = new Map([...VIEM].flatMap(([id, ep]) => (ep ? [[ep.url, id] as const] : [])));
/** What the second RPC of a chain adds to an error while the stub keeps it off. */
const off = (id: number) => (VIEM.get(id) ? `; ${String(VIEM.get(id)?.host)} eth_chainId -> ` +
  'HTTP 403: not a JSON-RPC answer. Check the RPC URL.' : '');
const broken = (id: number) =>
  `${hostOf(id)} eth_chainId -> HTTP 500: not a JSON-RPC answer. Check the RPC URL.${off(id)}`;
const realFetch = globalThis.fetch;

/** The chain list on two pages; over replaces the entry of a chain ID (null drops it). */
function configPages(over: Record<number, unknown> = {}): Record<string, Reply> {
  const entries = Object.entries(CHAINS).flatMap(([slug, id]) => {
    const rpc = (url: string) => ({ authentication: 'NO_AUTHENTICATION', value: url });
    const entry = { chainId: String(id), shortName: `short-${slug}`,
      rpcUri: rpc(`${origin}/blocked`), publicRpcUri: rpc(`${String(rpcOrigin(id))}/rpc/${id}`) };
    return Object.hasOwn(over, id) ? [over[id]].filter((e) => e !== null) : [entry];
  });
  return { [PAGE_1]: { body: { next: CONFIG + PAGE_2, results: entries.slice(0, 30) } },
    [PAGE_2]: { body: { next: null, results: entries.slice(30) } } };
}

after(() => { servers.forEach((s) => { s.closeAllConnections(); s.close(); }); });
afterEach(() => { mock.restoreAll(); });
beforeEach(() => {
  [chains, pages, hits, active, maxActive, apis] = [{}, configPages(), [], new Map(), 0, {}];
  seconds = {};
  about = { body: {}, headers: { 'x-ratelimit-limit': '5', 'x-ratelimit-remaining': '4',
    'x-ratelimit-reset': '1' } };
  for (const name of ['SAFE_API_KEY', 'SAFE_TX_SERVICE_URL', 'SAFE_QUEUE_SERVICE_URL']) {
    delete process.env[name];
  }
  process.env.SAFE_AGENT_SKILL_TEST = '1';
  mock.method(process.stderr, 'write', () => true);
  mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    const to = SECONDS.has(url) ? `${origin}/second/${String(SECONDS.get(url))}` :
      url.replace(CONFIG, origin).replace(API, origin);
    if (!to.startsWith('http://127.0.0.1:')) throw new Error(`a real request in a test: ${url}`);
    return realFetch(to, init);
  });
});

async function run(args: string[]) {
  let out = '';
  const write = (text: string) => { out += text; };
  const code = await main(['status', ...args], COMMANDS,
    { out: write, err: write, isTTY: false, confirm: () => Promise.resolve(false) });
  return { code, lines: out.split('\n') };
}

async function json(args: string[]) {
  const r = await run([...args, '--json']);
  return { exit: r.code, ...JSON.parse(r.lines[0] ?? '') };
}

/** The fields every chain result starts with; the stub config gives shortName short-<slug>. */
const at = (chain: string, chainId: number, source = 'rpc', rpcHost: string | null = null) =>
  ({ chain, chainId, shortName: `short-${chain}`, source, rpcHost });
const via = (chain: string, chainId: number) => at(chain, chainId, 'rpc', hostOf(chainId));

test('a Safe on 2 of 3 chains: its state on each, owners in the contract order', async () => {
  chains[11155111] = { ...DEPLOYED, owners: [B, C, A], threshold: 2n, nonce: 7n, guard: GUARD,
    modules: [M1, M2] };
  chains[8453] = { ...DEPLOYED, version: '1.3.0', owners: [B], singleton: ZKSYNC_SAFE_L2_1_3_0,
    modules: [M1], next: M1 };
  const r = await json(['--safe', SAFE.toLowerCase(), '--chains', 'sep,base,gno']);
  assert.deepEqual(r, { exit: 0, ok: true, data: { safe: SAFE, chains: [
    { ...via('sep', 11155111), status: 'deployed', block: String(BLOCK), version: '1.4.1',
      flavour: 'evm', owners: [B, C, A], threshold: '2', nonce: '7', guard: GUARD,
      modules: [M1, M2], moreModules: false },
    { ...via('base', 8453), status: 'deployed', block: String(BLOCK), version: '1.3.0',
      flavour: 'zksync', owners: [B], threshold: '1', nonce: '0', guard: null, modules: [M1],
      moreModules: true },
    { ...via('gno', 100), status: 'absent' }],
  deployedOn: ['sep', 'base'], quota: null } });
  const paths = hits.map((h) => h.path);
  assert.deepEqual(paths.slice(0, 2), [PAGE_1, PAGE_2]);
  assert.ok(!paths.includes('/blocked'));
  assert.equal(hits.filter((h) => h.method === 'eth_blockNumber').length, 3, 'one per chain');
  const text = await run(['--safe', SAFE, '--chains', 'sep,base,gno']);
  assert.deepEqual(text, { code: 0, lines: [`Safe ${SAFE}: deployed on 2 of 3 chains.`,
    `sep: "1.4.1" evm, threshold 2/3, nonce 7, guard ${GUARD}, modules: 2`,
    'base: "1.3.0" zksync, threshold 1/1, nonce 0, modules: 1+', 'Absent: gno',
    `Quota: unknown: SAFE_API_KEY is not set, and the config ${CONFIG_HOME}/safe-cli/` +
    'config.json has no API key',
    ''] });
});

test('a Safe 1.0.0: its modules from getModules(), as it has no getModulesPaginated()',
  async () => {
    chains[1] = { ...DEPLOYED, version: '1.0.0', modules: [M1, M2], next: M1 };
    chains[100] = { ...DEPLOYED, version: '1.1.1', modules: [M1], next: M1 };
    const [eth, gno] = await lookup(SAFE, ['eth', 'gno']);
    assert.deepEqual(eth, { ...via('eth', 1), status: 'deployed', block: BLOCK,
      version: '1.0.0', flavour: 'evm', owners: [A, B], threshold: 1n, nonce: 0n, guard: null,
      modules: [M1, M2], moreModules: false });
    assert.deepEqual(gno?.status === 'deployed' && [gno.modules, gno.moreModules], [[M1], true]);
  });

test('a node without the block yet: the read is tried again at the same block', async () => {
  chains[8453] = { ...DEPLOYED, behind: 2 };
  const [base] = await lookup(SAFE, ['base']);
  assert.deepEqual([base?.status, base?.rpcHost], ['deployed', hostOf(8453)]);
  const codes = hits.filter((h) => h.method === 'eth_getCode').map((h) => h.params?.at(-1));
  assert.deepEqual(codes, [toHex(BLOCK), toHex(BLOCK), toHex(BLOCK)]);
  chains[8453] = { ...DEPLOYED, behind: 3 };
  const [late] = await lookup(SAFE, ['base']);
  assert.equal(late?.status === 'error' && late.error,
    `${hostOf(8453)} eth_getCode -> block not found after 3 attempts. Wait, or use another RPC.`);
});

test('errors are per chain; exit 5 only when every chain is an error', async () => {
  chains[11155111] = { ...DEPLOYED, version: null };
  chains[8453] = { ...DEPLOYED, chainId: '0x1' };
  chains[10] = DEPLOYED;
  pages = configPages({ 100: { chainId: '100', shortName: 'bad name', publicRpcUri:
    { authentication: 'API_KEY_PATH', value: `${origin}/rpc/100` } }, 5042: null });
  const r = await json(['--safe', SAFE, '--chains', 'sep,base,gno,arc,oeth']);
  assert.equal(r.exit, 0);
  assert.deepEqual(r.data.chains.map((c: { error?: string; status: string }) =>
    c.error ?? c.status), [`not a Safe: no readable VERSION()${off(11155111)}`,
    `the RPC ${hostOf(8453)} serves chain 1, not base (8453)`,
    `no public RPC: it needs authentication${off(100)}`,
    `no public RPC: the chain is not in the chain list of the Safe Config Service${off(5042)}`,
    'deployed']);
  assert.deepEqual(r.data.chains.map((c: { shortName: unknown }) => c.shortName),
    ['short-sep', 'short-base', null, null, 'short-oeth']);
  assert.deepEqual(r.data.deployedOn, ['oeth']);
  assert.ok(!hits.some((h) => h.path === '/rpc/8453' && h.method === 'eth_blockNumber'));
  const all = await json(['--safe', SAFE, '--chains', 'sep,base']);
  assert.deepEqual(all, { exit: 5, ok: false, error: { code: 'network_error', message:
    `no chain answered:\nsep: not a Safe: no readable VERSION()${off(11155111)}\n` +
    `base: the RPC ${hostOf(8453)} serves chain 1, not base (8453)` } });
});

test('a chain over its deadline is an error, never absent; so is a lookup over its deadline',
  async () => {
    chains[8453] = { ...ABSENT, delayMs: 1000 };
    chains[100] = { ...ABSENT, rpc: { status: 429, body: {} } };
    const start = performance.now();
    assert.deepEqual(await lookup(SAFE, ['sep', 'base', 'gno'], { chainDeadlineMs: 100 }), [
      { ...via('sep', 11155111), status: 'absent' },
      { ...at('base', 8453), status: 'error', error: 'timeout after 0.1 s' },
      { ...at('gno', 100), status: 'error', error: `timeout after 0.05 s${off(100)}` }]);
    chains[11155111] = { ...ABSENT, delayMs: 1000 };
    const error = 'timeout: the lookup took over 0.2 s';
    assert.deepEqual(await lookup(SAFE, ['sep', 'base'], { lookupDeadlineMs: 200 }), [
      { ...at('sep', 11155111), status: 'error', error },
      { ...at('base', 8453), status: 'error', error }]);
    assert.ok(performance.now() - start < 900, 'the deadlines stop the waits and the backoff');
  });

test('a failed RPC falls back to the hosted API, also after a wrong chain ID', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  process.env.SAFE_API_KEY = SECRET;
  const body = { address: SAFE, nonce: '5', threshold: 2, owners: [B, C, A],
    masterCopy: ZKSYNC_SAFE_L2_1_3_0, modules: [M1], fallbackHandler: zeroAddress, guard: GUARD,
    moduleGuard: zeroAddress, version: '1.3.0+L2' };
  const unindexed = (id: number) => `${broken(id)}; API: the Safe is not indexed there`;
  chains[1] = { ...DEPLOYED, rpc: { status: 429, body: {} } };
  for (const id of [10, 8453, 50, 5000]) chains[id] = { ...DEPLOYED, rpc: FAILED };
  chains[100] = { ...DEPLOYED, chainId: '0x1' };
  apis = { eth: { body }, base: { body: { ...body, nonce: '-1' } } };
  assert.deepEqual(await lookup(SAFE.toLowerCase() as Address, ['eth', 'oeth', 'base', 'gno',
    'xdc', 'mantle'], { chainDeadlineMs: 3000 }), [
    { ...at('eth', 1, 'api'), status: 'deployed', block: null, version: '1.3.0', flavour: 'zksync',
      owners: [B, C, A], threshold: 2n, nonce: 5n, guard: GUARD, modules: [M1],
      moreModules: false },
    { ...at('oeth', 10, 'api'), status: 'error', error: unindexed(10) },
    { ...at('base', 8453, 'api'), status: 'error',
      error: `${broken(8453)}; API: no valid nonce in the answer` },
    { ...at('gno', 100, 'api'), status: 'error', error: `the RPC ${hostOf(100)} serves chain ` +
      `1, not gno (100)${off(100)}; API: the Safe is not indexed there` },
    { ...at('xdc', 50, 'api'), status: 'error',
      error: `${broken(50)}; API: the hosted API does not serve xdc` },
    { ...at('mantle', 5000, 'api'), status: 'error',
      error: `${broken(5000)}; API: HTTP 500 after 1 attempt(s). Server error.` }]);
  const asked = (what = 'safes') => hits.flatMap((h) =>
    new RegExp(`^/tx-service/([a-z0-9-]+)/api/v1/${what}/`).exec(h.path)?.slice(1) ?? []);
  assert.deepEqual(asked().toSorted(), ['base', 'eth', 'gno', 'mantle', 'oeth', 'xdc']);
  assert.deepEqual(asked('about').toSorted(), ['gno', 'mantle', 'oeth', 'xdc']);
  apis = { oeth: { body } };
  assert.deepEqual((await run(['--safe', SAFE, '--chains', 'oeth,base'])).lines.slice(0, 3), [
    `Safe ${SAFE}: deployed on 1 of 2 chains.`,
    `oeth: "1.3.0" zksync, threshold 2/3, nonce 5, guard ${GUARD}, modules: 1 (from the API)`,
    `Error on base: ${unindexed(8453)}`]);
  for (const env of [{ SAFE_API_KEY: '' }, { SAFE_API_KEY: SECRET, SAFE_TX_SERVICE_URL: origin }]) {
    Object.assign(process.env, env);
    hits = [];
    assert.deepEqual(await lookup(SAFE, ['oeth']),
      [{ ...at('oeth', 10), status: 'error', error: broken(10) }]);
    assert.deepEqual(asked(), []);
  }
});

test('an invalid or impossible Safe state is an error on both paths', async () => {
  const owners = 'impossible Safe state: getOwners() is not a list of distinct owners';
  const threshold = (n: number, count: number) =>
    `impossible Safe state: getThreshold() ${n} is not from 1 to the ${count} owner(s)`;
  chains[10] = { ...DEPLOYED, owners: [] };
  chains[100] = { ...DEPLOYED, owners: [A, zeroAddress] };
  chains[137] = { ...DEPLOYED, threshold: 0n };
  chains[43114] = { ...DEPLOYED, threshold: 3n };
  assert.deepEqual((await lookup(SAFE, ['oeth', 'gno', 'pol', 'avax'])).map((c) =>
    c.status === 'error' && c.error.split('; ')[0]),
  [owners, owners, threshold(0, 2), threshold(3, 2)]);
  process.env.SAFE_API_KEY = SECRET;
  chains[8453] = { ...DEPLOYED, rpc: FAILED };
  const good = API_SAFE;
  const bad: [Reply, string][] = [
    [{ body: { ...good, address: fill('ab') } }, 'no valid address in the answer'],
    [{ body: { ...good, owners: ['0x1234'] } }, 'no valid owners in the answer'],
    [{ body: { ...good, version: null } }, 'no valid version in the answer'],
    [{ body: { ...good, threshold: -1 } }, 'no valid threshold in the answer'],
    [{ body: { ...good, nonce: String(maxUint256 + 1n) } }, 'no valid nonce in the answer'],
    [{ body: { ...good, owners: [A, A] } }, owners],
    [{ body: { ...good, owners: [SENTINEL] } }, owners],
    [{ body: { ...good, threshold: 2 } }, threshold(2, 1)],
    [{ status: 500, body: good }, 'HTTP 500 after 1 attempt(s). Server error.']];
  for (const [reply, error] of bad) {
    apis = { base: reply };
    const [r] = await lookup(SAFE, ['base']);
    assert.equal(r?.status === 'error' && r.error, `${broken(8453)}; API: ${error}`);
  }
});

test('the fallback ends at its deadlines; none starts after the lookup deadline', async () => {
  process.env.SAFE_API_KEY = SECRET;
  chains[11155111] = { ...ABSENT, delayMs: 1000 };
  const [late] = await lookup(SAFE, ['sep'], { lookupDeadlineMs: 100 });
  assert.equal(late?.status === 'error' && late.error, 'timeout: the lookup took over 0.1 s');
  assert.ok(!hits.some((h) => h.path.includes('/tx-service/')));
  chains[10] = { ...DEPLOYED, rpc: FAILED };
  apis = { oeth: { body: {}, delayMs: 1000 } };
  const start = performance.now();
  const [chain] = await lookup(SAFE, ['oeth'], { chainDeadlineMs: 200 });
  const [all] = await lookup(SAFE, ['oeth'], { lookupDeadlineMs: 300 });
  assert.deepEqual([chain, all].map((r) => r?.status === 'error' && r.error), [
    `${broken(10)}; API: timeout after 0.2 s`,
    `${broken(10)}; API: timeout: the lookup took over 0.3 s`]);
  assert.ok(performance.now() - start < 900, 'the deadlines abort the API calls');
});

test('the default RPC of the viem chain answers after the first RPC fails', async () => {
  process.env.SAFE_API_KEY = SECRET;
  assert.deepEqual([VIEM.get(1)?.host, VIEM.get(999)], ['ethereum.reth.rs', null]);
  chains[1] = { ...DEPLOYED, rpc: { status: 429, headers: { 'retry-after': '0' }, body: {} } };
  chains[100] = { ...DEPLOYED, chainId: '0x1' };
  seconds = { 1: DEPLOYED, 10: ABSENT, 100: DEPLOYED };
  const start = performance.now();
  const [eth, gno] = await lookup(SAFE, ['eth', 'gno']);
  assert.ok(performance.now() - start < 1000, 'three quick attempts, with Retry-After: 0');
  chains[10] = { ...DEPLOYED, delayMs: 1000 };
  const [oeth] = await lookup(SAFE, ['oeth'], { chainDeadlineMs: 400 });
  assert.deepEqual([eth, oeth, gno].map((c) => [c?.status, c?.rpcHost]), [
    ['deployed', 'ethereum.reth.rs'], ['absent', VIEM.get(10)?.host],
    ['deployed', VIEM.get(100)?.host]]);
  assert.equal(hits.filter((h) => h.path === '/rpc/1').length, 3);
  assert.ok(!JSON.stringify(hits).includes(SECRET), 'the API key goes to no RPC');
});

test('a wrong chain ID from the second RPC: the API answers, else both errors', async () => {
  chains[10] = { ...DEPLOYED, rpc: FAILED };
  seconds = { 10: { ...DEPLOYED, chainId: '0x1' } };
  const [r] = await lookup(SAFE, ['oeth']);
  assert.equal(r?.status === 'error' && r.error,
    `${String(broken(10).split('; ')[0])}; the RPC ` +
    `${String(VIEM.get(10)?.host)} serves chain 1, not oeth (10)`);
  process.env.SAFE_API_KEY = SECRET;
  apis = { oeth: { body: API_SAFE } };
  const [api] = await lookup(SAFE, ['oeth']);
  assert.deepEqual([api?.source, api?.status], ['api', 'deployed']);
});

test('after the first RPC saw code at the Safe, the second cannot make the chain absent',
  async () => {
    seconds = { 10: ABSENT };
    const disagree = `the RPCs disagree: ${hostOf(10)} saw code, ` +
      `${String(VIEM.get(10)?.host)} saw none`;
    for (const first of [{ ...DEPLOYED, slow: 'eth_call' }, { ...DEPLOYED, version: null },
      { ...DEPLOYED, threshold: 0n }, { ...DEPLOYED, owners: [A, A] }]) {
      chains[10] = first;
      const [r] = await lookup(SAFE, ['oeth'], { chainDeadlineMs: 400 });
      assert.ok(r?.status === 'error' && r.error.endsWith(`; ${disagree}`), JSON.stringify(r));
    }
    process.env.SAFE_API_KEY = SECRET;
    apis = { oeth: { body: API_SAFE } };
    const [api] = await lookup(SAFE, ['oeth']);
    assert.deepEqual([api?.source, api?.status], ['api', 'deployed']);
  });

test('the /about/ call after an API 404 ends at the fallback deadline', async () => {
  process.env.SAFE_API_KEY = SECRET;
  chains[10] = { ...DEPLOYED, rpc: FAILED };
  ABOUTS.oeth = { body: {}, delayMs: 1000 };
  const start = performance.now();
  const [r] = await lookup(SAFE, ['oeth'], { chainDeadlineMs: 200 });
  delete ABOUTS.oeth;
  assert.equal(r?.status === 'error' && r.error, `${broken(10)}; API: timeout after 0.2 s`);
  assert.ok(performance.now() - start < 900, 'the deadline aborts the /about/ call');
});

test('both RPCs share the chain deadline; the first gets all of it without a second',
  async () => {
    chains[10] = { ...ABSENT, delayMs: 3000 };
    seconds = { 10: { ...ABSENT, delayMs: 3000 } };
    const start = performance.now();
    const [both] = await lookup(SAFE, ['oeth'], { chainDeadlineMs: 1000 });
    assert.ok(performance.now() - start < 1300, 'the second RPC gets the rest, not 1 s more');
    pages = configPages({ 10: { chainId: '10', publicRpcUri: {
      authentication: 'NO_AUTHENTICATION', value: 'https://mainnet.optimism.io' } } });
    hits = [];
    const [same] = await lookup(SAFE, ['oeth'], { chainDeadlineMs: 400 });
    assert.deepEqual([both, same].map((r) => r?.status === 'error' && r.error),
      ['timeout after 0.5 s; timeout after 1 s', 'timeout after 0.4 s']);
    assert.equal(hits.filter((h) => h.path === '/second/10').length, 1, 'one RPC, one request');
  });

test('one RPC call at a time per host, and a deadline ends each wait', async () => {
  chains[0] = { ...ABSENT, rpc: { status: 429, body: {} } };
  const ask = (id: number, ms: number) => rpc({ url: `${origin}/rpc/${id}`,
    host: 'a host of this test only' }, 'eth_chainId', [], AbortSignal.timeout(ms));
  ask(0, 300).catch(() => null);
  const queued = performance.now();
  await assert.rejects(ask(2, 100), { name: 'TimeoutError' });
  assert.ok(performance.now() - queued < 250, 'the second call waited for the end of the first');
  assert.ok('result' in await ask(2, 500), 'the retry wait of the first ends at its deadline');
});

test('every chain by default, MAX_PARALLEL_CHAINS = 8 at a time, in slug order', async () => {
  for (const id of Object.values(CHAINS)) chains[id] = { ...ABSENT, delayMs: 50 };
  const result = await lookup(SAFE);
  assert.deepEqual(result.map((c) => `${c.chain} ${c.status}`),
    Object.keys(CHAINS).map((slug) => `${slug} absent`));
  assert.deepEqual([MAX_PARALLEL_CHAINS, maxActive], [8, 8]);
});

test('the config list: at most 5 pages, next on the same origin, else no lookup', async () => {
  const fail = (why: string) => ({ code: 'network_error',
    message: `no chain list from the Safe Config Service (safe-config.safe.global): ${why}` });
  pages[PAGE_2] = { body: { next: CONFIG + PAGE_2, results: [] } };
  await assert.rejects(lookup(SAFE, ['sep']), fail('more than MAX_CONFIG_PAGES = 5 pages'));
  assert.deepEqual(hits.map((h) => h.path), [PAGE_1, ...Array(4).fill(PAGE_2)]);
  pages[PAGE_1] = { body: { next: origin + PAGE_2, results: [] } };
  await assert.rejects(lookup(SAFE, ['sep']), fail('next is not a URL of the same service'));
  pages = { [PAGE_1]: { body: { next: null } } };
  await assert.rejects(lookup(SAFE, ['sep']), fail('no results list'));
  pages = {};
  await assert.rejects(lookup(SAFE, ['sep']), fail('HTTP 404'));
  assert.ok(hits.every((h) => h.path.startsWith('/api/')));
});

test('the quota from one hosted API call; the API key goes nowhere else', async () => {
  process.env.SAFE_API_KEY = SECRET;
  chains[11155111] = DEPLOYED;
  const r = await json(['--safe', SAFE, '--chains', 'gno,sep']);
  assert.deepEqual(r.data.quota, { limit: 5, remaining: 4, resetInSeconds: 1 });
  const api = hits.filter((h) => h.path === ABOUT);
  assert.deepEqual(api.map((h) => h.headers.authorization), [`Bearer ${SECRET}`]);
  for (const h of hits.filter((x) => x.path !== ABOUT)) {
    assert.ok(!JSON.stringify(h).includes(SECRET), `${h.path} got the API key`);
  }
  about = { status: 401, body: {} };
  assert.equal((await run(['--safe', SAFE, '--chains', 'sep'])).lines.at(-2),
    'Quota: unknown: HTTP 401 after 1 attempt(s). Check SAFE_API_KEY and the chain slug.');
  about = { body: {}, headers: { 'x-ratelimit-limit': '5', 'x-ratelimit-remaining': '0' } };
  assert.equal((await run(['--safe', SAFE, '--chains', 'sep'])).lines.at(-2),
    'Quota: 0 of 5 requests left.');
  delete process.env.SAFE_API_KEY;
  hits = [];
  assert.equal((await json(['--safe', SAFE, '--chains', 'sep'])).data.quota, null);
  assert.ok(!hits.some((h) => h.path === ABOUT));
  assert.equal((await run(['--safe', SAFE, '--chains', 'gno'])).lines.at(-2),
    'Quota: unknown: the Safe is on no chain');
});

test('bad input is a usage error, and nothing is sent', async () => {
  const cases: [string[], string][] = [
    [['--safe', '0x1234'], '--safe is not an address with a valid checksum: 0x1234'],
    [['--safe', SAFE.replace('F', 'f')], '--safe is not an address with a valid checksum'],
    [['--safe', SAFE, '--chains', 'sep,nope'], 'unknown chain slug: "nope"'],
    [['--safe', SAFE, '--chains', ''], 'unknown chain slug: ""'],
    [['--chains', 'sep'], 'missing required option: --safe']];
  for (const [args, start] of cases) {
    const r = await json(args);
    assert.deepEqual([r.exit, r.error.code], [2, 'usage'], start);
    assert.ok(r.error.message.startsWith(start), r.error.message);
  }
  await assert.rejects(lookup(SAFE.replace('F', 'f') as Address, ['sep']), { code: 'usage' });
  assert.equal(hits.length, 0);
});

test('node src/cli.ts status --json prints one JSON line and exits 0', async () => {
  // next = 0x0 is the answer of a Safe whose module list was never set up: no more modules.
  chains[11155111] = { ...DEPLOYED, next: zeroAddress };
  const redirect = 'const f = globalThis.fetch; globalThis.fetch = (url, init) => ' +
    `f(String(url).replace(${JSON.stringify(CONFIG)}, ${JSON.stringify(origin)}), init);`;
  const child = spawn(process.execPath, ['--import',
    `data:text/javascript,${encodeURIComponent(redirect)}`, CLI, 'status', '--safe', SAFE,
    '--chains', 'sep,gno', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += String(chunk)));
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.equal(stdout, `{"ok":true,"data":{"safe":"${SAFE}","chains":[{"chain":"sep",` +
    `"chainId":11155111,"shortName":"short-sep","source":"rpc","rpcHost":"${hostOf(11155111)}",` +
    `"status":"deployed","block":"${BLOCK}","version":"1.4.1","flavour":"evm","owners":["${A}",` +
    `"${B}"],"threshold":"1","nonce":"0","guard":null,"modules":[],"moreModules":false},` +
    '{"chain":"gno","chainId":100,"shortName":"short-gno","source":"rpc","rpcHost":' +
    `"${hostOf(100)}","status":"absent"}],"deployedOn":["sep"],` +
    '"quota":null}}\n');
});
