import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { TOKEN_RE, configForInit, configPath, saveConfig } from './config.ts';
import { CliError } from './errors.ts';
import { APP, identity } from './identity.ts';
import { validateKeychainName, validateOpRef } from './key-vault.ts';
import type { ExecRunner } from './key-vault.ts';
import { isObject } from './rpc.ts';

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
const EXEC_TIMEOUT_MS = 30_000;
const EXEC_MAX_BYTES = 8192;
const KEY_CACHE_TTL_MS = 5 * 60_000;
const API_KEY_KEYCHAIN_SERVICE = 'safe-cli-api-key';
const DEFAULT_VERIFY_URL = 'https://api.safe.global/tx-service/eth/api/v1/about/';
const OP_SPEC_RE = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._ -]+)$/;
const DIGITS_RE = /^[0-9]{1,15}$/;
const SOURCE_MAX_BYTES = 4096;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const OPEN_TO_OTHERS = 0o077;
const BACKENDS = new Set<ApiKeyBackend>(['keychain', 'onepassword', 'config']);

let cachedKey: { path: string; mtimeMs: number; expiresAt: number; key: string } | undefined;

const usage = (msg: string) => new CliError('usage', msg);
const refused = (msg: string) => new CliError('refused', msg);
const strField = (raw: Record<string, unknown>, key: string) =>
  (typeof raw[key] === 'string' ? raw[key].trim() : '');

function defaultExec(cmd: string, args: string[], input?: string): string {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BYTES,
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

function authPointerPaths(): [string, string] {
  const dir = dirname(configPath());
  return [join(dir, 'auth.json'), join(dir, 'api-key-source.json')];
}

function openPointerFd(): { fd: number; path: string } | null {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
  for (const path of authPointerPaths()) {
    try {
      return { fd: openSync(path, flags), path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw usage(`cannot read ${path}: ${String(error)}`);
    }
  }
  return null;
}

function writeApiKeySource(source: ApiKeySource): void {
  const [path, legacy] = authPointerPaths();
  const dir = dirname(path);
  const tmp = join(dir, `.auth.${randomUUID()}.tmp`);
  const text = `${JSON.stringify(source)}\n`;
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    if (!lstatSync(dir).isSymbolicLink()) chmodSync(dir, DIR_MODE);
    const fd = openSync(tmp, 'wx', FILE_MODE);
    try {
      fchmodSync(fd, FILE_MODE);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    rmSync(legacy, { force: true });
    cachedKey = undefined;
  } catch (error) {
    rmSync(tmp, { force: true });
    throw usage(`cannot write ${path}: ${error instanceof Error ? error.message : String(error)}`);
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
  rmSync(primary, { force: true });
  rmSync(legacy, { force: true });
  cachedKey = undefined;
}

function parseSource(path: string, raw: string): ApiKeySource {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw usage(`${path}: not valid JSON`);
  }
  if (!isObject(value)) throw usage(`${path}: expected a JSON object`);
  if (value.backend === 'keychain' && typeof value.account === 'string') {
    return { backend: 'keychain', account: validateKeychainName(value.account) };
  }
  if (value.backend === 'onepassword' && typeof value.ref === 'string') {
    return { backend: 'onepassword', ref: validateOpRef(value.ref) };
  }
  throw usage(`${path}: unsupported api-key-source entry`);
}

function readApiKeySource(): { source: ApiKeySource; path: string; mtimeMs: number } | null {
  const opened = openPointerFd();
  if (opened === null) return null;
  const { fd, path } = opened;
  try {
    const stat = fstatSync(fd);
    if ((stat.mode & OPEN_TO_OTHERS) !== 0) {
      throw usage(`${path} is open to other users: run chmod 600 ${path}`);
    }
    if (!stat.isFile() || stat.size > SOURCE_MAX_BYTES) {
      throw usage(`${path} must be a regular file <= ${SOURCE_MAX_BYTES} bytes`);
    }
    const source = parseSource(path, readFileSync(fd, 'utf8'));
    return { source, path, mtimeMs: stat.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function loadKeyFromSource(source: ApiKeySource, exec: ExecRunner, platform: string): string {
  if (source.backend === 'keychain') {
    if (platform !== 'darwin') {
      throw usage('macOS Keychain API key storage is only available on macOS');
    }
    let raw: string;
    try {
      raw = exec('/usr/bin/security',
        ['find-generic-password', '-s', API_KEY_KEYCHAIN_SERVICE, '-a', source.account, '-w']);
    } catch {
      throw refused(`macOS Keychain has no API key "${source.account}" ` +
        `(service ${API_KEY_KEYCHAIN_SERVICE})`);
    }
    const key = raw.trim();
    if (!TOKEN_RE.test(key)) throw refused('stored Keychain API key is not a valid bearer token');
    return key;
  }
  let raw: string;
  try {
    raw = exec('op', ['read', '--no-newline', source.ref]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw usage('1Password CLI (op) is not installed; install with: ' +
        'brew install --cask 1password-cli');
    }
    throw refused(`1Password read failed for ${source.ref}`);
  }
  const key = raw.trim();
  if (!TOKEN_RE.test(key)) throw refused('stored 1Password API key is not a valid bearer token');
  return key;
}

function cachedApiKeyHit(): string | undefined {
  if (cachedKey === undefined || Date.now() >= cachedKey.expiresAt) return undefined;
  const [primary] = authPointerPaths();
  if (cachedKey.path !== primary) {
    try {
      lstatSync(primary);
      return undefined;
    } catch { /* primary still absent */ }
  }
  try {
    const st = lstatSync(cachedKey.path);
    return !st.isSymbolicLink() && st.mtimeMs === cachedKey.mtimeMs ? cachedKey.key : undefined;
  } catch {
    return undefined;
  }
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
    cachedKey = { path: entry.path, mtimeMs: entry.mtimeMs,
      expiresAt: Date.now() + KEY_CACHE_TTL_MS, key };
  }
  return key;
}

function storeInKeychain(key: string, account: string, exec: ExecRunner, platform: string): void {
  if (platform !== 'darwin') {
    throw usage('macOS Keychain is only available on macOS; choose 1Password or 0600 config');
  }
  const validAccount = validateKeychainName(account);
  if (!TOKEN_RE.test(key)) throw usage('API key is not a valid bearer token');
  const cmd = `add-generic-password -U -s ${API_KEY_KEYCHAIN_SERVICE} ` +
    `-a ${validAccount} -w ${key}\n`;
  try {
    exec('/usr/bin/security', ['-i'], cmd);
  } catch {
    throw refused(`failed to store API key "${validAccount}" in macOS Keychain`);
  }
}

function storeInOnePassword(key: string, spec: string, exec: ExecRunner): string {
  const m = OP_SPEC_RE.exec(spec);
  if (m === null || spec.includes('..')) {
    throw usage('1Password target must have the form <vault>/<title>');
  }
  const [, vault, title] = m as unknown as [string, string, string];
  const template = JSON.stringify({
    title, category: 'API_CREDENTIAL',
    fields: [{ id: 'api_key', label: 'api_key', type: 'CONCEALED', value: key }],
  });
  try {
    exec('op', ['item', 'create', '--vault', vault, '--format', 'json', '-'], template);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw usage('1Password CLI (op) is not installed; install with: ' +
        'brew install --cask 1password-cli');
    }
    throw refused(`1Password item creation failed in vault "${vault}"`);
  }
  return `op://${vault}/${title}/api_key`;
}

function stripPlaintextApiKey(
  existingApiKey: string | undefined, safe: Address | undefined, nextSafe: Address | undefined,
): void {
  if (existingApiKey !== undefined || safe !== undefined) saveConfig({ safe: nextSafe });
}

function persistApiKey(
  sub: ParsedSubmission, exec: ExecRunner, platform: string,
): { target: string; safe: Address | null } {
  const existing = configForInit().config;
  const nextSafe = sub.safe ?? existing.safe;
  if (sub.storage === 'config') {
    saveConfig({ apiKey: sub.apiKey, safe: nextSafe });
    clearApiKeySource();
    return { target: configPath(), safe: nextSafe ?? null };
  }
  if (sub.storage === 'keychain') {
    const account = sub.target === '' ? 'default' : sub.target;
    storeInKeychain(sub.apiKey, account, exec, platform);
    writeApiKeySource({ backend: 'keychain', account });
    stripPlaintextApiKey(existing.apiKey, sub.safe, nextSafe);
    return { target: `${API_KEY_KEYCHAIN_SERVICE}/${account}`, safe: nextSafe ?? null };
  }
  const ref = storeInOnePassword(sub.apiKey, sub.target, exec);
  writeApiKeySource({ backend: 'onepassword', ref });
  stripPlaintextApiKey(existing.apiKey, sub.safe, nextSafe);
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

/** Verifies an API key live against /api/v1/about/ and extracts rate-limit quota headers. */
export async function verifyApiKey(key: string, verifyUrl?: string): Promise<VerifyReply> {
  if (!TOKEN_RE.test(key)) return { ok: false, error: 'API key is not a valid bearer token.' };
  const url = verifyUrl ?? DEFAULT_VERIFY_URL;
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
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

function validateSubmission(raw: Record<string, unknown>): ParsedSubmission | string {
  const apiKey = strField(raw, 'apiKey');
  if (!TOKEN_RE.test(apiKey)) return 'API key must be a valid non-empty bearer token.';
  const storage = raw.storage;
  if (typeof storage !== 'string' || !BACKENDS.has(storage as ApiKeyBackend)) {
    return 'Select a valid storage backend.';
  }
  const safeRaw = strField(raw, 'safe');
  if (safeRaw !== '' && !isAddress(safeRaw)) {
    return 'Default Safe must be a valid checksummed Ethereum address.';
  }
  return {
    apiKey,
    storage: storage as ApiKeyBackend,
    target: strField(raw, 'target'),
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
  const sub = validateSubmission(raw);
  if (typeof sub === 'string') return { ok: false, error: sub };
  const check = await verifyApiKey(sub.apiKey, opts.verifyUrl);
  if (!check.ok) return { ok: false, error: check.error };
  try {
    const saved = persistApiKey(sub, opts.exec ?? defaultExec, opts.platform ?? process.platform);
    const result: StoreResult = {
      verified: true, backend: sub.storage, target: saved.target, safe: saved.safe,
      quota: check.quota,
    };
    return { ok: true, result, message: formatSummary(result) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
