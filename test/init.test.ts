import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress } from 'viem';
import { authPointerPath, authSourceInfo, saveAuthPointer } from '../src/auth-store.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Context, Io } from '../src/cli.ts';
import { config, configPath, saveConfig } from '../src/config.ts';
import { CliError } from '../src/errors.ts';
import { runInit } from '../src/init.ts';
import type { InitDeps } from '../src/init.ts';

const SAFE = getAddress('0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b');
const AUTH_HEADERS = {
  'x-consumer-id': 'consumer-1',
  'x-ratelimit-plan': 'builder',
  'x-ratelimit-limit': '100',
  'x-ratelimit-remaining': '99',
};

function withTempHome<T>(fn: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'safe-init-test-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevKey = process.env.SAFE_API_KEY;
  process.env.XDG_CONFIG_HOME = dir;
  delete process.env.SAFE_API_KEY;
  return fn().finally(() => {
    mock.restoreAll();
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    if (prevKey === undefined) delete process.env.SAFE_API_KEY;
    else process.env.SAFE_API_KEY = prevKey;
    rmSync(dir, { recursive: true, force: true });
  });
}

async function runCliInit(argv: string[], answer?: Io['answer']) {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    out: (t) => { stdout += t; },
    err: (t) => { stderr += t; },
    isTTY: answer !== undefined,
    confirm: () => Promise.resolve(false),
    answer,
  };
  const code = await main(['init', ...argv], COMMANDS, io);
  return { code, stdout, stderr };
}

function makeCtx(opts: {
  yes?: boolean; json?: boolean; isTTY?: boolean;
  confirm?: boolean; answers?: (string | null)[];
} = {}) {
  let stdout = '';
  let stderr = '';
  let written = false;
  const asked: string[] = [];
  const queue = [...(opts.answers ?? [])];
  const ctx: Context = {
    yes: opts.yes ?? false,
    json: opts.json ?? false,
    markWritten: () => { written = true; },
    io: {
      out: (t) => { stdout += t; },
      err: (t) => { stderr += t; },
      isTTY: opts.isTTY ?? false,
      confirm: (question) => {
        asked.push(question);
        return Promise.resolve(opts.confirm ?? false);
      },
      answer: opts.answers === undefined ? undefined : (question) => {
        asked.push(question);
        return Promise.resolve(queue.shift() ?? null);
      },
    },
  };
  return { ctx, asked, out: () => stdout, err: () => stderr, written: () => written };
}

test('init saves 0600 config in 0700 dir, refuses overwrite without --yes, and updates with --yes',
  async (t) => {
    await withTempHome(async () => {
      t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
        status: 200, headers: AUTH_HEADERS,
      })));

      const first = await runCliInit(['--safe', SAFE.toLowerCase(), '--json']);
      assert.equal(first.code, 0, first.stderr);
      const path = configPath();
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { safe: SAFE });
      assert.ok(!first.stderr.includes('does not prove the key'));

      const blocked = await runCliInit(['--safe', SAFE, '--json']);
      assert.equal(blocked.code, 2);
      assert.match(blocked.stdout, /Add --yes to save/);

      const updated = await runCliInit(['--safe', SAFE, '--yes', '--json']);
      assert.equal(updated.code, 0, updated.stderr);
      assert.equal(JSON.parse(updated.stdout).data.safe, SAFE);
    });
  });

test('init rejects positional secret args, invalid vault flags, and mutual exclusion', async () => {
  await withTempHome(async () => {
    const positional = await runCliInit(['super_secret_key_123', '--json']);
    assert.equal(positional.code, 2);
    assert.ok(!positional.stdout.includes('super_secret_key_123'));

    const combos = [
      ['--api-key-ref', 'op://Vault/Item/api_key', '--api-key-keychain', 'work', '--json'],
      ['--api-key-stdin', '--from-clipboard', '--json'],
      ['--api-key-stdin', '--api-key-ref', 'op://Vault/Item/api_key', '--json'],
    ];
    for (const argv of combos) {
      const res = await runCliInit(argv);
      assert.equal(res.code, 2);
      assert.match(res.stdout, /at most one/);
    }

    const badFlag = await runCliInit(['--api-key-keychain', '-U', '--json']);
    assert.equal(badFlag.code, 2);

    const badRef = await runCliInit(['--api-key-ref', 'op://-vault/Item/api_key', '--json']);
    assert.equal(badRef.code, 2);
    assert.match(badRef.stdout, /"--api-key-ref must be a valid op:/);

    // Non-address --safe is redacted; bad checksum is shown
    const nonAddr = await runCliInit(['--safe', 'secret_looks_like_key', '--json']);
    assert.equal(nonAddr.code, 2);
    assert.ok(!nonAddr.stdout.includes('secret_looks_like_key'));
    const badCheck = await runCliInit(['--safe', SAFE.replace('F', 'f'), '--json']);
    assert.equal(badCheck.code, 2);
    assert.match(badCheck.stdout, /valid checksum/);
  });
});

test('init warns on real SAFE_API_KEY override but ignores unexpanded MCPB placeholder',
  async (t) => {
    await withTempHome(async () => {
      t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
        status: 200, headers: AUTH_HEADERS,
      })));

      process.env.SAFE_API_KEY = '${user_config.api_key}';
      const placeholder = await runCliInit(['--safe', SAFE, '--yes']);
      assert.equal(placeholder.code, 0, placeholder.stderr);
      assert.ok(!placeholder.stderr.includes('overrides the key of the config'));

      process.env.SAFE_API_KEY = 'real_env_key_123';
      const realEnv = await runCliInit(['--safe', SAFE, '--yes']);
      assert.equal(realEnv.code, 0, realEnv.stderr);
      assert.match(realEnv.stderr, /overrides the key of the config/);
      assert.match(realEnv.stderr, /Quota: 99 of 100/);
      assert.ok(!realEnv.stderr.includes('does not prove the key'));
    });
  });

test('runInit handles interactive prompts, Ctrl-C, confirm, and open/invalid config warnings',
  async (t) => {
    await withTempHome(async () => {
      t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
        status: 200, headers: AUTH_HEADERS,
      })));

      // Non-TTY without flags -> usage
      const noTty = makeCtx({ isTTY: false });
      await assert.rejects(() => runInit({}, noTty.ctx), { code: 'usage' });

      // Interactive first save: key + safe
      const first = makeCtx({ isTTY: true, answers: ['prompt_key_1', SAFE] });
      const res1 = await runInit({}, first.ctx);
      assert.equal(first.written(), true);
      assert.deepEqual(res1.data, { path: configPath(), apiKey: 'set', safe: SAFE });

      // Overwrite declined at TTY prompt
      const declined = makeCtx({ isTTY: true, confirm: false, answers: ['', ''] });
      await assert.rejects(() => runInit({}, declined.ctx), { code: 'refused' });

      // Overwrite confirmed: empty key keeps saved key, empty safe removes safe; also open mode
      chmodSync(configPath(), 0o644);
      const kept = makeCtx({ isTTY: true, confirm: true, answers: ['', ''] });
      const res2 = await runInit({}, kept.ctx);
      assert.deepEqual(res2.data, { path: configPath(), apiKey: 'set', safe: null });
      assert.match(kept.out(), /mode 644/);

      // Corrupted existing config is replaced with warning
      writeFileSync(configPath(), '{bad json', { mode: 0o600 });
      const fixed = makeCtx({ yes: true, isTTY: true, answers: ['prompt_key_2', ''] });
      await runInit({}, fixed.ctx);
      assert.match(fixed.out(), /not valid/);

      // Ctrl-C interrupt on key and on safe
      const intKey = makeCtx({ isTTY: true, answers: [null] });
      await assert.rejects(() => runInit({}, intKey.ctx), { code: 'refused' });
      const intSafe = makeCtx({ isTTY: true, answers: ['prompt_key_3', null] });
      await assert.rejects(() => runInit({}, intSafe.ctx), { code: 'refused' });
    });
  });

test('runInit --api-key-stdin handles LF, CRLF, TTY rejection, bad token, and oversized input',
  async (t) => {
    await withTempHome(async () => {
      t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
        status: 200, headers: AUTH_HEADERS,
      })));

      const streamOf = (text: string, isTTY = false) =>
        Object.assign(Readable.from([Buffer.from(text)]), { isTTY });

      // CRLF stripped cleanly
      const c1 = makeCtx({ yes: true });
      await runInit({ 'api-key-stdin': true }, c1.ctx, { stdin: streamOf('crlf_key_123\r\n') });
      assert.equal(JSON.parse(readFileSync(configPath(), 'utf8')).apiKey, 'crlf_key_123');

      // TTY rejected
      await assert.rejects(
        () => runInit({ 'api-key-stdin': true }, makeCtx({ yes: true }).ctx,
          { stdin: streamOf('k\n', true) }),
        { code: 'usage' },
      );

      // Empty and invalid bearer token rejected
      await assert.rejects(
        () => runInit({ 'api-key-stdin': true }, makeCtx({ yes: true }).ctx,
          { stdin: streamOf('\n') }),
        { code: 'usage' },
      );
      await assert.rejects(
        () => runInit({ 'api-key-stdin': true }, makeCtx({ yes: true }).ctx,
          { stdin: streamOf('bad key with spaces\n') }),
        { code: 'usage' },
      );

      // Oversized stdin rejected
      await assert.rejects(
        () => runInit({ 'api-key-stdin': true }, makeCtx({ yes: true }).ctx,
          { stdin: streamOf('a'.repeat(5000)) }),
        { code: 'usage' },
      );
    });
  });

test('runInit --from-clipboard reads, verifies, saves, and always clears clipboard on macOS/Linux',
  async (t) => {
    await withTempHome(async () => {
      t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
        status: 200, headers: AUTH_HEADERS,
      })));

      const calls: string[] = [];
      const makeExec = (readOut: string, failClear = false): NonNullable<InitDeps['exec']> =>
        ((cmd: string, args?: readonly string[]) => {
          calls.push(`${cmd} ${(args ?? []).join(' ')}`.trim());
          if (cmd.endsWith('pbcopy') || args?.includes('-i')) {
            if (failClear) throw new Error('clear failed');
            return '';
          }
          return readOut;
        }) as unknown as NonNullable<InitDeps['exec']>;

      // macOS happy path
      const c1 = makeCtx({ yes: true });
      const r1 = await runInit({ 'from-clipboard': true, safe: SAFE }, c1.ctx,
        { platform: 'darwin', exec: makeExec('clip_key_darwin\n') });
      assert.equal(c1.written(), true);
      assert.match(r1.text[0] ?? '', /clipboard cleared/);
      assert.deepEqual(calls, ['/usr/bin/pbpaste', '/usr/bin/pbcopy']);

      // Linux path with clear warning
      calls.length = 0;
      const r2 = await runInit({ 'from-clipboard': true }, makeCtx({ yes: true }).ctx,
        { platform: 'linux', exec: makeExec('clip_key_linux\n', true) });
      assert.match(r2.text[0] ?? '', /warning: could not clear clipboard/);
      assert.deepEqual(calls, [
        '/usr/bin/xclip -o -selection clipboard',
        '/usr/bin/xclip -i -selection clipboard',
      ]);

      // Verification failure still clears clipboard in finally
      calls.length = 0;
      t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', { status: 401 })));
      await assert.rejects(
        () => runInit({ 'from-clipboard': true }, makeCtx({ yes: true }).ctx,
          { platform: 'darwin', exec: makeExec('bad_clip_key\n') }),
        (err: unknown) => err instanceof CliError && err.code === 'refused',
      );
      assert.deepEqual(calls, ['/usr/bin/pbpaste', '/usr/bin/pbcopy']);

      // Clipboard read failure throws usage
      const failRead = (() => { throw new Error('no xclip'); }) as unknown as
        NonNullable<InitDeps['exec']>;
      await assert.rejects(
        () => runInit({ 'from-clipboard': true }, makeCtx({ yes: true }).ctx,
          { platform: 'linux', exec: failRead }),
        { code: 'usage' },
      );
    });
  });

test('runInit auth pointers enforce overwrite confirmation and macOS-only keychain check',
  async () => {
    await withTempHome(async () => {
      // First pointer save works without --yes
      const c1 = makeCtx();
      const r1 = await runInit({ 'api-key-ref': 'op://Private/Safe/api_key', safe: SAFE }, c1.ctx,
        { platform: 'linux' });
      assert.equal(c1.written(), true);
      assert.match(r1.text[0] ?? '', /onepassword/);

      // Second pointer save without --yes is refused
      await assert.rejects(
        () => runInit({ 'api-key-ref': 'op://Private/Safe/api_key' }, makeCtx().ctx,
          { platform: 'linux' }),
        { code: 'refused' },
      );

      // Keychain on Linux is refused; on darwin with --yes succeeds
      await assert.rejects(
        () => runInit({ 'api-key-keychain': 'work' }, makeCtx({ yes: true }).ctx,
          { platform: 'linux' }),
        { code: 'refused' },
      );
      const rKc = await runInit({ 'api-key-keychain': 'work' }, makeCtx({ yes: true }).ctx,
        { platform: 'darwin' });
      assert.match(rKc.text[0] ?? '', /keychain/);
    });
  });

test('runInit refuses overwriting auth.json without --yes in initLocal and initClipboard',
  async (t) => {
    await withTempHome(async () => {
      t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
        status: 200,
        headers: AUTH_HEADERS,
      })));

      // Seed auth.json only (no config.json)
      await runInit({ 'api-key-ref': 'op://Private/Safe/api_key' }, makeCtx().ctx,
        { platform: 'linux' });
      assert.notEqual(authSourceInfo(), null);

      // 1. --api-key-stdin without --yes must be refused and keep auth.json intact
      const stdin1 = Object.assign(Readable.from([Buffer.from('new_stdin_key\n')]), { isTTY: false });
      await assert.rejects(
        () => runInit({ 'api-key-stdin': true }, makeCtx({ json: true, yes: false }).ctx,
          { stdin: stdin1 }),
        (err: unknown) => err instanceof CliError && err.code === 'refused'
          && /auth\.json/.test(err.message),
      );
      assert.notEqual(authSourceInfo(), null);

      // 2. --from-clipboard without --yes must be refused, keep auth.json, and still clear clipboard
      const calls: string[] = [];
      const exec = ((cmd: string, args?: readonly string[]) => {
        calls.push(`${cmd} ${(args ?? []).join(' ')}`.trim());
        return cmd.endsWith('pbcopy') ? '' : 'new_clip_key\n';
      }) as unknown as NonNullable<InitDeps['exec']>;
      await assert.rejects(
        () => runInit({ 'from-clipboard': true }, makeCtx({ json: true, yes: false }).ctx,
          { platform: 'darwin', exec }),
        (err: unknown) => err instanceof CliError && err.code === 'refused'
          && /auth\.json/.test(err.message),
      );
      assert.notEqual(authSourceInfo(), null);
      assert.deepEqual(calls, ['/usr/bin/pbpaste', '/usr/bin/pbcopy']);

      // 3. --safe only (no API key) does not touch auth.json, so it succeeds without --yes
      //    (set SAFE_API_KEY so showQuota() does not invoke the real 1Password CLI)
      process.env.SAFE_API_KEY = 'env_key_for_quota_check';
      try {
        await runInit({ safe: SAFE }, makeCtx({ json: true, yes: false }).ctx);
      } finally {
        delete process.env.SAFE_API_KEY;
      }
      assert.notEqual(authSourceInfo(), null);

      // 4. --from-clipboard with --yes succeeds and clears auth.json
      calls.length = 0;
      await runInit({ 'from-clipboard': true }, makeCtx({ json: true, yes: true }).ctx,
        { platform: 'darwin', exec });
      assert.equal(authSourceInfo(), null);
      assert.deepEqual(calls, ['/usr/bin/pbpaste', '/usr/bin/pbcopy']);
    });
  });

const OP_REF = 'op://Private/Safe/api_key';
const savedJson = () => JSON.parse(readFileSync(configPath(), 'utf8')) as Record<string, unknown>;

test('a saved init exits 0 with a warning when the vault key cannot be read afterwards',
  async () => {
    await withTempHome(async () => {
      chmodSync(saveAuthPointer({ backend: 'onepassword', ref: OP_REF }), 0o644);
      const res = await runCliInit(['--safe', SAFE, '--json']);
      assert.equal(res.code, 0, res.stdout);
      assert.deepEqual(JSON.parse(res.stdout),
        { ok: true, data: { path: configPath(), apiKey: 'not usable', safe: SAFE } });
      assert.match(res.stderr, /warning: Quota: unknown: .*auth\.json is open to other users/);
      assert.match(res.stderr, /API key: not usable: .*auth\.json is open to other users/);
      assert.deepEqual(savedJson(), { safe: SAFE });
    });
  });

test('an empty answer keeps a key in a vault, with or without a config', async () => {
  await withTempHome(async () => {
    // With SAFE_API_KEY the quota read never starts the real 1Password CLI.
    process.env.SAFE_API_KEY = 'env_key';
    mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
      headers: AUTH_HEADERS })));
    const authFile = saveAuthPointer({ backend: 'onepassword', ref: OP_REF });
    const before = readFileSync(authFile, 'utf8');
    for (const round of ['no config', 'a config']) {
      const run = makeCtx({ isTTY: true, confirm: true, answers: ['', SAFE] });
      const res = await runInit({}, run.ctx);
      assert.match(run.asked[0] ?? '', /empty: keep the saved key/, round);
      assert.match(run.out(), /^API key: in 1Password \(kept\)$/m, round);
      assert.deepEqual(res.data, { path: configPath(), apiKey: 'set', safe: SAFE }, round);
      assert.equal(readFileSync(authFile, 'utf8'), before, round);
      assert.deepEqual(savedJson(), { safe: SAFE }, round);
    }

    // A plaintext key in the config is used before the pointer, so both stay.
    saveConfig({ apiKey: 'plain_key', safe: SAFE });
    const both = makeCtx({ isTTY: true, confirm: true, answers: ['', ''] });
    await runInit({}, both.ctx);
    assert.match(both.out(), /^API key: set \(kept\)$/m);
    assert.equal(readFileSync(authFile, 'utf8'), before);
    assert.deepEqual(savedJson(), { apiKey: 'plain_key' });

    // A new key replaces the pointer, and the question says so.
    const typed = makeCtx({ isTTY: true, confirm: true, answers: ['new_key', ''] });
    await runInit({}, typed.ctx);
    assert.match(typed.asked.at(-1) ?? '', /the key pointer .*auth\.json is removed/);
    assert.equal(existsSync(authFile), false);
  });
});

test('no answer keeps a key that cannot be used, and a new key replaces it', async () => {
  await withTempHome(async () => {
    mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
      headers: AUTH_HEADERS })));
    writeFileSync(saveAuthPointer({ backend: 'onepassword', ref: OP_REF }), '{bad');
    const empty = makeCtx({ isTTY: true, answers: ['', ''] });
    await assert.rejects(() => runInit({}, empty.ctx), { code: 'usage' });
    assert.doesNotMatch(empty.asked[0] ?? '', /keep the saved key/);

    const declined = makeCtx({ isTTY: true, answers: ['new_key', ''] });
    await assert.rejects(() => runInit({}, declined.ctx), { code: 'refused' });
    assert.equal(existsSync(authPointerPath()), true);
    await runInit({}, makeCtx({ isTTY: true, yes: true, answers: ['new_key', ''] }).ctx);
    assert.equal(existsSync(authPointerPath()), false);
    assert.deepEqual(savedJson(), { apiKey: 'new_key' });
  });
});

test('a new pointer rewrites a config that later commands refuse', async () => {
  await withTempHome(async () => {
    const argv = ['--api-key-ref', OP_REF, '--yes', '--json'];
    saveConfig({ safe: SAFE });
    writeFileSync(configPath(), '{bad json');
    const invalid = await runCliInit(argv);
    assert.equal(invalid.code, 0, invalid.stdout);
    assert.match(invalid.stderr, /the saved config was not valid: not valid JSON; it is replaced/);
    assert.deepEqual(config(), { apiKey: undefined, safe: undefined });

    saveConfig({ safe: SAFE });
    chmodSync(configPath(), 0o644);
    const open = await runCliInit(argv);
    assert.equal(open.code, 0, open.stdout);
    assert.equal(statSync(configPath()).mode & 0o777, 0o600);
    assert.deepEqual(config(), { apiKey: undefined, safe: SAFE });
  });
});

test('the question for a pointer says that the plaintext key is removed, only when there is one',
  async () => {
    await withTempHome(async () => {
      saveConfig({ apiKey: 'plain_key', safe: SAFE });
      const ask = async () => {
        const run = makeCtx({ isTTY: true, confirm: true });
        await runInit({ 'api-key-ref': OP_REF }, run.ctx);
        return run.asked.join('\n');
      };
      assert.match(await ask(), /the plaintext API key in .*config\.json is removed/);
      assert.deepEqual(savedJson(), { safe: SAFE });
      assert.doesNotMatch(await ask(), /plaintext/);
    });
  });

test('a second write that fails exits 5 with an unknown outcome', async () => {
  await withTempHome(async () => {
    // A directory at the place of the second file: it cannot be removed or replaced.
    mkdirSync(authPointerPath(), { recursive: true, mode: 0o700 });
    const answers = ['typed_key', SAFE];
    const key = await runCliInit(['--yes'], () => Promise.resolve(answers.shift() ?? null));
    assert.equal(key.code, 5);
    assert.match(key.stderr, /saved API key to .*config\.json, but failed to remove .*auth\.json/);
    assert.match(key.stderr, /outcome unknown/);
    assert.deepEqual(savedJson(), { apiKey: 'typed_key', safe: SAFE });

    rmSync(authPointerPath(), { recursive: true });
    rmSync(configPath());
    mkdirSync(configPath());
    const pointer = await runCliInit(['--api-key-ref', OP_REF, '--yes', '--json']);
    assert.equal(pointer.code, 5);
    const { error } = JSON.parse(pointer.stdout) as { error: { code: string; message: string } };
    assert.equal(error.code, 'server_error');
    assert.match(error.message, /saved the API key pointer .* failed to rewrite .*outcome unknown/);
    assert.deepEqual(authSourceInfo(), { source: 'onepassword', target: OP_REF });
  });
});

test('--from-clipboard warns when it cannot clear the clipboard after a failure', async () => {
  await withTempHome(async () => {
    const exec = ((cmd: string) => {
      if (cmd.endsWith('pbcopy')) throw new Error('clear failed');
      return 'clip_key\n';
    }) as unknown as NonNullable<InitDeps['exec']>;
    const WARNING = /warning: could not clear the clipboard; it can still hold the API key/;
    const clip = async (status: number) => {
      mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('{}', {
        status, headers: AUTH_HEADERS })));
      const run = makeCtx();
      await assert.rejects(() => runInit({ 'from-clipboard': true }, run.ctx,
        { platform: 'darwin', exec }), { code: 'refused' });
      assert.doesNotMatch(run.err(), /clip_key/);
      return run.err();
    };
    assert.match(await clip(401), WARNING, 'a failed verification');
    saveConfig({ safe: SAFE });
    assert.match(await clip(200), WARNING, 'a refusal to replace the config');
    assert.deepEqual(savedJson(), { safe: SAFE });
  });
});
