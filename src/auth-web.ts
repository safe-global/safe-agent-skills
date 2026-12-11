import { execFile, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { TOKEN_RE, configForInit, configPath, saveConfig } from './config.ts';
import { CliError } from './errors.ts';
import { APP, identity } from './identity.ts';
import { SAFE_LABS_TOKENS_CSS, SAFE_LABS_WEB_CSS, SAFE_SYMBOL_SVG } from './ui-theme.ts';
import { validateKeychainName, validateOpRef } from './key-vault.ts';
import type { ExecRunner } from './key-vault.ts';
import { isObject } from './rpc.ts';

type ApiKeyBackend = 'keychain' | 'onepassword' | 'config';
type WebAuthQuota = { limit: number; remaining: number; resetInSeconds: number | null };
export type WebAuthResult = {
  verified: true;
  backend: ApiKeyBackend;
  target: string;
  safe: Address | null;
  quota: WebAuthQuota | null;
  nextStep: {
    action: 'proposer_setup';
    tool: 'safe_proposer_setup';
    command: string;
    message: string;
  };
};
export type WebAuthOptions = {
  noOpen?: boolean;
  defaultSafe?: Address;
  timeoutMs?: number;
  verifyUrl?: string;
  exec?: ExecRunner;
  platform?: string;
  onUrl?: (url: string) => void;
  ioErr?: (text: string) => void;
};

type ApiKeySource =
  | { backend: 'keychain'; account: string }
  | { backend: 'onepassword'; ref: string };
type VerifyReply = { ok: true; quota: WebAuthQuota | null } | { ok: false; error: string };
type ParsedSubmission = {
  apiKey: string;
  storage: ApiKeyBackend;
  target: string;
  safe?: Address;
};

const WEB_AUTH_TIMEOUT_MS = 120_000;
const VERIFY_TIMEOUT_MS = 10_000;
const MAX_POST_BYTES = 8192;
const EXEC_TIMEOUT_MS = 30_000;
const EXEC_MAX_BYTES = 8192;
const API_KEY_KEYCHAIN_SERVICE = 'safe-cli-api-key';
const DEFAULT_VERIFY_URL = 'https://api.safe.global/tx-service/eth/api/v1/about/';
const OP_SPEC_RE = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._ -]+)$/;
const DIGITS_RE = /^[0-9]{1,15}$/;
const SOURCE_MAX_BYTES = 4096;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const OPEN_TO_OTHERS = 0o077;
const CSP = 'default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; ' +
  'connect-src \'self\'; form-action \'self\'';

let cachedKey: { path: string; mtimeMs: number; key: string } | undefined;

const usage = (msg: string) => new CliError('usage', msg);
const refused = (msg: string) => new CliError('refused', msg);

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

function apiKeySourcePath(): string {
  const [primary, legacy] = authPointerPaths();
  try {
    closeSync(openSync(primary, constants.O_RDONLY | constants.O_NONBLOCK));
    return primary;
  } catch {
    return legacy;
  }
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
  const path = apiKeySourcePath();
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw usage(`cannot read ${path}: ${String(error)}`);
  }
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

function cachedApiKeyFor(path: string, mtimeMs: number): string | undefined {
  return cachedKey?.path === path && cachedKey.mtimeMs === mtimeMs ? cachedKey.key : undefined;
}

/** Reads the Safe API key from api-key-source.json (Keychain or 1Password) when configured. */
export function readStoredApiKey(
  exec: ExecRunner = defaultExec, platform: string = process.platform,
): string | undefined {
  const entry = readApiKeySource();
  if (entry === null) return undefined;
  const cacheable = exec === defaultExec && platform === process.platform;
  if (cacheable) {
    const hit = cachedApiKeyFor(entry.path, entry.mtimeMs);
    if (hit !== undefined) return hit;
  }
  const key = loadKeyFromSource(entry.source, exec, platform);
  if (cacheable) cachedKey = { path: entry.path, mtimeMs: entry.mtimeMs, key };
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

function parseQuota(headers: Headers): WebAuthQuota | null {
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
  const txBase = process.env.SAFE_TX_SERVICE_URL?.replace(/\/$/, '');
  const url = verifyUrl ?? (txBase ? `${txBase}/api/v1/about/` : DEFAULT_VERIFY_URL);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${key}`,
        'User-Agent': identity(APP, false).userAgent,
      },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    return verifyResponseStatus(res);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `could not reach Safe API: ${msg}` };
  }
}

/** Formats a safe, secret-free summary line after web auth completes. */
export function formatWebAuthLine(res: WebAuthResult): string {
  if (res.quota === null) return `API key saved & verified (backend: ${res.backend}).`;
  return `API key saved & verified (backend: ${res.backend}, ` +
    `quota: ${res.quota.remaining} of ${res.quota.limit} left).`;
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderSetupScript(csrf: string): string {
  return [
    '<script>',
    `const CSRF = ${JSON.stringify(csrf)};`,
    'const form = document.getElementById("f");',
    'const statusEl = document.getElementById("status");',
    'const btn = document.getElementById("btn");',
    'const kcBox = document.getElementById("kcBox");',
    'const opBox = document.getElementById("opBox");',
    'function syncBoxes() {',
    '  const v = form.storage.value;',
    '  kcBox.style.display = v === "keychain" ? "block" : "none";',
    '  opBox.style.display = v === "onepassword" ? "block" : "none";',
    '}',
    'form.querySelectorAll("input[name=storage]").forEach(',
    '  r => r.addEventListener("change", syncBoxes));',
    'syncBoxes();',
    'form.addEventListener("submit", async (e) => {',
    '  e.preventDefault();',
    '  btn.disabled = true; statusEl.className = "msg"; statusEl.textContent = "Verifying...";',
    '  const storage = form.storage.value;',
    '  const target = storage === "keychain" ? form.kcAccount.value.trim()',
    '    : storage === "onepassword" ? form.opSpec.value.trim() : "";',
    '  const payload = { csrf: CSRF, apiKey: form.apiKey.value.trim(),',
    '    storage, target, safe: form.safe.value.trim() };',
    '  try {',
    '    const r = await fetch("/submit", { method: "POST",',
    '      headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });',
    '    const d = await r.json();',
    '    if (d.ok) {',
    '      form.apiKey.value = "";',
    '      statusEl.className = "msg ok";',
    '      const next = d.nextStep ? " Next: " + d.nextStep.message : "";',
    '      statusEl.textContent = d.message + next + " You can close this tab.";',
    '    } else {',
    '      statusEl.className = "msg err";',
    '      statusEl.textContent = d.error || "Verification failed.";',
    '      btn.disabled = false;',
    '    }',
    '  } catch {',
    '    statusEl.className = "msg err";',
    '    statusEl.textContent = "Local server closed or unreachable.";',
    '    btn.disabled = false;',
    '  }',
    '});',
    '</script>',
  ].join('\n');
}

function renderSetupHtml(opts: {
  csrf: string; defaultSafe?: Address; isDarwin: boolean; configFile: string;
}): string {
  const kcChecked = opts.isDarwin ? ' checked' : ' disabled';
  const cfgChecked = opts.isDarwin ? '' : ' checked';
  const kcNote = opts.isDarwin ? '' : ' (macOS only)';
  const safeVal = escapeHtml(opts.defaultSafe ?? '');
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<title>Safe{Labs} — API Key Setup</title><style>',
    SAFE_LABS_TOKENS_CSS,
    SAFE_LABS_WEB_CSS,
    '</style></head><body><div class="card">',
    `<div class="brand"><span class="mark">${SAFE_SYMBOL_SVG}</span>` +
      '<span class="eyebrow">Safe{Labs} · CLI Auth</span></div>',
    '<h1>API Key Setup</h1>',
    '<p>Get an API key at <a href="https://developer.safe.global" target="_blank" ' +
      'rel="noopener noreferrer">https://developer.safe.global</a>. ' +
      'Your key is verified locally and never shown to the terminal or AI agent.</p>',
    '<form id="f">',
    '<label for="apiKey">Safe API Key</label>',
    '<input id="apiKey" name="apiKey" type="password" autocomplete="off" spellcheck="false" ' +
      'placeholder="Paste your Safe API key" required>',
    '<label>Storage backend</label>',
    `<label class="radio"><input type="radio" name="storage" value="keychain"${kcChecked}>` +
      `macOS Keychain${kcNote}</label>`,
    '<div id="kcBox"><input name="kcAccount" type="text" value="default" ' +
      'placeholder="Keychain account name"></div>',
    '<label class="radio"><input type="radio" name="storage" value="onepassword">' +
      '1Password (op CLI)</label>',
    '<div id="opBox" style="display:none"><input name="opSpec" type="text" ' +
      'placeholder="Vault/Item Title (e.g. Private/Safe CLI API Key)"></div>',
    `<label class="radio"><input type="radio" name="storage" value="config"${cfgChecked}>` +
      `0600 config (${escapeHtml(opts.configFile)})</label>`,
    '<label for="safe">Default Safe address (optional)</label>',
    `<input id="safe" name="safe" type="text" value="${safeVal}" placeholder="0x...">`,
    '<button id="btn" type="submit">Verify &amp; Save</button>',
    '<div id="status" class="msg"></div>',
    '</form></div>',
    renderSetupScript(opts.csrf),
    '</body></html>',
  ].join('\n');
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', CSP);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setSecurityHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > MAX_POST_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const BACKENDS = new Set<ApiKeyBackend>(['keychain', 'onepassword', 'config']);
const strField = (raw: Record<string, unknown>, key: string) =>
  (typeof raw[key] === 'string' ? raw[key].trim() : '');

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

function openBrowser(url: string, platform: string): void {
  const cmd = platform === 'darwin' ? 'open' : platform === 'linux' ? 'xdg-open' : undefined;
  if (cmd === undefined) return;
  const child = execFile(cmd, [url], () => { /* non-fatal: URL is already printed */ });
  child.unref();
}

function closeServer(server: Server): void {
  server.close();
  server.closeAllConnections();
}

type ServerContext = {
  port: number;
  pathToken: string;
  csrfToken: string;
  opts: WebAuthOptions;
  platform: string;
  exec: ExecRunner;
  html: string;
  busy: boolean;
  completed: boolean;
  onSuccess: (res: WebAuthResult) => void;
};

function hasValidCsrf(parsed: unknown, expected: string): parsed is Record<string, unknown> {
  return isObject(parsed) && typeof parsed.csrf === 'string' && safeEqual(parsed.csrf, expected);
}

async function parseAndAuthorizeSubmit(
  req: IncomingMessage, ctx: ServerContext,
): Promise<{ ok: true; sub: ParsedSubmission } | { ok: false; status: number; error: string }> {
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://127.0.0.1:${ctx.port}`) {
    return { ok: false, status: 403, error: 'forbidden origin' };
  }
  const bodyText = await readBody(req);
  if (bodyText === null) return { ok: false, status: 413, error: 'payload too large' };
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch {
    return { ok: false, status: 400, error: 'invalid JSON body' };
  }
  if (!hasValidCsrf(parsed, ctx.csrfToken)) {
    return { ok: false, status: 403, error: 'invalid CSRF token' };
  }
  const sub = validateSubmission(parsed);
  return typeof sub === 'string' ? { ok: false, status: 400, error: sub } : { ok: true, sub };
}

function buildWebAuthResult(
  storage: ApiKeyBackend, saved: { target: string; safe: Address | null },
  quota: WebAuthQuota | null,
): WebAuthResult {
  const safeFlag = saved.safe === null ? '' : ` --safe ${saved.safe}`;
  return {
    verified: true, backend: storage, target: saved.target, safe: saved.safe, quota,
    nextStep: {
      action: 'proposer_setup',
      tool: 'safe_proposer_setup',
      command: `safe proposer setup --chain <chain>${safeFlag}`,
      message: 'Set up a vault-backed proposer key (safe_proposer_setup) so agents can ' +
        'draft and propose Safe transactions.',
    },
  };
}

/** Validates, verifies live against Safe API, and persists an API key (never returns the key). */
export async function verifyAndStoreApiKey(
  raw: Record<string, unknown>,
  opts: { verifyUrl?: string; exec?: ExecRunner; platform?: string } = {},
): Promise<{ ok: true; result: WebAuthResult; message: string } | { ok: false; error: string }> {
  const sub = validateSubmission(raw);
  if (typeof sub === 'string') return { ok: false, error: sub };
  const check = await verifyApiKey(sub.apiKey, opts.verifyUrl);
  if (!check.ok) return { ok: false, error: check.error };
  try {
    const saved = persistApiKey(sub, opts.exec ?? defaultExec, opts.platform ?? process.platform);
    const result = buildWebAuthResult(sub.storage, saved, check.quota);
    return { ok: true, result, message: formatWebAuthLine(result) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function handleSubmit(req: IncomingMessage, res: ServerResponse, ctx: ServerContext) {
  if (ctx.completed) { sendJson(res, 410, { ok: false, error: 'setup completed' }); return; }
  if (ctx.busy) { sendJson(res, 409, { ok: false, error: 'verification in progress' }); return; }
  const parsed = await parseAndAuthorizeSubmit(req, ctx);
  if (!parsed.ok) { sendJson(res, parsed.status, { ok: false, error: parsed.error }); return; }
  ctx.busy = true;
  try {
    const check = await verifyApiKey(parsed.sub.apiKey, ctx.opts.verifyUrl);
    if (!check.ok) { sendJson(res, 400, { ok: false, error: check.error }); return; }
    const saved = persistApiKey(parsed.sub, ctx.exec, ctx.platform);
    ctx.completed = true;
    const result = buildWebAuthResult(parsed.sub.storage, saved, check.quota);
    res.on('finish', () => { ctx.onSuccess(result); });
    sendJson(res, 200, { ok: true, message: formatWebAuthLine(result), ...result });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    sendJson(res, 400, { ok: false, error: msg });
  } finally {
    ctx.busy = false;
  }
}

function handleRequest(req: IncomingMessage, res: ServerResponse, ctx: ServerContext): void {
  if (req.headers.host !== `127.0.0.1:${ctx.port}`) {
    sendJson(res, 403, { ok: false, error: 'forbidden host' });
    return;
  }
  if (req.method === 'GET' && req.url === `/setup/${ctx.pathToken}`) {
    if (ctx.completed) { sendJson(res, 410, { ok: false, error: 'setup completed' }); return; }
    setSecurityHeaders(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(ctx.html);
    return;
  }
  if (req.method === 'POST' && req.url === '/submit') {
    void handleSubmit(req, res, ctx);
    return;
  }
  sendJson(res, 404, { ok: false, error: 'not found' });
}

/** Runs a one-shot localhost browser handoff to verify and store the Safe API key. */
export function runWebAuth(opts: WebAuthOptions = {}): Promise<WebAuthResult> {
  const pathToken = randomBytes(16).toString('hex');
  const csrfToken = randomBytes(32).toString('hex');
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultExec;
  const timeoutMs = opts.timeoutMs ?? WEB_AUTH_TIMEOUT_MS;
  const html = renderSetupHtml({
    csrf: csrfToken, defaultSafe: opts.defaultSafe,
    isDarwin: platform === 'darwin', configFile: configPath(),
  });
  return new Promise<WebAuthResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      closeServer(server);
      fn();
    };
    const ctx: ServerContext = {
      port: 0, pathToken, csrfToken, opts, platform, exec, html,
      busy: false, completed: false, onSuccess: (r) => { finish(() => { resolve(r); }); },
    };
    const server = createServer((req, res) => { handleRequest(req, res, ctx); });
    server.on('error', (err) => {
      finish(() => { reject(usage(`local setup server failed: ${err.message}`)); });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        finish(() => { reject(usage('could not determine local setup server port')); });
        return;
      }
      ctx.port = addr.port;
      const url = `http://127.0.0.1:${addr.port}/setup/${pathToken}`;
      timer = setTimeout(() => {
        finish(() => {
          reject(refused('web setup timed out before an API key was submitted. ' +
            'Nothing was saved.'));
        });
      }, timeoutMs);
      timer.unref();
      opts.onUrl?.(url);
      opts.ioErr?.(`Open in your browser to save your Safe API key:\n  ${url}\n`);
      if (opts.noOpen !== true) openBrowser(url, platform);
    });
  });
}
