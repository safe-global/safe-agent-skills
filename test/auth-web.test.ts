import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatWebAuthLine, readStoredApiKey, runWebAuth } from '../src/auth-web.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { configPath, saveConfig } from '../src/config.ts';
import { CliError } from '../src/errors.ts';
import type { ExecRunner } from '../src/key-vault.ts';

const VALID_KEY = 'safe_test_api_key_AbCdEf123456';
const TEST_SAFE = '0x0000000000000000000000000000000000000001';

let mockApi: Server;
let mockApiUrl = '';
let mockStatus = 200;
let lastAuthHeader = '';

before(async () => {
  mockApi = createServer((req, res) => {
    lastAuthHeader = req.headers.authorization ?? '';
    res.writeHead(mockStatus, {
      'Content-Type': 'application/json',
      'X-RateLimit-Limit': '50000',
      'X-RateLimit-Remaining': '49999',
      'X-RateLimit-Reset': '3600',
    });
    res.end(JSON.stringify({ name: 'Safe Transaction Service' }));
  });
  await new Promise<void>((resolve) => {
    mockApi.listen(0, '127.0.0.1', () => { resolve(); });
  });
  const addr = mockApi.address();
  assert.ok(addr !== null && typeof addr === 'object');
  mockApiUrl = `http://127.0.0.1:${addr.port}/api/v1/about/`;
});

after(() => {
  mockApi.close();
  mockApi.closeAllConnections();
});

function withTempConfig<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const prev = process.env.XDG_CONFIG_HOME;
  const dir = mkdtempSync(join(tmpdir(), 'safe-auth-web-'));
  process.env.XDG_CONFIG_HOME = dir;
  return fn(dir).finally(() => {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  });
}

function extractCsrf(html: string): string {
  const m = /const CSRF = "([0-9a-f]+)";/.exec(html);
  assert.ok(m?.[1] !== undefined, 'expected CSRF token in HTML');
  return m[1];
}

function rawGetWithHost(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1', port, path, method: 'GET', headers: { Host: host },
    }, (res) => {
      res.resume();
      res.on('end', () => { resolve(res.statusCode ?? 0); });
    });
    req.on('error', reject);
    req.end();
  });
}

test('web auth serves hardened HTML, blocks bad Host/CSRF/401, and saves 0600 config', async () => {
  await withTempConfig(async () => {
    mockStatus = 200;
    let setupUrl = '';
    let urlReady!: () => void;
    const waitUrl = new Promise<void>((r) => { urlReady = r; });

    const authPromise = runWebAuth({
      noOpen: true,
      verifyUrl: mockApiUrl,
      timeoutMs: 10_000,
      onUrl: (u) => { setupUrl = u; urlReady(); },
    });
    await waitUrl;
    const parsed = new URL(setupUrl);
    const base = `http://127.0.0.1:${parsed.port}`;

    // 1. Hardened GET HTML page
    const pageRes = await fetch(setupUrl);
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('cache-control'), 'no-store');
    assert.equal(pageRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(pageRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((pageRes.headers.get('content-security-policy') ?? '').includes('default-src'));
    const html = await pageRes.text();
    assert.ok(html.includes('https://developer.safe.global'));
    assert.ok(html.includes('type="password"'));
    assert.ok(html.includes('value="keychain"'));
    assert.ok(html.includes('value="onepassword"'));
    assert.ok(html.includes('value="config"'));
    const csrf = extractCsrf(html);

    // 2. DNS-rebinding Host check
    assert.equal(await rawGetWithHost(Number(parsed.port), parsed.pathname, 'evil.example:9'), 403);

    // 3. Bad CSRF -> 403
    const badCsrf = await fetch(`${base}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csrf: '00', apiKey: VALID_KEY, storage: 'config', target: '' }),
    });
    assert.equal(badCsrf.status, 403);

    // 4. Invalid API key format -> 400
    const badKey = await fetch(`${base}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csrf, apiKey: 'bad key with space', storage: 'config', target: '' }),
    });
    assert.equal(badKey.status, 400);

    // 5. Upstream 401 -> 400, nothing saved, server stays open for retry
    mockStatus = 401;
    const rejected = await fetch(`${base}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csrf, apiKey: VALID_KEY, storage: 'config', target: '' }),
    });
    assert.equal(rejected.status, 400);

    // 6. Valid submission -> 200, key never echoed, 0600 config saved, server closes
    mockStatus = 200;
    const okRes = await fetch(`${base}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csrf, apiKey: VALID_KEY, storage: 'config', target: '', safe: TEST_SAFE,
      }),
    });
    assert.equal(okRes.status, 200);
    const okText = await okRes.text();
    assert.ok(!okText.includes(VALID_KEY), 'response must never echo API key');

    const result = await authPromise;
    assert.equal(lastAuthHeader, `Bearer ${VALID_KEY}`);
    assert.equal(result.verified, true);
    assert.equal(result.backend, 'config');
    assert.equal(result.safe, TEST_SAFE);
    assert.deepEqual(result.quota, { limit: 50_000, remaining: 49_999, resetInSeconds: 3600 });
    assert.equal(
      formatWebAuthLine(result),
      'API key saved & verified (backend: config, quota: 49999 of 50000 left).',
    );
    assert.equal(statSync(configPath()).mode & 0o777, 0o600);
    const saved = JSON.parse(readFileSync(configPath(), 'utf8')) as {
      apiKey?: string; safe?: string;
    };
    assert.equal(saved.apiKey, VALID_KEY);
    assert.equal(saved.safe, TEST_SAFE);
  });
});

test('web auth stores in macOS Keychain via stdin and strips plaintext apiKey', async () => {
  await withTempConfig(async () => {
    mockStatus = 200;
    saveConfig({ apiKey: 'old_plaintext_key', safe: TEST_SAFE });
    const calls: { cmd: string; args: string[]; input?: string }[] = [];
    const mockExec: ExecRunner = (cmd, args, input) => {
      calls.push({ cmd, args, input });
      if (args[0] === 'find-generic-password') return `${VALID_KEY}\n`;
      return '';
    };
    let setupUrl = '';
    let urlReady!: () => void;
    const waitUrl = new Promise<void>((r) => { urlReady = r; });

    const authPromise = runWebAuth({
      noOpen: true, verifyUrl: mockApiUrl, timeoutMs: 10_000,
      exec: mockExec, platform: 'darwin',
      onUrl: (u) => { setupUrl = u; urlReady(); },
    });
    await waitUrl;
    const csrf = extractCsrf(await (await fetch(setupUrl)).text());
    const base = new URL(setupUrl).origin;
    const res = await fetch(`${base}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csrf, apiKey: VALID_KEY, storage: 'keychain', target: 'work', safe: '',
      }),
    });
    assert.equal(res.status, 200);
    const out = await authPromise;
    assert.equal(out.backend, 'keychain');
    assert.equal(out.target, 'safe-cli-api-key/work');
    assert.equal(out.safe, TEST_SAFE);

    // Key passed only via stdin to security -i, never in argv
    assert.equal(calls.length, 1);
    const first = calls[0];
    assert.ok(first !== undefined);
    assert.equal(first.cmd, '/usr/bin/security');
    assert.deepEqual(first.args, ['-i']);
    assert.ok((first.input ?? '').includes(`-a work -w ${VALID_KEY}`));

    // Plaintext apiKey stripped from config.json, safe preserved
    const cfg = JSON.parse(readFileSync(configPath(), 'utf8')) as {
      apiKey?: string; safe?: string;
    };
    assert.equal(cfg.apiKey, undefined);
    assert.equal(cfg.safe, TEST_SAFE);

    // readStoredApiKey resolves from Keychain via api-key-source.json
    assert.equal(readStoredApiKey(mockExec, 'darwin'), VALID_KEY);
  });
});

test('web auth stores in 1Password via stdin JSON and resolves via readStoredApiKey', async () => {
  await withTempConfig(async () => {
    mockStatus = 200;
    const calls: { cmd: string; args: string[]; input?: string }[] = [];
    const mockExec: ExecRunner = (cmd, args, input) => {
      calls.push({ cmd, args, input });
      if (args[0] === 'read') return `${VALID_KEY}\n`;
      return '{}';
    };
    let setupUrl = '';
    let urlReady!: () => void;
    const waitUrl = new Promise<void>((r) => { urlReady = r; });

    const authPromise = runWebAuth({
      noOpen: true, verifyUrl: mockApiUrl, timeoutMs: 10_000,
      exec: mockExec, platform: 'linux',
      onUrl: (u) => { setupUrl = u; urlReady(); },
    });
    await waitUrl;
    const csrf = extractCsrf(await (await fetch(setupUrl)).text());
    const base = new URL(setupUrl).origin;
    const res = await fetch(`${base}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csrf, apiKey: VALID_KEY, storage: 'onepassword', target: 'Private/Safe API', safe: '',
      }),
    });
    assert.equal(res.status, 200);
    const out = await authPromise;
    assert.equal(out.backend, 'onepassword');
    assert.equal(out.target, 'op://Private/Safe API/api_key');

    const first = calls[0];
    assert.ok(first !== undefined);
    assert.equal(first.cmd, 'op');
    assert.deepEqual(
      first.args,
      ['item', 'create', '--vault', 'Private', '--format', 'json', '-'],
    );
    assert.ok(!first.args.join(' ').includes(VALID_KEY));
    assert.ok((first.input ?? '').includes(VALID_KEY));

    assert.equal(readStoredApiKey(mockExec, 'linux'), VALID_KEY);
  });
});

test('web auth times out cleanly and closes server', async () => {
  await withTempConfig(async () => {
    await assert.rejects(
      () => runWebAuth({ noOpen: true, verifyUrl: mockApiUrl, timeoutMs: 60 }),
      (err: unknown) => err instanceof CliError && err.code === 'refused',
    );
  });
});

test('init validates --no-open and --web flag combinations synchronously', async () => {
  const run = async (argv: string[]) => {
    let stdout = '';
    let stderr = '';
    const io: Io = {
      out: (t) => { stdout += t; }, err: (t) => { stderr += t; },
      isTTY: false, confirm: () => Promise.resolve(false),
    };
    const code = await main(argv, COMMANDS, io);
    return { code, stdout, stderr };
  };
  const r1 = await run(['init', '--no-open']);
  assert.equal(r1.code, 2);
  assert.match(r1.stderr, /--no-open requires --web/);
  const r2 = await run(['init', '--web', '--api-key-stdin']);
  assert.equal(r2.code, 2);
  assert.match(r2.stderr, /--web cannot be combined with --api-key-stdin/);
});
