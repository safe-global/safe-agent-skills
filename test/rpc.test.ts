import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setMcpContext } from '../src/identity.ts';
import { JsonRpcError, configChains, endpoint, publicRpc, rpc, rpcBatch } from '../src/rpc.ts';
import type { RpcEndpoint } from '../src/rpc.ts';

type Req = { method: string; url: string; ua: string; body: string };
type Reply = { status?: number; headers?: Record<string, string>; body: unknown; delayMs?: number };

let handler: (req: Req) => Reply | Promise<Reply> = () => ({ body: { jsonrpc: '2.0', id: 1, result: '0x1' } });
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const ua = String(req.headers['user-agent'] ?? '');
    Promise.resolve(handler({ method: req.method ?? 'GET', url: req.url ?? '/', ua, body }))
      .then(async (reply) => {
        if (reply.delayMs) await new Promise((r) => { setTimeout(r, reply.delayMs); });
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers });
        res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
      }).catch(() => { res.statusCode = 500; res.end(); });
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const EP = endpoint(BASE) as RpcEndpoint;

after(() => { server.close(); });

test('endpoint validates http(s) URLs and rejects embedded credentials or control chars', () => {
  assert.equal(endpoint('https://user:pass@rpc.example/v1'), null);
  assert.equal(endpoint('ftp://rpc.example/v1'), null);
  assert.equal(endpoint('https://rpc.example/\u200B'), null);
  assert.equal(endpoint('https://rpc.example/v1')?.host, 'rpc.example');
});

test('rpc rejects non-hex string error.data as node error and does not retry reverts', async () => {
  let hits = 0;
  handler = () => {
    hits += 1;
    return {
      body: {
        jsonrpc: '2.0', id: 1,
        error: { code: -32000, message: 'internal server problem', data: 'try again later' },
      },
    };
  };
  await assert.rejects(
    () => rpc(EP, 'eth_call', []),
    (err: unknown) => err instanceof JsonRpcError && err.code === 'rejected' &&
      err.rpcCode === -32000 && err.rpcMessage === 'internal server problem',
  );
  assert.equal(hits, 1);

  hits = 0;
  handler = () => {
    hits += 1;
    return {
      body: {
        jsonrpc: '2.0', id: 1,
        error: { code: 3, message: 'execution reverted: block not found', data: '0x08c379a0' },
      },
    };
  };
  const reverted = await rpc(EP, 'eth_call', []);
  assert.ok('error' in reverted && reverted.error.code === 3);
  assert.equal(hits, 1, 'revert whose message contains "block not found" must not be retried');
});

test('rpc retries non-revert block-not-found and 429 rate limits, and hides MCP client UA', async () => {
  let seenUa = '';
  let attempt = 0;
  setMcpContext(true, 'claude');
  try {
    handler = (req) => {
      seenUa = req.ua;
      attempt += 1;
      if (attempt === 1) {
        return { body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'header not found' } } };
      }
      if (attempt === 2) {
        return {
          body: {
            jsonrpc: '2.0', id: 1,
            error: { code: -32000, message: 'Request limit reached', data: '0x' },
          },
        };
      }
      return { body: { jsonrpc: '2.0', id: 1, result: '0x2a' } };
    };
    const res = await rpc(EP, 'eth_blockNumber', []);
    assert.deepEqual(res, { result: '0x2a' });
    assert.equal(attempt, 3);
    assert.ok(!seenUa.includes('claude') && !seenUa.includes('mcp'), `leaked client UA: ${seenUa}`);
  } finally {
    setMcpContext(false);
  }
});

test('rpcBatch falls back sequentially (max concurrency 1) when batch is rate-limited without deadline', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  handler = async (req) => {
    const parsed: unknown = JSON.parse(req.body);
    if (Array.isArray(parsed)) return { status: 429, body: { error: 'batch rate limited' } };
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => { setTimeout(r, 10); });
    inFlight -= 1;
    const single = parsed as { id: number; method: string };
    return { body: { jsonrpc: '2.0', id: single.id, result: single.method } };
  };
  const calls = Array.from({ length: 5 }, (_, i) => ({ method: `m_${i}`, params: [] }));
  const answers = await rpcBatch(EP, calls);
  assert.equal(answers.length, 5);
  assert.equal(maxInFlight, 1, 'fallback without deadline must not burst concurrent requests');
  assert.deepEqual(answers.map((a) => ('result' in a ? a.result : null)),
    ['m_0', 'm_1', 'm_2', 'm_3', 'm_4']);
  assert.deepEqual(await rpcBatch(EP, []), []);
});

test('publicRpc and configChains enforce NO_AUTHENTICATION, paginate, and send Safe UA', async () => {
  const seenUas: string[] = [];
  setMcpContext(true, 'claude');
  try {
    handler = (req) => {
      seenUas.push(req.ua);
      if (req.url === '/api/v1/chains/1/') {
        return {
          body: {
            chainId: '1', shortName: 'eth',
            publicRpcUri: { authentication: 'NO_AUTHENTICATION', value: 'https://eth.example/rpc' },
          },
        };
      }
      if (req.url === '/api/v1/chains/2/') {
        return {
          body: {
            chainId: '2',
            publicRpcUri: { authentication: 'API_KEY_PATH', value: 'https://keyed.example/' },
          },
        };
      }
      if (req.url.startsWith('/api/v1/chains/?limit=')) {
        return {
          body: {
            results: [
              { chainId: '1', shortName: 'eth',
                publicRpcUri: { authentication: 'NO_AUTHENTICATION', value: 'https://eth.example' } },
              { chainId: 'bad', shortName: 'skip',
                publicRpcUri: { authentication: 'NO_AUTHENTICATION', value: 'https://bad.example' } },
            ],
            next: `${BASE}/api/v1/chains/?page=2`,
          },
        };
      }
      if (req.url === '/api/v1/chains/?page=2') {
        return {
          body: {
            results: [
              { chainId: 10, shortName: 'oeth',
                publicRpcUri: { authentication: 'NO_AUTHENTICATION', value: 'https://op.example' } },
            ],
            next: null,
          },
        };
      }
      return { status: 404, body: {} };
    };

    const ep1 = await publicRpc(1, BASE);
    assert.equal(ep1.host, 'eth.example');
    await assert.rejects(() => publicRpc(2, BASE), /needs authentication/);

    const chains = await configChains(AbortSignal.timeout(5_000), BASE);
    assert.equal(chains.size, 2);
    assert.equal(chains.get(1)?.shortName, 'eth');
    assert.equal(chains.get(10)?.shortName, 'oeth');
    assert.ok(seenUas.every((ua) => ua.includes('mcp; claude')), 'Safe Config Service keeps client UA');

    handler = () => ({ body: { results: [], next: 'https://evil.example/api/v1/chains/?page=2' } });
    await assert.rejects(
      () => configChains(AbortSignal.timeout(5_000), BASE),
      /next is not a URL of the same service/,
    );
  } finally {
    setMcpContext(false);
  }
});

test('an abort in the queue, in flight, in a retry wait or before the call is a network_error',
  async (t) => {
    const { host } = new URL(BASE);
    const aborted = (methods: string, why: string) =>
      ({ code: 'network_error', message: `${host} ${methods} -> aborted: ${why}` });
    const single = { body: { jsonrpc: '2.0', id: 1, result: '0x1' } };
    let hits = 0;

    await t.test('in the queue, where the call is never sent', async () => {
      const methods: string[] = [];
      const arrived = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<Reply>();
      handler = (req) => {
        methods.push((JSON.parse(req.body) as { method: string }).method);
        arrived.resolve(undefined);
        return release.promise;
      };
      const first = rpc(EP, 'eth_blockNumber', [], new AbortController().signal);
      const controller = new AbortController();
      const queued = rpc(EP, 'eth_chainId', [], controller.signal);
      await arrived.promise;
      controller.abort(new Error('queue timeout'));
      try {
        await assert.rejects(queued, aborted('eth_chainId', 'queue timeout'));
      } finally {
        release.resolve(single);
      }
      assert.deepEqual(await first, { result: '0x1' });
      await rpc(EP, 'eth_gasPrice', [], new AbortController().signal);
      assert.deepEqual(methods, ['eth_blockNumber', 'eth_gasPrice']);
    });

    for (const [name, methods, call] of [
      ['rpc', 'eth_call', (signal: AbortSignal) => rpc(EP, 'eth_call', [], signal)],
      // A batch names each of its methods once.
      ['rpcBatch', 'eth_call, eth_chainId', (signal: AbortSignal) => rpcBatch(EP,
        ['eth_call', 'eth_chainId', 'eth_call'].map((method) => ({ method, params: [] })), signal)],
    ] as const) {
      await t.test(`${name} in flight`, async () => {
        const controller = new AbortController();
        hits = 0;
        handler = () => {
          hits += 1;
          controller.abort(new Error('flight timeout'));
          return single;
        };
        await assert.rejects(call(controller.signal), aborted(methods, 'flight timeout'));
        assert.equal(hits, 1, 'no other request after the abort');
      });
    }

    await t.test('in the wait before a retry', async () => {
      const controller = new AbortController();
      hits = 0;
      handler = () => {
        hits += 1;
        setTimeout(() => { controller.abort(new Error('sleep timeout')); }, 100);
        return { status: 429, headers: { 'Retry-After': '5' }, body: {} };
      };
      const start = performance.now();
      await assert.rejects(rpc(EP, 'eth_call', [], controller.signal),
        aborted('eth_call', 'sleep timeout'));
      assert.ok(performance.now() - start < 4_000, 'the abort ends the wait of 5 s');
      assert.equal(hits, 1);
    });

    await t.test('before the call', async () => {
      hits = 0;
      handler = () => { hits += 1; return single; };
      await assert.rejects(rpc(EP, 'eth_call', [], AbortSignal.abort(new Error('too late'))),
        aborted('eth_call', 'too late'));
      assert.equal(hits, 0);
    });
  });

test('with a deadline that does not abort, an error of the call keeps its own code', async () => {
  handler = () => ({ status: 404, body: 'not found' });
  await assert.rejects(rpc(EP, 'eth_call', [], new AbortController().signal),
    { code: 'rejected', message: /HTTP 404: not a JSON-RPC answer/ });
});
