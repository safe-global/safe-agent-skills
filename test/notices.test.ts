import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { notices } from '../scripts/notices.ts';

/** A package directory under root/node_modules with these files; returns a path of its code. */
function fixture(root: string, name: string, files: Record<string, string>): string {
  const dir = join(root, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return `node_modules/${name}/index.js`;
}

const bundled = (...paths: string[]) =>
  ({ 'safe.mjs': { inputs: Object.fromEntries(paths.map((p) => [p, { bytesInOutput: 1 }])) } });

test('a license file in any case and spelling is found; none stops the build', () => {
  const root = mkdtempSync(join(tmpdir(), 'notices-'));
  try {
    const paths = [fixture(root, 'lower', { 'license.md': 'Lower license\n' }),
      fixture(root, '@scope/upper', { 'README.md': 'not a license', 'LICENCE.txt': 'Upper\n' })];
    assert.equal(notices(bundled(...paths), root), '/*! Licenses of the bundled packages:\n\n' +
      '@scope/upper@1.0.0\n\nUpper\n\nlower@1.0.0\n\nLower license\n*/\n');
    const none = fixture(root, 'none', { 'README.md': 'no license here' });
    assert.throws(() => notices(bundled(none), root), /^Error: none: no license file/);
  } finally {
    rmSync(root, { recursive: true });
  }
});
