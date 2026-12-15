import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { Readable, addAbortSignal } from 'node:stream';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { authSourceInfo, clearApiKeySource, saveAuthPointer, verifyApiKey } from './auth-store.ts';
import type { Command, Context, Io, Result, Values } from './cli.ts';
import { TOKEN_RE, configForInit, configPath, saveConfig } from './config.ts';
import type { Config, Saved } from './config.ts';
import { CliError } from './errors.ts';
import { envApiKey } from './http.ts';
import { validateKeychainName, validateOpRef } from './key-vault.ts';
import { quotaLine, readQuota } from './status.ts';

const KEY_STDIN_MAX_BYTES = 4096;
const KEY_STDIN_WAIT_MS = 10_000;
const QUOTA_DEADLINE_MS = 10_000;
/** The quota belongs to the key, not to a chain: one read on a chain shows it. */
const QUOTA_CHAIN = 'eth';
const DASHBOARD = 'Create an API key at https://developer.safe.global (API Keys section).';
const FLAGS = 'safe init asks its questions only in a terminal and without --json: pass ' +
  '--api-key-stdin, --safe <address> or both.';
const NOTHING = 'Nothing was saved.';
const NO_LINE = `no line on stdin in KEY_STDIN_WAIT_MS = ${KEY_STDIN_WAIT_MS} ms. Pipe the ` +
  `key as one line: printf '%s\\n' "$KEY" | safe init --api-key-stdin. ${NOTHING}`;
const ADDRESS_FORM_RE = /^0x[0-9a-fA-F]{40}$/;

/** What this run sets: undefined keeps the saved value, and a null Safe removes it. */
type Given = { apiKey?: string; safe?: Address | null };
type Answer = NonNullable<Io['answer']>;
type StdinSource = AsyncIterable<Buffer> & { isTTY?: boolean };
export type InitDeps = {
  exec?: typeof execFileSync;
  platform?: NodeJS.Platform;
  stdin?: StdinSource;
  verifyUrl?: string;
};

const usage = (message: string) => new CliError('usage', message);
const interrupted = () => new CliError('refused', `interrupted. ${NOTHING}`);

function runPostWrite(fn: () => void, action: string): void {
  try {
    fn();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new CliError('server_error', `failed while ${action} (outcome unknown): ${msg}`);
  }
}

/** The API key, never printed: one line with no other character. */
function checkKey(key: string): string {
  if (key === '') throw usage(`no API key was given. ${NOTHING}`);
  if (!TOKEN_RE.test(key)) throw usage(`the API key is not a valid bearer token. ${NOTHING}`);
  return key;
}

/** A Safe address. A value without the form of an address is not shown: it can be a key. */
function safeOf(value: string, label: string): Address {
  if (isAddress(value)) return getAddress(value);
  if (!ADDRESS_FORM_RE.test(value)) {
    throw usage(`${label} is not an address. It is not shown, as it can be a key. ${NOTHING}`);
  }
  throw usage(`${label} is not an address with a valid checksum: ${value}`);
}

/** The text of stdin up to its first \n or its end. */
async function firstLine(input: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const end = chunk.indexOf('\n');
    const part = end === -1 ? chunk : chunk.subarray(0, end);
    size += part.length;
    if (size > KEY_STDIN_MAX_BYTES) {
      throw usage(`stdin has more than KEY_STDIN_MAX_BYTES = ${KEY_STDIN_MAX_BYTES} bytes`);
    }
    chunks.push(part);
    if (end !== -1) break;
  }
  const line = Buffer.concat(chunks).toString('utf8');
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** The key: the first line of stdin, read without a wait for the end of stdin. */
async function keyFromStdin(stdin: StdinSource): Promise<string> {
  if (stdin.isTTY) {
    throw usage('--api-key-stdin reads a pipe, not a terminal. Run safe init without it to type ' +
      'the key hidden.');
  }
  const deadline = AbortSignal.timeout(KEY_STDIN_WAIT_MS);
  if (stdin instanceof Readable) addAbortSignal(deadline, stdin);
  const line = await firstLine(stdin).catch((error: unknown) => {
    throw deadline.aborted ? usage(NO_LINE) : error;
  });
  return checkKey(line);
}

async function fromFlags(values: Values, stdin: StdinSource): Promise<Given> {
  const safe = typeof values.safe === 'string' ? safeOf(values.safe, '--safe') : undefined;
  const apiKey = values['api-key-stdin'] === true ? await keyFromStdin(stdin) : undefined;
  return { apiKey, safe };
}

/** The answers at the terminal. An empty key keeps the saved key; an empty Safe is none. */
async function fromPrompts(io: Io, answer: Answer, saved: Config): Promise<Given> {
  io.err(`${DASHBOARD}\n`);
  const keep = saved.apiKey === undefined ? '' : '; empty: keep the saved key';
  const key = await answer(`API key (hidden${keep}): `, true);
  if (key === null) throw interrupted();
  const apiKey = key === '' && saved.apiKey !== undefined ? undefined : checkKey(key);
  const safe = await answer('Default Safe address (empty: none): ', false);
  if (safe === null) throw interrupted();
  return { apiKey, safe: safe === '' ? null : safeOf(safe, 'the Safe answer') };
}

/** The settings from the flags, else from the questions at the terminal. */
async function given(values: Values, ctx: Context, saved: Config,
  stdin: StdinSource): Promise<Given> {
  if (values['api-key-stdin'] === true || values.safe !== undefined) {
    return fromFlags(values, stdin);
  }
  const { answer } = ctx.io;
  if (ctx.json || !ctx.io.isTTY || answer === undefined) throw usage(FLAGS);
  return fromPrompts(ctx.io, answer, saved);
}

/** A field after this run: new, kept, replaced or removed. */
function change(before: string | undefined, after: string | undefined, shown: string,
  none: string): string {
  if (after === undefined) return before === undefined ? none : `${none} (removed)`;
  if (before === undefined) return `${shown} (new)`;
  return `${shown} (${before === after ? 'kept' : 'replaced'})`;
}

/** The summary of what this run saves; never the key. */
function summary(saved: Saved, next: Config): string[] {
  const lines = [`API key: ${change(saved.config.apiKey, next.apiKey, 'set', 'not set')}`,
    `Default Safe: ${change(saved.config.safe, next.safe, next.safe ?? '', 'none')}`];
  if (saved.open !== undefined) {
    lines.unshift(`the saved config was open to other users (mode ${saved.open.toString(8)}), so ` +
      'it gets mode 600');
  }
  if (saved.why !== undefined) {
    lines.unshift(`the saved config was not valid: ${saved.why}; it is replaced`);
  }
  return lines;
}

/** A config that exists is changed only with --yes or after a yes at the terminal. */
async function confirm(saved: Saved, lines: string[], ctx: Context, path: string): Promise<void> {
  if (!saved.exists || ctx.yes) return;
  const what = lines.join('; ');
  if (ctx.json || !ctx.io.isTTY) {
    throw new CliError('refused', `${path} exists. Add --yes to save: ${what}`);
  }
  if (await ctx.io.confirm(`${path} exists. Save: ${what}? [y/N] `)) return;
  throw new CliError('refused', `not confirmed; ${path} is unchanged`);
}

/** One read of the hosted API with the key in use; a failure is a warning. */
async function showQuota(io: Io): Promise<void> {
  if (envApiKey() !== undefined) {
    io.err('safe: SAFE_API_KEY is set, and it overrides the key of the config.\n');
  }
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new Error(`no reply in QUOTA_DEADLINE_MS = ${QUOTA_DEADLINE_MS} ms`));
  }, QUOTA_DEADLINE_MS);
  const read = await readQuota(QUOTA_CHAIN, deadline.signal)
    .finally(() => { clearTimeout(timer); });
  io.err(read.quota === null ? `safe: warning: ${quotaLine(read)}\n` :
    `safe: ${quotaLine(read)}\n`);
}

function writeSummaryLines(ctx: Context, path: string, lines: string[]): void {
  for (const line of [`Saved: ${path}`, ...lines]) {
    if (ctx.json) ctx.io.err(`safe: ${line}\n`);
    else ctx.io.out(`${line}\n`);
  }
}

function confirmOverwriteTarget(saved: Saved, path: string, checkAuthPtr: boolean) {
  const exists = saved.exists || (checkAuthPtr && authSourceInfo() !== null);
  const targetPath = saved.exists ? path : join(dirname(path), 'auth.json');
  return { saved: { ...saved, exists }, targetPath };
}

async function initLocal(values: Values, ctx: Context, stdin: StdinSource): Promise<Result> {
  const path = configPath();
  const saved = configForInit();
  const set = await given(values, ctx, saved.config, stdin);
  const next: Config = { apiKey: set.apiKey ?? saved.config.apiKey,
    safe: set.safe === undefined ? saved.config.safe : set.safe ?? undefined };
  const lines = summary(saved, next);
  const target = confirmOverwriteTarget(saved, path, set.apiKey !== undefined);
  await confirm(target.saved, lines, ctx, target.targetPath);
  saveConfig(next);
  ctx.markWritten?.();
  if (set.apiKey !== undefined) {
    runPostWrite(() => { clearApiKeySource(); }, 'clearing previous auth pointer');
  }
  writeSummaryLines(ctx, path, lines);
  await showQuota(ctx.io);
  return { data: { path, apiKey: next.apiKey === undefined ? 'not set' : 'set',
    safe: next.safe ?? null }, text: [] };
}

function clearOsClipboard(isDarwin: boolean, exec: typeof execFileSync): boolean {
  try {
    const [cmd, args] = isDarwin
      ? ['/usr/bin/pbcopy', []] : ['/usr/bin/xclip', ['-i', '-selection', 'clipboard']];
    exec(cmd, args, { input: '', timeout: 5000, stdio: ['pipe', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

const CLIPBOARD_MAX_BYTES = 8192;

function readOsClipboard(isDarwin: boolean, exec: typeof execFileSync): string {
  const [readCmd, readArgs] = isDarwin
    ? ['/usr/bin/pbpaste', []] : ['/usr/bin/xclip', ['-o', '-selection', 'clipboard']];
  try {
    return exec(readCmd, readArgs, {
      encoding: 'utf8', timeout: 5000, maxBuffer: CLIPBOARD_MAX_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw usage(`could not read OS clipboard via ${readCmd}`);
  }
}

const clipResult = (safe: Address | undefined, quota: unknown, cleared: boolean): Result => ({
  data: { verified: true, backend: 'config', safe: safe ?? null, quota, clipboardCleared: cleared },
  text: [`API key verified from clipboard, saved to 0600 config (${
    cleared ? 'clipboard cleared' : 'warning: could not clear clipboard'
  }).`],
});

async function initClipboard(values: Values, ctx: Context, deps: InitDeps): Promise<Result> {
  const exec = deps.exec ?? execFileSync;
  const isDarwin = (deps.platform ?? process.platform) === 'darwin';
  const raw = readOsClipboard(isDarwin, exec);
  let clearAttempted = false;
  try {
    const key = checkKey(raw);
    const check = await verifyApiKey(key, deps.verifyUrl);
    if (!check.ok) throw new CliError(check.code, `${check.error} ${NOTHING}`);
    const saved = configForInit();
    const safe = typeof values.safe === 'string'
      ? safeOf(values.safe, '--safe') : saved.config.safe;
    const next: Config = { apiKey: key, safe };
    const target = confirmOverwriteTarget(saved, configPath(), true);
    await confirm(target.saved, summary(saved, next), ctx, target.targetPath);
    saveConfig(next);
    ctx.markWritten?.();
    runPostWrite(() => { clearApiKeySource(); }, 'clearing previous auth pointer');
    clearAttempted = true;
    return clipResult(safe, check.quota, clearOsClipboard(isDarwin, exec));
  } finally {
    if (!clearAttempted) clearOsClipboard(isDarwin, exec);
  }
}

const strOpt = (values: Values, key: string) =>
  (typeof values[key] === 'string' ? values[key] : undefined);

function checkExclusiveKeyFlags(values: Values): void {
  const count = [
    values['api-key-stdin'] === true,
    values['from-clipboard'] === true,
    values['api-key-ref'] !== undefined,
    values['api-key-keychain'] !== undefined,
  ].filter(Boolean).length;
  if (count > 1) {
    throw usage('give at most one of --api-key-stdin, --from-clipboard, --api-key-ref ' +
      'or --api-key-keychain');
  }
}

function resolveAuthPointer(values: Values, platform: NodeJS.Platform) {
  const ref = strOpt(values, 'api-key-ref');
  if (ref !== undefined) return { backend: 'onepassword' as const, ref: validateOpRef(ref) };
  const account = validateKeychainName(strOpt(values, 'api-key-keychain') ?? '');
  if (platform !== 'darwin') {
    throw new CliError('refused',
      'macOS Keychain (--api-key-keychain) is only available on macOS (darwin)');
  }
  return { backend: 'keychain' as const, account };
}

async function initAuthPointer(values: Values, ctx: Context,
  platform: NodeJS.Platform): Promise<Result> {
  const ptr = resolveAuthPointer(values, platform);
  const saved = configForInit();
  const safeFlag = strOpt(values, 'safe');
  const safe = safeFlag === undefined ? saved.config.safe : safeOf(safeFlag, '--safe');
  const target = confirmOverwriteTarget(saved, configPath(), true);
  await confirm(target.saved, [`API key pointer: ${ptr.backend}`], ctx, target.targetPath);
  const authFile = saveAuthPointer(ptr);
  ctx.markWritten?.();
  if (saved.config.apiKey !== undefined || safeFlag !== undefined) {
    runPostWrite(() => { saveConfig({ safe }); }, 'updating config after saving auth pointer');
  }
  return {
    data: { path: authFile, backend: ptr.backend, safe: safe ?? null },
    text: [`Saved API key pointer (${ptr.backend}) to ${authFile}.`],
  };
}

/** Runs safe init with optional injectable I/O seams for deterministic cross-platform tests. */
export async function runInit(values: Values, ctx: Context, deps: InitDeps = {}): Promise<Result> {
  checkExclusiveKeyFlags(values);
  if (values['from-clipboard'] === true) return initClipboard(values, ctx, deps);
  if (values['api-key-ref'] !== undefined || values['api-key-keychain'] !== undefined) {
    return initAuthPointer(values, ctx, deps.platform ?? process.platform);
  }
  return initLocal(values, ctx, deps.stdin ?? process.stdin);
}

export const INIT: Command = {
  name: 'init', writes: false, secretArgs: true, run: (values, ctx) => runInit(values, ctx),
  summary: 'Save the API key and a default Safe for the commands that do not write. There is ' +
    'no default chain. A saved config changes only after a confirmation or with --yes.',
  options: {
    'api-key-stdin': { type: 'boolean',
      description: 'Read the API key from stdin, one line; ask nothing. Keeps the saved Safe ' +
        'without --safe.' },
    safe: { type: 'string', description: 'The default Safe of the commands that do not write; ' +
      'ask nothing. Keeps the saved key without --api-key-stdin.' },
    'from-clipboard': { type: 'boolean',
      description: 'Read the API key from the OS clipboard, verify it live, save to 0600 ' +
        'config, and clear the clipboard.' },
    'api-key-ref': { type: 'string',
      description: 'Store a 1Password op:// API key reference in auth.json (no secret on disk).' },
    'api-key-keychain': { type: 'string',
      description: 'Store a macOS Keychain API key account pointer in auth.json.' },
  },
};
