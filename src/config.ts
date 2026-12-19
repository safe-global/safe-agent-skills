import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { CliError } from './errors.ts';
import { readRegularFileSync, writeFileAtomicSync } from './fs-safe.ts';
import type { ReadRegularFailure } from './fs-safe.ts';

/** The saved settings. Never a chain: a Safe can have the same address on several chains. */
export type Config = { apiKey?: string; safe?: Address };

export const TOKEN_RE = /^[A-Za-z0-9._~+/=-]+$/;
const CONFIG_MAX_BYTES = 4096;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const OPEN_TO_OTHERS = 0o077;

type FileMeta = { mtimeMs: number; ino: number; size: number };

let loaded: (FileMeta & { path: string; config: Config }) | undefined;

/** $XDG_CONFIG_HOME/safe-cli/config.json; ~/.config when XDG_CONFIG_HOME is unset or relative. */
export function configPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
  return join(base, 'safe-cli', 'config.json');
}

/** A config refused for its content; why: the reason, without the path. */
class InvalidConfig extends CliError {
  readonly why: string;
  constructor(path: string, why: string) {
    super('usage', `${path}: ${why}. Correct the file, or replace it: safe init --yes`);
    this.why = why;
  }
}
const invalid = (path: string, why: string) => new InvalidConfig(path, why);
const validKey = (value: unknown): value is string | undefined =>
  value === undefined || (typeof value === 'string' && TOKEN_RE.test(value));
const validSafe = (value: unknown): value is string | undefined =>
  value === undefined || (typeof value === 'string' && isAddress(value));

/** The fields of a JSON object that has no field but apiKey and safe. */
function fieldsOf(path: string, value: unknown): { apiKey?: unknown; safe?: unknown } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(path, 'not a JSON object');
  }
  if (!Object.keys(value).every((name) => name === 'apiKey' || name === 'safe')) {
    throw invalid(path, 'a field other than apiKey and safe');
  }
  return value;
}

/** The settings of the file. A message never quotes the file: it holds the key. */
function parse(path: string, text: string): Config {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid(path, 'not valid JSON');
  }
  const { apiKey, safe } = fieldsOf(path, value);
  if (!validKey(apiKey)) throw invalid(path, 'apiKey is not a valid bearer token');
  if (!validSafe(safe)) throw invalid(path, 'safe is not an address with a valid checksum');
  return { apiKey, safe: safe === undefined ? undefined : getAddress(safe) };
}

function failRead(path: string, err: ReadRegularFailure): never {
  if (err.kind === 'open_to_others') {
    const fix = err.isDirectory ? 700 : 600;
    throw new CliError('usage', `${path} is open to other users (mode ` +
      `${err.mode.toString(8)}): run chmod ${fix} ${path}`);
  }
  if (err.kind === 'not_regular') throw invalid(path, 'not a regular file');
  if (err.kind === 'too_large') {
    throw invalid(path, `more than CONFIG_MAX_BYTES = ${CONFIG_MAX_BYTES} bytes`);
  }
  const detail = err.kind === 'open_error' ? (err.code ?? err.message) : err.message;
  throw new CliError('usage', `cannot read ${path}: ${detail}`);
}

/** The file and its mode; {} when it does not exist. strict: refuses a file open to others. */
function readFile(
  path: string, strict: boolean,
): { config: Config; mode?: number; meta?: FileMeta } {
  const read = readRegularFileSync(path, {
    maxBytes: CONFIG_MAX_BYTES,
    noFollow: true,
    rejectOpenToOthers: strict,
  });
  if (!read.ok) {
    if (read.error.kind === 'missing') return { config: {} };
    failRead(path, read.error);
  }
  return {
    config: parse(path, read.value.text),
    mode: read.value.mode,
    meta: { mtimeMs: read.value.mtimeMs, ino: read.value.ino, size: read.value.size },
  };
}

function currentStat(path: string): FileMeta | null | 'unsafe' {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || (st.mode & OPEN_TO_OTHERS) !== 0) return 'unsafe';
    return { mtimeMs: st.mtimeMs, ino: st.ino, size: st.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return 'unsafe';
  }
}

const sameFile = (a: FileMeta, b: FileMeta): boolean =>
  a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.size === b.size;

/** The config of this process, refreshed when path, permissions, mtime, inode, or size changes. */
export function config(): Config {
  const path = configPath();
  const st = currentStat(path);
  if (st === null) {
    loaded = undefined;
    return {};
  }
  if (st !== 'unsafe' && loaded?.path === path && sameFile(loaded, st)) {
    return loaded.config;
  }
  loaded = undefined;
  const read = readFile(path, true);
  loaded = read.meta !== undefined ? { path, ...read.meta, config: read.config } : undefined;
  return read.config;
}

/** The config for safe init. open: the mode of a file that others can open; init keeps its
 * fields and saves mode 0600. why: init cannot keep the file and replaces it. */
export type Saved = { config: Config; exists: boolean; open?: number; why?: string };

export function configForInit(): Saved {
  try {
    const { mode, config: fields } = readFile(configPath(), false);
    const open = mode !== undefined && (mode & OPEN_TO_OTHERS) !== 0 ? mode : undefined;
    return { config: fields, exists: mode !== undefined, open };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const why = error instanceof InvalidConfig ? error.why : error.message;
    return { config: {}, exists: true, why };
  }
}

function verifyTemp(tmp: string, next: Config): void {
  const back = readFile(tmp, true).config;
  if (back.apiKey !== next.apiKey || back.safe !== next.safe) {
    throw new Error(`${tmp} does not read back as it was written`);
  }
}

/** Replaces the config: a temporary file, then a rename, in a directory with mode 0700. A
 * symlinked directory keeps its mode: chmod would change the target of the link. */
export function saveConfig(next: Config): string {
  const path = configPath();
  const text = `${JSON.stringify({ apiKey: next.apiKey, safe: next.safe })}\n`;
  const size = Buffer.byteLength(text);
  if (size > CONFIG_MAX_BYTES) {
    throw new CliError('usage', `the config would have ${size} bytes, more than ` +
      `CONFIG_MAX_BYTES = ${CONFIG_MAX_BYTES}: the API key is too long. Nothing was saved.`);
  }
  try {
    writeFileAtomicSync(path, text, {
      dirMode: DIR_MODE,
      fileMode: FILE_MODE,
      verify: (tmp) => { verifyTemp(tmp, next); },
    });
  } catch (error) {
    if (!(error instanceof Error && 'syscall' in error)) throw error;
    throw new CliError('usage', `cannot write ${path}: ${error.message}`);
  }
  loaded = undefined;
  return path;
}
