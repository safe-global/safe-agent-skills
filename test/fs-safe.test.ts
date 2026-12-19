import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, configPath, saveConfig } from '../src/config.ts';
import { CliError } from '../src/errors.ts';
import {
  readRegularFileSync, resolveNewOutPath, writeFileAtomicSync, writeFileExclusiveSync,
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

test('config() cache rejects chmod 644, symlink swaps, and same-ms atomic overwrites', () => {
  const xdg = mkdtempSync(join(tmpdir(), 'safe-config-cache-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  try {
    saveConfig({ apiKey: 'key_one_123' });
    const cfg = configPath();
    assert.deepEqual(config(), { apiKey: 'key_one_123', safe: undefined });
    const st1 = statSync(cfg);

    // 1. chmod 644 preserving mtimeMs must invalidate cache and refuse open-to-others config
    chmodSync(cfg, 0o644);
    utimesSync(cfg, st1.atime, st1.mtime);
    assert.throws(
      () => config(),
      (err: unknown) => err instanceof CliError && err.code === 'usage'
        && /open to other users/.test(err.message),
    );

    // Restore 0600 and re-warm cache
    chmodSync(cfg, 0o600);
    utimesSync(cfg, st1.atime, st1.mtime);
    assert.equal(config().apiKey, 'key_one_123');

    // 2. Same-millisecond atomic replacement (new inode, same mtimeMs) must serve fresh apiKey
    const tmp = join(xdg, 'safe-cli', 'replacement.json');
    writeFileSync(tmp, '{"apiKey":"key_two_456"}\n', { mode: 0o600 });
    utimesSync(tmp, st1.atime, st1.mtime);
    writeFileAtomicSync(cfg, '{"apiKey":"key_two_456"}\n', { dirMode: 0o700, fileMode: 0o600 });
    utimesSync(cfg, st1.atime, st1.mtime);
    assert.equal(config().apiKey, 'key_two_456');

    // 3. Symlink swap preserving mtimeMs must be rejected
    const target = join(xdg, 'external.json');
    writeFileSync(target, '{"apiKey":"key_two_456"}\n', { mode: 0o600 });
    utimesSync(target, st1.atime, st1.mtime);
    rmSync(cfg);
    symlinkSync(target, cfg);
    assert.throws(
      () => config(),
      (err: unknown) => err instanceof CliError && err.code === 'usage',
    );
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(xdg, { recursive: true, force: true });
  }
});
