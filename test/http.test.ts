import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import {
  clearApiKeySource, hasAuthenticatedHeaders, saveAuthPointer,
} from '../src/auth-store.ts';
import { configPath, saveConfig } from '../src/config.ts';
import { apiKey, call, envApiKey, failure } from '../src/http.ts';
import type { Method, Reply } from '../src/http.ts';
import { setMcpContext } from '../src/identity.ts';
import { VERSION } from '../src/version.ts';
import { CONFIG_HOME } from './home.ts';

const KEY = 'test-key-not-real';
const API = 'https://api.safe.global';
const UA = `safe-cli/${VERSION} (+https://github.com/safe-global/safe-agent-skills)`;
const ABOUT = '/api/v1/about/';
const ESTIMATE = `/api/v1/safes/0x${'1'.repeat(40)}/multisig-transactions/estimations/`;
const ENV = ['SAFE_API_KEY', 'SAFE_TX_SERVICE_URL', 'SAFE_QUEUE_SERVICE_URL',
  'SAFE_AGENT_SKILL_TEST'];
const MONTHLY = '{"error_msg":"The monthly quota of 50000 requests on the Builder plan is ' +
  'used. It resets on 2026-12-01."}';
const PER_SECOND = '{"error_msg":"This account is limited to 5 requests per second on the ' +
  'Builder plan. Retry after 1 second."}';
const NOW = { 'retry-after': '0' };
const UTC = '\\(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ\\)';

/** drop: close the connection with no response; cut: close it after the headers. */
type Step = { status: number; headers?: Record<string, string>; body?: string; delayMs?: number;
  drop?: boolean; cut?: boolean };
type Hit = { method: string; url: string; headers: IncomingHttpHeaders; start: number;
  end: number };
type Sent = { url: string; init: RequestInit; headers: Headers };

let steps: Step[] = [];
let hits: Hit[] = [];
let stderr: string[] = [];
let origin = '';

function respond(req: IncomingMessage, res: ServerResponse, step: Step) {
  if (step.drop) return void req.socket.destroy();
  res.writeHead(step.status, step.headers);
  if (!step.cut) return void res.end(step.body ?? '');
  res.flushHeaders();
  req.socket.end();
}

const server = createServer((req, res) => {
  const hit = { method: req.method ?? '', url: req.url ?? '', headers: req.headers,
    start: performance.now(), end: Infinity };
  hits.push(hit);
  res.on('finish', () => (hit.end = performance.now()));
  req.resume().on('end', () => {
    const step = steps.shift() ?? { status: 200, body: '{}' };
    // Real delays: the pacing and timeout rules hold for real fetch on the platform clock.
    setTimeout(() => { respond(req, res, step); }, step.delayMs ?? 0);
  });
});

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  steps = [];
  hits = [];
  stderr = [];
  setEnv();
  mock.method(process.stderr, 'write', (chunk: string) => stderr.push(chunk) > 0);
});
afterEach(() => { mock.restoreAll(); });

function setEnv(env: Record<string, string> = {}) {
  for (const name of ENV) delete process.env[name];
  Object.assign(process.env, env);
}

/** Replaces fetch: records each request and answers from the list, then with {}. */
function fakeFetch(t: TestContext, answers: (Response | Error)[]): Sent[] {
  const sent: Sent[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    sent.push({ url, init, headers: new Headers(init.headers) });
    const answer = answers.shift() ?? new Response('{}');
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(answer);
  });
  return sent;
}

/** For each hit after the first: the time since the previous start and since its end. */
const gaps = () => hits.slice(1).map((hit, i) => {
  const previous = hits[i];
  assert.ok(previous);
  return { start: hit.start - previous.start, idle: hit.start - previous.end };
});

const status = (r: Reply) => [r.status, r.attempts];

test('hosted: each service URL, the exact headers, the key and the parsed body', async (t) => {
  process.env.SAFE_API_KEY = KEY;
  const authHeaders = { 'x-consumer-id': 'consumer-1', 'x-ratelimit-plan': 'builder' };
  const limits = { ...authHeaders, 'x-ratelimit-remaining': '4999', 'x-ratelimit-limit': '5000',
    'x-ratelimit-warning': '82% of the monthly quota is used' };
  const sent = fakeFetch(t, [new Response('{"version":"6"}', { headers: limits }),
    new Response(null, { status: 201, headers: authHeaders }),
    new Response('plain', { headers: authHeaders })]);
  const about = await call('sep', 'GET', `${ABOUT}?probe=[1]`);
  const decoded = await call('sep', 'POST', '/decoder/api/v1/data-decoder', { chainId: 1 });
  process.env.SAFE_AGENT_SKILL_TEST = '1';
  const queued = await call('eth', 'GET', '/queue/api/v1/delegates?safe=0x1');
  assert.deepEqual([about.body, decoded.body, queued.body], [{ version: '6' }, null, 'plain']);
  assert.deepEqual(sent.map((s) => [s.url, s.init.method, s.init.body,
    s.headers.get('content-type'), s.headers.get('user-agent')]), [
    [`${API}/tx-service/sep${ABOUT}?probe=[1]`, 'GET', undefined, null, UA],
    [`${API}/decoder/api/v1/data-decoder`, 'POST', '{"chainId":1}', 'application/json', UA],
    [`${API}/queue/api/v1/delegates?safe=0x1`, 'GET', undefined, null,
      UA.replace(/\)$/, '; test)')]]);
  for (const s of sent) {
    assert.equal(s.headers.get('accept'), 'application/json');
    assert.equal(s.headers.get('authorization'), `Bearer ${KEY}`);
    assert.equal(s.init.redirect, 'manual');
    assert.ok(s.init.signal instanceof AbortSignal);
  }
  assert.deepEqual(stderr.slice(0, 3), [
    `safe: sep GET ${ABOUT}?probe=[1] -> 200 (rate limit: 4999 of 5000 left)\n`,
    'safe: X-RateLimit-Warning: 82% of the monthly quota is used\n',
    'safe: sep POST /decoder/api/v1/data-decoder -> 201\n']);
});

type Refusal = { env?: Record<string, string>; chain?: string; method?: string; path?: string;
  body?: unknown; error: RegExp };

test('a bad argument or setting is refused before any request', async (t) => {
  const sent = fakeFetch(t, []);
  const self = `${origin}/tx-base/`;
  const queue = '/queue/api/v1/delegates';
  const dots = ['/api/v1/../../x/', '/api/v1/%2E%2e/x/', '/api/v1/./about/',
    '/api/v1/about/..?a=1'];
  const separators = ['/api/v1/about/..%2f..%2fx/', '/api/v1/about/%2e%2e%2Fx/',
    '/api/v1/about/..%5c..%5Cx/', '/api/v1/about/..\\x/'];
  const urls = [`${origin}/a b/`, `${origin}/a\x7f/`, 'ftp://x', 'http://[', 'http:///',
    `${origin}/base?x=1`, `${origin}/base?`, `${origin}/base#frag`, 'http://user:pw@127.0.0.1:1/',
    'http://:pw@127.0.0.1:1/', 'http://user@127.0.0.1:1/'];
  const cases: Refusal[] = [
    { chain: 'Sep', error: /^invalid chain slug: Sep$/ },
    { chain: 'sep/x', error: /^invalid chain slug/ },
    ...['get', 'CONNECT'].map((method) =>
      ({ method, error: new RegExp(`^invalid method: ${method}$`) })),
    { body: {}, error: /^GET takes no body$/ },
    { method: 'POST', body: 1n, error: /^body is not valid JSON: Do not know how to serialize/ },
    { method: 'POST', body: () => 1, error: /^body is not valid JSON: a function$/ },
    ...['/v1/about/', '/api/v1/a b/', '/api/v1/about/\x01', '/api/v1/a\u0085/'].map((path) =>
      ({ path, error: /^invalid path: \/api\/vN\/\.\.\. with no spaces/ })),
    ...dots.map((path) => ({ path, error: /^invalid path: a \. or \.\. segment/ })),
    ...separators.map((path) => ({ path, error: /^invalid path: an encoded slash/ })),
    { env: { SAFE_API_KEY: `${KEY}\r\nX-Injected: 1` }, error: /not a valid bearer token/ },
    { env: { SAFE_API_KEY: KEY, SAFE_QUEUE_SERVICE_URL: self }, path: queue,
      error: /set both or neither/ },
    { env: { SAFE_TX_SERVICE_URL: self }, method: 'POST', path: '/decoder/api/v1/data-decoder',
      error: /^The decoder is hosted only/ },
    { env: { SAFE_TX_SERVICE_URL: self }, path: queue,
      error: /set SAFE_QUEUE_SERVICE_URL to the Safe Queue Service too/ },
    ...urls.map((url) => ({ env: { SAFE_TX_SERVICE_URL: url },
      error: /^SAFE_TX_SERVICE_URL must be an http\(s\):\/\/ URL with a host and no user name/ })),
    { env: { SAFE_TX_SERVICE_URL: self, SAFE_QUEUE_SERVICE_URL: `${origin}/q#x` }, path: queue,
      error: /^SAFE_QUEUE_SERVICE_URL must be an http\(s\):/ },
  ];
  for (const c of cases) {
    setEnv(c.env ?? { SAFE_API_KEY: KEY });
    await assert.rejects(call(c.chain ?? 'sep', (c.method ?? 'GET') as Method, c.path ?? ABOUT,
      c.body), { code: 'usage', message: c.error }, inspect(c));
  }
  const lines = [
    'SAFE_API_KEY is not set. The hosted Safe Transaction Service needs an API key.',
    '  1. Create a key at https://developer.safe.global (API Keys section).',
    '  2. Export it in the environment, never as an argument: export SAFE_API_KEY=<your key>',
    `     Or save it with safe init: the config ${CONFIG_HOME}/safe-cli/config.json has no API key.`,
    '  For a self-hosted service, set SAFE_TX_SERVICE_URL instead.',
  ];
  setEnv({ SAFE_API_KEY: '', SAFE_TX_SERVICE_URL: '' });
  await assert.rejects(call('sep', 'GET', ABOUT),
    { code: 'usage', message: lines.join('\n'), lines });
  assert.deepEqual([sent.length, hits.length], [0, 0]);
  process.env.SAFE_API_KEY = KEY;
  await call('sep', 'GET', `${ABOUT}?ordering=a..b`);
  await call('sep', 'GET', `${ABOUT}?next=a%2Fb#x/../y`);
  assert.equal(sent.length, 2);
});

test('hosted 429: the monthly quota is final, others retry; over 30 s ends it', async (t) => {
  process.env.SAFE_API_KEY = KEY;
  t.mock.method(Math, 'random', () => 0.5);
  const date = (s: number) => new Date(Date.now() + s * 1000).toUTCString();
  const quota = { ...NOW, 'x-ratelimit-reset': '3600' };
  const monthly = [MONTHLY, '{"detail":"Monthly quota exceeded."}',
    '{"error_msg":"The monthly \\u0071uota of 50000 requests is used."}'];
  const perSecond = () => new Response(PER_SECOND, { status: 429, headers: NOW });
  const later = (value: string, code = 429) =>
    new Response(null, { status: code, headers: { 'retry-after': value } });
  const limits = { 'retry-after': '120', 'x-ratelimit-limit': '5000',
    'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1200' };
  const sent = fakeFetch(t, [
    ...monthly.map((body) => new Response(body, { status: 429, headers: quota })),
    perSecond(), perSecond(), perSecond(),
    new Response(PER_SECOND, { status: 429, headers: limits }),
    later(date(120), 503), later(date(-60), 503), new Response('{}'), later('31'), later('1.5')]);
  for (const body of monthly) {
    const reply = await call('sep', 'POST', ESTIMATE, {});
    assert.deepEqual([reply.status, reply.attempts, reply.body], [429, 1, JSON.parse(body)]);
    const error = failure(reply);
    assert.ok(error);
    assert.deepEqual([error.code, error.exit], ['quota_exhausted', 3]);
    assert.match(error.message, new RegExp('^429 Too Many Requests after 1 ' +
      'attempt\\(s\\): the monthly quota of the Safe API account is used up\\.\\n[^]*\\nThe ' +
      `rate limit resets in 3600s ${UTC}\\.\\nStill works: Safe\\{Wallet\\}, where owners ` +
      'review, confirm and execute\\. Do not retry in a loop\\.$'));
  }
  const replies = [await call('sep', 'POST', ESTIMATE, {})];
  for (let i = 0; i < 5; i++) replies.push(await call('sep', 'GET', ABOUT));
  assert.deepEqual(replies.map(status),
    [[429, 3], [429, 1], [503, 1], [200, 2], [429, 1], [200, 2]]);
  assert.equal(sent.length, 13);
  const retry = `safe: sep POST ${ESTIMATE} -> 429; retry in 0s\n`;
  assert.equal(stderr.filter((line) => line === retry).length, 2);
  assert.ok(stderr.includes(`safe: sep GET ${ABOUT} -> 503; retry in 0s\n`));
  assert.ok(stderr.includes(`safe: sep GET ${ABOUT} -> 429; retry in 1.500s\n`), 'backoff');
  const [retried, limited] = replies;
  assert.ok(retried);
  assert.ok(limited);
  const rateLimited = failure(retried);
  assert.ok(rateLimited);
  assert.deepEqual([rateLimited.code, rateLimited.exit], ['rate_limited', 3]);
  assert.match(rateLimited.message, /^429 Too Many Requests after 3 attempt\(s\): ra/);
  const lines = failure(limited)?.lines ?? [];
  assert.deepEqual(lines.slice(0, 5), ['429 Too Many Requests after 1 attempt(s): rate limited.',
    'Retry-After: 120', 'X-RateLimit-Limit: 5000', 'X-RateLimit-Remaining: 0',
    'X-RateLimit-Reset: 1200']);
  assert.match(lines[5] ?? '', new RegExp(`^Retry after 120s ${UTC}\\.$`));
  assert.match(lines[6] ?? '', new RegExp(`^The rate limit resets in 1200s ${UTC}\\.$`));
});

test('failure maps each status to a code and a hint', (t) => {
  const reply = (code: number, headers = {}, body: unknown = null, keySent = true): Reply =>
    ({ status: code, headers: new Headers(headers), body, attempts: 2, keySent });
  assert.deepEqual([failure(reply(200)), failure(reply(204))], [null, null]);
  const key = /^HTTP 40[13] after 2 attempt\(s\)\. Check SAFE_API_KEY and the chain slug\.$/;
  process.env.SAFE_API_KEY = KEY;
  const cases: [number, string, RegExp][] = [
    [301, 'rejected', /^HTTP 301 after 2 attempt\(s\)\. Redirected: check the trailing slash/],
    [401, 'rejected', key],
    [403, 'rejected', key],
    [404, 'rejected', /\. Not found: unknown address, chain slug or selector\.$/],
    [422, 'rejected', /^HTTP 422 after 2 attempt\(s\)\. Rejected: the response body says why\.$/],
    [451, 'rejected', /^HTTP 451 after 2 attempt\(s\)\. Unavailable for legal reasons/],
    [500, 'server_error', /^HTTP 500 after 2 attempt\(s\)\. Server error\.$/],
    [504, 'server_error', /^HTTP 504 after 2 attempt\(s\)\. Server error\.$/],
  ];
  for (const [code, name, message] of cases) {
    const error = failure(reply(code));
    assert.ok(error, `${code}`);
    assert.deepEqual([error.code, error.exit], [name, name === 'rejected' ? 4 : 5], `${code}`);
    assert.match(error.message, message, `${code}`);
  }
  delete process.env.SAFE_API_KEY;
  assert.equal(failure(reply(401))?.message, 'HTTP 401 after 2 attempt(s). Check the API key ' +
    `of the config ${CONFIG_HOME}/safe-cli/config.json (safe init) and the chain slug.`);
  const selfHosted = failure(reply(429, {}, JSON.parse(MONTHLY), false));
  assert.equal(selfHosted?.code, 'rate_limited');
  assert.match(selfHosted.message, /\nThe response gives no reset time\.\n/);
  assert.equal(failure(reply(429, {}, JSON.parse(MONTHLY)))?.code, 'quota_exhausted');
  const far = failure(reply(429, { 'x-ratelimit-reset': '9'.repeat(30) }, PER_SECOND));
  assert.ok(far);
  assert.match(far.message, /resets in 9{30}s \(out of range\)\./);
  const now = t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const timed = failure(reply(429, { 'retry-after': '60', 'x-ratelimit-reset': '3600' }));
  assert.ok(timed);
  assert.match(timed.message, new RegExp('\\nRetry after 60s \\(2027-01-15T08:01:00Z\\)' +
    '\\.\\nThe rate limit resets in 3600s \\(2027-01-15T09:00:00Z\\)\\.\\n'));
  // Now 08:00:00.400 and a date of 08:00:03: 2.6 s, rounded up to 3 s; 08:00:03.400 → 08:00:04.
  now.mock.mockImplementation(() => 1_800_000_000_400);
  const date = failure(reply(429, { 'retry-after': new Date(1_800_000_003_000).toUTCString() }));
  assert.ok(date);
  assert.match(date.message, /\nRetry after 3s \(2027-01-15T08:00:04Z\)\.\n/);
  // Now 08:00:00.600: 2.4 s to the same date, still a 3 s wait, and 08:00:03.600 → 08:00:04.
  now.mock.mockImplementation(() => 1_800_000_000_600);
  const later = failure(reply(429, { 'retry-after': new Date(1_800_000_003_000).toUTCString() }));
  assert.ok(later);
  assert.match(later.message, /\nRetry after 3s \(2027-01-15T08:00:04Z\)\.\n/);
});

test('self-hosted: the URLs from the environment; no key, no redirect, no bad port', async () => {
  setEnv({ SAFE_TX_SERVICE_URL: `${origin}/tx-base/`,
    SAFE_QUEUE_SERVICE_URL: `${origin}/queue-base`, SAFE_API_KEY: KEY });
  steps = [{ status: 301, headers: { location: ABOUT } }];
  const moved = await call('gno', 'GET', '/api/v1/about');
  await call('gno', 'POST', '/queue/api/v1/delegates', { safe: null });
  assert.deepEqual(hits.map((h) => [h.method, h.url, h.headers.authorization,
    h.headers['user-agent']]), [['GET', '/tx-base/api/v1/about', undefined, UA],
    ['POST', '/queue-base/api/v1/delegates', undefined, UA]]);
  assert.deepEqual([...status(moved), moved.headers.get('location')], [301, 1, ABOUT]);
  assert.match(failure(moved)?.message ?? '', /Redirected: check the trailing slash/);
  const unsent = 'safe: SAFE_TX_SERVICE_URL is set: SAFE_API_KEY is not sent.\n';
  assert.equal(stderr.filter((line) => line === unsent).length, 2);
  process.env.SAFE_TX_SERVICE_URL = 'http://127.0.0.1:6000';
  await assert.rejects(call('gno', 'GET', ABOUT), { code: 'usage',
    message: `gno GET ${ABOUT} -> fetch rejected the URL; nothing was sent: bad port` });
  assert.doesNotMatch(stderr.join(''), /retry in/);
});

test('no response (drop, cut, 60 s timeout): POST fails at once, GET after 3 attempts',
  async (t) => {
    process.env.SAFE_TX_SERVICE_URL = origin;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const limits: number[] = [];
    t.mock.method(AbortSignal, 'timeout',
      (ms: number) => timeout(limits.push(ms) === 3 ? 50 : ms));
    steps = [{ status: 0, drop: true }, { status: 409, cut: true },
      { status: 201, delayMs: 300 }];
    for (const cause of ['fetch failed: other side closed', 'terminated: other side closed',
      'The operation was aborted due to timeout']) {
      await assert.rejects(call('gno', 'POST', ESTIMATE, {}), { code: 'network_error',
        message: `gno POST ${ESTIMATE} -> network error after 1 attempt(s): ${cause}` });
    }
    const closed = createServer().listen(0, '127.0.0.1');
    await once(closed, 'listening');
    process.env.SAFE_TX_SERVICE_URL = `http://localhost:${(closed.address() as AddressInfo).port}`;
    await once(closed.close(), 'close');
    await assert.rejects(call('gno', 'POST', ESTIMATE, {}), { code: 'network_error',
      message: /1 attempt\(s\): fetch failed: (connect ECONNREFUSED \S+(; )?){1,2}$/ });
    process.env.SAFE_TX_SERVICE_URL = origin;
    assert.equal(hits.length, 3);
    hits = [];
    steps = [1, 2, 3].map(() => ({ status: 0, drop: true }));
    await assert.rejects(call('gno', 'GET', ABOUT), { code: 'network_error', message:
      `gno GET ${ABOUT} -> network error after 3 attempt(s): fetch failed: other side closed` });
    assert.equal(hits.length, 3);
    const [first, second] = gaps().map((gap) => gap.start);
    assert.ok((first ?? 0) >= 1000, `retried after ${String(first)} ms`);
    assert.ok((second ?? 0) >= 2000, `retried after ${String(second)} ms`);
    assert.match(stderr.join(''), /-> network error; retry in 1\.\d{3}s\n[^]*retry in 2\.\d{3}s/);
    assert.deepEqual(limits, Array(7).fill(60_000));
  });

test('retries: a 429 on any method, a 502, 503 or 504 on GET only', async () => {
  setEnv({ SAFE_TX_SERVICE_URL: origin, SAFE_API_KEY: KEY });
  const monthly = { status: 429, headers: NOW, body: MONTHLY };
  steps = [monthly, monthly, monthly];
  const limited = await call('gno', 'POST', ESTIMATE, {});
  assert.deepEqual([...status(limited), limited.keySent], [429, 3, false]);
  for (const gap of gaps()) assert.ok(gap.idle >= 200, `retry ${gap.idle} ms after the 429`);
  assert.equal(failure(limited)?.code, 'rate_limited');
  for (const code of [502, 503, 504]) {
    steps = [{ status: code, headers: NOW }, { status: 200, body: '[]' }];
    assert.deepEqual(status(await call('gno', 'GET', ABOUT)), [200, 2], String(code));
  }
  steps = [{ status: 503, headers: NOW }, { status: 500 }];
  assert.deepEqual(status(await call('gno', 'POST', ESTIMATE, {})), [503, 1]);
  assert.deepEqual(status(await call('gno', 'GET', ABOUT)), [500, 1]);
  assert.equal(hits.length, 11);
});

test('a network error names its cause by message, AggregateError messages, code or name',
  async (t) => {
    process.env.SAFE_API_KEY = KEY;
    const failed = (cause: Error) => new TypeError('fetch failed', { cause });
    fakeFetch(t, [failed(Object.assign(new Error(''), { code: 'ECONNRESET' })),
      failed(new AggregateError([new Error('a'), new Error('b')], '')),
      failed(new RangeError(''))]);
    const prefix = `sep POST ${ESTIMATE} -> network error after 1 attempt(s): fetch failed: `;
    for (const cause of ['ECONNRESET', 'a; b', 'RangeError']) {
      await assert.rejects(call('sep', 'POST', ESTIMATE, {}),
        { code: 'network_error', message: prefix + cause });
    }
  });

test('a body over MAX_BODY_BYTES (10 MiB): status line, server error, sent once', async () => {
  process.env.SAFE_TX_SERVICE_URL = origin;
  const max = 10 * 1024 * 1024;
  const over = 'x'.repeat(max + 1);
  steps = [{ status: 200, body: 'x'.repeat(max) }, { status: 503, body: over },
    { status: 429, headers: NOW, body: over }];
  assert.equal(String((await call('gno', 'GET', ABOUT)).body).length, max);
  const tooLarge = `the response body is over MAX_BODY_BYTES = ${max} bytes; the rest was not read`;
  await assert.rejects(call('gno', 'GET', ABOUT),
    { code: 'server_error', message: `gno GET ${ABOUT} -> 503: ${tooLarge}` });
  await assert.rejects(call('gno', 'POST', ESTIMATE, {}),
    { code: 'server_error', message: `gno POST ${ESTIMATE} -> 429: ${tooLarge}` });
  assert.equal(hits.length, 3);
  assert.deepEqual(stderr, [`safe: gno GET ${ABOUT} -> 200\n`, `safe: gno GET ${ABOUT} -> 503\n`,
    `safe: gno POST ${ESTIMATE} -> 429\n`]);
});

test('stderr notes escape the characters a terminal acts on', async () => {
  process.env.SAFE_TX_SERVICE_URL = origin;
  steps = [{ status: 503, headers: NOW },
    { status: 200, headers: { 'x-ratelimit-warning': 'a\u009bb' }, body: '{}' }];
  await call('gno', 'GET', ABOUT);
  assert.deepEqual(stderr, [`safe: gno GET ${ABOUT} -> 503; retry in 0s\n`,
    `safe: gno GET ${ABOUT} -> 200\n`, 'safe: X-RateLimit-Warning: a\\x9bb\n']);
  assert.doesNotMatch(stderr.join(''), /[\u009b\u202e]/);
});

test('parallel calls run one at a time, at least 200 ms apart', async () => {
  process.env.SAFE_TX_SERVICE_URL = origin;
  steps = [1, 2, 3, 4].map(() => ({ status: 200, body: '{}', delayMs: 50 }));
  await Promise.all(['a', 'b', 'c', 'd'].map((n) => call('gno', 'GET', `${ABOUT}?n=${n}`)));
  assert.equal(hits.length, 4);
  for (const gap of gaps()) {
    assert.ok(gap.start >= 200, `started ${gap.start} ms after the previous start`);
    assert.ok(gap.idle >= 200, `started ${gap.idle} ms after the previous end`);
  }
});

test('a 429 pauses all calls until its wait ends; a 503 pauses only its own call', async (t) => {
  process.env.SAFE_TX_SERVICE_URL = origin;
  steps = [{ status: 429, headers: { 'retry-after': '1' } }];
  const replies = await Promise.all(['a', 'b', 'c'].map((n) =>
    call('gno', 'GET', `${ABOUT}?n=${n}`)));
  assert.deepEqual(replies.map(status), [[200, 2], [200, 1], [200, 1]]);
  assert.deepEqual(hits.map((h) => h.url.slice(-1)), ['a', 'b', 'c', 'a']);
  const [limited, ...later] = hits;
  assert.ok(limited);
  for (const hit of later) {
    // 10 ms for timer granularity; without the pause the next request starts after 200 ms.
    const after = hit.start - limited.end;
    assert.ok(after >= 990, `${hit.url} started ${after} ms after the 429`);
  }
  hits = [];
  steps = [{ status: 503, headers: { 'retry-after': '1' } }];
  await Promise.all(['d', 'e'].map((n) => call('gno', 'GET', `${ABOUT}?n=${n}`)));
  const [failed, next] = hits;
  assert.ok(failed);
  assert.ok(next);
  // The next call goes after the 200 ms gap; a lane paused for the 503 would hold it 1000 ms.
  assert.ok(next.start - failed.end < 950, `${next.url} waited for the 503 of another call`);
  t.mock.method(Math, 'random', () => 0);
  hits = [];
  steps = [{ status: 429 }];
  await Promise.all(['f', 'g'].map((n) => call('gno', 'GET', `${ABOUT}?n=${n}`)));
  const [backoff, waited] = hits;
  assert.ok(backoff);
  assert.ok(waited);
  const idle = waited.start - backoff.end;
  assert.ok(idle >= 990, `${waited.url} started ${idle} ms into the 1000 ms 429 backoff`);
});

test('a signal ends a call in flight, in the wait for its turn and in a retry wait', async () => {
  process.env.SAFE_TX_SERVICE_URL = origin;
  steps = [{ status: 200, body: '{}', delayMs: 1000 },
    { status: 503, headers: { 'retry-after': '1' } }];
  const aborted = (n: string) => ({ code: 'network_error',
    message: `gno GET ${ABOUT}?n=${n} -> aborted: The operation was aborted due to timeout` });
  const at = (n: string, ms: number) =>
    call('gno', 'GET', `${ABOUT}?n=${n}`, undefined, AbortSignal.timeout(ms));
  const start = performance.now();
  // a is in flight at 400 ms: the lane may hold it for the 200 ms gap after the previous test.
  const [flight, queued] = [at('a', 400), at('b', 50)];
  await assert.rejects(queued, aborted('b'));
  assert.ok(performance.now() - start < 250, 'b waited for the end of a');
  await assert.rejects(flight, aborted('a'));
  await assert.rejects(at('c', 500), aborted('c'));
  assert.ok(performance.now() - start < 1300, 'c waited for the answer to a or its retry');
  assert.deepEqual(hits.map((h) => h.url.slice(-1)), ['a', 'c']);
});

test('calls aborted in the queue or in the gap leave no gap in the lane', async () => {
  process.env.SAFE_TX_SERVICE_URL = origin;
  steps = [{ status: 200, body: '{}', delayMs: 500 }];
  const first = call('gno', 'GET', `${ABOUT}?n=a`);
  const queued = Array.from({ length: 8 }, (_, i) => call('gno', 'GET', `${ABOUT}?n=q${i}`,
    undefined, AbortSignal.timeout(50)).catch(() => null));
  const gap = new AbortController();
  queued.push(call('gno', 'GET', `${ABOUT}?n=g`, undefined, gap.signal).catch(() => null));
  await first;
  setTimeout(() => { gap.abort(); }, 50); // 50 ms into the MIN_GAP_MS gap after a
  await Promise.all(queued);
  await call('gno', 'GET', `${ABOUT}?n=b`);
  const [a, b] = hits;
  assert.ok(a);
  assert.ok(b);
  assert.deepEqual(hits.map((h) => h.url.slice(-1)), ['a', 'b']);
  // MIN_GAP_MS = 200 after a; each aborted call that sent or held the lane adds 200 ms more.
  assert.ok(b.start - a.end < 300, `b started ${b.start - a.end} ms after the end of a`);
});

test('rejects Unicode format characters in path and service URL and handles placeholder env',
  async () => {
    process.env.SAFE_API_KEY = 'test-key';
    await assert.rejects(() => call('eth', 'GET', '/api/v1/about/\u200B'), /invalid path/);
    await assert.rejects(() => call('eth', 'GET', '/api/v1/about/\u{E0020}'), /invalid path/);
    process.env.SAFE_TX_SERVICE_URL = 'https://tx.example/\u200B';
    await assert.rejects(() => call('eth', 'GET', ABOUT), /SAFE_TX_SERVICE_URL/);
    delete process.env.SAFE_TX_SERVICE_URL;

    process.env.SAFE_API_KEY = '${user_config.api_key}';
    const err = failure({
      status: 401, headers: new Headers(), body: {}, attempts: 1, keySent: true,
    });
    assert.ok(err !== null && err.message.includes('config.json'));
  });

test('envApiKey and apiKey precedence, serviceUrl hardening, failure safety, and write non-retry',
  async (t) => {
    // 1. Direct unit tests for envApiKey() and apiKey().
    delete process.env.SAFE_API_KEY;
    clearApiKeySource();
    rmSync(configPath(), { force: true });
    assert.equal(envApiKey(), undefined);
    assert.equal(apiKey(), undefined);
    process.env.SAFE_API_KEY = '';
    assert.equal(envApiKey(), undefined);
    process.env.SAFE_API_KEY = '${user_config.api_key}';
    assert.equal(envApiKey(), undefined);
    process.env.SAFE_API_KEY = '${other.var}';
    assert.equal(envApiKey(), '${other.var}');
    process.env.SAFE_API_KEY = 'env_key_1';
    assert.equal(envApiKey(), 'env_key_1');
    assert.equal(apiKey(), 'env_key_1');

    saveConfig({ apiKey: 'cfg_key_1' });
    delete process.env.SAFE_API_KEY;
    assert.equal(apiKey(), 'cfg_key_1');
    rmSync(configPath(), { force: true });

    // 2. serviceUrl rejects non-loopback http://, backslashes, empty @ / :@, triple slashes.
    for (const bad of [
      'http://example.com',
      'https://tx.example\\',
      'http://@127.0.0.1:8000',
      'http://:@127.0.0.1:8000',
      'https:////tx.example',
    ]) {
      process.env.SAFE_TX_SERVICE_URL = bad;
      await assert.rejects(() => call('eth', 'GET', ABOUT), { code: 'usage' }, bad);
    }
    process.env.SAFE_TX_SERVICE_URL = `${origin}//`;
    steps = [{ status: 200, body: '{}' }];
    await call('gno', 'GET', ABOUT);
    assert.equal(hits[0]?.url, ABOUT);
    delete process.env.SAFE_TX_SERVICE_URL;

    // 3. failure()/hintOf(): vault pointer, corrupt/0644 config resilience, 429 escaping & huge Retry-After.
    saveAuthPointer({ backend: 'onepassword', ref: 'op://Vault/Item/api_key' });
    const vaultErr = failure({
      status: 401, headers: new Headers(), body: {}, attempts: 1, keySent: true,
    });
    assert.ok(vaultErr !== null && vaultErr.code === 'rejected');
    assert.match(vaultErr.message, /onepassword: op:\/\/Vault\/Item\/api_key/);
    clearApiKeySource();

    writeFileSync(configPath(), '{"broken":true}\n', { mode: 0o644 });
    chmodSync(configPath(), 0o644);
    try {
      const resilient = failure({
        status: 403, headers: new Headers(), body: {}, attempts: 1, keySent: true,
      });
      assert.ok(resilient !== null && resilient.code === 'rejected' && resilient.exit === 4);
      assert.match(resilient.message, /Check the stored API key and the chain slug\./);
    } finally {
      rmSync(configPath(), { force: true });
    }

    const hugeRetry = '9'.repeat(400);
    const limitErr = failure({
      status: 429,
      headers: new Headers({
        'retry-after': hugeRetry,
        'x-ratelimit-limit': '5000\u009b31mFAKE',
      }),
      body: {},
      attempts: 1,
      keySent: true,
    });
    assert.ok(limitErr !== null && limitErr.code === 'rate_limited');
    assert.ok(!limitErr.message.includes('\u009b'));
    assert.ok(!limitErr.message.includes('Infinitys'));
    assert.match(limitErr.message, /Retry after 9{400}s \(out of range\)\./);

    // 4. Write methods PUT, PATCH, DELETE never retry on 503.
    process.env.SAFE_TX_SERVICE_URL = origin;
    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
      hits = [];
      steps = [{ status: 503 }, { status: 200 }];
      const res = await call('gno', method, ABOUT, method === 'DELETE' ? undefined : { ok: true });
      assert.deepEqual([res.status, res.attempts, hits.length], [503, 1, 1], method);
    }

    // 5. Pre-aborted AbortSignal skips prepare()/stderr warning and fetch.
    hits = [];
    stderr = [];
    process.env.SAFE_API_KEY = KEY;
    await assert.rejects(
      () => call('gno', 'GET', ABOUT, undefined, AbortSignal.abort(new Error('cancelled'))),
      { code: 'network_error', message: `gno GET ${ABOUT} -> aborted: cancelled` },
    );
    assert.equal(hits.length, 0);
    assert.equal(stderr.length, 0);

    // 6. AggregateError with empty inner messages & cause.code=undefined format cleanly.
    const agg = new TypeError('fetch failed', {
      cause: new AggregateError([new Error(''), new Error('')], ''),
    });
    t.mock.method(globalThis, 'fetch', () => Promise.reject(agg));
    await assert.rejects(
      () => call('gno', 'POST', ESTIMATE, {}),
      (err: unknown) => err instanceof Error && !err.message.includes(': ; ')
        && !err.message.includes('undefined'),
    );
  });

test('self-hosted services receive publicUserAgent without MCP client tags', async (t) => {
  setMcpContext(true, 'claude');
  try {
    setEnv({ SAFE_TX_SERVICE_URL: `${origin}/tx-base/`,
      SAFE_QUEUE_SERVICE_URL: `${origin}/queue-base`, SAFE_AGENT_SKILL_TEST: '1' });
    steps = [{ status: 200 }, { status: 200 }];
    await call('gno', 'GET', ABOUT);
    await call('gno', 'POST', '/queue/api/v1/delegates', { safe: null });
    assert.deepEqual(hits.map((h) => h.headers['user-agent']), [UA, UA]);

    // Hosted Safe API still receives full identity with MCP client tags.
    delete process.env.SAFE_TX_SERVICE_URL;
    delete process.env.SAFE_QUEUE_SERVICE_URL;
    process.env.SAFE_API_KEY = KEY;
    const sent = fakeFetch(t, [new Response('{}', {
      status: 200,
      headers: { 'x-consumer-id': 'c1', 'x-ratelimit-plan': 'builder' },
    })]);
    await call('sep', 'GET', ABOUT);
    assert.equal(sent[0]?.headers.get('user-agent'), UA.replace(/\)$/, '; mcp; claude; test)'));
  } finally {
    setMcpContext(false);
  }
});

test('hosted 2xx missing X-Consumer-Id and X-RateLimit-Plan warns once per unrecognised key',
  async (t) => {
    assert.equal(hasAuthenticatedHeaders(new Headers({ 'x-consumer-id': 'abc' })), true);
    assert.equal(hasAuthenticatedHeaders(new Headers({ 'x-ratelimit-plan': 'builder' })), true);
    assert.equal(hasAuthenticatedHeaders(new Headers({ 'x-consumer-id': '  ' })), false);
    assert.equal(hasAuthenticatedHeaders(new Headers()), false);

    const warnLines = () => stderr.filter((l) => l.includes('API key was not recognised'));

    // Unrecognised key warns once across repeated 2xx calls and lets calls succeed.
    process.env.SAFE_API_KEY = 'unrecognised-key-1';
    fakeFetch(t, [
      new Response('{"v":1}', { status: 200, headers: { 'x-ratelimit-remaining': '889' } }),
      new Response('{"v":2}', { status: 200, headers: { 'x-ratelimit-remaining': '888' } }),
      new Response('{"v":3}', { status: 200, headers: { 'x-consumer-id': 'c1' } }),
      new Response('{"v":4}', { status: 200, headers: { 'x-ratelimit-plan': 'growth' } }),
      new Response('{"v":5}', { status: 401 }),
      new Response('{"v":6}', { status: 200 }),
    ]);
    const r1 = await call('eth', 'GET', ABOUT);
    const r2 = await call('eth', 'GET', ABOUT);
    assert.deepEqual([r1.status, r1.body, r2.status, r2.body], [200, { v: 1 }, 200, { v: 2 }]);
    assert.equal(warnLines().length, 1);

    // Either X-Consumer-Id or X-RateLimit-Plan suppresses the warning.
    stderr = [];
    await call('eth', 'GET', ABOUT);
    await call('eth', 'GET', ABOUT);
    assert.equal(warnLines().length, 0);

    // Non-2xx (401) does not emit an unrecognised-key warning.
    process.env.SAFE_API_KEY = 'unrecognised-key-2';
    stderr = [];
    const r401 = await call('eth', 'GET', ABOUT);
    assert.equal(r401.status, 401);
    assert.equal(warnLines().length, 0);

    // Switching to a new unrecognised key warns once for the new key.
    const rNew = await call('eth', 'GET', ABOUT);
    assert.equal(rNew.status, 200);
    assert.equal(warnLines().length, 1);

    // Self-hosted 200 (keySent: false) never warns.
    setEnv({ SAFE_TX_SERVICE_URL: origin });
    stderr = [];
    steps = [{ status: 200 }];
    await call('gno', 'GET', ABOUT);
    assert.equal(warnLines().length, 0);
  });
