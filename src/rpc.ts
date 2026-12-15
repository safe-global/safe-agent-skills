import { setTimeout as sleep } from 'node:timers/promises';
import { CliError } from './errors.ts';
import type { ErrorCode } from './errors.ts';
import { escapeLine } from './escape.ts';
import { APP, identity } from './identity.ts';
import { safeFetch } from './net.ts';

/** url: what fetch gets; host: the only part of it that a message prints. */
export type RpcEndpoint = { url: string; host: string };
export type RpcCall = { method: string; params: unknown[] };
type RpcError = { code: number; message: string; data: unknown };
export type RpcAnswer = { result: unknown } | { error: RpcError };
/** rpc: the public RPC of a chain or why there is none; shortName: its chain prefix, as `eth` in
 * `eth:0x…`. */
export type ConfigChain = { rpc: RpcEndpoint | string; shortName: string | null };

export const CONFIG_URL = 'https://safe-config.safe.global';
const TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 1000;
const MAX_JITTER_MS = 999;
const MAX_RETRY_MS = 5_000;
const RETRY_AFTER_RE = /^[0-9]{1,6}$/;
const MAX_TEXT_CHARS = 1000;
const RATE_LIMIT_CODES = new Set([15, -32005, -32011]);
const RATE_LIMIT_RE = /rate limit|request limit/i;
const BEHIND_RE = /block not found|header not found/i;
const REVERT_RE = /revert/i;
const URL_RE = /^https?:\/\/[^\s\p{Cc}\p{Cf}]+$/u;
const MAX_CONFIG_PAGES = 5;
const CONFIG_PAGE_SIZE = 100;
const SHORT_NAME_RE = /^[A-Za-z0-9-]{1,40}$/;
const CHAIN_ID_RE = /^[1-9]\d*$/;

type Fetched = { status: number; headers: Headers; body: unknown } |
  { code: ErrorCode; why: string };
type Fail = (why: string) => CliError;
type Page = { results: unknown[]; next: string | null };

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A field of a service answer as String() gives it, absent for null and undefined; the
 * callers compare the text with an expected value. */
export const fieldText = (value: unknown, absent: string): string =>
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- unchecked service JSON
  String(value ?? absent);

/** The endpoint of an http(s) URL with a host and no user name or password; else null. */
export function endpoint(value: string): RpcEndpoint | null {
  const url = URL.parse(value);
  if (!URL_RE.test(value) || !url?.host || url.username || url.password) return null;
  return { url: url.href, host: url.host };
}

/** Untrusted text for a message, cut to MAX_TEXT_CHARS with its full length; show formats the
 * part that is kept. */
export function cut(text: string, show: (part: string) => string = String): string {
  if (text.length <= MAX_TEXT_CHARS) return show(text);
  return `${show(text.slice(0, MAX_TEXT_CHARS))}... (cut, ${text.length} characters)`;
}

/** Untrusted text on one line: cut as by cut(), with the kept part quoted as JSON. */
export const quote = (text: string) => cut(text, JSON.stringify);

/** A reverted call, as opposed to an error of the node (a rate limit, a bad request). */
const isRevert = (error: RpcError) => error.code === 3 ||
  typeof error.data === 'string' || REVERT_RE.test(error.message);

/** The body as text, or null when it has more than maxBytes (the rest is not read). */
export async function readText(
  body: Response['body'], maxBytes = MAX_BODY_BYTES,
): Promise<string | null> {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (!(error.cause instanceof Error)) return error.message;
  const errors: unknown[] = error.cause instanceof AggregateError ? error.cause.errors : [];
  return `${error.message}: ${error.cause.message || errors.map(String).join('; ') ||
    error.cause.name}`;
}

/** A GET, or a POST of a JSON body; never sends a key. The body is undefined when not JSON.
 * signal can abort it before TIMEOUT_MS. */
async function fetchJson(url: string, body?: string, signal?: AbortSignal): Promise<Fetched> {
  const test = process.env.SAFE_AGENT_SKILL_TEST === '1';
  const headers = { 'User-Agent': identity(APP, test).userAgent, Accept: 'application/json',
    'Content-Type': 'application/json' };
  try {
    // ponytail: TIMEOUT_MS bounds connect, send and read together; fetch has no connect limit.
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const response = await safeFetch(url, { method: body === undefined ? 'GET' : 'POST', headers,
      body, signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    const text = await readText(response.body);
    if (text !== null) {
      return { status: response.status, headers: response.headers, body: parseJson(text) };
    }
    return { code: 'server_error', why: `HTTP ${response.status}: the response body is over ` +
      `MAX_BODY_BYTES = ${MAX_BODY_BYTES} bytes; the rest was not read` };
  } catch (error) {
    return { code: 'network_error', why: `network error: ${describe(error)}` };
  }
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The JSON-RPC answer in a body, or null when the body is not one. */
function asAnswer(body: unknown): RpcAnswer | null {
  if (!isObject(body)) return null;
  const { error } = body;
  if (error === undefined) return 'result' in body ? { result: body.result } : null;
  if (!isObject(error) || !Number.isInteger(error.code) || typeof error.message !== 'string') {
    return null;
  }
  return { error: { code: Number(error.code), message: error.message, data: error.data } };
}

function rateLimited(status: number, answer: RpcAnswer | null): boolean {
  if (status === 429) return true;
  if (answer === null || !('error' in answer)) return false;
  const { error } = answer;
  const byText = error.code !== 3 && !REVERT_RE.test(error.message) &&
    RATE_LIMIT_RE.test(error.message);
  return RATE_LIMIT_CODES.has(error.code) || byText;
}

/** Why another attempt can succeed, else null: a rate limit, or a node of a load-balanced RPC
 * that does not have the block of the call yet. */
function retryReason(status: number, answer: RpcAnswer | null):
  { code: ErrorCode; why: string } | null {
  if (rateLimited(status, answer)) return { code: 'rate_limited', why: 'rate limited' };
  const behind = answer !== null && 'error' in answer && BEHIND_RE.test(answer.error.message);
  return behind ? { code: 'server_error', why: 'block not found' } : null;
}

/** The answer; throws for an error that is not a revert, and for a body that is no answer. */
function settle(line: string, status: number, answer: RpcAnswer | null): RpcAnswer {
  if (answer !== null && 'error' in answer && !isRevert(answer.error)) {
    const { code, message } = answer.error;
    throw new CliError('rejected', `${line} -> JSON-RPC error ${code}: ${quote(message)}`);
  }
  if (answer !== null) return answer;
  const code = status >= 300 && status < 500 ? 'rejected' : 'server_error';
  throw new CliError(code, `${line} -> HTTP ${status}: not a JSON-RPC answer. Check the RPC URL.`);
}

/** The wait after a rate limit: Retry-After, else a backoff; at most MAX_RETRY_MS. */
function retryMs(attempt: number, headers: Headers): number {
  const after = headers.get('retry-after') ?? '';
  const ms = RETRY_AFTER_RE.test(after) ? Number(after) * 1000 :
    2 ** (attempt - 1) * BACKOFF_BASE_MS + Math.floor(Math.random() * (MAX_JITTER_MS + 1));
  return Math.min(ms, MAX_RETRY_MS);
}

async function attempts(ep: RpcEndpoint, method: string, params: unknown[],
  deadline?: AbortSignal): Promise<RpcAnswer> {
  const line = `${ep.host} ${method}`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  for (let attempt = 1; ; attempt++) {
    const got = await fetchJson(ep.url, body, deadline);
    if ('why' in got) throw new CliError(got.code, `${line} -> ${got.why}`);
    const answer = asAnswer(got.body);
    const retry = retryReason(got.status, answer);
    if (retry === null) return settle(line, got.status, answer);
    if (attempt >= MAX_ATTEMPTS) {
      throw new CliError(retry.code, `${line} -> ${retry.why} after ${attempt} attempts. ` +
        'Wait, or use another RPC.');
    }
    const ms = retryMs(attempt, got.headers);
    const note = `${line} -> ${retry.why}; retry in ${(ms / 1000).toFixed(3)}s`;
    process.stderr.write(`safe: ${escapeLine(note)}\n`);
    await sleep(ms, undefined, { signal: deadline });
  }
}

/** The promise, or a rejection with the reason of the signal when the signal aborts first. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const stop = () => { aborted.reject(signal.reason); };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  return Promise.race([promise, aborted.promise])
    .finally(() => { signal.removeEventListener('abort', stop); });
}

const lanes = new Map<string, Promise<unknown>>();

function enqueue<T>(host: string, deadline: AbortSignal, work: () => Promise<T>): Promise<T> {
  const turn = (lanes.get(host) ?? Promise.resolve()).then(() => {
    deadline.throwIfAborted();
    return work();
  });
  const next = turn.catch(() => undefined);
  lanes.set(host, next);
  void next.finally(() => {
    if (lanes.get(host) === next) lanes.delete(host);
  });
  return raceAbort(turn, deadline);
}

/** One JSON-RPC call: its result or its revert. Retries a rate limit up to MAX_ATTEMPTS times,
 * then throws 'rate_limited'; retries "block not found" (a node behind the others) the same
 * way, then throws 'server_error'. Messages name the host of the endpoint only. With a
 * deadline, the host gets one call at a time, its retries included, and the deadline ends the
 * call, also while it waits for its turn. */
export function rpc(ep: RpcEndpoint, method: string, params: unknown[],
  deadline?: AbortSignal): Promise<RpcAnswer> {
  if (deadline === undefined) return attempts(ep, method, params);
  return enqueue(ep.host, deadline, () => attempts(ep, method, params, deadline));
}

function parseBatchItem(item: unknown): [number, RpcAnswer] | null {
  if (!isObject(item) || typeof item.id !== 'number') return null;
  const answer = asAnswer(item);
  if (answer === null || ('error' in answer && !isRevert(answer.error))) return null;
  return [item.id, answer];
}

function batchAnswers(body: unknown, count: number): RpcAnswer[] | null {
  if (!Array.isArray(body) || body.length !== count) return null;
  const byId = new Map<number, RpcAnswer>();
  for (const item of body) {
    const parsed = parseBatchItem(item);
    if (parsed === null) return null;
    byId.set(parsed[0], parsed[1]);
  }
  const out: RpcAnswer[] = [];
  for (let i = 1; i <= count; i++) {
    const answer = byId.get(i);
    if (answer === undefined) return null;
    out.push(answer);
  }
  return out;
}

async function tryBatch(
  ep: RpcEndpoint, calls: readonly RpcCall[], deadline?: AbortSignal,
): Promise<RpcAnswer[] | null> {
  const payload = JSON.stringify(calls.map((c, i) => ({
    jsonrpc: '2.0', id: i + 1, method: c.method, params: c.params,
  })));
  const got = await fetchJson(ep.url, payload, deadline);
  if ('why' in got || got.status !== 200) return null;
  return batchAnswers(got.body, calls.length);
}

/** Sends a JSON-RPC batch in one HTTP round-trip, falling back to single rpc() calls if the
 * node rejects or fails batching. */
export async function rpcBatch(
  ep: RpcEndpoint, calls: readonly RpcCall[], deadline?: AbortSignal,
): Promise<RpcAnswer[]> {
  if (calls.length <= 1) {
    return Promise.all(calls.map((c) => rpc(ep, c.method, c.params, deadline)));
  }
  const batch = deadline === undefined
    ? await tryBatch(ep, calls)
    : await enqueue(ep.host, deadline, () => tryBatch(ep, calls, deadline));
  if (batch !== null) return batch;
  return Promise.all(calls.map((c) => rpc(ep, c.method, c.params, deadline)));
}

/** The publicRpcUri of a chain of the Safe Config Service when it needs no authentication,
 * else why not. rpcUri is never used. */
function publicRpcUri(chain: unknown): RpcEndpoint | string {
  const field = isObject(chain) ? chain.publicRpcUri : undefined;
  if (!isObject(field)) return 'no publicRpcUri';
  if (field.authentication !== 'NO_AUTHENTICATION') return 'it needs authentication';
  const ep = typeof field.value === 'string' ? endpoint(field.value) : null;
  return ep ?? 'publicRpcUri is not an http(s) URL';
}

/** The publicRpcUri of a chain in the Safe Config Service, when it needs no authentication. */
export async function publicRpc(chainId: number, configUrl: string): Promise<RpcEndpoint> {
  const url = `${configUrl}/api/v1/chains/${chainId}/`;
  const host = URL.parse(url)?.host ?? configUrl;
  const fail = (why: string) => new CliError('network_error', `no public RPC for chain ${
    chainId} from the Safe Config Service (${host}): ${why}. Pass --rpc-url.`);
  const got = await fetchJson(url);
  if ('why' in got) throw fail(got.why);
  if (got.status !== 200) throw fail(`HTTP ${got.status}`);
  const ep = publicRpcUri(got.body);
  if (typeof ep === 'string') throw fail(ep);
  return ep;
}

/** The URL of the next page, on the origin of this page; null after the last page. */
function nextPage(next: unknown, url: string, fail: Fail): string | null {
  if (next === null || next === undefined) return null;
  const parsed = typeof next === 'string' ? URL.parse(next) : null;
  if (parsed?.origin !== new URL(url).origin) throw fail('next is not a URL of the same service');
  return parsed.href;
}

async function configPage(url: string, signal: AbortSignal, fail: Fail): Promise<Page> {
  const got = await fetchJson(url, undefined, signal);
  if ('why' in got) throw fail(got.why);
  if (got.status !== 200) throw fail(`HTTP ${got.status}`);
  const body: Record<string, unknown> = isObject(got.body) ? got.body : {};
  if (!Array.isArray(body.results)) throw fail('no results list');
  return { results: body.results, next: nextPage(body.next, url, fail) };
}

function parseChainId(rawId: unknown): number | null {
  const id = typeof rawId === 'number'
    ? rawId
    : (typeof rawId === 'string' && CHAIN_ID_RE.test(rawId) ? Number(rawId) : NaN);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** A chain of the chain list: its ID, its public RPC or why there is none, and its shortName
 * (null when missing or not a plain name). */
function configEntry(chain: unknown): [number, ConfigChain] | null {
  if (!isObject(chain)) return null;
  const id = parseChainId(chain.chainId);
  if (id === null) return null;
  const { shortName } = chain;
  const name = typeof shortName === 'string' && SHORT_NAME_RE.test(shortName) ? shortName : null;
  return [id, { rpc: publicRpcUri(chain), shortName: name }];
}

/** Each chain in the chain list of the Safe Config Service, by chain ID; at most
 * MAX_CONFIG_PAGES pages. signal aborts the read. */
export async function configChains(signal: AbortSignal): Promise<Map<number, ConfigChain>> {
  const fail = (why: string) => new CliError('network_error', 'no chain list from the Safe ' +
    `Config Service (${new URL(CONFIG_URL).host}): ${why}`);
  const chains = new Map<number, ConfigChain>();
  let url: string | null = `${CONFIG_URL}/api/v1/chains/?limit=${CONFIG_PAGE_SIZE}`;
  for (let pages = 0; url !== null; pages++) {
    if (pages === MAX_CONFIG_PAGES) {
      throw fail(`more than MAX_CONFIG_PAGES = ${MAX_CONFIG_PAGES} pages`);
    }
    const page = await configPage(url, signal, fail);
    for (const chain of page.results) {
      const entry = configEntry(chain);
      if (entry !== null) chains.set(entry[0], entry[1]);
    }
    url = page.next;
  }
  return chains;
}
