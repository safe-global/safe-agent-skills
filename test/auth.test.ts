import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentAuthStatus } from '../src/auth.ts';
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

    // Save 1Password pointer via init --api-key-ref -> clears plaintext apiKey from config.json
    const opRes = await runCli([
      'init', '--api-key-ref', 'op://Private/Safe API/api_key', '--json',
    ]);
    assert.equal(opRes.code, 0);
    const cfg = JSON.parse(readFileSync(configPath(), 'utf8')) as { apiKey?: string };
    assert.equal(cfg.apiKey, undefined);
    assert.deepEqual(currentAuthStatus(), {
      configured: true, source: 'onepassword', target: 'op://Private/Safe API/api_key',
    });

    // Save Keychain pointer via init --api-key-keychain
    const kcRes = await runCli(['init', '--api-key-keychain', 'work', '--json']);
    assert.equal(kcRes.code, 0);
    assert.deepEqual(currentAuthStatus(), {
      configured: true, source: 'keychain', target: 'safe-cli-api-key/work',
    });

    // SAFE_API_KEY env takes highest precedence
    process.env.SAFE_API_KEY = secret;
    assert.deepEqual(currentAuthStatus(), {
      configured: true, source: 'env', target: 'SAFE_API_KEY',
    });
  });
});
