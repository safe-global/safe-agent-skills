import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import type { Command, Io } from '../src/cli.ts';
import { config, saveConfig } from '../src/config.ts';
import { CliError } from '../src/errors.ts';
import { defaultPorts, err, ok, unwrapResult } from '../src/runtime.ts';
import type { Ports } from '../src/runtime.ts';

test('DomainResult helpers ok, err, unwrapResult and defaultPorts work deterministically', () => {
  const good = ok(42);
  assert.equal(unwrapResult(good), 42);
  const bad = err(new CliError('usage', 'bad input', {
    retryable: false, fixCommand: 'safe init',
  }));
  assert.throws(() => unwrapResult(bad), (e: unknown) =>
    e instanceof CliError && e.retryable === false && e.fixCommand === 'safe init');

  const prod = defaultPorts();
  assert.equal(typeof prod.clock(), 'number');
  assert.equal(typeof prod.configDir, 'string');
  assert.equal(typeof prod.fetch, 'function');

  const fakePorts: Ports = {
    clock: () => 1_700_000_000_000,
    env: { SAFE_PROFILE: 'treasury' },
    configDir: '/tmp/fake-safe-cli',
    fetch: () => Promise.resolve(new Response('{}')),
  };
  assert.equal(fakePorts.clock(), 1_700_000_000_000);
  assert.equal(fakePorts.env.SAFE_PROFILE, 'treasury');
});

test('config() refreshes when XDG_CONFIG_HOME changes across long-lived MCP calls', () => {
  const prev = process.env.XDG_CONFIG_HOME;
  const dirA = mkdtempSync(join(tmpdir(), 'safe-rt-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'safe-rt-b-'));
  try {
    process.env.XDG_CONFIG_HOME = dirA;
    saveConfig({ safe: '0x0000000000000000000000000000000000000001' });
    assert.equal(config().safe, '0x0000000000000000000000000000000000000001');

    process.env.XDG_CONFIG_HOME = dirB;
    assert.equal(config().safe, undefined);
    saveConfig({ safe: '0x0000000000000000000000000000000000000002' });
    assert.equal(config().safe, '0x0000000000000000000000000000000000000002');
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('CliError serializes retryable and fixCommand only when set', async () => {
  const cmds: Command[] = [{
    name: 'fail-plain', writes: false, summary: 'plain', options: {},
    run: () => Promise.reject(new CliError('usage', 'plain err')),
  }, {
    name: 'fail-rich', writes: false, summary: 'rich', options: {},
    run: () => Promise.reject(new CliError('rate_limited', 'slow down', {
      retryable: true, fixCommand: 'safe auth status',
    })),
  }];
  const invoke = async (argv: string[]) => {
    let stdout = '';
    const io: Io = {
      out: (t) => { stdout += t; }, err: () => { /* noop */ },
      isTTY: false, confirm: () => Promise.resolve(false),
    };
    const code = await main(argv, cmds, io);
    return { code, body: JSON.parse(stdout) as { ok: boolean; error: Record<string, unknown> } };
  };
  const plain = await invoke(['fail-plain', '--json']);
  assert.equal(plain.code, 2);
  assert.deepEqual(plain.body.error, { code: 'usage', message: 'plain err' });

  const rich = await invoke(['fail-rich', '--json']);
  assert.equal(rich.code, 3);
  assert.deepEqual(rich.body.error, {
    code: 'rate_limited', message: 'slow down', retryable: true, fixCommand: 'safe auth status',
  });
});
