import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { prompt } from '../src/cli.ts';
import { CliError } from '../src/errors.ts';
import {
  decryptKey, defaultExec, encryptKey, execOnePasswordCreate, execOnePasswordRead, isKeystoreJson,
  parseOnePasswordSpec, readKeychain, readKeychainSecret, readOnePassword, readPassphrase,
  resolveOpBinary, resolveProposerKey, shredFile, validateKeychainName, validateOpRef,
  writeEncryptedKeyFile, writeKeychain, writeKeychainSecret, writeOnePassword,
} from '../src/key-vault.ts';
import type { ExecRunner } from '../src/key-vault.ts';
import { endpoint } from '../src/rpc.ts';

const PASS = 'correct-horse-battery-staple';
const TEST_OP = '/usr/local/bin/op';

test('encryptKey and decryptKey round-trip and reject wrong passphrase or tampered AAD', () => {
  const key = generatePrivateKey();
  const store = encryptKey(key, PASS, 1024);
  assert.equal(store.format, 'safe-cli-keystore-v1');
  assert.equal(store.address, privateKeyToAccount(key).address);
  assert.equal(isKeystoreJson(JSON.stringify(store)), true);
  assert.equal(isKeystoreJson(key), false);
  assert.equal(decryptKey(store, PASS), key);

  assert.throws(() => decryptKey(store, 'wrong-passphrase-here'), /wrong passphrase/);
  const tampered = { ...store, address: '0x000000000000000000000000000000000000dEaD' as const };
  assert.throws(() => decryptKey(tampered, PASS), /wrong passphrase/);
  assert.throws(() => encryptKey(key, 'too-short', 1024), /at least 12 characters/);
  assert.throws(
    () => decryptKey({ ...store, kdfParams: null as never }, PASS),
    /invalid encrypted keystore format/,
  );
  assert.throws(
    () => decryptKey({ ...store, cipherParams: null as never }, PASS),
    /invalid encrypted keystore format/,
  );
});

test('1Password helpers validate refs, pass secrets on stdin only, and read keys', () => {
  const key = generatePrivateKey();
  const addr = privateKeyToAccount(key).address;
  assert.equal(validateOpRef('op://Treasury/Safe Proposer/private_key'),
    'op://Treasury/Safe Proposer/private_key');
  assert.throws(() => validateOpRef('op://Vault/../secret/key'), /valid op:\/\//);
  assert.throws(() => validateOpRef('https://example.com'), /valid op:\/\//);

  const seenCalls: { cmd: string; args: string[]; input?: string }[] = [];
  const exec: ExecRunner = (cmd, args, input) => {
    seenCalls.push({ cmd, args, input });
    if (args[0] === 'read') return `${key}\n`;
    return '{"id":"item-1"}';
  };
  const ref = writeOnePassword('Treasury/Safe Proposer', key, addr, exec, TEST_OP);
  assert.equal(ref, 'op://Treasury/Safe Proposer/private_key');
  assert.ok(!seenCalls[0]?.args.join(' ').includes(key.slice(2)), 'secret must not be in argv');
  assert.ok(seenCalls[0]?.input?.includes(key));
  assert.equal(readOnePassword(ref, exec, TEST_OP), key);
});

function mockKeychainExec(store: Map<string, string>): ExecRunner {
  return (_cmd, args, input) => {
    if (args[0] === 'find-generic-password') {
      const val = store.get(String(args[4]));
      if (val === undefined) throw new Error('not found');
      return val;
    }
    const m = /-a (\S+) -w (\S+)/.exec(String(input));
    if (args[0] !== '-i' || m === null) throw new Error('unexpected');
    store.set(String(m[1]), String(m[2]));
    return '';
  };
}

test('macOS Keychain helpers validate names, refuse non-darwin, and refuse duplicates', () => {
  const key = generatePrivateKey();
  assert.equal(validateKeychainName('prod-proposer_1'), 'prod-proposer_1');
  assert.throws(() => validateKeychainName('bad name; rm -rf /'), /keychain name/);
  assert.throws(() => readKeychain('prod', () => key, 'linux'), /only available on macOS/);

  const exec = mockKeychainExec(new Map());
  writeKeychain('prod', key, exec, 'darwin');
  assert.equal(readKeychain('prod', exec, 'darwin'), key);
  assert.throws(() => { writeKeychain('prod', key, exec, 'darwin'); }, /already has proposer key/);
  assert.throws(() => {
    writeKeychain('prod2', '0xbad\nadd-generic-password', exec, 'darwin');
  }, /32-byte 0x-prefixed hex/);
});

test('vault validators reject flag injection, unsafe keychain secrets, and scrypt ceiling', () => {
  const isUsage = (err: unknown) => err instanceof CliError && err.code === 'usage';
  assert.throws(() => validateKeychainName('-U'), isUsage);
  assert.throws(() => validateOpRef('op://-vault/item/field'), isUsage);
  assert.throws(() => validateOpRef('op://Vault/-item/field'), isUsage);
  assert.throws(() => parseOnePasswordSpec('-vault/item', 'target'), isUsage);
  assert.throws(() => parseOnePasswordSpec('vault/   ', 'target'), isUsage);
  const noop: ExecRunner = () => '';
  assert.throws(() => writeKeychainSecret({
    service: 'svc', account: 'acct', secret: 'tok; evil', label: 'k', update: true, exec: noop,
    platform: 'darwin',
  }), isUsage);
  assert.throws(() => writeKeychainSecret({
    service: 'svc', account: 'acct', secret: 'tok\nevil', label: 'k', update: true, exec: noop,
    platform: 'darwin',
  }), isUsage);
  assert.throws(() => writeKeychainSecret({
    service: '-s', account: 'acct', secret: 'valid-token', label: 'k', update: true, exec: noop,
    platform: 'darwin',
  }), isUsage);
  assert.throws(() => writeKeychainSecret({
    service: 'svc', account: 'acct', secret: 'valid-token', label: 'k', update: true, exec: noop,
    platform: 'linux',
  }), isUsage);
  const store = encryptKey(generatePrivateKey(), PASS, 1024);
  assert.throws(
    () => decryptKey({ ...store, kdfParams: { ...store.kdfParams, N: 262_144, r: 8 } }, PASS),
    /invalid encrypted keystore format/,
  );
  assert.equal(endpoint('https://rpc.example/\u200B'), null);
  assert.equal(endpoint('https://rpc.example/\u{E0020}'), null);
  assert.equal(endpoint('https://rpc.example/v1')?.host, 'rpc.example');
});

test('shredFile wraps OS errors as usage CliError, bounds size, and unlinks regular files', () => {
  const isUsage = (err: unknown) => err instanceof CliError && err.code === 'usage';
  const dir = mkdtempSync(join(tmpdir(), 'safe-shred-'));
  try {
    assert.throws(() => shredFile(join(dir, 'missing.key')), isUsage);
    const regular = join(dir, 'plain.key');
    writeFileSync(regular, 'secret', { mode: 0o600 });
    const link = join(dir, 'link.key');
    symlinkSync(regular, link);
    assert.throws(() => shredFile(link), isUsage);
    const big = join(dir, 'big.key');
    writeFileSync(big, Buffer.alloc(65 * 1024, 1));
    assert.throws(() => shredFile(big), /exceeds/);
    shredFile(regular);
    assert.equal(existsSync(regular), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveOpBinary rejects node_modules/.bin/op and cwd/op; execOnePasswordCreate exits 5 on failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safe-op-bin-'));
  try {
    const project = join(dir, 'proj');
    const nmBin = join(project, 'node_modules', '.bin');
    const dotDotBin = join(project, '..bin');
    const safeBin = join(dir, 'trusted-bin');
    const fakeHome = join(dir, 'home');
    const homeLocalBin = join(fakeHome, '.local', 'bin');
    const groupWritableBin = join(dir, 'group-writable');
    const worldWritableBin = join(dir, 'world-writable');
    const dirLinkBin = join(dir, 'dir-link-bin');
    const nestedDir = join(worldWritableBin, 'subdir');
    for (const d of [
      nmBin, dotDotBin, safeBin, homeLocalBin, groupWritableBin, worldWritableBin, dirLinkBin,
      nestedDir,
    ]) {
      mkdirSync(d, { recursive: true, mode: 0o755 });
      chmodSync(d, 0o755);
    }
    chmodSync(groupWritableBin, 0o775);
    chmodSync(worldWritableBin, 0o777);
    const fakeOp = join(nmBin, 'op');
    const cwdOp = join(project, 'op');
    const dotDotOp = join(dotDotBin, 'op');
    const goodOp = join(safeBin, 'op');
    const homeOp = join(homeLocalBin, 'op');
    const gwOp = join(groupWritableBin, 'op');
    const wwOp = join(worldWritableBin, 'op');
    for (const bin of [fakeOp, cwdOp, dotDotOp, goodOp, homeOp, gwOp, wwOp]) {
      writeFileSync(bin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
      chmodSync(bin, 0o755);
    }
    chmodSync(gwOp, 0o775);
    // Symlinked alias to project containing a symlinked op -> goodOp (macOS /tmp -> /private/tmp case).
    const projectAlias = join(dir, 'proj-alias');
    symlinkSync(project, projectAlias);
    const cwdSymlinkDir = join(project, 'sub');
    mkdirSync(cwdSymlinkDir, { mode: 0o755 });
    symlinkSync(goodOp, join(cwdSymlinkDir, 'op'));
    // Symlink to a directory inside a world-writable dir must be treated as missing, not rejected.
    symlinkSync(nestedDir, join(dirLinkBin, 'op'));

    assert.equal(resolveOpBinary(`${nmBin}:${project}:${safeBin}`, project, fakeHome, []), goodOp);
    assert.equal(resolveOpBinary('', '/', fakeHome, [goodOp]), goodOp);
    assert.equal(resolveOpBinary('', safeBin, fakeHome, [goodOp]), goodOp);
    assert.equal(resolveOpBinary(homeLocalBin, fakeHome, fakeHome, []), homeOp);
    assert.equal(resolveOpBinary(homeLocalBin, '/', fakeHome, []), homeOp);
    assert.equal(resolveOpBinary(homeLocalBin, dir, fakeHome, []), homeOp);
    // Standard macOS Homebrew (/opt/homebrew/bin) & Linux umask 0002 (~/.local/bin) are 0o775.
    assert.equal(resolveOpBinary(groupWritableBin, project, fakeHome, []), gwOp);

    assert.throws(
      () => resolveOpBinary(worldWritableBin, project, fakeHome, []),
      /refusing untrusted 1Password CLI.*parent directory is world-writable/,
    );
    assert.throws(
      () => resolveOpBinary(dotDotBin, project, fakeHome, []),
      /refusing untrusted 1Password CLI.*inside the current working directory/,
    );
    assert.throws(
      () => resolveOpBinary(join(projectAlias, 'sub'), project, fakeHome, []),
      /refusing untrusted 1Password CLI.*inside the current working directory/,
    );
    assert.throws(
      () => resolveOpBinary(nmBin, project, fakeHome, []),
      /refusing untrusted 1Password CLI.*node_modules/,
    );
    assert.throws(
      () => resolveOpBinary(dirLinkBin, project, fakeHome, []),
      /1Password CLI \(op\) is not installed/,
    );
    assert.throws(
      () => resolveOpBinary('', project, fakeHome, []),
      /1Password CLI \(op\) is not installed/,
    );

    const enoentExec: ExecRunner = () => {
      throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    };
    const timeoutExec: ExecRunner = () => {
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    };
    assert.throws(
      () => execOnePasswordCreate('Vault', { title: 't' }, enoentExec, TEST_OP),
      (err: unknown) => err instanceof CliError && err.code === 'usage' && err.exit === 2,
    );
    assert.throws(
      () => execOnePasswordCreate('Vault', { title: 't' }, timeoutExec, TEST_OP),
      (err: unknown) => err instanceof CliError && err.code === 'server_error' && err.exit === 5,
    );
    assert.throws(
      () => writeKeychainSecret({
        service: 'svc', account: 'acct', secret: 'valid-token', label: 'k', update: false,
        exec: timeoutExec, platform: 'darwin',
      }),
      (err: unknown) => err instanceof CliError && err.code === 'server_error' && err.exit === 5,
    );
    assert.equal(execOnePasswordRead('op://V/I/f', () => 'val\n', undefined, TEST_OP), 'val');

    // Non-defaultExec wrapper runners without explicit opBin still run resolveOpBinary() checks.
    let hostOp: string | null = null;
    try { hostOp = resolveOpBinary(); } catch { hostOp = null; }
    let seenBin: string | null = null;
    const wrappedExec: ExecRunner = (cmd) => { seenBin = cmd; return 'ok\n'; };
    if (hostOp === null) {
      assert.throws(
        () => execOnePasswordRead('op://V/I/f', wrappedExec),
        (err: unknown) => err instanceof CliError && err.code === 'usage',
      );
      assert.throws(
        () => execOnePasswordCreate('Vault', { title: 't' }, wrappedExec),
        (err: unknown) => err instanceof CliError && err.code === 'usage',
      );
      assert.equal(seenBin, null);
    } else {
      assert.equal(execOnePasswordRead('op://V/I/f', wrappedExec), 'ok');
      assert.equal(seenBin, hostOp);
      seenBin = null;
      assert.equal(execOnePasswordCreate('Vault', { title: 't' }, wrappedExec), 'ok\n');
      assert.equal(seenBin, hostOp);
    }
    assert.equal(
      readKeychainSecret({
        service: 'svc', account: 'acct', label: 'k', notDarwinMessage: 'mac',
        exec: () => 'sec\n', platform: 'darwin',
      }),
      'sec',
    );
    assert.equal(defaultExec(process.execPath, ['-e', 'process.stdout.write("hi")']), 'hi');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readPassphrase preserves trailing spaces across TTY prompt & env; writeEncryptedKeyFile & resolveProposerKey', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'safe-ks-'));
  const prevPass = process.env.SAFE_KEYSTORE_PASSPHRASE;
  delete process.env.SAFE_KEYSTORE_PASSPHRASE;
  try {
    const spacedPass = '  correct horse battery  ';
    const key = generatePrivateKey();
    const store = encryptKey(key, spacedPass, 1024);
    const outPath = join(dir, 'nested', 'proposer.json');
    writeEncryptedKeyFile(outPath, store);
    assert.equal(statSync(outPath).mode & 0o777, 0o600);
    assert.throws(() => { writeEncryptedKeyFile(outPath, store); }, /never replaced/);

    const input = new PassThrough();
    const output = new PassThrough();
    const ctx = {
      json: false, yes: false,
      io: {
        out: () => {}, err: () => {}, isTTY: true,
        confirm: () => Promise.resolve(false),
        answer: (q: string, h: boolean) => prompt(q, input, output, h),
      },
    };
    const passPromise = readPassphrase(ctx, false, false);
    input.end(`${spacedPass}\n`);
    const fromPrompt = await passPromise;
    assert.equal(fromPrompt, spacedPass);
    assert.equal(decryptKey(store, fromPrompt), key);

    process.env.SAFE_KEYSTORE_PASSPHRASE = spacedPass;
    assert.equal(await resolveProposerKey({ 'key-file': outPath }, ctx), key);
    await assert.rejects(
      () => resolveProposerKey({ 'key-file': outPath, 'key-ref': 'op://V/I/f' }, ctx),
      /at most one/,
    );
  } finally {
    if (prevPass === undefined) delete process.env.SAFE_KEYSTORE_PASSPHRASE;
    else process.env.SAFE_KEYSTORE_PASSPHRASE = prevPass;
    rmSync(dir, { recursive: true, force: true });
  }
});
