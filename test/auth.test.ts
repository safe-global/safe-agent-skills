import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readStoredApiKey, verifyAndStoreApiKey } from '../src/auth-store.ts';
import { currentAuthStatus } from '../src/auth.ts';
import { EXIT } from '../src/errors.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { configPath, saveConfig } from '../src/config.ts';

function withTempEnv(fn: () => Promise<void> | void): Promise<void> {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevKey = process.env.SAFE_API_KEY;
  const dir = mkdtempSync(join(tmpdir(), 'safe-auth-status-'));
  process.env.XDG_CONFIG_HOME = dir;
  delete process.env.SAFE_API_KEY;
  return Promise.resolve(fn()).finally(() => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    if (prevKey === undefined) delete process.env.SAFE_API_KEY;
    else process.env.SAFE_API_KEY = prevKey;
    rmSync(dir, { recursive: true, force: true });
  });
}

async function runCli(argv: string[]) {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    out: (t) => { stdout += t; }, err: (t) => { stderr += t; },
    isTTY: false, confirm: () => Promise.resolve(false),
  };
  const code = await main(argv, COMMANDS, io);
  return { code, stdout, stderr };
}

test('auth status reports none, config, env, keychain, 1Password safely', async () => {
  await withTempEnv(async () => {
    assert.deepEqual(currentAuthStatus(), { configured: false, source: 'none', target: null });

    const secret = 'secret_key_never_printed_12345';
    saveConfig({ apiKey: secret });
    const cfgRes = await runCli(['auth', 'status', '--json']);
    assert.equal(cfgRes.code, 0);
    assert.ok(!cfgRes.stdout.includes(secret));
    assert.deepEqual(JSON.parse(cfgRes.stdout).data, {
      configured: true, source: 'config', target: 'config.json', quotaRemaining: null,
    });

    const opRes = await runCli([
      'init', '--api-key-ref', 'op://Private/Safe API/api_key', '--yes', '--json',
    ]);
    assert.equal(opRes.code, 0);
    const cfg = JSON.parse(readFileSync(configPath(), 'utf8')) as { apiKey?: string };
    assert.equal(cfg.apiKey, undefined);
    assert.deepEqual(currentAuthStatus(), {
      configured: true, source: 'onepassword', target: 'op://Private/Safe API/api_key',
    });

    const kcRes = await runCli(['init', '--api-key-keychain', 'work', '--yes', '--json']);
    if (process.platform === 'darwin') {
      assert.equal(kcRes.code, 0);
      assert.deepEqual(currentAuthStatus(), {
        configured: true, source: 'keychain', target: 'safe-cli-api-key/work',
      });
    } else {
      assert.equal(kcRes.code, EXIT.refused);
    }

    process.env.SAFE_API_KEY = secret;
    assert.deepEqual(currentAuthStatus(), {
      configured: true, source: 'env', target: 'SAFE_API_KEY',
    });
  });
});

test('verifyAndStoreApiKey verifies live and stores in config, keychain, or 1Password',
  async () => {
    await withTempEnv(async () => {
      const server = createServer((req, res) => {
        if (req.headers.authorization === 'Bearer valid_key_999') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'x-consumer-id': 'consumer-1',
            'x-ratelimit-plan': 'builder',
            'x-ratelimit-limit': '100',
            'x-ratelimit-remaining': '99',
          });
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
        const bad = await verifyAndStoreApiKey(
          { apiKey: 'wrong_key', storage: 'config' }, { verifyUrl });
        assert.equal(bad.ok, false);

        const okCfg = await verifyAndStoreApiKey(
          { apiKey: 'valid_key_999', storage: 'config' }, { verifyUrl });
        assert.equal(okCfg.ok, true);
        assert.equal(okCfg.result.quota?.remaining, 99);

        let kcInput = '';
        const okKc = await verifyAndStoreApiKey(
          { apiKey: 'valid_key_999', storage: 'keychain', target: 'main' },
          {
            verifyUrl, platform: 'darwin',
            exec: (_cmd, _args, input) => { kcInput = input ?? ''; return ''; },
          },
        );
        assert.equal(okKc.ok, true);
        assert.ok(kcInput.includes('-a main -w valid_key_999'));
        assert.equal(readStoredApiKey(() => 'valid_key_999\n', 'darwin'), 'valid_key_999');

        const okOp = await verifyAndStoreApiKey(
          { apiKey: 'valid_key_999', storage: 'onepassword', target: 'Private/Safe Key' },
          { verifyUrl, exec: () => '{}', opBin: '/usr/local/bin/op' },
        );
        assert.equal(okOp.ok, true);
        assert.equal(okOp.result.target, 'op://Private/Safe Key/api_key');
      } finally {
        server.close();
      }
    });
  });

test('auth status text output and --check-quota report authenticated quota or null', async (t) => {
  await withTempEnv(async () => {
    const noneText = await runCli(['auth', 'status']);
    assert.equal(noneText.code, 0);
    assert.match(noneText.stdout, /not configured\. Run "safe init"/);
    assert.ok(!noneText.stdout.includes('safe_onboard'));

    process.env.SAFE_API_KEY = 'valid_quota_key';
    t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
      status: 200,
      headers: {
        'x-consumer-id': 'consumer-1', 'x-ratelimit-plan': 'builder',
        'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '77',
      },
    })));
    try {
      const withQuota = await runCli(['auth', 'status', '--check-quota']);
      assert.equal(withQuota.code, 0);
      assert.match(withQuota.stdout, /quota remaining: 77/);

      const withQuotaJson = await runCli(['auth', 'status', '--check-quota', '--json']);
      assert.equal(JSON.parse(withQuotaJson.stdout).data.quotaRemaining, 77);

      t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
        status: 200,
        headers: { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '77' },
      })));
      const unrec = await runCli(['auth', 'status', '--check-quota', '--json']);
      assert.equal(JSON.parse(unrec.stdout).data.quotaRemaining, null);
    } finally {
      mock.restoreAll();
    }
  });
});
