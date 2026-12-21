import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getAddress } from 'viem';
import { config, configForInit, configPath, saveConfig } from '../src/config.ts';

const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
// utimesSync can set a whole millisecond exactly, so that a cached mtime still matches.
const MTIME = new Date(1_700_000_000_000);
const previous = process.env.XDG_CONFIG_HOME;
let home = '';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'safe-config-'));
  process.env.XDG_CONFIG_HOME = home;
});
afterEach(() => {
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  rmSync(home, { recursive: true, force: true });
});

/** Writes a file with MTIME next to the config, then renames it over the config. */
function replaceConfig(text: string, mode = 0o600): string {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.swap`, text);
  chmodSync(`${path}.swap`, mode);
  utimesSync(`${path}.swap`, MTIME, MTIME);
  renameSync(`${path}.swap`, path);
  return path;
}

test('config() caches an unchanged file, and gives {} once the file is gone', () => {
  assert.deepEqual(config(), {});
  const path = replaceConfig('{"apiKey":"key_one"}');
  const first = config();
  assert.deepEqual(first, { apiKey: 'key_one', safe: undefined });
  assert.equal(config(), first, 'the same object: not read again');
  rmSync(path);
  assert.deepEqual(config(), {});
});

test('config() reads a replacement with the same size and mtime', () => {
  replaceConfig('{"apiKey":"key_one"}');
  assert.equal(config().apiKey, 'key_one');
  replaceConfig('{"apiKey":"key_two"}');
  assert.equal(config().apiKey, 'key_two');
});

test('config() refuses a cached file that opened to others or became a symlink', () => {
  const path = replaceConfig('{"apiKey":"key_one"}');
  assert.equal(config().apiKey, 'key_one');
  // chmod keeps the mtime: only the mode tells.
  chmodSync(path, 0o644);
  assert.throws(() => config(), { code: 'usage', message: /is open to other users \(mode 644\)/ });
  chmodSync(path, 0o600);
  assert.equal(config().apiKey, 'key_one');
  renameSync(path, `${path}.target`);
  symlinkSync(`${path}.target`, path);
  assert.throws(() => config(), { code: 'usage', message: /cannot read .*: ELOOP/ });
});

test('configForInit keeps the fields of a valid file, also when it is open to others', () => {
  saveConfig({ apiKey: 'key_one', safe: SAFE });
  const fields = { apiKey: 'key_one', safe: SAFE };
  assert.deepEqual(configForInit(), { config: fields, exists: true, open: undefined });
  chmodSync(configPath(), 0o644);
  assert.deepEqual(configForInit(), { config: fields, exists: true, open: 0o644 });
});

test('configForInit says why it cannot keep a file, and that a missing one does not exist', () => {
  assert.deepEqual(configForInit(), { config: {}, exists: false, open: undefined });
  const cases: [string, string][] = [
    ['{', 'not valid JSON'],
    ['[]', 'not a JSON object'],
    ['{"apiKey":"key_one","extra":1}', 'a field other than apiKey and safe'],
    ['{"apiKey":"two words"}', 'apiKey is not a valid bearer token'],
    ['{"safe":"0x1234"}', 'safe is not an address with a valid checksum'],
  ];
  for (const [text, why] of cases) {
    replaceConfig(text);
    assert.deepEqual(configForInit(), { config: {}, exists: true, why }, text);
  }
});
