import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url));
const { version } = JSON.parse(read('package.json').toString()) as { version: string };
const RELEASE = `https://github.com/safe-global/safe-agent-skills/releases/download/v${version}/`;
type Entry = { name: string; type: string; description: string; url: string; digest: string };
type File = { body: Buffer; mode: number };
const MODES = { 'SKILL.md': 0o644, LICENSE: 0o644, 'README.md': 0o644,
  'scripts/safe-api.sh': 0o755, 'safe.mjs': 0o755 };

function pack(): string {
  const out = mkdtempSync(join(tmpdir(), 'pack-'));
  const script = fileURLToPath(new URL('../scripts/pack.ts', import.meta.url));
  execFileSync(process.execPath, [script, out]);
  return out;
}

function untar(tar: Buffer): Map<string, File> {
  const files = new Map<string, File>();
  for (let at = 0; tar[at] !== 0; ) {
    const field = (from: number, to: number) => tar.subarray(at + from, at + to).toString();
    const name = field(0, 100).replace(/\0.*$/s, '');
    const size = parseInt(field(124, 136), 8);
    files.set(name, { body: tar.subarray(at + 512, at + 512 + size),
      mode: parseInt(field(100, 108), 8) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

test('pack.ts writes reproducible archives and a discovery index that matches them', () => {
  const [first, second] = [pack(), pack()];
  assert.deepEqual(readFileSync(join(second, 'index.json')),
    readFileSync(join(first, 'index.json')), 'index.json: not reproducible');
  const index = JSON.parse(readFileSync(join(first, 'index.json'), 'utf8')) as
    { $schema: string; openapi: string; skills: Entry[] };
  assert.equal(index.$schema, 'https://schemas.agentskills.io/discovery/0.2.0/schema.json');
  assert.equal(index.openapi, 'https://api.safe.global/tx-service/eth/schema/');
  assert.deepEqual(index.skills.map((s) => s.name).sort(), ['decode-and-explain',
    'propose-transaction', 'read-safe-state', 'register-delegate']);
  for (const skill of index.skills) {
    const archive = readFileSync(join(first, `${skill.name}.tar.gz`));
    // Not deepEqual: the diff of two large buffers in an assertion message takes minutes.
    assert.ok(readFileSync(join(second, `${skill.name}.tar.gz`)).equals(archive),
      `${skill.name}: not reproducible`);
    assert.equal(skill.type, 'archive');
    assert.equal(skill.url, `${RELEASE}${skill.name}.tar.gz`, `${skill.name}: url`);
    assert.equal(skill.digest, `sha256:${createHash('sha256').update(archive).digest('hex')}`,
      `${skill.name}: digest`);
    const files = untar(gunzipSync(archive));
    assert.deepEqual(Object.fromEntries([...files].map(([path, f]) => [path, f.mode])), MODES,
      `${skill.name}: exactly these files and modes`);
    for (const [path, file] of files) {
      if (path === 'safe.mjs') {
        assert.ok(file.body.length > 0, `${skill.name}: empty safe.mjs`);
        continue;
      }
      const expected = path === 'SKILL.md' ? read(`skills/${skill.name}/SKILL.md`) : read(path);
      assert.ok(file.body.equals(expected), `${skill.name}: ${path} differs from repo source`);
    }
    const text = read(`skills/${skill.name}/SKILL.md`).toString();
    assert.ok(files.get('safe.mjs')?.body.toString().startsWith('#!/usr/bin/env node\n'));
    for (const path of text.match(/scripts\/[\w.-]+|safe\.mjs/g) ?? []) {
      assert.ok(files.has(path), `${skill.name}: ${path} missing`);
    }
    assert.ok(text.startsWith(`---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n`),
      `${skill.name}: frontmatter differs from the index`);
  }
});
