import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { CliError } from './errors.ts';

/** The saved settings. Never a chain: a Safe can have the same address on several chains. */
export type Config = { apiKey?: string; safe?: Address };

export const TOKEN_RE = /^[A-Za-z0-9._~+/=-]+$/;
const CONFIG_MAX_BYTES = 4096;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const OPEN_TO_OTHERS = 0o077;

let loaded: { path: string; mtimeMs: number; config: Config } | undefined;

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

/** Refuses a file that is not a small regular file; strict: also one that others can open. */
function checkFile(path: string, stat: Stats, strict: boolean): void {
  if (strict && (stat.mode & OPEN_TO_OTHERS) !== 0) {
    const fix = stat.isDirectory() ? 700 : 600;
    throw new CliError('usage', `${path} is open to other users (mode ` +
      `${(stat.mode & 0o777).toString(8)}): run chmod ${fix} ${path}`);
  }
  if (!stat.isFile()) throw invalid(path, 'not a regular file');
  if (stat.size > CONFIG_MAX_BYTES) {
    throw invalid(path, `more than CONFIG_MAX_BYTES = ${CONFIG_MAX_BYTES} bytes`);
  }
}

/** The file and its mode; {} when it does not exist. strict: refuses a file open to others. */
function readFile(
  path: string, strict: boolean,
): { config: Config; mode?: number; mtimeMs?: number } {
  let fd: number;
  try {
    // Not blocking and no symlink following: a FIFO or symlink is refused, never waited on.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return { config: {} };
    throw new CliError('usage', `cannot read ${path}: ${code ?? String(error)}`);
  }
  try {
    const stat = fstatSync(fd);
    checkFile(path, stat, strict);
    return { config: parse(path, readFileSync(fd, 'utf8')),
      mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function currentMtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return -1;
  }
}

/** The config of this process, refreshed automatically when path or mtime changes. */
export function config(): Config {
  const path = configPath();
  const mtimeMs = currentMtime(path);
  if (mtimeMs === null) {
    loaded = undefined;
    return {};
  }
  if (loaded?.path === path && mtimeMs >= 0 && loaded.mtimeMs === mtimeMs) {
    return loaded.config;
  }
  const read = readFile(path, true);
  loaded = read.mtimeMs !== undefined
    ? { path, mtimeMs: read.mtimeMs, config: read.config } : undefined;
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

/** Writes the temporary file with mode 0600 and reads it back, before it replaces the config:
 * so the config is never a file that the read refuses, also with another init at the same
 * time. */
function writeTemp(tmp: string, text: string, next: Config): void {
  const fd = openSync(tmp, 'wx', FILE_MODE);
  try {
    fchmodSync(fd, FILE_MODE);
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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
  const dir = dirname(path);
  const tmp = join(dir, `.config.json.${randomUUID()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    if (!lstatSync(dir).isSymbolicLink()) chmodSync(dir, DIR_MODE);
    writeTemp(tmp, text, next);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    if (!(error instanceof Error && 'syscall' in error)) throw error;
    throw new CliError('usage', `cannot write ${path}: ${error.message}`);
  }
  loaded = undefined;
  return path;
}
