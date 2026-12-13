import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import {
  decryptKey, encryptKey, isKeystoreJson, readKeychain, readOnePassword, validateKeychainName,
  validateOpRef, writeKeychain, writeOnePassword,
} from '../src/key-vault.ts';
import type { ExecRunner } from '../src/key-vault.ts';

const DIR = mkdtempSync(join(tmpdir(), 'key-vault-'));
const PASS = 'correct-horse-battery-staple';

after(() => {
  delete process.env.SAFE_KEYSTORE_PASSPHRASE;
  delete process.env.SAFE_KEY_REF;
  rmSync(DIR, { recursive: true, force: true });
});

beforeEach(() => {
  delete process.env.SAFE_KEYSTORE_PASSPHRASE;
  delete process.env.SAFE_KEY_REF;
});

async function run(args: string[]) {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    out: (t) => { stdout += t; },
    err: (t) => { stderr += t; },
    isTTY: false,
    confirm: () => Promise.resolve(false),
  };
  const code = await main(args, COMMANDS, io);
  return { code, stdout, stderr };
}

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
  const ref = writeOnePassword('Treasury/Safe Proposer', key, addr, exec);
  assert.equal(ref, 'op://Treasury/Safe Proposer/private_key');
  assert.ok(!seenCalls[0]?.args.join(' ').includes(key.slice(2)), 'secret must not be in argv');
  assert.ok(seenCalls[0]?.input?.includes(key));
  assert.equal(readOnePassword(ref, exec), key);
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

test('proposer new-key --encrypt and key-migrate --shred-source work end-to-end', async () => {
  process.env.SAFE_KEYSTORE_PASSPHRASE = PASS;
  const encPath = join(DIR, 'new-enc.json');
  const created = await run(['proposer', 'new-key', '--out', encPath, '--encrypt', '--json']);
  assert.equal(created.code, 0, created.stderr);
  const createdAddr = JSON.parse(created.stdout).data.address as string;
  assert.equal(statSync(encPath).mode & 0o777, 0o600);
  const rawEnc = readFileSync(encPath, 'utf8');
  assert.equal(isKeystoreJson(rawEnc), true);
  assert.equal(JSON.parse(rawEnc).address, createdAddr);

  const plainPath = join(DIR, 'plain.key');
  const migratedPath = join(DIR, 'migrated.json');
  const plainKey = generatePrivateKey();
  const plainAddr = privateKeyToAccount(plainKey).address;
  writeFileSync(plainPath, `${plainKey}\n`, { mode: 0o600 });

  const mig = await run(['proposer', 'key-migrate', '--from-file', plainPath,
    '--to-encrypted', migratedPath, '--shred-source', '--json']);
  assert.equal(mig.code, 0, mig.stderr);
  assert.equal(JSON.parse(mig.stdout).data.address, plainAddr);
  assert.equal(existsSync(plainPath), false, 'plaintext source should be shredded');
  assert.equal(decryptKey(JSON.parse(readFileSync(migratedPath, 'utf8')), PASS), plainKey);
});
