import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authSourceInfo, clearApiKeySource, readStoredApiKey, saveAuthPointer, verifyAndStoreApiKey,
  verifyApiKey,
} from '../src/auth-store.ts';
import { configPath, saveConfig } from '../src/config.ts';
import { CliError } from '../src/errors.ts';

function withTempHome<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'safe-auth-store-'));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    clearApiKeySource();
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  });
}

test('verifyApiKey rejects non-loopback http URLs and reports status/quota cleanly', async () => {
  const plainHttp = await verifyApiKey('valid_token_123', 'http://example.com/api/v1/about/');
  assert.equal(plainHttp.ok, false);
  assert.match(plainHttp.error, /https:\/\//);

  const badToken = await verifyApiKey('bad token with spaces');
  assert.equal(badToken.ok, false);

  const server = createServer((req, res) => {
    if (req.headers.authorization === 'Bearer ok_key') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-ratelimit-limit': '500',
        'x-ratelimit-remaining': '499',
        'x-ratelimit-reset': '60',
      });
      res.end('{}');
      return;
    }
    if (req.headers.authorization === 'Bearer rate_key') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  const { port } = server.address() as AddressInfo;
  const verifyUrl = `http://127.0.0.1:${port}/api/v1/about/`;
  try {
    const ok = await verifyApiKey('ok_key', verifyUrl);
    assert.deepEqual(ok, { ok: true, quota: { limit: 500, remaining: 499, resetInSeconds: 60 } });
    const rl = await verifyApiKey('rate_key', verifyUrl);
    assert.equal(rl.ok, false);
    assert.match(rl.error, /429/);
    const unauth = await verifyApiKey('nope', verifyUrl);
    assert.equal(unauth.ok, false);
    assert.match(unauth.error, /401/);
  } finally {
    server.close();
  }
});

test('auth pointer persistence rejects extra keys and chmod 644 permission regressions', async () => {
  await withTempHome(() => {
    const authFile = saveAuthPointer({ backend: 'keychain', account: 'work' });
    assert.deepEqual(authSourceInfo(), { source: 'keychain', target: 'safe-cli-api-key/work' });

    writeFileSync(
      authFile,
      `${JSON.stringify({ backend: 'keychain', account: 'work', extra: true })}\n`,
      { mode: 0o600 },
    );
    assert.throws(
      () => authSourceInfo(),
      (err: unknown) => err instanceof CliError && err.code === 'usage',
    );

    saveAuthPointer({ backend: 'onepassword', ref: 'op://Vault/Item/api_key' });
    assert.equal(readStoredApiKey(() => 'op_secret_1\n'), 'op_secret_1');
    chmodSync(authFile, 0o644);
    assert.throws(
      () => readStoredApiKey(() => 'op_secret_1\n'),
      (err: unknown) => err instanceof CliError && /open to other users/.test(err.message),
    );
    chmodSync(authFile, 0o600);
    clearApiKeySource();
    assert.equal(authSourceInfo(), null);
  });
});

test('verifyAndStoreApiKey persists to config, keychain, and 1Password and strips plaintext',
  async () => {
    await withTempHome(async () => {
      const server = createServer((req, res) => {
        res.writeHead(req.headers.authorization === 'Bearer live_key' ? 200 : 401, {
          'Content-Type': 'application/json',
          'x-ratelimit-limit': '100',
          'x-ratelimit-remaining': '98',
        });
        res.end('{}');
      });
      await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
      const { port } = server.address() as AddressInfo;
      const verifyUrl = `http://127.0.0.1:${port}/api/v1/about/`;
      try {
        saveConfig({ apiKey: 'old_plain_key' });
        let kcInput = '';
        const kc = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'keychain', target: 'prod' },
          { verifyUrl, platform: 'darwin', exec: (_c, _a, i) => { kcInput = i ?? ''; return ''; } },
        );
        assert.equal(kc.ok, true);
        assert.ok(kcInput.includes('-a prod -w live_key'));
        const cfg = JSON.parse(readFileSync(configPath(), 'utf8')) as { apiKey?: string };
        assert.equal(cfg.apiKey, undefined);

        const op = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'onepassword', target: 'Private/Safe API' },
          { verifyUrl, exec: () => '{}' },
        );
        assert.equal(op.ok, true);
        assert.equal(op.result.target, 'op://Private/Safe API/api_key');

        const file = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'config' },
          { verifyUrl },
        );
        assert.equal(file.ok, true);
        assert.equal(authSourceInfo(), null);
      } finally {
        server.close();
      }
    });
  });

test('auth-store validates before network, strips excess fields, cleans corrupt config, and isolates XDG',
  async () => {
    await withTempHome(async (dirA) => {
      // 1. saveAuthPointer strips excess properties and rejects invalid refs/accounts.
      const authFile = saveAuthPointer({
        backend: 'keychain', account: 'work', apiKey: 'leaked_secret',
      } as never);
      const rawDisk = JSON.parse(readFileSync(authFile, 'utf8')) as Record<string, unknown>;
      assert.deepEqual(rawDisk, { backend: 'keychain', account: 'work' });
      assert.throws(() => saveAuthPointer({ backend: 'keychain', account: 'bad name!' }), CliError);
      assert.throws(() => saveAuthPointer({ backend: 'onepassword', ref: 'not-a-ref' }), CliError);

      // 2. Corrupt onepassword ref names auth.json, not --key-ref.
      writeFileSync(
        authFile,
        `${JSON.stringify({ backend: 'onepassword', ref: 'invalid' })}\n`,
        { mode: 0o600 },
      );
      assert.throws(
        () => authSourceInfo(),
        (err: unknown) => err instanceof CliError && err.message.includes('auth.json')
          && !err.message.includes('--key-ref'),
      );

      // 3. Legacy api-key-source.json fallback and shadowing by auth.json.
      clearApiKeySource();
      const legacyFile = join(dirname(configPath()), 'api-key-source.json');
      mkdirSync(dirname(legacyFile), { recursive: true, mode: 0o700 });
      writeFileSync(
        legacyFile,
        `${JSON.stringify({ backend: 'onepassword', ref: 'op://Vault/Legacy/api_key' })}\n`,
        { mode: 0o600 },
      );
      assert.deepEqual(authSourceInfo(), {
        source: 'onepassword', target: 'op://Vault/Legacy/api_key',
      });
      saveAuthPointer({ backend: 'keychain', account: 'primary' });
      assert.deepEqual(authSourceInfo(), {
        source: 'keychain', target: 'safe-cli-api-key/primary',
      });

      // 4. verifyAndStoreApiKey rejects invalid local constraints before any HTTP request.
      let hits = 0;
      const server = createServer((req, res) => {
        hits += 1;
        res.writeHead(req.headers.authorization === 'Bearer live_key' ? 200 : 401, {
          'Content-Type': 'application/json',
        });
        res.end('{}');
      });
      await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
      const { port } = server.address() as AddressInfo;
      const verifyUrl = `http://127.0.0.1:${port}/api/v1/about/`;
      try {
        const linuxKc = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'keychain', target: 'prod' },
          { verifyUrl, platform: 'linux' },
        );
        assert.equal(linuxKc.ok, false);
        assert.match(linuxKc.error, /only available on macOS/);

        const badOp = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'onepassword', target: 'missing-slash' },
          { verifyUrl },
        );
        assert.equal(badOp.ok, false);

        const hugeKey = await verifyAndStoreApiKey(
          { apiKey: 'a'.repeat(4097), storage: 'config' },
          { verifyUrl },
        );
        assert.equal(hugeKey.ok, false);
        assert.equal(hits, 0);

        // 5. storeInOnePassword uses returned unique item id when present.
        const opWithId = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'onepassword', target: 'Private/Safe API' },
          { verifyUrl, exec: () => JSON.stringify({ id: 'item_abc123' }) },
        );
        assert.equal(opWithId.ok, true);
        assert.equal(opWithId.result.target, 'op://Private/item_abc123/api_key');

        // 6. Corrupt or 0644 config.json is cleaned up when migrating to keychain.
        writeFileSync(
          configPath(),
          `${JSON.stringify({ apiKey: 'old_leaked', extra: 1 })}\n`,
          { mode: 0o644 },
        );
        chmodSync(configPath(), 0o644);
        const migrated = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'keychain', target: 'prod' },
          { verifyUrl, platform: 'darwin', exec: () => '' },
        );
        assert.equal(migrated.ok, true);
        const cleaned = JSON.parse(readFileSync(configPath(), 'utf8')) as Record<string, unknown>;
        assert.equal(cleaned.apiKey, undefined);
        assert.equal(cleaned.extra, undefined);

        // 7. Switching XDG_CONFIG_HOME never leaks dirA's auth pointer into dirB.
        const dirB = mkdtempSync(join(tmpdir(), 'safe-auth-store-b-'));
        try {
          process.env.XDG_CONFIG_HOME = dirB;
          assert.equal(authSourceInfo(), null);
          assert.equal(readStoredApiKey(() => 'wrong_key\n'), undefined);
        } finally {
          process.env.XDG_CONFIG_HOME = dirA;
          rmSync(dirB, { recursive: true, force: true });
        }
      } finally {
        server.close();
      }
    });
  });
