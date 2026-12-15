import { lstatSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { TOKEN_RE, configForInit, configPath, saveConfig } from './config.ts';
import { CliError } from './errors.ts';
import { readRegularFileSync, writeFileAtomicSync } from './fs-safe.ts';
import { APP, identity } from './identity.ts';
import {
  defaultExec, execOnePasswordCreate, execOnePasswordRead, parseOnePasswordSpec,
  readKeychainSecret, validateKeychainName, validateOpRef, writeKeychainSecret,
} from './key-vault.ts';
import type { ExecRunner } from './key-vault.ts';
import { safeFetch } from './net.ts';
import { isObject } from './lib.ts';

type ApiKeyBackend = 'keychain' | 'onepassword' | 'config';
type AuthQuota = { limit: number; remaining: number; resetInSeconds: number | null };
type StoreResult = {
  verified: true;
  backend: ApiKeyBackend;
  target: string;
  safe: Address | null;
  quota: AuthQuota | null;
};
type ApiKeySource =
  | { backend: 'keychain'; account: string }
  | { backend: 'onepassword'; ref: string };
type VerifyReply = { ok: true; quota: AuthQuota | null } | { ok: false; error: string };
type ParsedSubmission = {
  apiKey: string;
  storage: ApiKeyBackend;
  target: string;
  safe?: Address;
};

const VERIFY_TIMEOUT_MS = 10_000;
const KEY_CACHE_TTL_MS = 5 * 60_000;
const API_KEY_KEYCHAIN_SERVICE = 'safe-cli-api-key';
const DEFAULT_VERIFY_URL = 'https://api.safe.global/tx-service/eth/api/v1/about/';
const DIGITS_RE = /^[0-9]{1,15}$/;
const SOURCE_MAX_BYTES = 4096;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const OPEN_TO_OTHERS = 0o077;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const BACKENDS = new Set<ApiKeyBackend>(['keychain', 'onepassword', 'config']);

let cachedKey:
  { path: string; mtimeMs: number; ino: number; size: number; expiresAt: number; key: string }
  | undefined;

const usage = (msg: string) => new CliError('usage', msg);
const refused = (msg: string) => new CliError('refused', msg);
const strField = (raw: Record<string, unknown>, key: string) =>
  (typeof raw[key] === 'string' ? raw[key].trim() : '');

function authPointerPaths(): [string, string] {
  const dir = dirname(configPath());
  return [join(dir, 'auth.json'), join(dir, 'api-key-source.json')];
}

function normalizeSource(source: ApiKeySource): ApiKeySource {
  if (source.backend === 'keychain') {
    return { backend: 'keychain', account: validateKeychainName(source.account) };
  }
  return { backend: 'onepassword', ref: validateOpRef(source.ref) };
}

function writeApiKeySource(source: ApiKeySource): void {
  const normalized = normalizeSource(source);
  const text = `${JSON.stringify(normalized)}\n`;
  if (Buffer.byteLength(text, 'utf8') > SOURCE_MAX_BYTES) {
    throw usage(`auth pointer exceeds ${SOURCE_MAX_BYTES} bytes`);
  }
  const [path, legacy] = authPointerPaths();
  try {
    writeFileAtomicSync(path, text, { dirMode: DIR_MODE, fileMode: FILE_MODE });
    cachedKey = undefined;
    rmSync(legacy, { force: true });
  } catch (error) {
    throw usage(`cannot write ${path}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    cachedKey = undefined;
  }
}

/** Saves a non-secret API key vault pointer to auth.json (never stores raw secrets). */
export function saveAuthPointer(source: ApiKeySource): string {
  writeApiKeySource(source);
  return authPointerPaths()[0];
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

/** Removes auth.json / api-key-source.json and clears the in-process API key cache. */
export function clearApiKeySource(): void {
  const [primary, legacy] = authPointerPaths();
  try {
    rmSync(primary, { force: true });
    rmSync(legacy, { force: true });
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
    throw usage(`${path}: unsupported api-key-source entry`);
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
  throw usage(`${path}: unsupported api-key-source entry`);
}

function readApiKeySource(): { source: ApiKeySource; path: string; mtimeMs: number } | null {
  for (const path of authPointerPaths()) {
    const read = readRegularFileSync(path, {
      maxBytes: SOURCE_MAX_BYTES,
      noFollow: true,
      rejectOpenToOthers: true,
    });
    if (!read.ok) {
      if (read.error.kind === 'missing') continue;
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
  return null;
}

function loadKeyFromSource(source: ApiKeySource, exec: ExecRunner, platform: string): string {
  if (source.backend === 'keychain') {
    const key = readKeychainSecret({
      service: API_KEY_KEYCHAIN_SERVICE, account: source.account, label: 'API key',
      notDarwinMessage: 'macOS Keychain API key storage is only available on macOS',
      exec, platform,
    });
    if (!TOKEN_RE.test(key)) throw refused('stored Keychain API key is not a valid bearer token');
    return key;
  }
  const key = execOnePasswordRead(source.ref, exec);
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

function cachedApiKeyHit(): string | undefined {
  if (cachedKey === undefined || Date.now() >= cachedKey.expiresAt) return undefined;
  const [primary, legacy] = authPointerPaths();
  if (cachedKey.path !== primary && cachedKey.path !== legacy) return undefined;
  if (cachedKey.path === legacy) {
    try {
      lstatSync(primary);
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
  }
  return isCacheFileValid(cachedKey.path, cachedKey.mtimeMs, cachedKey.ino, cachedKey.size)
    ? cachedKey.key : undefined;
}

/** Reads the Safe API key from auth.json (Keychain or 1Password) when configured. */
export function readStoredApiKey(
  exec: ExecRunner = defaultExec, platform: string = process.platform,
): string | undefined {
  const cacheable = exec === defaultExec && platform === process.platform;
  if (cacheable) {
    const hit = cachedApiKeyHit();
    if (hit !== undefined) return hit;
  }
  const entry = readApiKeySource();
  if (entry === null) {
    cachedKey = undefined;
    return undefined;
  }
  const key = loadKeyFromSource(entry.source, exec, platform);
  if (cacheable) {
    try {
      const st = lstatSync(entry.path);
      cachedKey = {
        path: entry.path, mtimeMs: entry.mtimeMs, ino: st.ino, size: st.size,
        expiresAt: Date.now() + KEY_CACHE_TTL_MS, key,
      };
    } catch { /* skip caching if pointer disappeared mid-read */ }
  }
  return key;
}

function storeInKeychain(key: string, account: string, exec: ExecRunner, platform: string): void {
  if (platform !== 'darwin') {
    throw usage('macOS Keychain is only available on macOS; choose 1Password or 0600 config');
  }
  const validAccount = validateKeychainName(account);
  if (!TOKEN_RE.test(key)) throw usage('API key is not a valid bearer token');
  writeKeychainSecret({
    service: API_KEY_KEYCHAIN_SERVICE, account: validAccount, secret: key,
    label: 'API key', update: true, exec, platform,
  });
}

const OP_ID_RE = /^[A-Za-z0-9._-]+$/;

function storeInOnePassword(key: string, spec: string, exec: ExecRunner): string {
  const { vault, title } = parseOnePasswordSpec(spec, '1Password target');
  const out = execOnePasswordCreate(vault, {
    title, category: 'API_CREDENTIAL',
    fields: [{ id: 'api_key', label: 'api_key', type: 'CONCEALED', value: key }],
  }, exec);
  try {
    const parsed: unknown = JSON.parse(out);
    if (isObject(parsed) && typeof parsed.id === 'string' && OP_ID_RE.test(parsed.id)) {
      return `op://${vault}/${parsed.id}/api_key`;
    }
  } catch { /* fall back to vault/title ref */ }
  return `op://${vault}/${title}/api_key`;
}

function stripPlaintextApiKey(
  needsRewrite: boolean, nextSafe: Address | undefined,
): void {
  if (needsRewrite) saveConfig({ safe: nextSafe });
}

function persistApiKey(
  sub: ParsedSubmission, exec: ExecRunner, platform: string,
): { target: string; safe: Address | null } {
  const saved = configForInit();
  const existing = saved.config;
  const nextSafe = sub.safe ?? existing.safe;
  const needsConfigRewrite = existing.apiKey !== undefined || sub.safe !== undefined ||
    saved.open !== undefined || saved.why !== undefined;
  if (sub.storage === 'config') {
    saveConfig({ apiKey: sub.apiKey, safe: nextSafe });
    clearApiKeySource();
    return { target: configPath(), safe: nextSafe ?? null };
  }
  if (sub.storage === 'keychain') {
    const account = sub.target === '' ? 'default' : sub.target;
    storeInKeychain(sub.apiKey, account, exec, platform);
    writeApiKeySource({ backend: 'keychain', account });
    stripPlaintextApiKey(needsConfigRewrite, nextSafe);
    return { target: `${API_KEY_KEYCHAIN_SERVICE}/${account}`, safe: nextSafe ?? null };
  }
  const ref = storeInOnePassword(sub.apiKey, sub.target, exec);
  writeApiKeySource({ backend: 'onepassword', ref });
  stripPlaintextApiKey(needsConfigRewrite, nextSafe);
  return { target: ref, safe: nextSafe ?? null };
}

function parseHeaderNum(headers: Headers, name: string): number | null {
  const v = headers.get(name) ?? '';
  return DIGITS_RE.test(v) ? Number(v) : null;
}

function parseQuota(headers: Headers): AuthQuota | null {
  const limit = parseHeaderNum(headers, 'x-ratelimit-limit');
  const remaining = parseHeaderNum(headers, 'x-ratelimit-remaining');
  if (limit === null || remaining === null) return null;
  return { limit, remaining, resetInSeconds: parseHeaderNum(headers, 'x-ratelimit-reset') };
}

function verifyResponseStatus(res: Response): VerifyReply {
  if (res.status === 401 || res.status === 403) {
    return { ok: false, error: `API key rejected by Safe API (HTTP ${res.status}). ` +
      'Check your key at https://developer.safe.global.' };
  }
  if (res.status === 429) {
    return { ok: false,
      error: 'Safe API returned HTTP 429 (rate limit or monthly quota reached).' };
  }
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, error: `Safe API verification failed (HTTP ${res.status}).` };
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
  if (!TOKEN_RE.test(key)) return { ok: false, error: 'API key is not a valid bearer token.' };
  const url = verifyUrl ?? DEFAULT_VERIFY_URL;
  if (!isAllowedVerifyUrl(url)) {
    return { ok: false, error: 'verification URL must use https:// (or loopback http://).' };
  }
  try {
    const res = await safeFetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${key}`,
        'User-Agent': identity(APP, false).userAgent,
      },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    const reply = verifyResponseStatus(res);
    await res.body?.cancel().catch(() => undefined);
    return reply;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `could not reach Safe API: ${msg}` };
  }
}

function validateBackendTarget(
  storage: ApiKeyBackend, target: string, platform: string,
): string | null {
  if (storage === 'keychain') {
    if (platform !== 'darwin') {
      return 'macOS Keychain is only available on macOS; choose 1Password or 0600 config';
    }
    try { validateKeychainName(target === '' ? 'default' : target); } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  } else if (storage === 'onepassword') {
    try { parseOnePasswordSpec(target, '1Password target'); } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return null;
}

function validateSubmission(
  raw: Record<string, unknown>, platform: string,
): ParsedSubmission | string {
  const apiKey = strField(raw, 'apiKey');
  if (!TOKEN_RE.test(apiKey)) return 'API key must be a valid non-empty bearer token.';
  if (apiKey.length > SOURCE_MAX_BYTES) {
    return `API key exceeds maximum length (${SOURCE_MAX_BYTES} bytes).`;
  }
  const storage = raw.storage;
  if (typeof storage !== 'string' || !BACKENDS.has(storage as ApiKeyBackend)) {
    return 'Select a valid storage backend.';
  }
  const safeRaw = strField(raw, 'safe');
  if (safeRaw !== '' && !isAddress(safeRaw)) {
    return 'Default Safe must be a valid checksummed Ethereum address.';
  }
  const target = strField(raw, 'target');
  const targetErr = validateBackendTarget(storage as ApiKeyBackend, target, platform);
  if (targetErr !== null) return targetErr;
  return {
    apiKey,
    storage: storage as ApiKeyBackend,
    target,
    safe: safeRaw === '' ? undefined : getAddress(safeRaw),
  };
}

function formatSummary(res: StoreResult): string {
  if (res.quota === null) return `API key saved & verified (backend: ${res.backend}).`;
  return `API key saved & verified (backend: ${res.backend}, ` +
    `quota: ${res.quota.remaining} of ${res.quota.limit} left).`;
}

/** Validates, verifies live against Safe API, and persists an API key (never returns the key). */
export async function verifyAndStoreApiKey(
  raw: Record<string, unknown>,
  opts: { verifyUrl?: string; exec?: ExecRunner; platform?: string } = {},
): Promise<{ ok: true; result: StoreResult; message: string } | { ok: false; error: string }> {
  const platform = opts.platform ?? process.platform;
  const sub = validateSubmission(raw, platform);
  if (typeof sub === 'string') return { ok: false, error: sub };
  const check = await verifyApiKey(sub.apiKey, opts.verifyUrl);
  if (!check.ok) return { ok: false, error: check.error };
  try {
    const saved = persistApiKey(sub, opts.exec ?? defaultExec, platform);
    const result: StoreResult = {
      verified: true, backend: sub.storage, target: saved.target, safe: saved.safe,
      quota: check.quota,
    };
    return { ok: true, result, message: formatSummary(result) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
