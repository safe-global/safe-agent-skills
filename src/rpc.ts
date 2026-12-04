import { setTimeout as sleep } from 'node:timers/promises';
import { CliError } from './errors.ts';
import type { ErrorCode } from './errors.ts';
import { escapeUnsafe } from './escape.ts';
import { APP, identity } from './identity.ts';

/** url: what fetch gets; host: the only part of it that a message prints. */
export type RpcEndpoint = { url: string; host: string };
type RpcError = { code: number; message: string; data: unknown };
export type RpcAnswer = { result: unknown } | { error: RpcError };

export const CONFIG_URL = 'https://safe-config.safe.global';
const TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 1000;
const MAX_JITTER_MS = 999;
const MAX_TEXT_CHARS = 1000;
const RATE_LIMIT_CODES = new Set([15, -32005, -32011]);
const RATE_LIMIT_RE = /rate limit|request limit/i;
const REVERT_RE = /revert/i;
const URL_RE = /^https?:\/\/[^\s\p{Cc}]+$/u;

type Fetched = { status: number; body: unknown } | { code: ErrorCode; why: string };

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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

/** The body as text, or null when it has more than MAX_BODY_BYTES (the rest is not read). */
async function readText(body: Response['body']): Promise<string | null> {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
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

/** A GET, or a POST of a JSON body; never sends a key. The body is undefined when not JSON. */
async function fetchJson(url: string, body?: string): Promise<Fetched> {
  const test = process.env.SAFE_AGENT_SKILL_TEST === '1';
  const headers = { 'User-Agent': identity(APP, test).userAgent, Accept: 'application/json',
    'Content-Type': 'application/json' };
  try {
    // ponytail: TIMEOUT_MS bounds connect, send and read together; fetch has no connect limit.
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers,
      body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await readText(response.body);
    if (text !== null) return { status: response.status, body: parseJson(text) };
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

/** One JSON-RPC call: its result or its revert. Retries a rate limit up to MAX_ATTEMPTS
 * times, then throws 'rate_limited'. Messages name the host of the endpoint only. */
export async function rpc(ep: RpcEndpoint, method: string, params: unknown[]): Promise<RpcAnswer> {
  const line = `${ep.host} ${method}`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  for (let attempt = 1; ; attempt++) {
    const got = await fetchJson(ep.url, body);
    if ('why' in got) throw new CliError(got.code, `${line} -> ${got.why}`);
    const answer = asAnswer(got.body);
    if (!rateLimited(got.status, answer)) return settle(line, got.status, answer);
    if (attempt >= MAX_ATTEMPTS) {
      throw new CliError('rate_limited', `${line} -> rate limited after ${attempt} attempts. ` +
        'Wait, or pass --rpc-url with another RPC.');
    }
    const ms = 2 ** (attempt - 1) * BACKOFF_BASE_MS +
      Math.floor(Math.random() * (MAX_JITTER_MS + 1));
    const note = `${line} -> rate limited; retry in ${(ms / 1000).toFixed(3)}s`;
    process.stderr.write(`safe: ${escapeUnsafe(note, false)}\n`);
    await sleep(ms);
  }
}

/** The publicRpcUri of a chain in the Safe Config Service, when it needs no authentication. */
export async function publicRpc(chainId: number, configUrl: string): Promise<RpcEndpoint> {
  const url = `${configUrl}/api/v1/chains/${chainId}/`;
  const fail = (why: string) => new CliError('network_error', `no public RPC for chain ${
    chainId} from the Safe Config Service (${new URL(url).host}): ${why}. Pass --rpc-url.`);
  const got = await fetchJson(url);
  if ('why' in got) throw fail(got.why);
  const field = isObject(got.body) ? got.body.publicRpcUri : undefined;
  if (got.status !== 200) throw fail(`HTTP ${got.status}`);
  if (!isObject(field)) throw fail('no publicRpcUri');
  if (field.authentication !== 'NO_AUTHENTICATION') throw fail('it needs authentication');
  const ep = typeof field.value === 'string' ? endpoint(field.value) : null;
  if (ep === null) throw fail('publicRpcUri is not an http(s) URL');
  return ep;
}
