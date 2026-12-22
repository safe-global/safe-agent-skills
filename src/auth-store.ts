import { lstatSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Address } from 'viem';
import { TOKEN_RE, configPath, saveConfig } from './config.ts';
import type { Config, Saved } from './config.ts';
import { CliError } from './errors.ts';
import type { ErrorCode } from './errors.ts';
import { readRegularFileSync, writeFileAtomicSync } from './fs-safe.ts';
import { APP, identity } from './identity.ts';
import {
  defaultExec, execOnePasswordRead, readKeychainSecret, validateKeychainName, validateOpRef,
} from './key-vault.ts';
import type { ExecRunner } from './key-vault.ts';
import { safeFetch } from './net.ts';
import { isObject } from './lib.ts';

/** The rate limit of an API key, from the X-RateLimit headers of one hosted API reply. */
export type AuthQuota = { limit: number; remaining: number; resetInSeconds: number | null };
type ApiKeySource =
  | { backend: 'keychain'; account: string }
  | { backend: 'onepassword'; ref: string };
type VerifyReply = { ok: true; quota: AuthQuota | null } | { ok: false; code: ErrorCode; error: string };
export const VERIFY_TIMEOUT_MS = 10_000;
const KEY_CACHE_TTL_MS = 5 * 60_000;
const API_KEY_KEYCHAIN_SERVICE = 'safe-cli-api-key';
const DEFAULT_VERIFY_URL = 'https://api.safe.global/tx-service/eth/api/v1/about/';
const DIGITS_RE = /^[0-9]{1,15}$/;
const SOURCE_MAX_BYTES = 4096;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const OPEN_TO_OTHERS = 0o077;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

let cachedKey:
  {
    path: string; mtimeMs: number; ino: number; size: number;
    platform: string; exec: ExecRunner; opBin: string | undefined; expiresAt: number; key: string;
  }
  | undefined;

const usage = (msg: string) => new CliError('usage', msg);
const refused = (msg: string) => new CliError('refused', msg);

/** auth.json, next to the config. */
export function authPointerPath(): string {
  return join(dirname(configPath()), 'auth.json');
}

function normalizeSource(source: ApiKeySource): ApiKeySource {
  if (source.backend === 'keychain') {
    return { backend: 'keychain', account: validateKeychainName(source.account) };
  }
  return { backend: 'onepassword', ref: validateOpRef(source.ref) };
}

/** Saves a non-secret API key vault pointer to auth.json (never stores raw secrets). */
export function saveAuthPointer(source: ApiKeySource): string {
  const text = `${JSON.stringify(normalizeSource(source))}\n`;
  if (Buffer.byteLength(text, 'utf8') > SOURCE_MAX_BYTES) {
    throw usage(`auth pointer exceeds ${SOURCE_MAX_BYTES} bytes`);
  }
  const path = authPointerPath();
  try {
    writeFileAtomicSync(path, text, { dirMode: DIR_MODE, fileMode: FILE_MODE });
  } catch (error) {
    throw usage(`cannot write ${path}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    cachedKey = undefined;
  }
  return path;
}

/** Returns the configured vault source metadata without ever reading the secret. */
export function authSourceInfo(): { source: 'keychain' | 'onepassword'; target: string } | null {
  const entry = readApiKeySource();
  if (entry === null) return null;
  if (entry.source.backend === 'keychain') {
    return { source: 'keychain', target: `${API_KEY_KEYCHAIN_SERVICE}/${entry.source.account}` };
  }
  return { source: 'onepassword', target: entry.source.ref };
}

/** Removes auth.json and clears the in-process API key cache. */
export function clearApiKeySource(): void {
  const path = authPointerPath();
  try {
    rmSync(path, { force: true });
  } catch (error) {
    throw usage(`cannot remove auth pointer: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    cachedKey = undefined;
  }
}

function parseSource(path: string, raw: string): ApiKeySource {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw usage(`${path}: not valid JSON`);
  }
  if (!isObject(value) || Object.keys(value).length !== 2) {
    throw usage(`${path}: unsupported auth pointer entry`);
  }
  if (value.backend === 'keychain' && typeof value.account === 'string') {
    try {
      return { backend: 'keychain', account: validateKeychainName(value.account) };
    } catch {
      throw usage(`${path}: invalid keychain account name`);
    }
  }
  if (value.backend === 'onepassword' && typeof value.ref === 'string') {
    try {
      return { backend: 'onepassword', ref: validateOpRef(value.ref) };
    } catch {
      throw usage(`${path}: invalid 1Password reference (expected op://<vault>/<item>/<field>)`);
    }
  }
  throw usage(`${path}: unsupported auth pointer entry`);
}

function readApiKeySource(): { source: ApiKeySource; path: string; mtimeMs: number } | null {
  const path = authPointerPath();
  const read = readRegularFileSync(path, {
    maxBytes: SOURCE_MAX_BYTES,
    noFollow: true,
    rejectOpenToOthers: true,
  });
  if (!read.ok) {
    if (read.error.kind === 'missing') return null;
    if (read.error.kind === 'open_to_others') {
      throw usage(`${path} is open to other users: run chmod 600 ${path}`);
    }
    if (read.error.kind === 'not_regular' || read.error.kind === 'too_large') {
      throw usage(`${path} must be a regular file <= ${SOURCE_MAX_BYTES} bytes`);
    }
    throw usage(`cannot read ${path}: ${read.error.message}`);
  }
  return { source: parseSource(path, read.value.text), path, mtimeMs: read.value.mtimeMs };
}

function loadKeyFromSource(
  source: ApiKeySource, exec: ExecRunner, platform: string, opBin?: string,
): string {
  if (source.backend === 'keychain') {
    const key = readKeychainSecret({
      service: API_KEY_KEYCHAIN_SERVICE, account: source.account, label: 'API key',
      notDarwinMessage: 'macOS Keychain API key storage is only available on macOS',
      exec, platform,
    });
    if (!TOKEN_RE.test(key)) throw refused('stored Keychain API key is not a valid bearer token');
    return key;
  }
  const key = execOnePasswordRead(source.ref, exec, undefined, opBin);
  if (!TOKEN_RE.test(key)) throw refused('stored 1Password API key is not a valid bearer token');
  return key;
}

function isCacheFileValid(path: string, mtimeMs: number, ino: number, size: number): boolean {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isFile() && (st.mode & OPEN_TO_OTHERS) === 0
      && st.mtimeMs === mtimeMs && st.ino === ino && st.size === size;
  } catch {
    return false;
  }
}

function cachedApiKeyHit(
  exec: ExecRunner, platform: string, opBin: string | undefined,
): string | undefined {
  if (cachedKey === undefined || Date.now() >= cachedKey.expiresAt) return undefined;
  if (cachedKey.path !== authPointerPath()) return undefined;
  if (cachedKey.exec !== exec || cachedKey.platform !== platform || cachedKey.opBin !== opBin) {
    return undefined;
  }
  return isCacheFileValid(cachedKey.path, cachedKey.mtimeMs, cachedKey.ino, cachedKey.size)
    ? cachedKey.key : undefined;
}

/** Reads the Safe API key from auth.json (Keychain or 1Password) when configured. */
export function readStoredApiKey(
  exec: ExecRunner = defaultExec, platform: string = process.platform, opBin?: string,
): string | undefined {
  const hit = cachedApiKeyHit(exec, platform, opBin);
  if (hit !== undefined) return hit;
  cachedKey = undefined;
  const entry = readApiKeySource();
  if (entry === null) return undefined;
  const key = loadKeyFromSource(entry.source, exec, platform, opBin);
  try {
    const st = lstatSync(entry.path);
    if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs === entry.mtimeMs) {
      cachedKey = {
        path: entry.path, mtimeMs: entry.mtimeMs, ino: st.ino, size: st.size,
        platform, exec, opBin, expiresAt: Date.now() + KEY_CACHE_TTL_MS, key,
      };
    }
  } catch { /* skip caching if pointer disappeared mid-read */ }
  return key;
}

/** The error after a first write that worked and a second one that failed. */
function halfSaved(done: string, error: unknown): CliError {
  const why = error instanceof Error ? error.message : String(error);
  return new CliError('server_error', `${done}: ${why} (outcome unknown)`);
}

/** Saves a config with a new API key, then removes the vault pointer, which the key replaces.
 * onWritten: called when the config is saved, before the second write can fail. */
export function saveKeyToConfig(next: Config, onWritten?: () => void): void {
  const path = saveConfig(next);
  onWritten?.();
  try {
    clearApiKeySource();
  } catch (error) {
    throw halfSaved(`saved API key to ${path}, but failed to remove ${authPointerPath()}`, error);
  }
}

/** safe: the new default Safe; undefined keeps the saved one.
 * onWritten: called when the pointer is saved, before the second write can fail. */
type PointerSave = {
  source: ApiKeySource;
  saved: Saved;
  safe: Address | undefined;
  onWritten?: () => void;
};

/** A plaintext key would be used before the pointer; later commands refuse a config that is not
 * valid or that is open to other users. */
function needsRewrite(saved: Saved, safe: Address | undefined): boolean {
  return saved.config.apiKey !== undefined || safe !== undefined ||
    saved.open !== undefined || saved.why !== undefined;
}

/** Saves a vault pointer, then rewrites the config when it needs it, with no key. */
export function savePointerAndStripKey(
  { source, saved, safe, onWritten }: PointerSave,
): { path: string; safe: Address | null } {
  const path = saveAuthPointer(source);
  onWritten?.();
  const nextSafe = safe ?? saved.config.safe;
  if (!needsRewrite(saved, safe)) return { path, safe: nextSafe ?? null };
  try {
    saveConfig({ safe: nextSafe });
  } catch (error) {
    throw halfSaved(`saved the API key pointer to ${path}, but failed to rewrite ` +
      `${configPath()}, which can still hold a plaintext key`, error);
  }
  return { path, safe: nextSafe ?? null };
}

function parseHeaderNum(headers: Headers, name: string): number | null {
  const v = headers.get(name) ?? '';
  return DIGITS_RE.test(v) ? Number(v) : null;
}

/** The quota in the headers; null when the limit or the remaining count is missing. */
export function parseQuota(headers: Headers): AuthQuota | null {
  const limit = parseHeaderNum(headers, 'x-ratelimit-limit');
  const remaining = parseHeaderNum(headers, 'x-ratelimit-remaining');
  if (limit === null || remaining === null) return null;
  return { limit, remaining, resetInSeconds: parseHeaderNum(headers, 'x-ratelimit-reset') };
}

const ANONYMOUS_KEY_ERROR =
  'API key was not recognized by Safe API (response missing X-Consumer-Id / ' +
  'X-RateLimit-Plan headers; treated as anonymous traffic). Check for typos or ' +
  're-enable/create a key at https://developer.safe.global.';

export function hasAuthenticatedHeaders(headers: Headers): boolean {
  const consumerId = headers.get('x-consumer-id')?.trim() ?? '';
  const plan = headers.get('x-ratelimit-plan')?.trim() ?? '';
  return consumerId !== '' || plan !== '';
}

function verifyResponseStatus(res: Response): VerifyReply {
  if (res.status === 401 || res.status === 403) {
    return { ok: false, code: 'refused', error: `API key rejected by Safe API (HTTP ${res.status}). ` +
      'Check your key at https://developer.safe.global.' };
  }
  if (res.status === 429) {
    return { ok: false, code: 'rate_limited',
      error: 'Safe API returned HTTP 429 (rate limit or monthly quota reached).' };
  }
  if (res.status < 200 || res.status >= 300) {
    return {
      ok: false,
      code: res.status >= 500 ? 'server_error' : 'refused',
      error: `Safe API verification failed (HTTP ${res.status}).`,
    };
  }
  if (!hasAuthenticatedHeaders(res.headers)) {
    return { ok: false, code: 'refused', error: ANONYMOUS_KEY_ERROR };
  }
  return { ok: true, quota: parseQuota(res.headers) };
}

function isAllowedVerifyUrl(raw: string): boolean {
  const parsed = URL.parse(raw);
  if (parsed === null || parsed.host === '' || parsed.username !== '' || parsed.password !== '') {
    return false;
  }
  return parsed.protocol === 'https:'
    || (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname));
}

/** Verifies an API key live against /api/v1/about/ and extracts rate-limit quota headers. */
export async function verifyApiKey(key: string, verifyUrl?: string): Promise<VerifyReply> {
  if (!TOKEN_RE.test(key)) {
    return { ok: false, code: 'usage', error: 'API key is not a valid bearer token.' };
  }
  const url = verifyUrl ?? DEFAULT_VERIFY_URL;
  if (!isAllowedVerifyUrl(url)) {
    return { ok: false, code: 'usage',
      error: 'verification URL must use https:// (or loopback http://).' };
  }
  const userAgent = identity(APP, process.env.SAFE_AGENT_SKILL_TEST === '1').userAgent;
  const signal = AbortSignal.timeout(VERIFY_TIMEOUT_MS);
  try {
    const res = await safeFetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${key}`,
        'User-Agent': userAgent,
      },
      signal,
    });
    const reply = verifyResponseStatus(res);
    await res.body?.cancel().catch(() => undefined);
    return reply;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, code: 'network_error', error: `could not reach Safe API: ${msg}` };
  }
}
