import { mock, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAbiParameters, encodeFunctionResult, getAddress, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { CHAINS } from '../src/chains.ts';
import { SENTINEL } from '../src/deployments.ts';
import { CliError } from '../src/errors.ts';
import { ABI, MAX_PARALLEL_CHAINS, lookup, pool, viaApi } from '../src/lookup.ts';
import { CONFIG_URL } from '../src/rpc.ts';
import './home.ts';

const SAFE = getAddress('0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b');
const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const GUARD = getAddress('0x2222222222222222222222222222222222222222');
const MOD1 = getAddress('0x3333333333333333333333333333333333333333');
const MOD2 = getAddress('0x4444444444444444444444444444444444444444');
const SINGLETON = getAddress('0x41675C099F32341bf84BFc5382aF534df5C7461a');
const ZK_SINGLETON = getAddress('0xB00ce5CCcdEf57e539ddcEd01DF43a13855d9910');
const RPC_URL = 'https://rpc.sep.test/';
const AUTH_HEADERS = {
  'content-type': 'application/json',
  'x-consumer-id': 'consumer-1',
  'x-ratelimit-plan': 'builder',
  'x-ratelimit-limit': '100',
  'x-ratelimit-remaining': '99',
};

const slot = (addr: Address): Hex => `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;
const enc = {
  version: (v: string) => encodeAbiParameters([{ type: 'string' }], [v]),
  owners: (o: readonly Address[]) =>
    encodeFunctionResult({ abi: ABI, functionName: 'getOwners', result: o }),
  threshold: (n: bigint) =>
    encodeFunctionResult({ abi: ABI, functionName: 'getThreshold', result: n }),
  nonce: (n: bigint) => encodeFunctionResult({ abi: ABI, functionName: 'nonce', result: n }),
  paginated: (mods: readonly Address[], next: Address) =>
    encodeFunctionResult({ abi: ABI, functionName: 'getModulesPaginated', result: [mods, next] }),
  modules: (mods: readonly Address[]) =>
    encodeFunctionResult({ abi: ABI, functionName: 'getModules', result: mods }),
};

const configResp = (chains: unknown[] = [{
  chainId: '11155111', shortName: 'sep',
  publicRpcUri: { authentication: 'NO_AUTHENTICATION', value: RPC_URL },
}]) => new Response(JSON.stringify({ results: chains, next: null }), { status: 200 });

const jsonRpc = (id: number, result: unknown) => ({ jsonrpc: '2.0', id, result });

type RpcOpts = {
  chainId?: string;
  block?: string;
  code?: string;
  version?: unknown;
  singleton?: Hex;
  guard?: Hex;
  owners?: readonly Address[];
  threshold?: bigint;
  nonce?: bigint;
  modules?: readonly Address[];
  nextMod?: Address;
  batchSlice?: number;
};

type RpcReq = { id: number; method: string; params?: unknown[] };

const DEFAULT_RPC = {
  owners: [OWNER] as readonly Address[],
  threshold: 1n,
  nonce: 5n,
  singleton: slot(SINGLETON),
  guard: slot(zeroAddress),
  modules: [] as readonly Address[],
  nextMod: SENTINEL,
};

function batchReplies(reqs: RpcReq[], opts: RpcOpts): Response {
  const cfg = { ...DEFAULT_RPC, ...opts };
  const modRes = cfg.version === '1.0.0'
    ? enc.modules(cfg.modules)
    : enc.paginated(cfg.modules, cfg.nextMod);
  const results: unknown[] = [
    enc.owners(cfg.owners), enc.threshold(cfg.threshold), enc.nonce(cfg.nonce),
    cfg.singleton, cfg.guard, modRes,
  ];
  const replies = results.map((res, i) => jsonRpc(reqs[i]?.id ?? i + 1, res));
  return new Response(JSON.stringify(replies.slice(0, cfg.batchSlice)), { status: 200 });
}

function singleReply(req: RpcReq, opts: RpcOpts): Response {
  const v = opts.version;
  const versionRes = typeof v === 'string' && !v.startsWith('0x')
    ? enc.version(v) : (v ?? enc.version('1.4.1'));
  const table: Record<string, unknown> = {
    eth_chainId: opts.chainId ?? '0xaa36a7',
    eth_blockNumber: opts.block ?? '0x10',
    eth_getCode: opts.code ?? '0x60',
    eth_call: versionRes,
  };
  return new Response(JSON.stringify(jsonRpc(req.id, table[req.method] ?? '0x')), { status: 200 });
}

function makeRpcHandler(opts: RpcOpts = {}) {
  return (body: string) => {
    const parsed = JSON.parse(body) as RpcReq | RpcReq[];
    return Array.isArray(parsed) ? batchReplies(parsed, opts) : singleReply(parsed, opts);
  };
}

test('pool keeps the item order and runs MAX_PARALLEL_CHAINS items at a time', async () => {
  let active = 0;
  let peak = 0;
  const items = Array.from({ length: MAX_PARALLEL_CHAINS * 2 }, (_, i) => i);
  const out = await pool(items, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return n * 10;
  });
  assert.deepEqual(out, items.map((n) => n * 10));
  assert.ok(peak <= MAX_PARALLEL_CHAINS);
});

test('lookup rejects invalid checksum address and unknown chain slug before any fetch', async () => {
  await assert.rejects(
    () => lookup('0x49f2ab64a6741733b60d1d7a1417f0ad47a8cb5B' as typeof SAFE, ['sep']),
    (err: unknown) => err instanceof CliError && err.code === 'usage',
  );
  await assert.rejects(
    () => lookup(SAFE, ['not-a-chain']),
    (err: unknown) => err instanceof CliError && err.code === 'usage',
  );
});

test('lookup reads deployed Safe 1.4.1 (zkSync, guard, moreModules), 1.0.0, and absent Safe',
  async (t) => {
    let rpcHandler = makeRpcHandler({
      singleton: slot(ZK_SINGLETON), guard: slot(GUARD), modules: [MOD1], nextMod: MOD2,
    });
    t.mock.method(globalThis, 'fetch', (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${CONFIG_URL}/api/v1/chains/`)) return Promise.resolve(configResp());
      return Promise.resolve(rpcHandler(String(init?.body ?? '')));
    });

    const [zkRead] = await lookup(SAFE, ['sep'], { api: false });
    assert.ok(zkRead !== undefined && zkRead.status === 'deployed');
    assert.equal(zkRead.rpcHost, 'rpc.sep.test');
    if (zkRead.status === 'deployed') {
      assert.equal(zkRead.flavour, 'zksync');
      assert.equal(zkRead.guard, GUARD);
      assert.deepEqual(zkRead.modules, [MOD1]);
      assert.equal(zkRead.moreModules, true);
      assert.equal(zkRead.block, 16n);
    }

    rpcHandler = makeRpcHandler({ version: '1.0.0', modules: [MOD1, MOD2] });
    const [v1] = await lookup(SAFE, ['sep'], { api: false });
    assert.ok(v1 !== undefined && v1.status === 'deployed');
    if (v1.status === 'deployed') {
      assert.equal(v1.version, '1.0.0');
      assert.deepEqual(v1.modules, [MOD1, MOD2]);
      assert.equal(v1.moreModules, false);
      assert.equal(v1.guard, null);
    }

    rpcHandler = makeRpcHandler({ code: '0x' });
    const [absent] = await lookup(SAFE, ['sep'], { api: false });
    assert.equal(absent?.status, 'absent');
  });

test('lookup surfaces RPC errors: wrong chain, no VERSION, dirty slot, short batch, bad owners',
  async (t) => {
    const cases: [ReturnType<typeof makeRpcHandler>, RegExp][] = [
      [makeRpcHandler({ chainId: '0x1' }), /serves chain 1, not sep/],
      [makeRpcHandler({ version: '0x' }), /no readable VERSION/],
      [makeRpcHandler({ guard: `0x${'f'.repeat(24)}${GUARD.slice(2)}` as Hex }), /not hex/],
      [makeRpcHandler({ batchSlice: 3 }), /no readable answer/],
      [makeRpcHandler({ owners: [] }), /impossible Safe state/],
    ];
    let current: (body: string) => Response = makeRpcHandler();
    t.mock.method(globalThis, 'fetch', (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${CONFIG_URL}/api/v1/chains/`)) return Promise.resolve(configResp());
      return Promise.resolve(current(String(init?.body ?? '')));
    });

    for (const [handler, pattern] of cases) {
      current = handler;
      const [s] = await lookup(SAFE, ['sep'], { api: false });
      assert.ok(s !== undefined && s.status === 'error');
      assert.match(s.error, pattern);
    }

    // Chain not listed in Safe Config Service
    t.mock.method(globalThis, 'fetch', () => Promise.resolve(configResp([])));
    const [unlisted] = await lookup(SAFE, ['sep'], { api: false });
    assert.ok(unlisted !== undefined && unlisted.status === 'error');
    assert.equal(unlisted.error,
      'no public RPC: the chain is not in the chain list of the Safe Config Service');
  });

test('viaApi and lookup fallback handle valid payload, 404 indexed/unserved, and bad fields',
  async (t) => {
    const prevKey = process.env.SAFE_API_KEY;
    process.env.SAFE_API_KEY = 'lookup_test_key';
    const safeUrl = `https://api.safe.global/tx-service/sep/api/v1/safes/${SAFE}/`;
    const aboutUrl = 'https://api.safe.global/tx-service/sep/api/v1/about/';
    let safeResp = () => new Response(JSON.stringify({
      address: SAFE, version: '1.4.1+L2', masterCopy: SINGLETON,
      owners: [OWNER], threshold: 1, nonce: '3', guard: zeroAddress, modules: [],
    }), { status: 200, headers: AUTH_HEADERS });
    let aboutResp = () => new Response('{}', { status: 200, headers: AUTH_HEADERS });

    t.mock.method(globalThis, 'fetch', (input: string | URL) => {
      const url = String(input);
      if (url.startsWith(`${CONFIG_URL}/api/v1/chains/`)) return Promise.resolve(configResp());
      if (url === RPC_URL) return Promise.resolve(new Response('bad gateway', { status: 502 }));
      if (url === safeUrl) return Promise.resolve(safeResp());
      if (url === aboutUrl) return Promise.resolve(aboutResp());
      return Promise.resolve(new Response('not found', { status: 404 }));
    });
    try {
      const [sep] = await lookup(SAFE, ['sep']);
      assert.ok(sep !== undefined && sep.status === 'deployed');
      assert.equal(sep.source, 'api');
      assert.equal(sep.version, '1.4.1');
      assert.equal(sep.nonce, 3n);

      // 404 with 200 /about/ -> Safe not indexed
      safeResp = () => new Response('{}', { status: 404, headers: AUTH_HEADERS });
      const unindexed = await viaApi(SAFE, 'sep', AbortSignal.timeout(5000));
      assert.deepEqual(unindexed, { status: 'error', error: 'the Safe is not indexed there' });

      // 404 with 404 /about/ -> chain not served
      aboutResp = () => new Response('{}', { status: 404 });
      const unserved = await viaApi(SAFE, 'sep', AbortSignal.timeout(5000));
      assert.deepEqual(unserved, { status: 'error', error: 'the hosted API does not serve sep' });

      // Malformed API body -> error
      safeResp = () => new Response(JSON.stringify({
        address: OWNER, version: '1.4.1', masterCopy: SINGLETON,
        owners: [OWNER], threshold: 1, nonce: 0, guard: zeroAddress, modules: [],
      }), { status: 200, headers: AUTH_HEADERS });
      const badAddr = await viaApi(SAFE, 'sep', AbortSignal.timeout(5000));
      assert.ok(badAddr.status === 'error' && badAddr.error.includes('no valid address'));

      // Null version (custom/unrecognized singleton) -> distinct message from malformed version
      safeResp = () => new Response(JSON.stringify({
        address: SAFE, version: null, masterCopy: SINGLETON,
        owners: [OWNER], threshold: 1, nonce: '0', guard: zeroAddress, modules: [],
      }), { status: 200, headers: AUTH_HEADERS });
      const nullVer = await viaApi(SAFE, 'sep', AbortSignal.timeout(5000));
      assert.ok(nullVer.status === 'error' && /no readable version.*custom singleton/.test(nullVer.error));

      safeResp = () => new Response(JSON.stringify({
        address: SAFE, version: 123, masterCopy: SINGLETON,
        owners: [OWNER], threshold: 1, nonce: '0', guard: zeroAddress, modules: [],
      }), { status: 200, headers: AUTH_HEADERS });
      const badVer = await viaApi(SAFE, 'sep', AbortSignal.timeout(5000));
      assert.ok(badVer.status === 'error' && badVer.error.includes('no valid version'));

      // HTTP 422 code 50 (upstream blockchain read failed) vs code 1 (generic 422)
      safeResp = () => new Response(JSON.stringify({
        code: 50, message: 'Cannot get Safe info from blockchain',
      }), { status: 422, headers: AUTH_HEADERS });
      const chainErr = await viaApi(SAFE, 'sep', AbortSignal.timeout(5000));
      assert.ok(chainErr.status === 'error' && /blockchain.*HTTP 422 code 50/.test(chainErr.error));

      safeResp = () => new Response(JSON.stringify({
        code: 1, message: 'Checksum address validation failed',
      }), { status: 422, headers: AUTH_HEADERS });
      const checksumErr = await viaApi(SAFE, 'sep', AbortSignal.timeout(5000));
      assert.ok(checksumErr.status === 'error' && /HTTP 422 after/.test(checksumErr.error));

      // HTTP 451 (BannedSafeMixin) -> explicit legal-reasons message
      safeResp = () => new Response(JSON.stringify({
        detail: 'Safe is unavailable for legal reasons',
      }), { status: 451, headers: AUTH_HEADERS });
      const banned = await viaApi(SAFE, 'sep', AbortSignal.timeout(5000));
      assert.ok(banned.status === 'error' && /Unavailable for legal reasons/.test(banned.error));

      // Corrupted API body listing SAFE itself as an owner -> rejected by checked() (GS203)
      safeResp = () => new Response(JSON.stringify({
        address: SAFE, version: '1.4.1', masterCopy: SINGLETON,
        owners: [SAFE, OWNER], threshold: 1, nonce: 0, guard: zeroAddress, modules: [],
      }), { status: 200, headers: AUTH_HEADERS });
      const selfOwnerApi = await viaApi(SAFE, 'sep', AbortSignal.timeout(5000));
      assert.ok(selfOwnerApi.status === 'error' && /distinct owners/.test(selfOwnerApi.error));

      // Both RPC and API fail -> joined error
      safeResp = () => new Response('boom', { status: 500 });
      const [bothFail] = await lookup(SAFE, ['sep']);
      assert.ok(bothFail !== undefined && bothFail.status === 'error');
      assert.ok(bothFail.error.includes('API:'));
    } finally {
      mock.restoreAll();
      if (prevKey === undefined) delete process.env.SAFE_API_KEY;
      else process.env.SAFE_API_KEY = prevKey;
    }
  });

type Timed = { signal: AbortSignal; body: string };
type Replies = { rpc: (chainId: number, req: Timed) => Response | Promise<Response>;
  api?: (path: string, req: Timed) => Response | Promise<Response> };

const rpcHost = (chainId: number) => `rpc-${chainId}.test`;
const at = (chain: string, source = 'rpc', host: string | null = null) =>
  ({ chain, chainId: CHAINS[chain], shortName: `short-${chain}`, source, rpcHost: host });

/** Every chain on an RPC host of its own: rpc() sends one request at a time per host. Returns
 * the paths that the hosted API got. */
function stubChains(t: TestContext, { rpc, api }: Replies): string[] {
  const list = Object.entries(CHAINS).map(([slug, id]) => ({ chainId: String(id),
    shortName: `short-${slug}`, publicRpcUri: { authentication: 'NO_AUTHENTICATION',
      value: `https://${rpcHost(id)}/` } }));
  const paths: string[] = [];
  t.mock.method(process.stderr, 'write', () => true);
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { host, pathname } = new URL(input);
    const req = { signal: init.signal as AbortSignal, body: String(init.body) };
    if (host === new URL(CONFIG_URL).host) return configResp(list);
    const chainId = Number(/^rpc-(\d+)\.test$/.exec(host)?.[1]);
    if (Number.isInteger(chainId)) return await rpc(chainId, req);
    paths.push(pathname);
    if (host === 'api.safe.global' && api !== undefined) return await api(pathname, req);
    throw new Error(`a real request in a test: ${input}`);
  });
  return paths;
}

const answers = (chainId: number, opts: RpcOpts) =>
  makeRpcHandler({ chainId: `0x${chainId.toString(16)}`, ...opts });

function setKey(t: TestContext): void {
  const before = process.env.SAFE_API_KEY;
  process.env.SAFE_API_KEY = 'lookup_test_key';
  t.after(() => {
    if (before === undefined) delete process.env.SAFE_API_KEY;
    else process.env.SAFE_API_KEY = before;
  });
}

test('an account with an EIP-7702 delegation to a Safe is delegated, and the API is not asked',
  async (t) => {
    setKey(t);
    // Its code answers like a Safe with 1 owner, but the key of the account can act alone.
    const code = `0xEF0100${SINGLETON.slice(2)}`;
    const asked = stubChains(t, { rpc: (id, { body }) => answers(id, { code })(body) });
    assert.deepEqual(await lookup(SAFE, ['sep']),
      [{ ...at('sep', 'rpc', rpcHost(11155111)), status: 'delegated' }]);
    assert.equal(asked.length, 0);
  });
