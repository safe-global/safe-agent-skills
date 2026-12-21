import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliError } from '../src/errors.ts';
import {
  readRegularFileSync, resolveNewOutPath, writeFileAtomicSync, writeFileExclusiveSync,
} from '../src/fs-safe.ts';
import {
  addressArg, cut, fieldText, isEntry, isHex, isObject, loadKey, parseJson, quote, readPrivateKeyFile,
  QUANTITY_RE,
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

test('readRegularFileSync refuses bytes that are not UTF-8 only with strictUtf8', () => {
  const file = join(DIR, 'latin1.txt');
  writeFileSync(file, Buffer.from([0x61, 0xff]));
  const opts = { maxBytes: 64, noFollow: true };
  const loose = readRegularFileSync(file, opts);
  assert.equal(loose.ok && loose.value.text, 'a\uFFFD');
  assert.deepEqual(readRegularFileSync(file, { ...opts, strictUtf8: true }),
    { ok: false, error: { kind: 'not_utf8', message: 'not valid UTF-8' } });
  writeFileSync(file, 'a€');
  const strict = readRegularFileSync(file, { ...opts, strictUtf8: true });
  assert.equal(strict.ok && strict.value.text, 'a€');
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

test('isHex takes whole bytes only, or the form of a given pattern', () => {
  for (const good of ['0x', '0x00', '0xAbCd']) assert.equal(isHex(good), true, good);
  for (const bad of ['0x0', '00', '0xzz', '0x00\n', '', 16, null, undefined]) {
    assert.equal(isHex(bad), false, String(bad));
  }
  assert.equal(isHex('0x0', QUANTITY_RE), true);
  assert.equal(isHex('0x', QUANTITY_RE), false);
  assert.equal(isHex(`0x${'1'.repeat(65)}`, QUANTITY_RE), false);
});

test('isEntry is true for the script of the process only', () => {
  assert.equal(isEntry(import.meta.url), true);
  assert.equal(isEntry(new URL('../src/lib.ts', import.meta.url).href), false);
  assert.equal(isEntry(new URL('./no-such-file.ts', import.meta.url).href), false);
});
