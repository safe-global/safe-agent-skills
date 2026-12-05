import { beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { toHex } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { CONFIG_HOME } from './home.ts';
import {
  AS_DELEGATE, DIR, OWNER, SAFE, TO, bundleReady, clearSeen, routes, runCli, seen, stubFetch,
} from './stub.ts';
import type { Seen } from './stub.ts';

const KEY = 'k3y-of-the-config-not-real';
const ENV_KEY = 'k3y-of-the-environment-not-real';
const BAD_CHECKSUM = '0x49f2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
const ABOUT = '/tx-service/eth/api/v1/about/';
const LIST = ['proposer', 'list', '--chain', 'sep', '--safe', SAFE, '--json'];
const STATUS = ['status', '--chains', 'sep', '--json'];
const QUOTA = 'safe: Quota: 99 of 100 requests left. A gateway can accept an unknown key, so ' +
  'this reply does not prove the key.';
const FIX = 'Correct the file, or replace it: safe init --yes';
const NOTHING = 'Nothing was saved.';
const FIFO_WAIT_MS = 5000;
const WRITER_MS = 60_000;
const ROUNDS = 10;
const QUOTA_DEADLINE_MS = 10_000;

/** A new config home, and the path of the config file in it. */
function home() {
  const dir = mkdtempSync(join(DIR, 'xdg-'));
  return { dir, path: join(dir, 'safe-cli', 'config.json') };
}

const hosted = (dir: string, more: Record<string, string> = {}) =>
  ({ SAFE_TX_SERVICE_URL: '', SAFE_QUEUE_SERVICE_URL: '', XDG_CONFIG_HOME: dir, ...more });
/** True when 8 characters in a row of the key appear in the text. */
const leaks = (text: string) => Array.from({ length: KEY.length - 7 },
  (_, i) => KEY.slice(i, i + 8)).some((part) => text.includes(part));
const saved = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
/** The error of a --json run. */
const errorOf = (r: { stdout: string }): { code: string; message: string } =>
  JSON.parse(r.stdout).error;

function save(path: string, text: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

/** Each RPC: the chain of its URL, at block 1, and no code at the Safe. */
function absent(request: Seen) {
  const { method } = JSON.parse(request.body) as { method: string };
  const results: Record<string, string> = { eth_chainId: toHex(Number(request.url.split('/')
    .at(-1))), eth_blockNumber: '0x1', eth_getCode: '0x' };
  return { status: 200, body: { jsonrpc: '2.0', id: 1, result: results[method] } };
}

beforeEach(() => {
  routes.set(`GET ${ABOUT}`, { status: 200, body: {},
    headers: { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '99' } });
  routes.set('GET /tx-service/sep/api/v1/about/ethereum-rpc/',
    { status: 200, body: { chain_id: 11155111 } });
  routes.set(`GET /tx-service/sep/api/v1/safes/${SAFE}/`,
    { status: 200, body: { owners: [OWNER.address] } });
});

test('init with flags saves the key and the Safe, mode 0600 in 0700, and never prints the key',
  async () => {
    const { dir, path } = home();
    const r = await runCli(['init', '--api-key-stdin', '--safe', SAFE.toLowerCase(), '--json'],
      hosted(dir), `${KEY}\n`);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true, data: { path, apiKey: 'set', safe: SAFE } });
    assert.deepEqual(saved(path), { apiKey: KEY, safe: SAFE });
    assert.deepEqual([statSync(path).mode & 0o777, statSync(dirname(path)).mode & 0o777],
      [0o600, 0o700]);
    assert.deepEqual(readdirSync(dirname(path)), ['config.json'], 'no temporary file is left');
    assert.ok(r.stderr.split('\n').includes(QUOTA), r.stderr);
    assert.deepEqual(seen.map((s) => [s.url, s.authorization]), [[ABOUT, `Bearer ${KEY}`]]);
    assert.ok(!leaks(r.stdout + r.stderr));
    const text = await runCli(['init', '--api-key-stdin', '--yes'],
      hosted(dir, { SAFE_API_KEY: ENV_KEY }), KEY);
    assert.deepEqual([text.code, text.stdout], [0,
      `Saved: ${path}\nAPI key: set (kept)\nDefault Safe: ${SAFE} (kept)\n`]);
    assert.match(text.stderr, /^safe: SAFE_API_KEY is set, and it overrides the key of the /m);
    assert.equal(seen.at(-1)?.authorization, `Bearer ${ENV_KEY}`);
    assert.ok(!leaks(text.stdout + text.stderr));
  });

test('init keeps the field that it is not given, and changes a config only with --yes',
  async () => {
    const { dir, path } = home();
    assert.equal((await runCli(['init', '--api-key-stdin'], hosted(dir), KEY)).code, 0);
    const message = `${path} exists. Add --yes to save: API key: set (kept); Default Safe: ` +
      `${SAFE} (new)`;
    const text = await runCli(['init', '--safe', SAFE], hosted(dir));
    assert.deepEqual([text.code, text.stderr], [2, `safe: ${message}\n`]);
    const json = await runCli(['init', '--safe', SAFE, '--json'], hosted(dir));
    assert.deepEqual([json.code, errorOf(json)], [2, { code: 'refused', message }]);
    assert.deepEqual(saved(path), { apiKey: KEY });
    const yes = await runCli(['init', '--safe', SAFE, '--yes'], hosted(dir));
    assert.deepEqual([yes.code, yes.stdout], [0,
      `Saved: ${path}\nAPI key: set (kept)\nDefault Safe: ${SAFE} (new)\n`]);
    assert.deepEqual(saved(path), { apiKey: KEY, safe: SAFE });
    assert.equal(seen.at(-1)?.authorization, `Bearer ${KEY}`, 'the kept key reads the quota');
    const key = await runCli(['init', '--api-key-stdin', '--yes'], hosted(dir), ENV_KEY);
    assert.deepEqual([key.code, key.stdout], [0,
      `Saved: ${path}\nAPI key: set (replaced)\nDefault Safe: ${SAFE} (kept)\n`]);
    assert.deepEqual(saved(path), { apiKey: ENV_KEY, safe: SAFE });
  });

test('a bad key on stdin, a bad --safe, an argument or no flag: nothing is saved', async () => {
  const cases: [string[], string, string][] = [
    [['--api-key-stdin'], `${KEY} x\n`, `the API key is not a valid bearer token. ${NOTHING}`],
    [['--api-key-stdin'], '', `no API key was given. ${NOTHING}`],
    [['--api-key-stdin'], '\n', `no API key was given. ${NOTHING}`],
    [['--api-key-stdin'], 'k'.repeat(4097),
      'stdin has more than KEY_STDIN_MAX_BYTES = 4096 bytes'],
    [['--api-key-stdin'], `${'a'.repeat(4083)}\n`, 'the config would have 4097 bytes, more than ' +
      `CONFIG_MAX_BYTES = 4096: the API key is too long. ${NOTHING}`],
    [['--api-key-stdin', '--safe', BAD_CHECKSUM], `${KEY}\n`,
      `--safe is not an address with a valid checksum: ${BAD_CHECKSUM}`],
    [['--safe', KEY], '', `--safe is not an address. It is not shown, as it can be a key. ${
      NOTHING}`],
    [[], KEY, 'safe init asks its questions only in a terminal and without --json: pass ' +
      '--api-key-stdin, --safe <address> or both.'],
  ];
  for (const [args, stdin, message] of cases) {
    const { dir, path } = home();
    const r = await runCli(['init', ...args, '--json'], hosted(dir), stdin);
    assert.deepEqual([r.code, errorOf(r)], [2, { code: 'usage', message }]);
    assert.ok(!existsSync(path), message);
    assert.ok(!leaks(r.stdout + r.stderr), message);
  }
  const { dir, path } = home();
  const positional = await runCli(['init', '--api-key-stdin', KEY], hosted(dir), KEY);
  assert.equal(positional.code, 2);
  assert.match(positional.stderr, /^safe: unexpected argument \(not shown, as it can be a key\)/);
  assert.ok(!leaks(positional.stderr) && !existsSync(path));
  save(path, JSON.stringify({ apiKey: KEY, safe: SAFE }));
  const long = await runCli(['init', '--api-key-stdin', '--yes'], hosted(dir), 'a'.repeat(4083));
  assert.equal(long.code, 2);
  assert.deepEqual(saved(path), { apiKey: KEY, safe: SAFE }, 'the saved config is kept');
  assert.deepEqual(seen, []);
});

test('a config open to others or not valid: refused before any request, without the key',
  async () => {
    const cases: [string, number, (path: string) => string][] = [
      [JSON.stringify({ apiKey: KEY, safe: SAFE }), 0o640,
        (p) => `${p} is open to other users (mode 640): run chmod 600 ${p}`],
      [JSON.stringify({ apiKey: KEY }), 0o200, (p) => `cannot read ${p}: EACCES`],
      [`{"apiKey":"${KEY}"`, 0o600, (p) => `${p}: not valid JSON. ${FIX}`],
      [`["${KEY}"]`, 0o600, (p) => `${p}: not a JSON object. ${FIX}`],
      [JSON.stringify({ apiKey: KEY, chain: 'sep' }), 0o600,
        (p) => `${p}: a field other than apiKey and safe. ${FIX}`],
      [JSON.stringify({ apiKey: `${KEY}\n` }), 0o600,
        (p) => `${p}: apiKey is not a valid bearer token. ${FIX}`],
      [JSON.stringify({ apiKey: KEY, safe: BAD_CHECKSUM }), 0o600,
        (p) => `${p}: safe is not an address with a valid checksum. ${FIX}`],
      [`${JSON.stringify({ apiKey: KEY })}${' '.repeat(5000)}`, 0o600,
        (p) => `${p}: more than CONFIG_MAX_BYTES = 4096 bytes. ${FIX}`],
    ];
    for (const [text, mode, message] of cases) {
      const { dir, path } = home();
      save(path, text, mode);
      clearSeen();
      for (const args of [LIST, STATUS, ['status', '--safe', SAFE, ...STATUS.slice(1)]]) {
        const r = await runCli(args, hosted(dir));
        assert.deepEqual([r.code, errorOf(r)], [2, { code: 'usage', message: message(path) }]);
        assert.ok(!leaks(r.stdout + r.stderr), message(path));
      }
      assert.deepEqual(seen, []);
      const env = await runCli(LIST, hosted(dir, { SAFE_API_KEY: ENV_KEY }));
      assert.equal(env.code, 0, 'with SAFE_API_KEY, the config is not read for the key');
      const self = await runCli(LIST, { XDG_CONFIG_HOME: dir });
      assert.equal(self.code, 0, 'a self-hosted service never reads the config');
      const fixed = await runCli(['init', '--api-key-stdin', '--yes'], hosted(dir), KEY);
      const kept = mode === 0o640 ? { apiKey: KEY, safe: SAFE } : { apiKey: KEY };
      assert.deepEqual([fixed.code, saved(path)], [0, kept], 'init --yes fixes or replaces it');
    }
    const { dir, path } = home();
    mkdirSync(path, { recursive: true });
    chmodSync(path, 0o755);
    assert.equal(errorOf(await runCli(STATUS, hosted(dir))).message,
      `${path} is open to other users (mode 755): run chmod 700 ${path}`);
  });

test('init keeps the fields of a config open to others and fixes its mode; a bad one is replaced',
  async () => {
    const { dir, path } = home();
    save(path, JSON.stringify({ apiKey: KEY, safe: SAFE }), 0o640);
    const open = 'the saved config was open to other users (mode 640), so it gets mode 600';
    const lines = [open, 'API key: set (kept)', `Default Safe: ${SAFE} (kept)`];
    const no = await runCli(['init', '--safe', SAFE], hosted(dir));
    assert.deepEqual([no.code, no.stderr],
      [2, `safe: ${path} exists. Add --yes to save: ${lines.join('; ')}\n`]);
    const r = await runCli(['init', '--safe', SAFE, '--yes'], hosted(dir));
    assert.deepEqual([r.code, r.stdout], [0, `Saved: ${path}\n${lines.join('\n')}\n`]);
    assert.deepEqual([saved(path), statSync(path).mode & 0o777],
      [{ apiKey: KEY, safe: SAFE }, 0o600]);
    assert.equal(seen.at(-1)?.authorization, `Bearer ${KEY}`, 'the kept key reads the quota');
    save(path, `{"apiKey":"${KEY}"`);
    const bad = await runCli(['init', '--safe', SAFE, '--yes', '--json'], hosted(dir));
    const shown = `safe: Saved: ${path}\nsafe: the saved config was not valid: not valid JSON; ` +
      `it is replaced\nsafe: API key: not set\nsafe: Default Safe: ${SAFE} (new)\n`;
    assert.ok(bad.stderr.startsWith(shown), bad.stderr);
    assert.deepEqual([bad.code, saved(path)], [0, { safe: SAFE }]);
    assert.ok(!leaks(no.stderr + r.stdout + r.stderr + bad.stdout + bad.stderr));
  });

test('the saved lines come before the quota read, which ends after QUOTA_DEADLINE_MS',
  { timeout: 30_000 }, async () => {
    routes.set(`GET ${ABOUT}`, { status: 200, hang: true });
    const [text, json] = [home(), home()];
    const [t, j] = await Promise.all([
      runCli(['init', '--api-key-stdin', '--safe', SAFE], hosted(text.dir), KEY),
      runCli(['init', '--api-key-stdin', '--safe', SAFE, '--json'], hosted(json.dir), KEY)]);
    const late = 'safe: warning: Quota: unknown: eth GET /api/v1/about/ -> aborted: no reply in ' +
      `QUOTA_DEADLINE_MS = ${QUOTA_DEADLINE_MS} ms\n`;
    assert.deepEqual([t.code, t.stdout, t.stderr.endsWith(late)], [0,
      `Saved: ${text.path}\nAPI key: set (new)\nDefault Safe: ${SAFE} (new)\n`, true], t.stderr);
    assert.ok((t.outMs ?? Infinity) < QUOTA_DEADLINE_MS,
      `the saved lines came at ${String(t.outMs)} ms`);
    assert.deepEqual(JSON.parse(j.stdout).data, { path: json.path, apiKey: 'set', safe: SAFE });
    assert.ok(j.stderr.startsWith(`safe: Saved: ${json.path}\n`) && j.stderr.endsWith(late));
  });

test('--api-key-stdin reads the first line of a pipe that stays open, for KEY_STDIN_WAIT_MS',
  { timeout: 30_000 }, async () => {
    const [line, none] = [home(), home()];
    const [r, empty] = await Promise.all([
      runCli(['init', '--api-key-stdin', '--json'], hosted(line.dir), `${KEY}\nsecond\n`, 'open'),
      runCli(['init', '--api-key-stdin', '--json'], hosted(none.dir), '', 'open')]);
    assert.deepEqual([r.code, saved(line.path)], [0, { apiKey: KEY }], r.stderr);
    assert.deepEqual([empty.code, errorOf(empty).message], [2, 'no line on stdin in ' +
      `KEY_STDIN_WAIT_MS = 10000 ms. Pipe the key as one line: printf '%s\\n' "$KEY" | safe ` +
      `init --api-key-stdin. ${NOTHING}`]);
    assert.ok(!existsSync(none.path));
  });

test('a FIFO at the config path is refused at once, not waited on', async () => {
  const { dir, path } = home();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  execFileSync('mkfifo', ['-m', '600', path]);
  await bundleReady();
  const started = performance.now();
  // A late writer ends the wait of a CLI that waits; before a reader opens, it gets ENXIO.
  const late = setInterval(() => {
    try {
      closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch (error) {
      assert.match(String(error), /ENXIO/);
    }
  }, FIFO_WAIT_MS);
  const r = await runCli(STATUS, hosted(dir)).finally(() => { clearInterval(late); });
  assert.ok(performance.now() - started < FIFO_WAIT_MS, 'the CLI waited for a writer');
  assert.deepEqual([r.code, errorOf(r)],
    [2, { code: 'usage', message: `${path}: not a regular file. ${FIX}` }]);
});

test('the config directory becomes 0700; a symlinked directory and its target keep their mode',
  async () => {
    const { dir, path } = home();
    mkdirSync(dirname(path), { recursive: true });
    chmodSync(dirname(path), 0o755);
    assert.equal((await runCli(['init', '--safe', SAFE], { XDG_CONFIG_HOME: dir })).code, 0);
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
    const linked = home();
    const target = mkdtempSync(join(DIR, 'target-'));
    chmodSync(target, 0o755);
    symlinkSync(target, dirname(linked.path));
    const r = await runCli(['init', '--safe', SAFE], { XDG_CONFIG_HOME: linked.dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(statSync(target).mode & 0o777, 0o755);
    assert.deepEqual(saved(join(target, 'config.json')), { safe: SAFE });
  });

test('two inits at the same time: each one ends with exit 0', async () => {
  const { dir, path } = home();
  save(path, JSON.stringify({ apiKey: KEY }));
  // The other init: it saves its config again and again, with a temporary file and a rename.
  const writer = spawn(process.execPath, ['-e', `const fs = require('node:fs');
const end = Date.now() + ${WRITER_MS};
for (let n = 0; Date.now() < end; n += 1) {
  const tmp = ${JSON.stringify(path)} + '.other' + (n % 2);
  fs.writeFileSync(tmp, ${JSON.stringify(JSON.stringify({ apiKey: ENV_KEY }))}, { mode: 0o600 });
  fs.renameSync(tmp, ${JSON.stringify(path)});
}`], { stdio: 'ignore' });
  const exited = once(writer, 'exit');
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const r = await runCli(['init', '--safe', SAFE, '--yes'], { XDG_CONFIG_HOME: dir });
      assert.equal(r.code, 0, `round ${round}: ${r.stderr}`);
    }
  } finally {
    writer.kill();
    await exited;
  }
});

test('the key: SAFE_API_KEY over the config, else the config; a self-hosted service gets none',
  async () => {
    const { dir, path } = home();
    save(path, JSON.stringify({ apiKey: KEY }));
    const runs: [Record<string, string>, string][] = [
      [hosted(dir, { SAFE_API_KEY: ENV_KEY }), `Bearer ${ENV_KEY}`],
      [hosted(dir), `Bearer ${KEY}`],
      [{ XDG_CONFIG_HOME: dir }, ''],
    ];
    for (const [env, authorization] of runs) {
      clearSeen();
      const r = await runCli(LIST, env);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(seen.length > 0);
      assert.deepEqual([...new Set(seen.map((s) => s.authorization))], [authorization]);
      assert.ok(!leaks(r.stdout + r.stderr));
    }
  });

test('the config key: the lookup falls back to the API with it; messages name the config',
  async () => {
    const { dir, path } = home();
    save(path, JSON.stringify({ apiKey: KEY }));
    routes.set('POST *', { status: 500, body: {} });
    await runCli(['status', '--safe', SAFE, ...STATUS.slice(1)], hosted(dir));
    assert.ok(seen.some((s) => s.url === `/tx-service/sep/api/v1/safes/${SAFE}/` &&
      s.authorization === `Bearer ${KEY}`), 'the API answers for a chain whose RPCs fail');
    routes.set('GET /tx-service/sep/api/v1/about/ethereum-rpc/', { status: 401, body: {} });
    const refused = errorOf(await runCli(LIST, hosted(dir))).message;
    assert.match(refused, / attempt\(s\)\. Check the API key of the config (.+) \(safe init\) /);
    assert.ok(refused.includes(path));
    save(path, JSON.stringify({ safe: SAFE }));
    const missing = errorOf(await runCli(LIST, hosted(dir))).message;
    assert.ok(missing.includes(`Or save it with safe init: the config ${path} has no API key.`));
  });

test('the default Safe: a command that does not write uses it and says so, a write never',
  async () => {
    const { dir, path } = home();
    save(path, JSON.stringify({ safe: SAFE }));
    routes.set('POST *', absent);
    const r = await runCli(STATUS, { XDG_CONFIG_HOME: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).data.deployedOn, []);
    assert.equal(JSON.parse(r.stdout).data.safe, SAFE);
    assert.ok(r.stderr.split('\n').includes(
      `safe: no --safe: using the default Safe ${SAFE} of ${path}`), r.stderr);
    clearSeen();
    const write = await runCli(['tx', 'propose', '--chain', 'sep', '--to', TO, '--note', 'n',
      '--json'], { ...AS_DELEGATE, XDG_CONFIG_HOME: dir });
    assert.deepEqual([write.code, errorOf(write)], [2, { code: 'usage',
      message: 'missing required option: --safe. A command that writes never uses the default ' +
        'Safe of safe init.' }]);
    assert.deepEqual(seen, []);
  });

test('with XDG_CONFIG_HOME unset, the config is in ~/.config', async () => {
  const { dir } = home();
  const r = await runCli(['init', '--safe', SAFE, '--json'], { HOME: dir, XDG_CONFIG_HOME: '' });
  const path = join(dir, '.config', 'safe-cli', 'config.json');
  assert.deepEqual(JSON.parse(r.stdout).data, { path, apiKey: 'not set', safe: SAFE });
  assert.deepEqual(saved(path), { safe: SAFE });
});

test('--api-key-stdin refuses a terminal on stdin', async (t) => {
  const { dir, path } = home();
  process.env.XDG_CONFIG_HOME = dir;
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  t.after(() => {
    process.env.XDG_CONFIG_HOME = CONFIG_HOME;
    if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  });
  let stderr = '';
  const io: Io = { isTTY: false, out: () => undefined, err: (text) => { stderr += text; },
    confirm: () => Promise.resolve(false) };
  // An unreferenced timer: a run that reads stdin fails the test, and no timer outlives it.
  const code = await Promise.race([main(['init', '--api-key-stdin'], COMMANDS, io),
    sleep(2000, 'still reads stdin', { ref: false })]);
  assert.equal(code, 2);
  assert.match(stderr, /--api-key-stdin reads a pipe, not a terminal/);
  assert.ok(!existsSync(path));
});

test('in a terminal: the link, the key hidden, the Safe, then the changes to confirm',
  async (t) => {
    const { dir, path } = home();
    process.env.XDG_CONFIG_HOME = dir;
    t.after(() => {
      process.env.XDG_CONFIG_HOME = CONFIG_HOME;
      mock.restoreAll();
    });
    for (const name of ['SAFE_API_KEY', 'SAFE_TX_SERVICE_URL', 'SAFE_QUEUE_SERVICE_URL']) {
      delete process.env[name];
    }
    stubFetch();
    t.mock.method(process.stderr, 'write', () => true);
    let stderr = '';
    const asked: string[] = [];
    const run = (replace: boolean, answers: (string | null)[]) => {
      asked.length = 0;
      stderr = '';
      return main(['init'], COMMANDS, { isTTY: true, out: () => undefined,
        err: (text) => { stderr += text; },
        confirm: (question) => Promise.resolve(asked.push(question) > 0 && replace),
        answer: (question, hidden) => {
          asked.push(`${question}${hidden ? '(hidden)' : ''}`);
          return Promise.resolve(answers.shift() ?? null);
        } });
    };
    assert.equal(await run(false, [KEY, SAFE.toLowerCase()]), 0);
    assert.deepEqual(asked, ['API key (hidden): (hidden)', 'Default Safe address (empty: none): ']);
    assert.ok(stderr.startsWith('Create an API key at https://developer.safe.global (API Keys ' +
      'section).\n'), stderr);
    assert.ok(stderr.split('\n').includes(QUOTA), stderr);
    assert.deepEqual(saved(path), { apiKey: KEY, safe: SAFE });
    assert.equal(await run(false, ['', '']), 2);
    assert.deepEqual(asked, ['API key (hidden; empty: keep the saved key): (hidden)',
      'Default Safe address (empty: none): ', `${path} exists. Save: API key: set (kept); ` +
      'Default Safe: none (removed)? [y/N] ']);
    assert.equal(await run(true, ['', '']), 0);
    assert.deepEqual(saved(path), { apiKey: KEY });
    clearSeen();
    const refusals: [(string | null)[], string][] = [[[null], `interrupted. ${NOTHING}`],
      [[ENV_KEY, null], `interrupted. ${NOTHING}`],
      [['bad key', ''], `the API key is not a valid bearer token. ${NOTHING}`],
      [[ENV_KEY, KEY], `the Safe answer is not an address. It is not shown, as it can be a key. ${
        NOTHING}`]];
    for (const [answers, message] of refusals) {
      assert.equal(await run(true, answers), 2, message);
      assert.ok(stderr.endsWith(`.\nsafe: ${message}\n`), stderr);
      assert.ok(!leaks(stderr), message);
      assert.deepEqual(saved(path), { apiKey: KEY }, message);
    }
    assert.deepEqual(seen, [], 'a refusal sends nothing');
  });
