import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { authSourceInfo, hasAuthenticatedHeaders, readStoredApiKey } from './auth-store.ts';
import { TOKEN_RE, config, configPath } from './config.ts';
import { CliError } from './errors.ts';
import type { ErrorCode } from './errors.ts';
import { escapeLine } from './escape.ts';
import { APP, identity, publicUserAgent } from './identity.ts';
import { readText, safeFetch } from './net.ts';
import { raceAbort } from './rpc.ts';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** keySent: the request carried the API key, so a quota body comes from the hosted API. */
export type Reply = { status: number; headers: Headers; body: unknown; attempts: number;
  keySent: boolean };

const API = 'https://api.safe.global';
const MAX_ATTEMPTS = 3;
const MAX_RETRY_AFTER_S = 30;
const BACKOFF_BASE_MS = 1000;
const MAX_JITTER_MS = 999;
const MIN_GAP_MS = 200;
const MAX_PACE_WAITS = 32;
const TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const METHODS = new Set<string>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const CHAIN_RE = /^[a-z0-9_-]+$/;
const PATH_RE = /^(\/decoder|\/queue)?\/api\/v[0-9]+\/[^\s\p{Cc}\p{Cf}]*$/u;
const DOT_SEGMENT_RE = /\/(\.|%2[eE]){1,2}\//;
const ENCODED_SEPARATOR_RE = /%2[fF]|%5[cC]|\\/;
const SERVICE_URL_RE = /^https?:\/\/[^\s\p{Cc}\p{Cf}?#\\]+$/u;
const EMPTY_USERINFO_RE = /^https?:\/\/[^/]*@/;
const TRIPLE_SLASH_RE = /^https?:\/\/\//;
const DIGITS_RE = /^[0-9]+$/;
const HTTP_DATE_RE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const MONTHLY_QUOTA_RE = /monthly quota/i;
const RETRY_ON_GET = new Set([502, 503, 504]);
const LIMIT_HEADERS = ['Retry-After', 'X-RateLimit-Limit', 'X-RateLimit-Remaining',
  'X-RateLimit-Reset'];
/** The lines of the missing key: SAFE_API_KEY is not set, and the config has no key. */
const missingKey = () => [
  'SAFE_API_KEY is not set. The hosted Safe Transaction Service needs an API key.',
  '  1. Create a key at https://developer.safe.global (API Keys section).',
  '  2. Export it in the environment, never as an argument: export SAFE_API_KEY=<your key>',
  `     Or save it with safe init: the config ${configPath()} has no API key.`,
  '  For a self-hosted service, set SAFE_TX_SERVICE_URL instead.',
];
const STILL_WORKS = 'Still works: Safe{Wallet}, where owners review, confirm and execute. ' +
  'Do not retry in a loop.';

type Prepared = {
  line: string;
  method: Method;
  url: string;
  init: Omit<RequestInit, 'redirect' | 'signal'>;
  keySent: boolean;
  keyTag: string | null;
  signal?: AbortSignal;
};
type Answer = { status: number; headers: Headers; body: unknown };
/** error: no response arrived; fatal: the call ends at once with this error. */
type Outcome = Answer | { error: unknown } | { fatal: CliError };
type Wait = { ms: number; text: string };
type Rule = { code: ErrorCode; hint: string };

const note = (line: string) => void process.stderr.write(`safe: ${escapeLine(line)}\n`);
const UNEXPANDED_ENV_RE = /^\$\{user_config\.[^}]+\}$/;

/** Returns SAFE_API_KEY when set to a real value (ignoring empty or unexpanded MCPB templates). */
export function envApiKey(): string | undefined {
  const key = process.env.SAFE_API_KEY;
  return key !== undefined && key !== '' && !UNEXPANDED_ENV_RE.test(key) ? key : undefined;
}

/** The API key: SAFE_API_KEY when set, else config.json, else auth.json vault. */
export function apiKey(): string | undefined {
  return envApiKey() ?? config().apiKey ?? readStoredApiKey();
}
const usage = (message: string | readonly string[]) => new CliError('usage', message);
const aborted = (p: Prepared) =>
  new CliError('network_error', `${p.line} -> aborted: ${describe(p.signal?.reason)}`);
/** The monthly quota of the hosted API, on the parsed body: decides the retry and the error. */
const monthlyQuota = (keySent: boolean, body: unknown) => keySent &&
  MONTHLY_QUOTA_RE.test(typeof body === 'string' ? body : JSON.stringify(body));

function checkRequest(chain: string, method: Method, path: string, body: unknown): void {
  if (!CHAIN_RE.test(chain)) throw usage(`invalid chain slug: ${chain}`);
  if (!METHODS.has(method)) throw usage(`invalid method: ${method}`);
  if (!PATH_RE.test(path)) {
    throw usage('invalid path: /api/vN/... with no spaces or control characters');
  }
  const route = path.replace(/[?#].*/s, '');
  if (DOT_SEGMENT_RE.test(`${route}/`)) {
    throw usage('invalid path: a . or .. segment (also %2e) would send the request to ' +
      'another endpoint');
  }
  if (ENCODED_SEPARATOR_RE.test(route)) {
    throw usage('invalid path: an encoded slash or a backslash (%2f, %5c) could hide a . or .. ' +
      'segment');
  }
  if (method === 'GET' && body !== undefined) throw usage('GET takes no body');
}

function isValidServiceUrl(value: string, url: URL | null): url is URL {
  if (!url || !url.host || url.username || url.password) return false;
  return SERVICE_URL_RE.test(value) && !TRIPLE_SLASH_RE.test(value) && !EMPTY_USERINFO_RE.test(value);
}

/** The base URL without its trailing /: the path is appended, so it must stay a path. */
function serviceUrl(name: string, value: string): string {
  const url = URL.parse(value);
  if (!isValidServiceUrl(value, url)) {
    throw usage(`${name} must be an http(s):// URL with a host and no user name, password, ` +
      'query, fragment, spaces or control characters');
  }
  if (url.protocol !== 'https:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw usage(`${name} must use https:// for non-loopback hosts`);
  }
  return value.replace(/\/+$/, '');
}

function hosted(chain: string, path: string, queueUrl?: string) {
  if (queueUrl) {
    throw usage('SAFE_QUEUE_SERVICE_URL works only together with SAFE_TX_SERVICE_URL: set both ' +
      'or neither.');
  }
  const key = apiKey();
  if (!key) throw usage(missingKey());
  if (!TOKEN_RE.test(key)) throw usage('SAFE_API_KEY is not a valid bearer token');
  const service = /^\/(decoder|queue)\//.test(path) ? '' : `/tx-service/${chain}`;
  return { url: `${API}${service}${path}`, key };
}

/** The URL and the key to send (null: none), from the environment at call time; the key of the
 * config only when the hosted API needs a key and SAFE_API_KEY is not set. */
function target(chain: string, path: string): { url: string; key: string | null } {
  const { SAFE_TX_SERVICE_URL: txUrl, SAFE_QUEUE_SERVICE_URL: queueUrl } = process.env;
  if (!txUrl) return hosted(chain, path, queueUrl);
  if (path.startsWith('/decoder/')) {
    throw usage('The decoder is hosted only: unset SAFE_TX_SERVICE_URL.');
  }
  let url = `${serviceUrl('SAFE_TX_SERVICE_URL', txUrl)}${path}`;
  if (path.startsWith('/queue/')) {
    if (!queueUrl) {
      throw usage('SAFE_TX_SERVICE_URL is set: set SAFE_QUEUE_SERVICE_URL to the Safe Queue ' +
        'Service too.');
    }
    url = `${serviceUrl('SAFE_QUEUE_SERVICE_URL', queueUrl)}${path.slice('/queue'.length)}`;
  }
  if (envApiKey() !== undefined) note('SAFE_TX_SERVICE_URL is set: SAFE_API_KEY is not sent.');
  return { url, key: null };
}

/** The JSON text of the body (undefined: no body). */
function serialize(body: unknown): string | undefined {
  if (body === undefined) return undefined;
  let text: unknown;
  try {
    text = JSON.stringify(body);
  } catch (error) {
    throw usage(`body is not valid JSON: ${describe(error)}`);
  }
  if (typeof text !== 'string') throw usage(`body is not valid JSON: a ${typeof body}`);
  return text;
}

function prepare(chain: string, method: Method, path: string, body: unknown): Prepared {
  checkRequest(chain, method, path, body);
  const { url, key } = target(chain, path);
  const payload = serialize(body);
  const test = process.env.SAFE_AGENT_SKILL_TEST === '1';
  const userAgent = key !== null ? identity(APP, test).userAgent : publicUserAgent(APP);
  const headers: Record<string, string> =
    { 'User-Agent': userAgent, Accept: 'application/json' };
  if (payload !== undefined) headers['Content-Type'] = 'application/json';
  if (key !== null) headers.Authorization = `Bearer ${key}`;
  const init: Omit<RequestInit, 'redirect' | 'signal'> = { method, headers, body: payload };
  const keyTag = key === null ? null : createHash('sha256').update(key).digest('hex');
  return { line: `${chain} ${method} ${path}`, method, url, init, keySent: key !== null, keyTag };
}

// fetch refuses the ports of the bad-port list of the Fetch standard before it connects.
const blockedPort = (error: unknown) => error instanceof TypeError &&
  error.cause instanceof Error && error.cause.message === 'bad port';

/** The status line of a reply, with its rate limit, and the X-RateLimit-Warning line. */
function noteStatus(line: string, status: number, headers: Headers): void {
  const left = headers.get('x-ratelimit-remaining');
  const limit = headers.get('x-ratelimit-limit') ?? '';
  note(`${line} -> ${status}${left ? ` (rate limit: ${left} of ${limit} left)` : ''}`);
  const warning = headers.get('x-ratelimit-warning');
  if (warning) note(`X-RateLimit-Warning: ${warning}`);
}

async function send(p: Prepared): Promise<Outcome> {
  try {
    // ponytail: fetch has no connect timeout; TIMEOUT_MS bounds connect, send and read together.
    // A separate connect limit needs an undici Agent (connect.timeout).
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const signal = p.signal ? AbortSignal.any([timeout, p.signal]) : timeout;
    const response = await safeFetch(p.url, { ...p.init, signal });
    const text = await readText(response.body, MAX_BODY_BYTES);
    if (text === null) {
      noteStatus(p.line, response.status, response.headers);
      return { fatal: new CliError('server_error', `${p.line} -> ${response.status}: the ` +
        `response body is over MAX_BODY_BYTES = ${MAX_BODY_BYTES} bytes; the rest was not read`) };
    }
    return { status: response.status, headers: response.headers, body: parseBody(text) };
  } catch (error) {
    if (!blockedPort(error)) return { error };
    return { fatal: usage(`${p.line} -> fetch rejected the URL; nothing was sent: bad port`) };
  }
}

let lane: Promise<unknown> = Promise.resolve();
let laneFreeAt = 0;

async function waitForLane(signal?: AbortSignal): Promise<void> {
  for (let i = 0; i < MAX_PACE_WAITS; i++) {
    const remainingMs = laneFreeAt - performance.now();
    if (remainingMs <= 0) return;
    await sleep(Math.ceil(remainingMs), undefined, { signal });
  }
}

function lanePauseMs(p: Prepared, outcome: Outcome): number {
  let pauseMs = MIN_GAP_MS;
  if ('status' in outcome && outcome.status === 429 && !monthlyQuota(p.keySent, outcome.body)) {
    const seconds = retryAfterS(outcome.headers);
    if (seconds !== null && seconds <= MAX_RETRY_AFTER_S) {
      pauseMs = Math.max(pauseMs, seconds * 1000);
    }
  }
  return pauseMs;
}

/** One request at a time per process, each at least MIN_GAP_MS after the previous one ended.
 * A call aborted before it can send (in the queue or in the gap) sends nothing and moves no
 * gap. */
function paced(p: Prepared): Promise<Outcome> {
  if (p.signal?.aborted) return Promise.resolve({ fatal: aborted(p) });
  const turn = lane.then(async (): Promise<Outcome> => {
    try {
      await waitForLane(p.signal);
    } catch {
      return { fatal: aborted(p) };
    }
    if (p.signal?.aborted) return { fatal: aborted(p) };
    const outcome = await send(p);
    laneFreeAt = Math.max(laneFreeAt, performance.now() + lanePauseMs(p, outcome));
    return outcome;
  });
  lane = turn.catch(() => undefined);
  if (p.signal === undefined) return turn;
  return raceAbort(turn, p.signal).catch((): Outcome => ({ fatal: aborted(p) }));
}

function retryable(method: Method, outcome: Outcome, keySent: boolean): boolean {
  if ('fatal' in outcome) return false;
  if ('error' in outcome) return method === 'GET';
  if (outcome.status === 429) return !monthlyQuota(keySent, outcome.body);
  return method === 'GET' && RETRY_ON_GET.has(outcome.status);
}

/** Retry-After in whole seconds from now, from delay seconds or an HTTP date; else null. */
function retryAfterS(headers: Headers): number | null {
  const value = headers.get('retry-after') ?? '';
  if (DIGITS_RE.test(value)) return Number(value);
  const at = Date.parse(value);
  if (!HTTP_DATE_RE.test(value) || Number.isNaN(at)) return null;
  return Math.max(Math.ceil((at - Date.now()) / 1000), 0);
}

/** The wait before the next attempt, or null when this outcome is the last one. */
function nextWait(p: Prepared, outcome: Outcome, attempt: number): Wait | null {
  if (attempt >= MAX_ATTEMPTS || !retryable(p.method, outcome, p.keySent)) return null;
  const seconds = 'headers' in outcome ? retryAfterS(outcome.headers) : null;
  if (seconds === null) {
    const ms = 2 ** (attempt - 1) * BACKOFF_BASE_MS +
      Math.floor(Math.random() * (MAX_JITTER_MS + 1));
    return { ms, text: (ms / 1000).toFixed(3) };
  }
  return seconds <= MAX_RETRY_AFTER_S ? { ms: seconds * 1000, text: String(seconds) } : null;
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (!(error.cause instanceof Error)) return error.message;
  return `${error.message}: ${causeText(error.cause)}`;
}

const codeOrEmpty = (err: Error): string =>
  ('code' in err && err.code !== undefined && err.code !== '' ? String(err.code) : '');

/** A cause without a message: the messages of its errors (AggregateError), else its code. */
function causeText(cause: Error): string {
  if (cause.message) return cause.message;
  const errors: unknown[] = cause instanceof AggregateError ? cause.errors : [];
  const messages = errors
    .map((e) => (e instanceof Error ? (e.message || codeOrEmpty(e)) : String(e)))
    .filter((m) => m !== '');
  if (messages.length > 0) return messages.join('; ');
  return codeOrEmpty(cause) || cause.name;
}

function parseBody(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

let warnedUnrecognisedKeyTag: string | null = null;

function noteUnrecognisedKey(p: Prepared, status: number, headers: Headers): void {
  if (!p.keySent || p.keyTag === null || status < 200 || status >= 300) return;
  if (hasAuthenticatedHeaders(headers)) {
    if (warnedUnrecognisedKeyTag === p.keyTag) warnedUnrecognisedKeyTag = null;
    return;
  }
  if (warnedUnrecognisedKeyTag === p.keyTag) return;
  warnedUnrecognisedKeyTag = p.keyTag;
  note('WARNING: API key was not recognised by Safe API (response missing X-Consumer-Id ' +
    'and X-RateLimit-Plan headers; running on unauthenticated quota). Check for typos or ' +
    're-enable/create a key at https://developer.safe.global.');
}

/** The reply of the last attempt, with its status lines; throws when no response arrived. */
function settle(p: Prepared, outcome: Outcome, attempts: number): Reply {
  if ('fatal' in outcome) throw outcome.fatal;
  if ('error' in outcome) {
    throw new CliError('network_error',
      `${p.line} -> network error after ${attempts} attempt(s): ${describe(outcome.error)}`);
  }
  const { status, headers, body } = outcome;
  noteStatus(p.line, status, headers);
  noteUnrecognisedKey(p, status, headers);
  return { status, headers, body, attempts, keySent: p.keySent };
}

/** Calls the hosted Safe API or the self-hosted services; status lines go to stderr. Throws
 * CliError 'usage' before any request, and 'network_error' when no response arrived or when
 * signal aborted the call: in flight, in the wait for its turn or in a retry wait. */
export async function call(chain: string, method: Method, path: string, body?: unknown,
  signal?: AbortSignal): Promise<Reply> {
  checkRequest(chain, method, path, body);
  if (signal?.aborted) {
    throw new CliError('network_error',
      `${chain} ${method} ${path} -> aborted: ${describe(signal.reason)}`);
  }
  const p: Prepared = { ...prepare(chain, method, path, body), signal };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const outcome = await paced(p);
    const wait = nextWait(p, outcome, attempt);
    if (wait === null) return settle(p, outcome, attempt);
    note(`${p.line} -> ${'status' in outcome ? outcome.status : 'network error'}; ` +
      `retry in ${wait.text}s`);
    // The rate limit is for the whole process: no request of the lane starts before this wait ends.
    if ('status' in outcome && outcome.status === 429) {
      laneFreeAt = Math.max(laneFreeAt, performance.now() + wait.ms);
    }
    await sleep(wait.ms, undefined, { signal }).catch(() => Promise.reject(aborted(p)));
  }
  throw new CliError('internal', `${p.line} -> exceeded MAX_ATTEMPTS`);
}

/** The UTC time `seconds` from now, rounded up to the second. */
function utcIn(seconds: number): string {
  const at = new Date((Math.ceil(Date.now() / 1000) + seconds) * 1000);
  return Number.isNaN(at.getTime()) ? 'out of range' : at.toISOString().replace('.000Z', 'Z');
}

function limitLines(headers: Headers): string[] {
  const lines = LIMIT_HEADERS.flatMap((name) => {
    const value = headers.get(name);
    return value ? [`${name}: ${escapeLine(value)}`] : [];
  });
  const retryAfter = retryAfterS(headers);
  const reset = headers.get('x-ratelimit-reset') ?? '';
  const resets = DIGITS_RE.test(reset);
  if (retryAfter !== null) {
    const retryText = Number.isSafeInteger(retryAfter)
      ? String(retryAfter)
      : escapeLine(headers.get('retry-after') ?? '');
    lines.push(`Retry after ${retryText}s (${utcIn(retryAfter)}).`);
  }
  if (resets) lines.push(`The rate limit resets in ${reset}s (${utcIn(Number(reset))}).`);
  if (retryAfter === null && !resets) lines.push('The response gives no reset time.');
  return lines;
}

function tooManyRequests(reply: Reply): CliError {
  const monthly = monthlyQuota(reply.keySent, reply.body);
  const what = monthly ? 'the monthly quota of the Safe API account is used up.' : 'rate limited.';
  const lines = [`429 Too Many Requests after ${reply.attempts} attempt(s): ${what}`,
    ...limitLines(reply.headers), STILL_WORKS];
  return new CliError(monthly ? 'quota_exhausted' : 'rate_limited', lines);
}

const KEY_OR_CHAIN: Rule = { code: 'rejected', hint: 'Check SAFE_API_KEY and the chain slug.' };
const BY_STATUS: Partial<Record<number, Rule>> = {
  401: KEY_OR_CHAIN,
  403: KEY_OR_CHAIN,
  404: { code: 'rejected', hint: 'Not found: unknown address, chain slug or selector.' },
  451: { code: 'rejected',
    hint: 'Unavailable for legal reasons (the Safe is blocked by the service).' },
};
const BY_CLASS: Partial<Record<number, Rule>> = {
  3: { code: 'rejected', hint: 'Redirected: check the trailing slash (Transaction Service ' +
    'paths end with /, Queue Service paths do not).' },
  4: { code: 'rejected', hint: 'Rejected: the response body says why.' },
};
const SERVER_ERROR: Rule = { code: 'server_error', hint: 'Server error.' };

/** The error of a reply that is not a 2xx, with what to do next; null for a 2xx. */
export function failure(reply: Reply): CliError | null {
  const status = reply.status;
  if (status >= 200 && status < 300) return null;
  if (status === 429) return tooManyRequests(reply);
  const rule = BY_STATUS[status] ?? BY_CLASS[Math.floor(status / 100)] ?? SERVER_ERROR;
  return new CliError(rule.code, `HTTP ${status} after ${reply.attempts} attempt(s). ${
    hintOf(rule, reply)}`);
}

/** The hint of a rule; a refused key that came from config or vault names its source. */
function hintOf(rule: Rule, reply: Reply): string {
  if (rule !== KEY_OR_CHAIN || !reply.keySent || envApiKey() !== undefined) return rule.hint;
  try {
    if (config().apiKey === undefined) {
      const ptr = authSourceInfo();
      if (ptr !== null) {
        return `Check the stored API key (${ptr.source}: ${ptr.target}) and the chain slug.`;
      }
    }
  } catch {
    return 'Check the stored API key and the chain slug.';
  }
  return `Check the API key of the config ${configPath()} (safe init) and the chain slug.`;
}
