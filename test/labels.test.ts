import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress } from 'viem';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { labelTag, loadLabels } from '../src/labels.ts';

const PREV_XDG = process.env.XDG_CONFIG_HOME;
const DIR = mkdtempSync(join(tmpdir(), 'labels-'));
const ADDR = getAddress(`0x${'5a'.repeat(20)}`);

after(() => {
  if (PREV_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = PREV_XDG;
  rmSync(DIR, { recursive: true, force: true });
});

beforeEach(() => {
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

test('label set, list, labelTag, and remove manage the local trusted address book', async () => {
  assert.equal(labelTag(ADDR), '');
  assert.deepEqual(loadLabels(), {});

  const set = await run(['label', 'set', '--address', ADDR, '--name', 'Treasury Safe', '--json']);
  assert.equal(set.code, 0, set.stderr);
  assert.equal(labelTag(ADDR), ' [local: Treasury Safe]');

  const list = await run(['label', 'list', '--json']);
  assert.equal(list.code, 0);
  assert.deepEqual(JSON.parse(list.stdout).data.labels, { [ADDR]: 'Treasury Safe' });

  const rem = await run(['label', 'remove', '--address', ADDR, '--json']);
  assert.equal(rem.code, 0);
  assert.equal(labelTag(ADDR), '');

  const missing = await run(['label', 'remove', '--address', ADDR]);
  assert.equal(missing.code, 2);
});

test('label set rejects control characters in label names', async () => {
  const bad = await run(['label', 'set', '--address', ADDR, '--name', 'bad\nlabel']);
  assert.equal(bad.code, 2);
});
