import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authPointerPath, authSourceInfo, clearApiKeySource, parseQuota, readStoredApiKey,
  saveAuthPointer, saveKeyToConfig, savePointerAndStripKey, verifyAndStoreApiKey, verifyApiKey,
} from '../src/auth-store.ts';
import { configForInit, configPath, saveConfig } from '../src/config.ts';
import { CliError } from '../src/errors.ts';
import { resolveOpBinary } from '../src/key-vault.ts';

const TEST_OP = '/usr/local/bin/op';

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
        'x-consumer-id': 'consumer-1',
        'x-ratelimit-plan': 'builder',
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
    assert.equal(readStoredApiKey(() => 'op_secret_1\n', undefined, TEST_OP), 'op_secret_1');
    chmodSync(authFile, 0o644);
    assert.throws(
      () => readStoredApiKey(() => 'op_secret_1\n', undefined, TEST_OP),
      (err: unknown) => err instanceof CliError && /open to other users/.test(err.message),
    );
    chmodSync(authFile, 0o600);
    // Custom wrapper runner without opBin must still run resolveOpBinary().
    let hostOp: string | null = null;
    try { hostOp = resolveOpBinary(); } catch { hostOp = null; }
    let seenBin: string | null = null;
    const wrapped = (cmd: string) => { seenBin = cmd; return 'op_secret_1\n'; };
    if (hostOp === null) {
      assert.throws(
        () => readStoredApiKey(wrapped),
        (err: unknown) => err instanceof CliError && err.code === 'usage',
      );
      assert.equal(seenBin, null);
    } else {
      assert.equal(readStoredApiKey(wrapped), 'op_secret_1');
      assert.equal(seenBin, hostOp);
    }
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
          'x-consumer-id': 'consumer-1',
          'x-ratelimit-plan': 'builder',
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
          { verifyUrl, exec: () => '{}', opBin: TEST_OP },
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

      // 3. In-process cache hits for stable exec runner and invalidates on chmod/rewrite/XDG/clear.
      clearApiKeySource();
      saveAuthPointer({ backend: 'onepassword', ref: 'op://Vault/Item/api_key' });
      let readCalls = 0;
      const stableExec = () => { readCalls += 1; return `cached_secret_${readCalls}\n`; };
      assert.equal(readStoredApiKey(stableExec, undefined, TEST_OP), 'cached_secret_1');
      assert.equal(readStoredApiKey(stableExec, undefined, TEST_OP), 'cached_secret_1');
      assert.equal(readCalls, 1);
      chmodSync(authFile, 0o644);
      assert.throws(() => readStoredApiKey(stableExec, undefined, TEST_OP), /open to other users/);
      chmodSync(authFile, 0o600);
      saveAuthPointer({ backend: 'onepassword', ref: 'op://Vault/Item2/api_key' });
      assert.equal(readStoredApiKey(stableExec, undefined, TEST_OP), 'cached_secret_2');
      assert.equal(readCalls, 2);
      clearApiKeySource();

      // 4. verifyAndStoreApiKey rejects invalid local constraints before any HTTP request.
      let hits = 0;
      const server = createServer((req, res) => {
        hits += 1;
        res.writeHead(req.headers.authorization === 'Bearer live_key' ? 200 : 401, {
          'Content-Type': 'application/json',
          'x-consumer-id': 'consumer-1',
          'x-ratelimit-plan': 'builder',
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

        // 5. storeInOnePassword uses item id, edits in place preserving fields when title matches,
        // creates a new item when title differs or existing item was deleted.
        const opCalls: Array<{ args: string[]; input?: string }> = [];
        let deletedItem = false;
        const opExec = (_bin: string, args: string[], input?: string) => {
          opCalls.push({ args, input });
          if (args[1] === 'create') {
            return JSON.stringify({ id: opCalls.length === 1 ? 'item_abc123' : 'item_new456' });
          }
          if (args[1] === 'get') {
            if (deletedItem) throw new Error('item not found');
            return JSON.stringify({
              id: 'item_abc123', title: 'Safe API', category: 'LOGIN',
              fields: [
                { id: 'notes', label: 'notes', value: 'keep me' },
                { id: 'api_key', label: 'api_key', type: 'CONCEALED', value: 'old' },
              ],
            });
          }
          return '{}';
        };
        const opWithId = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'onepassword', target: 'Private/Safe API' },
          { verifyUrl, exec: opExec, opBin: TEST_OP },
        );
        assert.equal(opWithId.ok, true);
        assert.equal(opWithId.result.target, 'op://Private/item_abc123/api_key');

        const opRotate = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'onepassword', target: 'Private/Safe API' },
          { verifyUrl, exec: opExec, opBin: TEST_OP },
        );
        assert.equal(opRotate.ok, true);
        assert.equal(opRotate.result.target, 'op://Private/item_abc123/api_key');
        const editCall = opCalls.find((c) => c.args[1] === 'edit' && c.args[2] === 'item_abc123');
        assert.ok(editCall?.input);
        const editDoc = JSON.parse(editCall.input) as {
          category: string; fields: Array<{ id: string; value: string }>;
        };
        assert.equal(editDoc.category, 'LOGIN');
        assert.equal(editDoc.fields.find((f) => f.id === 'notes')?.value, 'keep me');
        assert.equal(editDoc.fields.find((f) => f.id === 'api_key')?.value, 'live_key');

        // Different title in same vault creates a new item instead of overwriting "Safe API".
        const opOther = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'onepassword', target: 'Private/Prod Key' },
          { verifyUrl, exec: opExec, opBin: TEST_OP },
        );
        assert.equal(opOther.ok, true);
        assert.equal(opOther.result.target, 'op://Private/item_new456/api_key');

        // Deleted item in 1Password falls back to create instead of bricking onboarding.
        deletedItem = true;
        const opRecreate = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'onepassword', target: 'Private/Prod Key' },
          { verifyUrl, exec: opExec, opBin: TEST_OP },
        );
        assert.equal(opRecreate.ok, true);

        // 5b. Keychain/1Password timeout preserves server_error + outcomeUnknown (vs usage).
        const timeoutRes = await verifyAndStoreApiKey(
          { apiKey: 'live_key', storage: 'keychain', target: 'prod' },
          {
            verifyUrl, platform: 'darwin',
            exec: () => { throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }); },
          },
        );
        assert.equal(timeoutRes.ok, false);
        assert.equal(timeoutRes.code, 'server_error');
        assert.equal(timeoutRes.outcomeUnknown, true);
        assert.equal(linuxKc.code, 'usage');
        assert.equal(linuxKc.outcomeUnknown, undefined);

        // 5c. Pointer write failure after op item create rolls back via op item delete.
        clearApiKeySource();
        const rbCalls: string[][] = [];
        const authPath = join(dirname(configPath()), 'auth.json');
        mkdirSync(authPath, { recursive: true, mode: 0o700 });
        try {
          const failedPtr = await verifyAndStoreApiKey(
            { apiKey: 'live_key', storage: 'onepassword', target: 'Private/Rollback Test' },
            {
              verifyUrl, opBin: TEST_OP,
              exec: (_bin, args) => {
                rbCalls.push(args);
                return args[1] === 'create' ? JSON.stringify({ id: 'item_rb1' }) : '';
              },
            },
          );
          assert.equal(failedPtr.ok, false);
          assert.equal(failedPtr.code, 'usage');
          assert.ok(rbCalls.some((a) => a[1] === 'delete' && a[2] === 'item_rb1'));

          // 5d. Post-write cleanup failure after saving config.json returns server_error + outcomeUnknown.
          const cleanupFail = await verifyAndStoreApiKey(
            { apiKey: 'live_key', storage: 'config' },
            { verifyUrl },
          );
          assert.equal(cleanupFail.ok, false);
          assert.equal(cleanupFail.code, 'server_error');
          assert.equal(cleanupFail.outcomeUnknown, true);
        } finally {
          rmSync(authPath, { recursive: true, force: true });
        }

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

test('verifyApiKey checks X-Consumer-Id / X-RateLimit-Plan in one request and honors test UA',
  async () => {
    let requests = 0;
    let lastUa = '';
    const server = createServer((req, res) => {
      requests += 1;
      lastUa = String(req.headers['user-agent'] ?? '');
      const auth = req.headers.authorization;
      if (auth === 'Bearer both_headers') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-consumer-id': '1a2b3c4d',
          'x-ratelimit-plan': 'builder',
          'x-ratelimit-limit': '50000',
          'x-ratelimit-remaining': '49999',
          'x-ratelimit-reset': '2500000',
        });
      } else if (auth === 'Bearer consumer_only') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-consumer-id': '1a2b3c4d',
          'x-ratelimit-limit': '50000',
          'x-ratelimit-remaining': '49998',
        });
      } else if (auth === 'Bearer plan_only') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-ratelimit-plan': 'growth',
        });
      } else if (auth === 'Bearer whitespace_headers') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-consumer-id': '   ',
          'x-ratelimit-plan': '',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '889',
        });
      } else {
        // Gateway treats unknown keys as anonymous traffic (no X-Consumer-Id / X-RateLimit-Plan).
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '889',
          'x-ratelimit-reset': '1363500',
        });
      }
      res.end('{}');
    });
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    const { port } = server.address() as AddressInfo;
    const verifyUrl = `http://127.0.0.1:${port}/api/v1/about/`;
    const prevTest = process.env.SAFE_AGENT_SKILL_TEST;
    try {
      process.env.SAFE_AGENT_SKILL_TEST = '1';

      requests = 0;
      const fake = await verifyApiKey('mistyped_key', verifyUrl);
      assert.equal(requests, 1);
      assert.equal(fake.ok, false);
      assert.equal(fake.code, 'refused');
      assert.match(fake.error, /X-Consumer-Id/);
      assert.match(fake.error, /X-RateLimit-Plan/);
      assert.match(lastUa, /; test\)$/);

      requests = 0;
      const blank = await verifyApiKey('whitespace_headers', verifyUrl);
      assert.equal(requests, 1);
      assert.equal(blank.ok, false);
      assert.equal(blank.code, 'refused');

      requests = 0;
      const both = await verifyApiKey('both_headers', verifyUrl);
      assert.equal(requests, 1);
      assert.deepEqual(both, {
        ok: true, quota: { limit: 50000, remaining: 49999, resetInSeconds: 2500000 },
      });

      requests = 0;
      const consumerOnly = await verifyApiKey('consumer_only', verifyUrl);
      assert.equal(requests, 1);
      assert.deepEqual(consumerOnly, {
        ok: true, quota: { limit: 50000, remaining: 49998, resetInSeconds: null },
      });

      requests = 0;
      const planOnly = await verifyApiKey('plan_only', verifyUrl);
      assert.equal(requests, 1);
      assert.deepEqual(planOnly, { ok: true, quota: null });
    } finally {
      if (prevTest === undefined) delete process.env.SAFE_AGENT_SKILL_TEST;
      else process.env.SAFE_AGENT_SKILL_TEST = prevTest;
      server.close();
    }
  });

test('parseQuota needs the limit and the remaining count, as whole numbers', () => {
  const quota = (limit: string, remaining: string, reset?: string) => parseQuota(new Headers({
    'x-ratelimit-limit': limit, 'x-ratelimit-remaining': remaining,
    ...(reset === undefined ? {} : { 'x-ratelimit-reset': reset }) }));
  assert.deepEqual(quota('100', '0', '7'), { limit: 100, remaining: 0, resetInSeconds: 7 });
  assert.deepEqual(quota('100', '99'), { limit: 100, remaining: 99, resetInSeconds: null });
  for (const bad of ['', '-1', '1.5', '1e3', 'many']) {
    assert.equal(quota(bad, '1'), null, bad);
    assert.equal(quota('1', bad), null, bad);
  }
  assert.equal(parseQuota(new Headers()), null);
});

test('saveKeyToConfig and savePointerAndStripKey report the first write before the second fails',
  async () => {
    const source = { backend: 'onepassword', ref: 'op://Vault/Item/api_key' } as const;
    const isUnknown = (err: unknown) => err instanceof CliError && err.code === 'server_error' &&
      err.message.includes('(outcome unknown)');
    await withTempHome(() => {
      let written = 0;
      const onWritten = () => { written += 1; };

      saveAuthPointer(source);
      saveKeyToConfig({ apiKey: 'plain_key' }, onWritten);
      assert.deepEqual([written, authSourceInfo()], [1, null]);
      const stored = savePointerAndStripKey(
        { source, saved: configForInit(), safe: undefined, onWritten });
      assert.deepEqual([written, stored], [2, { path: authPointerPath(), safe: null }]);
      assert.equal(configForInit().config.apiKey, undefined);

      // The first write fails: nothing was written, so the error is not an unknown outcome.
      assert.throws(() => { saveKeyToConfig({ apiKey: 'a'.repeat(5000) }, onWritten); },
        { code: 'usage' });
      assert.throws(() => savePointerAndStripKey({ source: { backend: 'onepassword', ref: 'bad' },
        saved: configForInit(), safe: undefined, onWritten }), { code: 'usage' });
      assert.equal(written, 2);

      rmSync(configPath());
      mkdirSync(configPath());
      assert.throws(() => savePointerAndStripKey(
        { source, saved: configForInit(), safe: undefined, onWritten }), isUnknown);
      assert.equal(written, 3);
      rmSync(configPath(), { recursive: true });
      rmSync(authPointerPath());
      mkdirSync(authPointerPath());
      try {
        assert.throws(() => { saveKeyToConfig({ apiKey: 'plain_key' }, onWritten); }, isUnknown);
        assert.equal(written, 4);
      } finally {
        rmSync(authPointerPath(), { recursive: true });
      }
    });
  });
