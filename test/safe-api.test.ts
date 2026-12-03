import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/safe-api.sh', import.meta.url));
const KEY = `test-key-${randomUUID()}`;
const UA = 'safe-agent-skill/1.0 (+https://github.com/safe-global/safe-agent-skills)';
const SAFES = ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40), '0x' + '3'.repeat(40)];
const ESTIMATE = `/api/v1/safes/${SAFES[0]}/multisig-transactions/estimations/`;
const BODY = `{"to":"${SAFES[1]}","value":"0","operation":0}`;
const DIR = mkdtempSync(join(tmpdir(), 'safe-api-'));

type Reply = { status: number; headers?: Record<string, string>; body?: string; delayMs?: number;
  cut?: boolean };
type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string; at: number };
type Result = { code: number | null; stdout: string; stderr: string };

let replies: Reply[] = [];
let seen: Seen[] = [];
let origin = '';

function stub(req: IncomingMessage, res: ServerResponse) {
  let body = '';
  req.on('data', (chunk: Buffer) => (body += chunk));
  req.on('end', () => {
    const { method = '', url = '', headers } = req;
    seen.push({ method, url, headers, body, at: performance.now() });
    const reply = replies.shift() ?? { status: 200, body: '{}' };
    setTimeout(() => {
      if (reply.status === 0) return void req.socket.destroy();
      res.writeHead(reply.status, reply.headers);
      // cut: the headers arrive, then the connection closes before the body. end(), not
      // destroy(): destroy() can drop the headers still in the write buffer.
      if (reply.cut) {
        res.flushHeaders();
        return void req.socket.end();
      }
      res.end(reply.body ?? '');
    }, reply.delayMs ?? 0);
  });
}

// The stub is also an HTTPS proxy that terminates TLS for api.safe.global with a throwaway
// certificate, so the key is only exercised against the real hosted URL.
const cert = join(DIR, 'cert.pem');
const key = join(DIR, 'key.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj',
  '/CN=api.safe.global', '-addext', 'subjectAltName=DNS:api.safe.global', '-keyout', key,
  '-out', cert], { stdio: 'ignore' });
writeFileSync(join(DIR, '.curlrc'), 'verbose\n');
const tls = { isServer: true, key: readFileSync(key), cert: readFileSync(cert) };
const inner = createServer(stub);
const server = createServer(stub);
server.on('connect', (_req, socket) => {
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  inner.emit('connection', new TLSSocket(socket, tls));
});

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  rmSync(DIR, { recursive: true, force: true });
});
beforeEach(() => {
  replies = [];
  seen = [];
});

const hosted = (proxy = origin): Record<string, string> =>
  ({ SAFE_API_KEY: KEY, https_proxy: proxy, CURL_CA_BUNDLE: cert, HOME: DIR });
const local = (): Record<string, string> => ({ SAFE_TX_SERVICE_URL: `${origin}/tx-base/` });

async function run(args: string[], env = hosted(), input = ''): Promise<Result> {
  const child = spawn('bash', [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? '', ...env } });
  // A script that refuses its input exits before it reads stdin; that write may fail with EPIPE.
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
  child.stdin.end(input);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
  const [code] = (await once(child, 'close')) as [number | null];
  assert.ok(!stdout.includes(KEY), 'the key appears in stdout');
  assert.ok(!stderr.includes(KEY), 'the key appears in stderr');
  return { code, stdout, stderr };
}

const gap = (i: number) => seen[i].at - seen[i - 1].at;

test('sends the exact User-Agent and the Bearer key to the hosted URL', async () => {
  const headers = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-limit': '5000',
    'x-ratelimit-warning': '82% of the monthly quota is used' };
  replies = [{ status: 200, headers, body: '{"version":"6.13.0"}' }];
  const r = await run(['sep', 'GET', '/api/v1/about/?probe=[1]']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '{"version":"6.13.0"}');
  assert.equal(seen[0].url, '/tx-service/sep/api/v1/about/?probe=[1]');
  assert.equal(seen[0].headers['user-agent'], UA);
  assert.equal(seen[0].headers.authorization, `Bearer ${KEY}`);
  const line = /sep GET \/api\/v1\/about\/\?probe=\[1\] -> 200 \(rate limit: 4999 of 5000 left\)/;
  assert.match(r.stderr, line);
  assert.ok(r.stderr.includes('safe-api: X-RateLimit-Warning: 82% of the monthly quota is used\n'));
});

test('the key stays off the process list while curl runs', async () => {
  replies = [{ status: 200, body: '{}', delayMs: 1500 }];
  const running = run(['sep', 'GET', '/api/v1/about/']);
  const url = 'https://api.safe.global/tx-service/sep/api/v1/about/';
  let curl: string[] = [];
  let listing = '';
  for (let i = 0; i < 50 && curl.length === 0; i++) {
    await sleep(20);
    listing = execFileSync('ps', ['-ww', '-A', '-o', 'args='], { encoding: 'utf8' });
    curl = listing.split('\n').filter((line) => line.includes('curl') && line.includes(url));
  }
  const { code } = await running;
  assert.equal(curl.length, 1, 'the curl child was not seen');
  assert.ok(!listing.includes(KEY), 'the key appears in ps');
  assert.equal(code, 0);
});

test('a hosted target without a key fails with an actionable message', async () => {
  const r = await run(['sep', 'GET', '/api/v1/about/'], { ...hosted(), SAFE_API_KEY: '' });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /SAFE_API_KEY is not set/);
  assert.match(r.stderr, /https:\/\/developer\.safe\.global/);
  assert.match(r.stderr, /export SAFE_API_KEY=/);
  assert.equal(seen.length, 0);
});

test('a malformed SAFE_API_KEY is refused before any request', async () => {
  const r = await run(['sep', 'GET', '/api/v1/about/'],
    { ...hosted(), SAFE_API_KEY: 'test-key-not-real\r\nX-Injected: 1' });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /SAFE_API_KEY is not a valid bearer token/);
  assert.equal(seen.length, 0);
});

test('a dot segment, a control character or a bad base URL is refused before any request',
  async () => {
    const paths = ['/api/v1/../../x/', '/api/v1/%2E%2e/x/', '/api/v1/./about/',
      '/api/v1/about/..?a=1', '/api/v1/about/\x01', '/api/v1/about/..%2f..%2fx/',
      '/api/v1/about/%2e%2e%2Fx/', '/api/v1/about/..%5c..%5Cx/', '/api/v1/about/..\\x/'];
    for (const path of paths) {
      const r = await run(['sep', 'GET', path]);
      assert.equal(r.code, 2, path);
      assert.match(r.stderr, /invalid path/, path);
    }
    const urls: [string, RegExp][] = [[`${origin}/a b/`, /SAFE_TX_SERVICE_URL must be/],
      [`${origin}/a\x7f/`, /SAFE_TX_SERVICE_URL must be/], ['http://[', /curl rejected the URL/]];
    for (const [url, message] of urls) {
      const r = await run(['gno', 'GET', '/api/v1/about/'], { SAFE_TX_SERVICE_URL: url });
      assert.equal(r.code, 2, url);
      assert.match(r.stderr, message);
      assert.doesNotMatch(r.stderr, /retry in/);
    }
    assert.equal(seen.length, 0);
    assert.equal((await run(['sep', 'GET', '/api/v1/about/?ordering=a..b'])).code, 0);
    assert.equal((await run(['sep', 'GET', '/api/v1/about/?next=a%2Fb'])).code, 0);
  });

test('SAFE_TX_SERVICE_URL sets the base URL and makes the key optional', async () => {
  assert.equal((await run(['gno', 'GET', '/api/v1/about/'], local())).code, 0);
  assert.equal(seen[0].url, '/tx-base/api/v1/about/');
});

test('SAFE_TX_SERVICE_URL never receives SAFE_API_KEY', async () => {
  const r = await run(['gno', 'GET', '/api/v1/about/'], { ...local(), SAFE_API_KEY: KEY });
  assert.equal(r.code, 0);
  assert.equal(seen[0].url, '/tx-base/api/v1/about/');
  assert.equal(seen[0].headers.authorization, undefined);
  assert.match(r.stderr, /SAFE_API_KEY is not sent/);
});

test('/decoder paths go only to the hosted Safe Decoder Service', async () => {
  const decode = ['sep', 'POST', '/decoder/api/v1/data-decoder', '{"data":"0x","chainId":1}'];
  assert.equal((await run(decode)).code, 0);
  assert.equal(seen[0].url, '/decoder/api/v1/data-decoder');
  assert.equal(seen[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal((await run(decode, { ...local(), SAFE_API_KEY: KEY })).code, 2);
  assert.equal(seen.length, 1);
});

test('/queue paths go to the hosted Safe Queue Service with the key', async () => {
  const r = await run(['sep', 'GET', '/queue/api/v1/delegates?safe=' + SAFES[0]]);
  assert.equal(r.code, 0);
  assert.equal(seen[0].url, `/queue/api/v1/delegates?safe=${SAFES[0]}`);
  assert.equal(seen[0].headers.authorization, `Bearer ${KEY}`);
});

test('a self-hosted Transaction Service needs SAFE_QUEUE_SERVICE_URL for /queue paths',
  async () => {
    const path = '/queue/api/v1/delegates?safe=' + SAFES[0];
    const missing = await run(['gno', 'GET', path], { ...local(), SAFE_API_KEY: KEY });
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /set SAFE_QUEUE_SERVICE_URL/);
    const alone = await run(['gno', 'GET', path],
      { ...hosted(), SAFE_QUEUE_SERVICE_URL: `${origin}/queue-base` });
    assert.equal(alone.code, 2);
    assert.match(alone.stderr, /set both or neither/);
    const bad = await run(['gno', 'GET', path], { ...local(), SAFE_QUEUE_SERVICE_URL: 'ftp://x' });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /SAFE_QUEUE_SERVICE_URL must be/);
    assert.equal(seen.length, 0);
    const both = { ...local(), SAFE_QUEUE_SERVICE_URL: `${origin}/queue-base/`, SAFE_API_KEY: KEY };
    assert.equal((await run(['gno', 'GET', path], both)).code, 0);
    assert.equal(seen[0].url, `/queue-base/api/v1/delegates?safe=${SAFES[0]}`);
    assert.equal(seen[0].headers.authorization, undefined);
  });

test('SAFE_AGENT_SKILL_TEST=1 marks the User-Agent as test traffic', async () => {
  assert.equal((await run(['sep', 'GET', '/api/v1/about/'],
    { ...hosted(), SAFE_AGENT_SKILL_TEST: '1' })).code, 0);
  assert.equal(seen[0].headers['user-agent'],
    'safe-agent-skill/1.0 (+https://github.com/safe-global/safe-agent-skills; test)');
});

/** Runs the script with fd 3 open, as scripts/lib.ts does; returns the exit code and fd 3. */
async function runWithFd3(args: string[], env: Record<string, string>) {
  const child = spawn('bash', [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? '', ...env },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  child.stdin?.end();
  let fd3 = '';
  (child.stdio[3] as Readable).on('data', (chunk: Buffer) => (fd3 += chunk));
  child.stdout?.resume();
  child.stderr?.resume();
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, fd3 };
}

test('with SAFE_API_STATUS_FD=3 the final HTTP status goes to fd 3 for every outcome',
  async () => {
    const get = ['gno', 'GET', '/api/v1/about/'];
    const post = ['gno', 'POST', ESTIMATE, BODY];
    const now = { 'retry-after': '0' };
    const cases: [string, Reply[], string[], number, string][] = [
      ['200', [{ status: 200, body: '{}' }], get, 0, '200\n'],
      ['201', [{ status: 201, body: '{}' }], post, 0, '201\n'],
      ['204', [{ status: 204 }], ['gno', 'DELETE', '/api/v1/about/'], 0, '204\n'],
      ['301', [{ status: 301, headers: { location: '/x' } }], get, 4, '301\n'],
      ['403', [{ status: 403, body: '{}' }], get, 4, '403\n'],
      ['404', [{ status: 404, body: '{}' }], get, 4, '404\n'],
      ['409', [{ status: 409, body: '{"detail":"exists"}' }], post, 4, '409\n'],
      ['422', [{ status: 422, body: '{"detail":"no"}' }], post, 4, '422\n'],
      ['429 x3', [1, 2, 3].map(() => ({ status: 429, headers: now })), get, 3, '429\n'],
      ['503 then 200', [{ status: 503, headers: now }, { status: 200, body: '{}' }], get, 0,
        '200\n'],
      ['500 on POST', [{ status: 500, body: '{}' }], post, 5, '500\n'],
      ['dropped connection', [{ status: 0 }], post, 5, '000\n'],
      ['409 cut after the headers', [{ status: 409, cut: true }], post, 5, '409\n'],
    ];
    for (const [name, reply, args, code, fd3] of cases) {
      replies = reply;
      const r = await runWithFd3(args, { ...local(), SAFE_API_STATUS_FD: '3' });
      assert.deepEqual(r, { code, fd3 }, name);
    }
    const usage = await runWithFd3(['gno', 'GET', '/api/v1/../x/'],
      { ...local(), SAFE_API_STATUS_FD: '3' });
    assert.deepEqual(usage, { code: 2, fd3: '' }, 'no request, no status');
    replies = [{ status: 409, body: '{}' }];
    assert.deepEqual(await runWithFd3(post, local()), { code: 4, fd3: '' }, 'not asked for');
  });

test('a direct call with SAFE_API_STATUS_FD=3 but no fd 3 keeps its exit code and output',
  async () => {
    replies = [{ status: 409, body: '{"detail":"exists"}' }];
    const r = await run(['gno', 'POST', ESTIMATE, BODY], { ...local(), SAFE_API_STATUS_FD: '3' });
    assert.equal(r.code, 4);
    assert.equal(r.stdout, '{"detail":"exists"}');
    assert.doesNotMatch(r.stderr, /Bad file descriptor/);
  });

test('an fd 3 that cannot be written leaves stdout and the exit code unchanged', async () => {
  // macOS ships bash 3.2 as /bin/bash; it buffers a failed builtin write into stdout.
  const shells = ['bash', ...(existsSync('/bin/bash') ? ['/bin/bash'] : [])];
  for (const shell of shells) {
    replies = [{ status: 409, body: '{"detail":"exists"}' }];
    const readOnly = openSync('/dev/null', 'r');
    const env = { PATH: process.env.PATH ?? '', ...local(), SAFE_API_STATUS_FD: '3' };
    const child = spawn(shell, [SCRIPT, 'gno', 'POST', ESTIMATE, BODY],
      { env, stdio: ['pipe', 'pipe', 'pipe', readOnly] });
    child.stdin?.end();
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk));
    child.stderr?.resume();
    const [code] = (await once(child, 'close')) as [number | null];
    closeSync(readOnly);
    assert.deepEqual({ code, stdout }, { code: 4, stdout: '{"detail":"exists"}' }, shell);
  }
});

test('429 with Retry-After is retried after the delay, then succeeds', async () => {
  replies = [{ status: 429, headers: { 'retry-after': '1' } }, { status: 200, body: '{"a":1}' }];
  const r = await run(['sep', 'GET', '/api/v1/about/']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '{"a":1}');
  assert.equal(seen.length, 2);
  assert.ok(gap(1) >= 1000, `retried after ${gap(1)} ms`);
});

// The gateway's bodies since PLA-2209 (2026-10-26), and the older quota body.
const MONTHLY = '{"error_msg":"The monthly quota of 50000 requests on the Builder plan is used. ' +
  'It resets on 2026-12-01."}';
const PER_SECOND = '{"error_msg":"This account is limited to 5 requests per second on the ' +
  'Builder plan. Retry after 1 second."}';

test('a monthly-quota 429 is not retried and names the quota', async () => {
  const headers = { 'retry-after': '0', 'x-ratelimit-reset': '3600' };
  for (const body of [MONTHLY, '{"detail":"Monthly quota exceeded."}']) {
    replies = [{ status: 429, headers, body }, { status: 201 }];
    seen = [];
    const r = await run(['sep', 'POST', ESTIMATE, BODY]);
    assert.equal(r.code, 3, body);
    assert.equal(seen.length, 1, body);
    assert.equal(r.stdout, body);
    assert.match(r.stderr, /after 1 attempt\(s\): the monthly quota of the Safe API account/);
    assert.match(r.stderr, /rate limit resets in 3600s \(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\)/);
    assert.match(r.stderr, /Still works: Safe\{Wallet\}/);
  }
});

test('a per-second 429 is retried and stops after 3 attempts as rate limited', async () => {
  const limited = { status: 429, headers: { 'retry-after': '0' }, body: PER_SECOND };
  replies = [limited, limited, limited, { status: 201 }];
  const r = await run(['sep', 'POST', ESTIMATE, BODY]);
  assert.equal(r.code, 3);
  assert.equal(seen.length, 3);
  assert.match(r.stderr, /after 3 attempt\(s\): rate limited/);
  assert.doesNotMatch(r.stderr, /Safe API account/);
});

test('a 429 without the monthly-quota body says rate limited and prints the limit headers',
  async () => {
    const headers = { 'retry-after': '120', 'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1200' };
    replies = [{ status: 429, headers, body: PER_SECOND }];
    const hostedRun = await run(['sep', 'GET', '/api/v1/about/']);
    replies = [{ status: 429, headers, body: MONTHLY }];
    const selfHosted = await run(['gno', 'GET', '/api/v1/about/'], local());
    const lines = ['Retry-After: 120', 'X-RateLimit-Limit: 5000', 'X-RateLimit-Remaining: 0',
      'X-RateLimit-Reset: 1200'];
    for (const r of [hostedRun, selfHosted]) {
      assert.equal(r.code, 3);
      assert.match(r.stderr, /after 1 attempt\(s\): rate limited/);
      assert.doesNotMatch(r.stderr, /Safe API account/);
      for (const line of lines) assert.ok(r.stderr.includes(`safe-api: ${line}\n`), line);
    }
  });

test('a Retry-After longer than 30 s is reported, not waited for', async () => {
  replies = [{ status: 429, headers: { 'retry-after': '120' } }];
  const r = await run(['sep', 'GET', '/api/v1/about/']);
  assert.equal(r.code, 3);
  assert.equal(seen.length, 1);
  assert.match(r.stderr, /Retry after 120s/);
});

test('GET retries on 503 with backoff', async () => {
  replies = [{ status: 503 }, { status: 200, body: '[]' }];
  const r = await run(['sep', 'GET', '/api/v1/about/']);
  assert.equal(r.code, 0);
  assert.equal(seen.length, 2);
  assert.ok(gap(1) >= 1000, `retried after ${gap(1)} ms`);
});

test('POST does not retry on 503', async () => {
  replies = [{ status: 503 }, { status: 201 }];
  const r = await run(['sep', 'POST', ESTIMATE, BODY]);
  assert.equal(r.code, 5);
  assert.equal(seen.length, 1);
});

test('a redirect exits with the client code and the trailing-slash hint', async () => {
  replies = [{ status: 301, headers: { location: '/tx-service/sep/api/v1/about/' } }];
  const r = await run(['sep', 'GET', '/api/v1/about']);
  assert.equal(r.code, 4);
  assert.match(r.stderr, /check the trailing slash/);
});

test('a connection dropped after the request exits with the network code', async () => {
  replies = [{ status: 0 }];
  const r = await run(['sep', 'POST', ESTIMATE, BODY]);
  assert.equal(r.code, 5);
  assert.equal(seen.length, 1);
  assert.match(r.stderr, /network error after 1 attempt/);
});

test('the body is read from a string, @file and stdin', async () => {
  const file = join(DIR, 'body.json');
  writeFileSync(file, BODY);
  for (const [body, input] of [[BODY, ''], [`@${file}`, ''], ['-', BODY]]) {
    assert.equal((await run(['sep', 'POST', ESTIMATE, body], hosted(), input)).code, 0);
  }
  const got = seen.map((s) => [s.method, s.body, s.headers['content-type']]);
  assert.deepEqual(got, Array(3).fill(['POST', BODY, 'application/json']));
});

test('--each reads several Safes serially, at most 5 requests per second', async () => {
  replies = SAFES.map((address) => ({ status: 200, body: JSON.stringify({ address }) }));
  const r = await run(['sep', 'GET', '/api/v1/safes/{safe}/', '--each', ...SAFES]);
  assert.equal(r.code, 0);
  assert.deepEqual(seen.map((s) => s.url), SAFES.map((s) => `/tx-service/sep/api/v1/safes/${s}/`));
  const lines = r.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines, SAFES.map((safe) => ({ safe, status: 200, body: { address: safe } })));
  for (let i = 1; i < seen.length; i++) assert.ok(gap(i) >= 200, `request ${i} after ${gap(i)} ms`);
});
