import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { saveAuthPointer } from '../src/auth-store.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { configPath, saveConfig } from '../src/config.ts';

const SECRET = 'secret_key_never_printed_12345';
const OP_REF = 'op://Private/Safe API/api_key';
const LIMITS = { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '77' };
const GOOD = { 'x-consumer-id': 'consumer-1', 'x-ratelimit-plan': 'builder', ...LIMITS };
const ENV = ['XDG_CONFIG_HOME', 'PATH', 'SAFE_API_KEY', 'SAFE_TX_SERVICE_URL',
  'SAFE_QUEUE_SERVICE_URL', 'SAFE_AGENT_SKILL_TEST'];
const ENV_FROM = '(source: env, target: SAFE_API_KEY).';
const BROKEN = 'Safe API key: configured, but it does not work';

/** A config home and an environment of its own, on macOS with an op binary, whatever the host. */
function isolate(t: TestContext): void {
  const before = ENV.map((name) => [name, process.env[name]] as const);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') ?? {};
  const dir = mkdtempSync(join(tmpdir(), 'safe-auth-status-'));
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    Object.defineProperty(process, 'platform', platform);
    rmSync(dir, { recursive: true, force: true });
  });
  for (const name of ENV.slice(2)) delete process.env[name];
  process.env.XDG_CONFIG_HOME = dir;
  process.env.SAFE_AGENT_SKILL_TEST = '1';
  process.env.PATH = `${dir}${delimiter}${process.env.PATH ?? ''}`;
  writeFileSync(join(dir, 'op'), '');
  chmodSync(join(dir, 'op'), 0o700);
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
}

/** Replaces the security and op programs. Returns the commands that were started. */
function stubVault(t: TestContext, read: () => string): string[] {
  const started: string[] = [];
  const stub = t.mock.method(childProcess, 'execFileSync', (_cmd: string, args: string[]) => {
    started.push(args[0]);
    return read();
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return started;
}

/** The hosted API: reply answers a request with the key. Returns the Authorization headers. */
function stubApi(t: TestContext, reply: () => Response): (string | null)[] {
  const keys: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    keys.push(new Headers(init.headers).get('authorization'));
    return Promise.resolve().then(reply);
  });
  return keys;
}

const about = (status: number, headers: Record<string, string>) => () =>
  new Response('{}', { status, headers });

/** Runs the command. No run may show the key: not on stdout, not on stderr, not in a note. */
async function run(t: TestContext, ...args: string[]) {
  let stdout = '';
  let stderr = '';
  const err = (text: string) => { stderr += text; return true; };
  const notes = t.mock.method(process.stderr, 'write', err);
  const io: Io = { out: (text) => { stdout += text; }, err, isTTY: false,
    confirm: () => Promise.resolve(false) };
  const code = await main(['auth', 'status', ...args], COMMANDS, io);
  notes.mock.restore();
  assert.ok(!stdout.includes(SECRET), 'the key is on stdout');
  assert.ok(!stderr.includes(SECRET), 'the key is on stderr');
  return { code, stdout, stderr };
}

const SOURCES: { source: string; target: string; reads: string[]; set: () => void }[] = [
  { source: 'env', target: 'SAFE_API_KEY', reads: [],
    set: () => { process.env.SAFE_API_KEY = SECRET; } },
  { source: 'config', target: 'config.json', reads: [],
    set: () => { saveConfig({ apiKey: SECRET }); } },
  { source: 'keychain', target: 'safe-cli-api-key/work', reads: ['find-generic-password'],
    set: () => { saveAuthPointer({ backend: 'keychain', account: 'work' }); } },
  { source: 'onepassword', target: OP_REF, reads: ['read'],
    set: () => { saveAuthPointer({ backend: 'onepassword', ref: OP_REF }); } },
];

for (const { source, target, reads, set } of SOURCES) {
  test(`auth status with a key from ${source}: its source and its quota, never the key`,
    async (t) => {
      isolate(t);
      const started = stubVault(t, () => `${SECRET}\n`);
      const keys = stubApi(t, about(200, GOOD));
      set();
      const line = `Safe API key: configured (source: ${source}, target: ${target}).\n`;
      const data = { configured: true, source, target, quotaRemaining: null, quotaError: null };

      assert.deepEqual(await run(t), { code: 0, stdout: line, stderr: '' });
      const json = await run(t, '--json');
      assert.deepEqual([json.code, JSON.parse(json.stdout)], [0, { ok: true, data }]);
      assert.deepEqual([started, keys], [[], []], 'only --check-quota reads and sends the key');

      const quota = await run(t, '--check-quota');
      assert.deepEqual([quota.code, quota.stdout],
        [0, `${line}Quota: 77 of 100 requests left.\n`]);
      const quotaJson = await run(t, '--check-quota', '--json');
      assert.deepEqual([quotaJson.code, JSON.parse(quotaJson.stdout)],
        [0, { ok: true, data: { ...data, quotaRemaining: 77 } }]);
      assert.deepEqual(keys, [`Bearer ${SECRET}`, `Bearer ${SECRET}`]);
      assert.deepEqual(started, reads);
    });
}

test('auth status without a key: not configured, and --check-quota says why it has no quota',
  async (t) => {
    isolate(t);
    const keys = stubApi(t, about(200, GOOD));
    const line = 'Safe API key: not configured. Run "safe init" to configure one.\n';
    assert.deepEqual(await run(t), { code: 0, stdout: line, stderr: '' });
    const why = `SAFE_API_KEY is not set, and the config ${configPath()} has no API key`;
    assert.equal((await run(t, '--check-quota')).stdout, `${line}Quota: unknown: ${why}\n`);
    const json = await run(t, '--check-quota', '--json');
    assert.deepEqual([json.code, JSON.parse(json.stdout).data], [0, { configured: false,
      source: 'none', target: null, quotaRemaining: null, quotaError: why }]);
    assert.deepEqual(keys, []);
  });

test('--check-quota fails when the hosted API refuses or does not recognise the key', async (t) => {
  isolate(t);
  process.env.SAFE_API_KEY = SECRET;
  const rejected = (status: number) =>
    `HTTP ${status} after 1 attempt(s). Check SAFE_API_KEY and the chain slug.`;
  const cases: [() => Response, string][] = [
    [about(401, GOOD), rejected(401)],
    [about(403, {}), rejected(403)],
    [about(200, LIMITS), 'API key was not recognised by the hosted API ' +
      '(missing X-Consumer-Id / X-RateLimit-Plan headers)']];
  for (const [reply, why] of cases) {
    stubApi(t, reply);
    const text = await run(t, '--check-quota');
    assert.deepEqual([text.code, text.stdout], [4, ''], why);
    assert.ok(text.stderr.endsWith(`safe: ${BROKEN} ${ENV_FROM}\nQuota: unknown: ${why}\n`),
      text.stderr);
    const json = await run(t, '--check-quota', '--json');
    assert.deepEqual([json.code, JSON.parse(json.stdout)], [4, { ok: false,
      error: { code: 'rejected', message: `${BROKEN} ${ENV_FROM}\nQuota: unknown: ${why}` },
      data: { configured: true, source: 'env', target: 'SAFE_API_KEY', quotaRemaining: null,
        quotaError: why } }]);
  }
});

test('--check-quota fails when the vault does not give the key', async (t) => {
  isolate(t);
  // The error of a program can hold its output, so it is never shown.
  stubVault(t, () => { throw new Error(`the vault is locked: ${SECRET}`); });
  const keys = stubApi(t, about(200, GOOD));
  saveAuthPointer({ backend: 'keychain', account: 'work' });
  const text = await run(t, '--check-quota');
  const why = 'macOS Keychain has no API key "work" (service safe-cli-api-key)';
  assert.deepEqual(text, { code: 2, stdout: '', stderr: `safe: ${BROKEN} (source: keychain, ` +
    `target: safe-cli-api-key/work).\nQuota: unknown: ${why}\n` });
  const json = await run(t, '--check-quota', '--json');
  const { ok, error, data } = JSON.parse(json.stdout);
  assert.deepEqual([json.code, ok, error.code, data.quotaError], [2, false, 'refused', why]);
  assert.deepEqual(keys, []);
});

test('--check-quota shows why it has no quota when the key can still be good', async (t) => {
  isolate(t);
  t.mock.method(Math, 'random', () => 0);
  process.env.SAFE_API_KEY = SECRET;
  const cases: [() => Response, RegExp][] = [
    [about(500, {}), /^HTTP 500 after 1 attempt\(s\)\. Server error\.$/],
    [about(200, { 'x-consumer-id': 'consumer-1' }), /^HTTP 200 without X-RateLimit-Limit/],
    [() => { throw new TypeError('fetch failed'); }, /network error after 3 attempt\(s\)/]];
  for (const [reply, why] of cases) {
    stubApi(t, reply);
    const json = await run(t, '--check-quota', '--json');
    const { data } = JSON.parse(json.stdout);
    assert.deepEqual([json.code, data.configured, data.quotaRemaining], [0, true, null]);
    assert.match(data.quotaError, why);
  }
  process.env.SAFE_TX_SERVICE_URL = 'https://custom.example';
  const keys = stubApi(t, about(200, GOOD));
  const why = 'SAFE_TX_SERVICE_URL is set; the quota is of the hosted API';
  assert.deepEqual(await run(t, '--check-quota'), { code: 0, stderr: '',
    stdout: `Safe API key: configured ${ENV_FROM}\nQuota: unknown: ${why}\n` });
  const json = await run(t, '--check-quota', '--json');
  assert.deepEqual([json.code, JSON.parse(json.stdout).data.quotaError], [0, why]);
  assert.deepEqual(keys, []);
});
