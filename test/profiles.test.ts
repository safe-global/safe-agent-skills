import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { activeProfileSafe } from '../src/profiles.ts';

const PREV_XDG = process.env.XDG_CONFIG_HOME;
const DIR = mkdtempSync(join(tmpdir(), 'profiles-'));
const PROD_SAFE = getAddress(`0x${'11'.repeat(20)}`);
const STAGING_SAFE = getAddress(`0x${'22'.repeat(20)}`);

after(() => {
  if (PREV_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = PREV_XDG;
  delete process.env.SAFE_PROFILE;
  rmSync(DIR, { recursive: true, force: true });
});

beforeEach(() => {
  delete process.env.SAFE_PROFILE;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(DIR, 'cfg-'));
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

test('profile add, use, list, SAFE_PROFILE override, clear, and remove work cleanly', async () => {
  assert.equal(activeProfileSafe(), null);

  const a1 = await run(['profile', 'add', '--name', 'prod', '--safe', PROD_SAFE,
    '--description', 'Main treasury', '--json']);
  assert.equal(a1.code, 0, a1.stderr);
  const a2 = await run(['profile', 'add', '--name', 'staging', '--safe', STAGING_SAFE]);
  assert.equal(a2.code, 0, a2.stderr);

  const use = await run(['profile', 'use', '--name', 'prod', '--json']);
  assert.equal(use.code, 0);
  assert.deepEqual(activeProfileSafe(), { name: 'prod', safe: PROD_SAFE });

  process.env.SAFE_PROFILE = 'staging';
  assert.deepEqual(activeProfileSafe(), { name: 'staging', safe: STAGING_SAFE });
  delete process.env.SAFE_PROFILE;

  const list = await run(['profile', 'list']);
  assert.equal(list.code, 0);
  assert.match(list.stdout, /\* prod:/);

  const clear = await run(['profile', 'use', '--clear']);
  assert.equal(clear.code, 0);
  assert.equal(activeProfileSafe(), null);

  const rem = await run(['profile', 'remove', '--name', 'prod']);
  assert.equal(rem.code, 0);
});

test('active profile is never used for write commands', async () => {
  await run(['profile', 'add', '--name', 'prod', '--safe', PROD_SAFE]);
  await run(['profile', 'use', '--name', 'prod']);
  const write = await run(['tx', 'propose', '--chain', 'sep', '--to', STAGING_SAFE,
    '--note', 'test', '--dry-run']);
  assert.equal(write.code, 2);
  assert.match(write.stderr, /missing required option: --safe/);
});
