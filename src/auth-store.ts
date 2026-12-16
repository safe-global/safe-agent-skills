import { lstatSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { TOKEN_RE, configForInit, configPath, saveConfig } from './config.ts';
import { CliError } from './errors.ts';
import type { ErrorCode } from './errors.ts';
import { readRegularFileSync, writeFileAtomicSync } from './fs-safe.ts';
import { APP, identity } from './identity.ts';
import {
  defaultExec, execOnePasswordCreate, execOnePasswordRead, parseOnePasswordSpec,
  readKeychainSecret, resolveOpBinary, validateKeychainName, validateOpRef, writeKeychainSecret,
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
type VerifyReply = { ok: true; quota: AuthQuota | null } | { ok: false; code: ErrorCode; error: string };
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
  {
    path: string; mtimeMs: number; ino: number; size: number;
    platform: string; exec: ExecRunner; expiresAt: number; key: string;
  }
  | undefined;

const usage = (msg: string) => new CliError('usage', msg);
const refused = (msg: string) => new CliError('refused', msg);
const strField = (raw: Record<string, unknown>, key: string) =>
  (typeof raw[key] === 'string' ? raw[key].trim() : '');

function authPointerPath(): string {
  return join(dirname(configPath()), 'auth.json');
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
  const path = authPointerPath();
  try {
    writeFileAtomicSync(path, text, { dirMode: DIR_MODE, fileMode: FILE_MODE });
  } catch (error) {
    throw usage(`cannot write ${path}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    cachedKey = undefined;
  }
}

/** Saves a non-secret API key vault pointer to auth.json (never stores raw secrets). */
export function saveAuthPointer(source: ApiKeySource): string {
  writeApiKeySource(source);
  return authPointerPath();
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

function cachedApiKeyHit(exec: ExecRunner, platform: string): string | undefined {
  if (cachedKey === undefined || Date.now() >= cachedKey.expiresAt) return undefined;
  if (cachedKey.path !== authPointerPath()) return undefined;
  if (cachedKey.exec !== exec || cachedKey.platform !== platform) return undefined;
  return isCacheFileValid(cachedKey.path, cachedKey.mtimeMs, cachedKey.ino, cachedKey.size)
    ? cachedKey.key : undefined;
}

/** Reads the Safe API key from auth.json (Keychain or 1Password) when configured. */
export function readStoredApiKey(
  exec: ExecRunner = defaultExec, platform: string = process.platform,
): string | undefined {
  const hit = cachedApiKeyHit(exec, platform);
  if (hit !== undefined) return hit;
  cachedKey = undefined;
  const entry = readApiKeySource();
  if (entry === null) return undefined;
  const key = loadKeyFromSource(entry.source, exec, platform);
  try {
    const st = lstatSync(entry.path);
    if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs === entry.mtimeMs) {
      cachedKey = {
        path: entry.path, mtimeMs: entry.mtimeMs, ino: st.ino, size: st.size,
        platform, exec, expiresAt: Date.now() + KEY_CACHE_TTL_MS, key,
      };
    }
  } catch { /* skip caching if pointer disappeared mid-read */ }
  return key;
}

function storeInKeychain(key: string, account: string, exec: ExecRunner, platform: string): void {
  if (platform !== 'darwin') {
    throw usage('macOS Keychain is only available on macOS; choose 1Password or 0600 config');
  }
  const validAccount = validateKeychainName(account);
  if (!TOKEN_RE.test(key)) throw usage('API key is not a valid bearer token');
  cachedKey = undefined;
  writeKeychainSecret({
    service: API_KEY_KEYCHAIN_SERVICE, account: validAccount, secret: key,
    label: 'API key', update: true, exec, platform,
  });
}

const OP_ID_RE = /^[A-Za-z0-9._-]+$/;
const OP_API_KEY_REF_RE = /^op:\/\/([^/]+)\/([^/]+)\/api_key$/;

function existingOnePasswordItem(vault: string): { ref: string; item: string } | null {
  try {
    const entry = readApiKeySource();
    if (entry === null || entry.source.backend !== 'onepassword') return null;
    const match = OP_API_KEY_REF_RE.exec(entry.source.ref);
    if (match === null || match[1] !== vault) return null;
    return { ref: entry.source.ref, item: match[2] ?? '' };
  } catch {
    return null;
  }
}

function opBinaryFor(exec: ExecRunner): string {
  return exec === defaultExec ? resolveOpBinary() : '/usr/local/bin/op';
}

function execOnePasswordEdit(
  vault: string, item: string, template: Record<string, unknown>, exec: ExecRunner,
): void {
  const bin = opBinaryFor(exec);
  try {
    exec(bin, ['item', 'edit', item, '--vault', vault, '--format', 'json'],
      JSON.stringify(template));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw usage('1Password CLI (op) is not installed');
    }
    throw new CliError('server_error',
      `1Password item update failed in vault "${vault}" (outcome unknown)`);
  }
}

function fetchOnePasswordItem(
  vault: string, item: string, exec: ExecRunner,
): Record<string, unknown> | null {
  const bin = opBinaryFor(exec);
  try {
    const out = exec(bin, ['item', 'get', item, '--vault', vault, '--format', 'json']);
    const parsed: unknown = JSON.parse(out);
    return isObject(parsed) ? parsed : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw usage('1Password CLI (op) is not installed');
    }
    return null;
  }
}

function patchOnePasswordFields(
  fetched: Record<string, unknown>, key: string,
): Record<string, unknown> {
  const existingFields = Array.isArray(fetched.fields) ? fetched.fields : [];
  let replaced = false;
  const fields = existingFields.map((entry: unknown) => {
    if (isObject(entry) && (entry.id === 'api_key' || entry.label === 'api_key')) {
      replaced = true;
      return { ...entry, value: key };
    }
    return entry;
  });
  if (!replaced) {
    fields.push({ id: 'api_key', label: 'api_key', type: 'CONCEALED', value: key });
  }
  return { ...fetched, fields };
}

function storeInOnePassword(
  key: string, spec: string, exec: ExecRunner,
): { ref: string; vault: string; createdId: string | null } {
  const { vault, title } = parseOnePasswordSpec(spec, '1Password target');
  cachedKey = undefined;
  const existing = existingOnePasswordItem(vault);
  if (existing !== null && existing.item !== '') {
    const fetched = fetchOnePasswordItem(vault, existing.item, exec);
    if (fetched !== null && fetched.title === title) {
      execOnePasswordEdit(vault, existing.item, patchOnePasswordFields(fetched, key), exec);
      const canonicalId = typeof fetched.id === 'string' && OP_ID_RE.test(fetched.id)
        ? fetched.id : null;
      const ref = canonicalId !== null ? `op://${vault}/${canonicalId}/api_key` : existing.ref;
      return { ref, vault, createdId: null };
    }
  }
  const template = {
    title, category: 'API_CREDENTIAL',
    fields: [{ id: 'api_key', label: 'api_key', type: 'CONCEALED', value: key }],
  };
  const out = execOnePasswordCreate(vault, template, exec);
  try {
    const parsed: unknown = JSON.parse(out);
    if (isObject(parsed) && typeof parsed.id === 'string' && OP_ID_RE.test(parsed.id)) {
      return { ref: `op://${vault}/${parsed.id}/api_key`, vault, createdId: parsed.id };
    }
  } catch { /* fall back to vault/title ref */ }
  return { ref: `op://${vault}/${title}/api_key`, vault, createdId: null };
}

function stripPlaintextApiKey(
  needsRewrite: boolean, nextSafe: Address | undefined,
): void {
  if (!needsRewrite) return;
  try {
    saveConfig({ safe: nextSafe });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CliError('server_error',
      `stored API key and auth pointer, but failed to clean up ${configPath()}: ${msg} ` +
      '(outcome unknown)');
  }
}

function clearPointerAfterConfigSave(): void {
  try {
    clearApiKeySource();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CliError('server_error',
      `saved API key to ${configPath()}, but failed to remove ${authPointerPath()}: ${msg} ` +
      '(outcome unknown)');
  }
}

function writePointerAfterVaultWrite(
  source: ApiKeySource,
  rollback?: { exec: ExecRunner; vault: string; createdId: string | null; ref: string },
): void {
  try {
    writeApiKeySource(source);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (rollback !== undefined && rollback.createdId !== null) {
      try {
        rollback.exec(opBinaryFor(rollback.exec),
          ['item', 'delete', rollback.createdId, '--vault', rollback.vault]);
        throw error;
      } catch (rbErr) {
        if (rbErr === error) throw error;
        throw new CliError('server_error',
          `created 1Password item ${rollback.ref}, failed to write ${authPointerPath()}, ` +
          `and rollback failed: ${msg} (outcome unknown)`);
      }
    }
    const target = source.backend === 'keychain'
      ? `macOS Keychain (${API_KEY_KEYCHAIN_SERVICE}/${source.account})`
      : `1Password (${source.ref})`;
    throw new CliError('server_error',
      `saved secret to ${target}, but failed to write ${authPointerPath()}: ${msg} ` +
      '(outcome unknown)');
  }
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
    clearPointerAfterConfigSave();
    return { target: configPath(), safe: nextSafe ?? null };
  }
  if (sub.storage === 'keychain') {
    const account = sub.target === '' ? 'default' : sub.target;
    storeInKeychain(sub.apiKey, account, exec, platform);
    writePointerAfterVaultWrite({ backend: 'keychain', account });
    stripPlaintextApiKey(needsConfigRewrite, nextSafe);
    return { target: `${API_KEY_KEYCHAIN_SERVICE}/${account}`, safe: nextSafe ?? null };
  }
  const stored = storeInOnePassword(sub.apiKey, sub.target, exec);
  writePointerAfterVaultWrite(
    { backend: 'onepassword', ref: stored.ref },
    { exec, vault: stored.vault, createdId: stored.createdId, ref: stored.ref },
  );
  stripPlaintextApiKey(needsConfigRewrite, nextSafe);
  return { target: stored.ref, safe: nextSafe ?? null };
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
  return { ok: true, quota: parseQuota(res.headers) };
}

const ANONYMOUS_KEY_ERROR =
  'API key was not recognized by Safe API (treated as anonymous traffic). ' +
  'Check for typos or create a key at https://developer.safe.global.';

function sameBucketCandidate(q1: AuthQuota | null, q2: AuthQuota | null): boolean {
  if (q1 === null || q2 === null || q1.limit !== q2.limit) return false;
  if ((q1.resetInSeconds === null) !== (q2.resetInSeconds === null)) return false;
  if (q1.resetInSeconds !== null && q2.resetInSeconds !== null
    && Math.abs(q1.resetInSeconds - q2.resetInSeconds) > 5) {
    return false;
  }
  return (q1.remaining === 0 && q2.remaining === 0) || q1.remaining - q2.remaining >= 1;
}

async function tieBreakWithKey(
  url: string, key: string, userAgent: string, signal: AbortSignal,
  anonStatus: number, anonQuota: AuthQuota | null, key1Quota: AuthQuota | null,
): Promise<VerifyReply> {
  const res3 = await safeFetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json', Authorization: `Bearer ${key}`, 'User-Agent': userAgent },
    signal,
  });
  await res3.body?.cancel().catch(() => undefined);
  if (res3.status === 401 || res3.status === 403 || res3.status === 429) {
    return { ok: false, code: 'refused', error: ANONYMOUS_KEY_ERROR };
  }
  if (res3.status < 200 || res3.status >= 300) {
    return {
      ok: false,
      code: res3.status >= 500 ? 'server_error' : 'refused',
      error: `Safe API verification check failed (HTTP ${res3.status}).`,
    };
  }
  const key2Quota = parseQuota(res3.headers);
  if (anonStatus === 429) return { ok: true, quota: key2Quota ?? key1Quota };
  if (anonQuota === null || key2Quota === null) {
    return {
      ok: false, code: 'refused',
      error: 'Safe API did not return distinguishable quota headers; cannot verify the API key.',
    };
  }
  const allZero = key1Quota?.remaining === 0 && anonQuota.remaining === 0
    && key2Quota.remaining === 0;
  if (allZero || key2Quota.remaining < anonQuota.remaining) {
    return { ok: false, code: 'refused', error: ANONYMOUS_KEY_ERROR };
  }
  return { ok: true, quota: key2Quota };
}

async function checkAnonymousFallback(
  url: string, key: string, userAgent: string, signal: AbortSignal, key1Quota: AuthQuota | null,
): Promise<VerifyReply> {
  const anon = await safeFetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': userAgent },
    signal,
  });
  await anon.body?.cancel().catch(() => undefined);
  if (anon.status === 401 || anon.status === 403) return { ok: true, quota: key1Quota };
  if (anon.status === 429) {
    if (key1Quota !== null && key1Quota.remaining <= 5) {
      return tieBreakWithKey(url, key, userAgent, signal, anon.status, null, key1Quota);
    }
    return { ok: true, quota: key1Quota };
  }
  if (anon.status < 200 || anon.status >= 300) {
    return {
      ok: false,
      code: anon.status >= 500 ? 'server_error' : 'refused',
      error: `Safe API anonymous comparison check failed (HTTP ${anon.status}).`,
    };
  }
  const anonQuota = parseQuota(anon.headers);
  if (key1Quota === null && anonQuota === null) {
    return {
      ok: false, code: 'refused',
      error: 'Safe API accepted an unauthenticated request without quota headers; cannot verify the API key.',
    };
  }
  if (sameBucketCandidate(key1Quota, anonQuota)) {
    return tieBreakWithKey(url, key, userAgent, signal, anon.status, anonQuota, key1Quota);
  }
  return { ok: true, quota: key1Quota };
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
    if (!reply.ok) return reply;
    return await checkAnonymousFallback(url, key, userAgent, signal, reply.quota);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, code: 'network_error', error: `could not reach Safe API: ${msg}` };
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
): Promise<
  | { ok: true; result: StoreResult; message: string }
  | { ok: false; code: ErrorCode; error: string; outcomeUnknown?: boolean }
> {
  const platform = opts.platform ?? process.platform;
  const sub = validateSubmission(raw, platform);
  if (typeof sub === 'string') return { ok: false, code: 'usage', error: sub };
  const check = await verifyApiKey(sub.apiKey, opts.verifyUrl);
  if (!check.ok) return { ok: false, code: check.code, error: check.error };
  try {
    const saved = persistApiKey(sub, opts.exec ?? defaultExec, platform);
    const result: StoreResult = {
      verified: true, backend: sub.storage, target: saved.target, safe: saved.safe,
      quota: check.quota,
    };
    return { ok: true, result, message: formatSummary(result) };
  } catch (error) {
    const code: ErrorCode = error instanceof CliError ? error.code : 'internal';
    const message = error instanceof Error ? error.message : String(error);
    return code === 'server_error'
      ? { ok: false, code, error: message, outcomeUnknown: true }
      : { ok: false, code, error: message };
  }
}
