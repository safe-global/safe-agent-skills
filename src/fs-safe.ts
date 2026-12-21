import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { CliError } from './errors.ts';

const OPEN_TO_OTHERS = 0o077;
const DEFAULT_DIR_MODE = 0o700;
const DEFAULT_FILE_MODE = 0o600;
const DEFAULT_OUT_EXISTS = 'never overwrites an existing file';

type ReadRegularOptions = {
  maxBytes: number;
  noFollow: boolean;
  rejectOpenToOthers?: boolean;
};

/** What tells the file at a path from another one, or from another version of it. */
export type FileMeta = { mtimeMs: number; ino: number; size: number };

type ReadRegularResult = {
  text: string;
  mode: number;
  meta: FileMeta;
};

export type ReadRegularFailure =
  | { kind: 'missing'; message: string }
  | { kind: 'open_error'; code: string | undefined; message: string }
  | { kind: 'open_to_others'; mode: number; isDirectory: boolean }
  | { kind: 'not_regular' }
  | { kind: 'too_large'; size: number; maxBytes: number };

type ReadRegularOutcome =
  | { ok: true; value: ReadRegularResult }
  | { ok: false; error: ReadRegularFailure };

type WriteAtomicOptions = {
  dirMode?: number;
  fileMode?: number;
  verify?: (tmpPath: string) => void;
};

function openFlags(noFollow: boolean): number {
  const base = constants.O_RDONLY | constants.O_NONBLOCK;
  return noFollow ? base | constants.O_NOFOLLOW : base;
}

function checkStat(stat: Stats, opts: ReadRegularOptions): ReadRegularFailure | null {
  if (opts.rejectOpenToOthers === true && (stat.mode & OPEN_TO_OTHERS) !== 0) {
    return { kind: 'open_to_others', mode: stat.mode & 0o777, isDirectory: stat.isDirectory() };
  }
  if (!stat.isFile()) return { kind: 'not_regular' };
  if (stat.size > opts.maxBytes) {
    return { kind: 'too_large', size: stat.size, maxBytes: opts.maxBytes };
  }
  return null;
}

/**
 * Reads a bounded regular file via a single non-blocking open + fstatSync on the same fd,
 * eliminating TOCTOU races and FIFO hangs (and symlink traversal when noFollow is true).
 */
export function readRegularFileSync(path: string, opts: ReadRegularOptions): ReadRegularOutcome {
  let fd: number;
  try {
    fd = openSync(path, openFlags(opts.noFollow));
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return { ok: false, error: { kind: 'missing', message: err.message } };
    }
    return { ok: false, error: { kind: 'open_error', code: err.code, message: err.message } };
  }
  try {
    const stat = fstatSync(fd);
    const bad = checkStat(stat, opts);
    if (bad !== null) return { ok: false, error: bad };
    const text = readFileSync(fd, 'utf8');
    return {
      ok: true,
      value: {
        text,
        mode: stat.mode & 0o777,
        meta: { mtimeMs: stat.mtimeMs, ino: stat.ino, size: stat.size },
      },
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * True while the path still holds the regular file that meta describes, closed to other users.
 * A cache of the file is good only then. False for a missing or unreadable path too: the next
 * read says why.
 */
export function isSameRegularFile(path: string, meta: FileMeta): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && (stat.mode & OPEN_TO_OTHERS) === 0 &&
      stat.mtimeMs === meta.mtimeMs && stat.ino === meta.ino && stat.size === meta.size;
  } catch {
    return false;
  }
}

/** Creates a brand-new file exclusively ('wx'), sets its mode on the fd, writes, and fsyncs. */
export function writeFileExclusiveSync(path: string, text: string, mode: number): void {
  const fd = openSync(path, 'wx', mode);
  try {
    fchmodSync(fd, mode);
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Atomically writes a file through a sibling temp file ('wx', fsync, optional verify callback,
 * rename) in a 0700 directory (without chmod'ing a symlinked directory).
 */
export function writeFileAtomicSync(
  path: string, text: string, opts: WriteAtomicOptions = {},
): void {
  const dirMode = opts.dirMode ?? DEFAULT_DIR_MODE;
  const fileMode = opts.fileMode ?? DEFAULT_FILE_MODE;
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: dirMode });
    if (!lstatSync(dir).isSymbolicLink()) chmodSync(dir, dirMode);
    writeFileExclusiveSync(tmp, text, fileMode);
    opts.verify?.(tmp);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function checkOutDirectory(path: string, existsReason: string): string | null {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    throw new CliError('refused', `--out: ${path} exists; ${existsReason}`);
  }
  return statSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() === true ? path : null;
}

/** Validates an optional --out path: must not exist and its parent must be a directory. */
export function resolveNewOutPath(
  raw: string | undefined, existsReason = DEFAULT_OUT_EXISTS,
): string | null {
  if (raw === undefined) return null;
  const path = resolve(raw);
  let checked: string | null;
  try {
    checked = checkOutDirectory(path, existsReason);
  } catch (error) {
    if (error instanceof CliError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    throw new CliError('usage', `--out: cannot use ${path}: ${msg}`);
  }
  if (checked === null) {
    throw new CliError('usage', `--out: ${dirname(path)} is not a directory`);
  }
  return checked;
}
