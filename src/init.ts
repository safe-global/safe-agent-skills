import { execFileSync } from 'node:child_process';
import { addAbortSignal } from 'node:stream';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import {
  clearApiKeySource, formatWebAuthLine, runWebAuth, saveAuthPointer, verifyApiKey,
} from './auth-web.ts';
import type { Command, Context, Io, Result, Values } from './cli.ts';
import { TOKEN_RE, configForInit, configPath, saveConfig } from './config.ts';
import type { Config, Saved } from './config.ts';
import { CliError } from './errors.ts';
import { validateKeychainName, validateOpRef } from './key-vault.ts';
import { quotaLine, readQuota } from './status.ts';

const KEY_STDIN_MAX_BYTES = 4096;
const KEY_STDIN_WAIT_MS = 10_000;
const QUOTA_DEADLINE_MS = 10_000;
/** The quota belongs to the key, not to a chain: one read on a chain shows it. */
const QUOTA_CHAIN = 'eth';
const DASHBOARD = 'Create an API key at https://developer.safe.global (API Keys section).';
const UNPROVEN = 'A gateway can accept an unknown key, so this reply does not prove the key.';
const FLAGS = 'safe init asks its questions only in a terminal and without --json: pass ' +
  '--api-key-stdin, --safe <address> or both.';
const NOTHING = 'Nothing was saved.';
const NO_LINE = `no line on stdin in KEY_STDIN_WAIT_MS = ${KEY_STDIN_WAIT_MS} ms. Pipe the ` +
  `key as one line: printf '%s\\n' "$KEY" | safe init --api-key-stdin. ${NOTHING}`;
const ADDRESS_FORM_RE = /^0x[0-9a-fA-F]{40}$/;

/** What this run sets: undefined keeps the saved value, and a null Safe removes it. */
type Given = { apiKey?: string; safe?: Address | null };
type Answer = NonNullable<Io['answer']>;

const usage = (message: string) => new CliError('usage', message);
const interrupted = () => new CliError('refused', `interrupted. ${NOTHING}`);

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
  return Buffer.concat(chunks).toString('utf8');
}

/** The key: the first line of stdin, read without a wait for the end of stdin. */
async function keyFromStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw usage('--api-key-stdin reads a pipe, not a terminal. Run safe init without it to type ' +
      'the key hidden.');
  }
  const deadline = AbortSignal.timeout(KEY_STDIN_WAIT_MS);
  addAbortSignal(deadline, process.stdin);
  const line = await firstLine(process.stdin).catch((error: unknown) => {
    throw deadline.aborted ? usage(NO_LINE) : error;
  });
  return checkKey(line);
}

async function fromFlags(values: Values): Promise<Given> {
  const safe = typeof values.safe === 'string' ? safeOf(values.safe, '--safe') : undefined;
  const apiKey = values['api-key-stdin'] === true ? await keyFromStdin() : undefined;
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
async function given(values: Values, ctx: Context, saved: Config): Promise<Given> {
  if (values['api-key-stdin'] === true || values.safe !== undefined) return fromFlags(values);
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
  if (process.env.SAFE_API_KEY) {
    io.err('safe: SAFE_API_KEY is set, and it overrides the key of the config.\n');
  }
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new Error(`no reply in QUOTA_DEADLINE_MS = ${QUOTA_DEADLINE_MS} ms`));
  }, QUOTA_DEADLINE_MS);
  const read = await readQuota(QUOTA_CHAIN, deadline.signal)
    .finally(() => { clearTimeout(timer); });
  io.err(read.quota === null ? `safe: warning: ${quotaLine(read)}\n` :
    `safe: ${quotaLine(read)} ${UNPROVEN}\n`);
}

async function initWeb(values: Values, ctx: Context): Promise<Result> {
  if (values['api-key-stdin'] === true) {
    throw usage('--web cannot be combined with --api-key-stdin');
  }
  const defaultSafe = typeof values.safe === 'string' ? safeOf(values.safe, '--safe') : undefined;
  const res = await runWebAuth({
    noOpen: values['no-open'] === true,
    defaultSafe,
    ioErr: (t) => { ctx.io.err(t); },
  });
  return { data: res, text: [formatWebAuthLine(res)] };
}

function writeSummaryLines(ctx: Context, path: string, lines: string[]): void {
  for (const line of [`Saved: ${path}`, ...lines]) {
    if (ctx.json) ctx.io.err(`safe: ${line}\n`);
    else ctx.io.out(`${line}\n`);
  }
}

async function initLocal(values: Values, ctx: Context): Promise<Result> {
  const path = configPath();
  const saved = configForInit();
  const set = await given(values, ctx, saved.config);
  const next: Config = { apiKey: set.apiKey ?? saved.config.apiKey,
    safe: set.safe === undefined ? saved.config.safe : set.safe ?? undefined };
  const lines = summary(saved, next);
  await confirm(saved, lines, ctx, path);
  saveConfig(next);
  if (set.apiKey !== undefined) clearApiKeySource();
  writeSummaryLines(ctx, path, lines);
  await showQuota(ctx.io);
  return { data: { path, apiKey: next.apiKey === undefined ? 'not set' : 'set',
    safe: next.safe ?? null }, text: [] };
}

async function initClipboard(values: Values): Promise<Result> {
  const isDarwin = process.platform === 'darwin';
  const [readCmd, readArgs] = isDarwin
    ? ['/usr/bin/pbpaste', []] : ['/usr/bin/xclip', ['-o', '-selection', 'clipboard']];
  let raw: string;
  try {
    raw = execFileSync(readCmd, readArgs, { encoding: 'utf8', timeout: 5000 }).trim();
  } catch {
    throw usage(`could not read OS clipboard via ${readCmd}`);
  }
  const key = checkKey(raw);
  const check = await verifyApiKey(key);
  if (!check.ok) throw new CliError('refused', `${check.error} ${NOTHING}`);
  const safe = typeof values.safe === 'string'
    ? safeOf(values.safe, '--safe') : configForInit().config.safe;
  saveConfig({ apiKey: key, safe });
  clearApiKeySource();
  try {
    if (isDarwin) execFileSync('/usr/bin/pbcopy', [], { input: '', timeout: 5000 });
    else {
      execFileSync('/usr/bin/xclip', ['-i', '-selection', 'clipboard'], {
        input: '', timeout: 5000,
      });
    }
  } catch { /* non-fatal clipboard clear */ }
  return {
    data: { verified: true, backend: 'config', safe: safe ?? null, quota: check.quota },
    text: ['API key verified from clipboard, saved to 0600 config, and clipboard cleared.'],
  };
}

const strOpt = (values: Values, key: string) =>
  (typeof values[key] === 'string' ? values[key] : undefined);

function resolveAuthPointer(values: Values) {
  const ref = strOpt(values, 'api-key-ref');
  const kc = strOpt(values, 'api-key-keychain');
  if (ref !== undefined && kc !== undefined) {
    throw usage('give at most one of --api-key-ref or --api-key-keychain');
  }
  return ref !== undefined
    ? { backend: 'onepassword' as const, ref: validateOpRef(ref) }
    : { backend: 'keychain' as const, account: validateKeychainName(kc ?? '') };
}

function initAuthPointer(values: Values): Result {
  const ptr = resolveAuthPointer(values);
  const existing = configForInit().config;
  const safeFlag = strOpt(values, 'safe');
  const safe = safeFlag === undefined ? existing.safe : safeOf(safeFlag, '--safe');
  const authFile = saveAuthPointer(ptr);
  if (existing.apiKey !== undefined || safeFlag !== undefined) saveConfig({ safe });
  return {
    data: { path: authFile, backend: ptr.backend, safe: safe ?? null },
    text: [`Saved API key pointer (${ptr.backend}) to ${authFile}.`],
  };
}

async function init(values: Values, ctx: Context): Promise<Result> {
  if (values['no-open'] === true && values.web !== true) {
    throw usage('--no-open requires --web');
  }
  if (values.web === true) return initWeb(values, ctx);
  if (values['from-clipboard'] === true) return initClipboard(values);
  if (values['api-key-ref'] !== undefined || values['api-key-keychain'] !== undefined) {
    return initAuthPointer(values);
  }
  return initLocal(values, ctx);
}

export const INIT: Command = {
  name: 'init', writes: false, secretArgs: true, run: init,
  summary: 'Save the API key and a default Safe for the commands that do not write. There is ' +
    'no default chain. A saved config changes only after a confirmation or with --yes.',
  options: {
    'api-key-stdin': { type: 'boolean',
      description: 'Read the API key from stdin, one line; ask nothing. Keeps the saved Safe ' +
        'without --safe.' },
    safe: { type: 'string', description: 'The default Safe of the commands that do not write; ' +
      'ask nothing. Keeps the saved key without --api-key-stdin.' },
    web: { type: 'boolean',
      description: 'Open a one-shot localhost browser page (127.0.0.1) to paste, verify, and ' +
        'store the API key without exposing it to the terminal or agent.' },
    'no-open': { type: 'boolean',
      description: 'With --web: print the local setup URL without opening the browser ' +
        'automatically.' },
    'from-clipboard': { type: 'boolean',
      description: 'Read the API key from the OS clipboard, verify it live, save to 0600 ' +
        'config, and clear the clipboard.' },
    'api-key-ref': { type: 'string',
      description: 'Store a 1Password op:// API key reference in auth.json (no secret on disk).' },
    'api-key-keychain': { type: 'string',
      description: 'Store a macOS Keychain API key account pointer in auth.json.' },
  },
};
