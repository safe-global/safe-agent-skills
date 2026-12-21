import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliError } from '../src/errors.ts';
import {
  isSameRegularFile, readRegularFileSync, resolveNewOutPath, writeFileAtomicSync,
  writeFileExclusiveSync,
} from '../src/fs-safe.ts';
import {
  addressArg, cut, fieldText, isObject, loadKey, parseJson, quote, readPrivateKeyFile,
} from '../src/lib.ts';
import { readText } from '../src/net.ts';

const DIR = mkdtempSync(join(tmpdir(), 'safe-fs-safe-'));

after(() => {
  rmSync(DIR, { recursive: true, force: true });
});

test('readRegularFileSync rejects symlinks when noFollow is true and reads when false', () => {
  const real = join(DIR, 'real.txt');
  const link = join(DIR, 'link.txt');
  writeFileSync(real, 'hello', { mode: 0o600 });
  symlinkSync(real, link);

  const blocked = readRegularFileSync(link, { maxBytes: 1024, noFollow: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.kind, 'open_error');

  const allowed = readRegularFileSync(link, { maxBytes: 1024, noFollow: false });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.value.text, 'hello');
});

test('isSameRegularFile holds only for the same closed regular file', () => {
  // utimesSync can set a whole millisecond exactly, so that only the named difference is left.
  const mtime = new Date(1_700_000_000_000);
  const file = join(DIR, 'same.txt');
  writeFileSync(file, 'abc', { mode: 0o600 });
  utimesSync(file, mtime, mtime);
  const read = readRegularFileSync(file, { maxBytes: 64, noFollow: true });
  assert.ok(read.ok);
  const { meta } = read.value;
  assert.equal(isSameRegularFile(file, meta), true);
  assert.equal(isSameRegularFile(file, { ...meta, mtimeMs: meta.mtimeMs + 1 }), false, 'mtime');
  assert.equal(isSameRegularFile(file, { ...meta, size: meta.size + 1 }), false, 'size');

  for (const mode of [0o604, 0o640]) {
    chmodSync(file, mode);
    assert.equal(isSameRegularFile(file, meta), false, mode.toString(8));
  }
  chmodSync(file, 0o600);
  assert.equal(isSameRegularFile(file, meta), true);

  const swap = join(DIR, 'same.swap');
  writeFileSync(swap, 'abc', { mode: 0o600 });
  utimesSync(swap, mtime, mtime);
  renameSync(swap, file);
  assert.equal(isSameRegularFile(file, meta), false, 'inode');

  assert.equal(isSameRegularFile(join(DIR, 'same-missing.txt'), meta), false, 'missing');
  // Even with its own meta, a directory or a symlink is no regular file.
  const dir = join(DIR, 'same-dir');
  mkdirSync(dir, { mode: 0o700 });
  const link = join(DIR, 'same-link');
  symlinkSync(file, link);
  for (const path of [dir, link]) assert.equal(isSameRegularFile(path, lstatSync(path)), false, path);
});

test('readRegularFileSync enforces size bounds, regular file type, and 0600 mode', () => {
  const missing = readRegularFileSync(join(DIR, 'missing.txt'), { maxBytes: 64, noFollow: true });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.kind, 'missing');

  const sub = join(DIR, 'subdir');
  mkdirSync(sub);
  const dirRead = readRegularFileSync(sub, { maxBytes: 64, noFollow: true });
  assert.equal(dirRead.ok, false);
  assert.equal(dirRead.error.kind, 'not_regular');

  const big = join(DIR, 'big.txt');
  writeFileSync(big, 'x'.repeat(128), { mode: 0o600 });
  const tooLarge = readRegularFileSync(big, { maxBytes: 64, noFollow: true });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error.kind, 'too_large');

  const open = join(DIR, 'open.txt');
  writeFileSync(open, 'secret', { mode: 0o644 });
  chmodSync(open, 0o644);
  const openRes = readRegularFileSync(open, {
    maxBytes: 64, noFollow: true, rejectOpenToOthers: true,
  });
  assert.equal(openRes.ok, false);
  assert.equal(openRes.error.kind, 'open_to_others');
});

test('writeFileExclusiveSync creates 0600 file and refuses overwrite', () => {
  const file = join(DIR, 'exclusive.txt');
  writeFileExclusiveSync(file, 'once\n', 0o600);
  assert.equal(readFileSync(file, 'utf8'), 'once\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => { writeFileExclusiveSync(file, 'twice\n', 0o600); }, { code: 'EEXIST' });
});

test('writeFileAtomicSync writes atomically and cleans up temp file on verify error', () => {
  const nested = join(DIR, 'atomic', 'state.json');
  writeFileAtomicSync(nested, '{"v":1}\n');
  assert.equal(readFileSync(nested, 'utf8'), '{"v":1}\n');
  assert.equal(statSync(nested).mode & 0o777, 0o600);

  assert.throws(() => {
    writeFileAtomicSync(nested, '{"v":2}\n', {
      verify: () => { throw new Error('readback mismatch'); },
    });
  }, /readback mismatch/);
  assert.equal(readFileSync(nested, 'utf8'), '{"v":1}\n');
  assert.deepEqual(readdirSync(join(DIR, 'atomic')), ['state.json']);
  assert.equal(existsSync(nested), true);
});

test('resolveNewOutPath validates new paths, existing files, missing dirs, and ENOTDIR', () => {
  assert.equal(resolveNewOutPath(undefined), null);
  const fresh = join(DIR, 'fresh.json');
  assert.equal(resolveNewOutPath(fresh), fresh);

  const existing = join(DIR, 'taken.json');
  writeFileSync(existing, 'x');
  assert.throws(
    () => resolveNewOutPath(existing),
    (err: unknown) => err instanceof CliError && err.code === 'refused'
      && err.message.includes('never overwrites an existing file'),
  );
  assert.throws(
    () => resolveNewOutPath(existing, 'an export never replaces a file'),
    (err: unknown) => err instanceof CliError && err.code === 'refused'
      && err.message.includes('an export never replaces a file'),
  );
  assert.throws(
    () => resolveNewOutPath(join(DIR, 'no-such-dir', 'x.json')),
    (err: unknown) => err instanceof CliError && err.code === 'usage'
      && err.message.includes('is not a directory'),
  );
  assert.throws(
    () => resolveNewOutPath(join(existing, 'child.json')),
    (err: unknown) => err instanceof CliError && err.code === 'usage'
      && err.message.includes('ENOTDIR'),
  );
});

test('addressArg, readPrivateKeyFile, and loadKey throw CliError usage (exit 2)', () => {
  const isUsage = (err: unknown) => err instanceof CliError && err.code === 'usage' && err.exit === 2;
  assert.throws(() => addressArg('safe', '0x1234'), isUsage);

  const openKey = join(DIR, 'open.key');
  writeFileSync(openKey, `0x${'11'.repeat(32)}\n`, { mode: 0o644 });
  chmodSync(openKey, 0o644);
  assert.throws(() => readPrivateKeyFile(openKey), isUsage);

  const prev = process.env.SAFE_DELEGATE_PRIVATE_KEY;
  delete process.env.SAFE_DELEGATE_PRIVATE_KEY;
  try {
    assert.throws(() => loadKey(undefined), isUsage);
  } finally {
    if (prev !== undefined) process.env.SAFE_DELEGATE_PRIVATE_KEY = prev;
  }
});

test('shared lib/net helpers validate objects, parse JSON, bound text, and read streams', async () => {
  assert.equal(isObject({ a: 1 }), true);
  assert.equal(isObject([1]), false);
  assert.equal(isObject(null), false);
  assert.equal(fieldText(42, 'none'), '42');
  assert.equal(fieldText(undefined, 'none'), 'none');
  assert.deepEqual(parseJson('{"ok":true}'), { ok: true });
  assert.equal(parseJson('{bad'), undefined);
  assert.equal(cut('short'), 'short');
  assert.match(cut('a'.repeat(1005)), /\.\.\. \(cut, 1005 characters\)$/);
  assert.equal(quote('hi\n"x"'), '"hi\\n\\"x\\""');

  assert.equal(await readText(new Response('hello').body, 10), 'hello');
  assert.equal(await readText(new Response('hello world').body, 5), null);
  assert.equal(await readText(null, 5), '');
});
