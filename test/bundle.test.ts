import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync }
  from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { delegateTypedData, totpAt } from '../src/delegate.ts';
import { VERSION } from '../src/version.ts';
import {
  AS_DELEGATE, CHAIN_ID, DELEGATE, DIR, OWNER, SAFE, TO, clearSeen, posts, run, seen,
} from './stub.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url));
// The code measured 1,724,903 bytes (viem/chains is about a quarter): 2,150,000 is about 25%
// above it. The license notices add 5,565 bytes, rounded up to 6,000.
const BUNDLE_BYTES_MAX = 2_156_000;
const REPO_URL = 'https://github.com/safe-global/safe-agent-skills';
const CLI_UA = `safe-cli/${VERSION} (+${REPO_URL})`;
const SKILL_UA = `safe-agent-skill/1.0 (+${REPO_URL})`;
const TREE = ['LICENSE', 'README.md', 'package.json', 'package-lock.json', 'scripts', 'skills',
  'src'];
const ARCHIVE = ['LICENSE', 'README.md', 'SKILL.md', 'safe.mjs', 'scripts', 'scripts/safe-api.sh'];
// Names that a run-time switch of the identity could read; none may change it.
const SWITCHES = ['SAFE_BUILD_APP', 'SAFE_APP', 'APP', 'SAFE_CLI', 'SAFE_CLI_APP', 'SAFE_IDENTITY',
  'SAFE_AGENT_SKILL', 'SAFE_AGENT_SKILL_APP'];
const READ = ['proposer', 'list', '--chain', 'local', '--safe', SAFE, '--json'];
const WRITE = ['tx', 'propose', '--chain', 'local', '--safe', SAFE, '--to', TO, '--note', 'rent'];
const NOTICES = '/*! Licenses of the bundled packages:\n';
// The packages with code in the bundle, by name; each one ships its license text.
const LICENSED = ['@noble/curves', '@noble/hashes', 'abitype', 'ox', 'viem'];

let bin = '';
let skill = '';

/** A copy of the tree under DIR at the depth of parts, with a link to node_modules. */
function copyTree(...parts: string[]): string {
  const root = join(mkdtempSync(join(DIR, 'tree-')), ...parts);
  mkdirSync(root, { recursive: true });
  for (const path of TREE) cpSync(join(REPO, path), join(root, path), { recursive: true });
  symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'));
  return root;
}

const npm = (cwd: string, args: string[]) => execFileSync('npm', args, { cwd,
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  env: { ...process.env, npm_config_update_notifier: 'false' } });

/** Packs a copy of the tree and installs the tarball as npm does; returns the bin symlink. */
function install(): string {
  const root = copyTree('pkg');
  const [dry] = JSON.parse(npm(root, ['pack', '--json', '--dry-run'])) as
    [{ files: { path: string }[] }];
  assert.deepEqual(dry.files.map((f) => f.path).sort(),
    ['LICENSE', 'README.md', 'dist/safe.mjs', 'package.json']);
  const [packed] = JSON.parse(npm(root, ['pack', '--json', '--pack-destination', root])) as
    [{ filename: string }];
  const modules = join(DIR, 'install', 'node_modules');
  const pkgDir = join(modules, '@safe-global', 'cli');
  mkdirSync(pkgDir, { recursive: true });
  execFileSync('tar', ['-xzf', join(root, packed.filename), '-C', pkgDir, '--strip-components',
    '1']);
  mkdirSync(join(modules, '.bin'));
  symlinkSync(join('..', '@safe-global', 'cli', 'dist', 'safe.mjs'),
    join(modules, '.bin', 'safe'));
  const unpacked = join(pkgDir, 'package.json');
  const pkg = JSON.parse(readFileSync(unpacked, 'utf8')) as Record<string, unknown>;
  assert.equal(pkg.name, '@safe-global/cli');
  assert.equal(pkg.private, undefined);
  assert.deepEqual(pkg.publishConfig, { access: 'public', provenance: true });
  assert.deepEqual([pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies],
    [undefined, undefined, undefined], 'the bundle holds every runtime dependency');
  return join(modules, '.bin', 'safe');
}

/** The propose-transaction archive of pack.ts, extracted; returns its directory. */
function extractSkill(): string {
  const out = mkdtempSync(join(DIR, 'archives-'));
  execFileSync(process.execPath, [join(REPO, 'scripts', 'pack.ts'), out], { stdio: 'ignore' });
  const dir = mkdtempSync(join(DIR, 'skill-'));
  execFileSync('tar', ['-xzf', join(out, 'propose-transaction.tar.gz'), '-C', dir]);
  return dir;
}

/** Runs a bundle through the stub and returns the User-Agents of its requests. */
async function userAgents(file: string, env: Record<string, string>) {
  clearSeen();
  const r = await run(file, READ, env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(seen.length > 0, 'no request');
  return [...new Set(seen.map((s) => s.userAgent))];
}

/** The license notice of an installed package as the build writes it. */
function notice(name: string): string {
  const dir = join(REPO, 'node_modules', name);
  const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as
    { version: string };
  return `\n${name}@${version}\n\n${readFileSync(join(dir, 'LICENSE'), 'utf8').trim()}\n`;
}

const switched = (value: string) => Object.fromEntries(SWITCHES.map((name) => [name, value]));

before(() => {
  bin = install();
  skill = extractSkill();
});

test('the npm bin runs through its symlink as safe-cli; a write without --yes is refused',
  async () => {
    const version = execFileSync(bin, ['--version'], { encoding: 'utf8' });
    assert.equal(version, `${VERSION}\n`);
    const manifest = execFileSync(bin, ['manifest', '--json'], { encoding: 'utf8' });
    assert.match(manifest, /^[^\n]+\n$/);
    assert.equal(JSON.parse(manifest).data.name, 'safe');
    const write = await run(bin, WRITE, AS_DELEGATE, 'ignore');
    assert.deepEqual([write.code, write.stderr], [2, 'safe: tx propose writes. A run with ' +
      '--json or without a terminal needs --yes.\n']);
    assert.equal(seen.length, 0);
    for (const env of [{}, switched('skill')]) {
      assert.deepEqual(await userAgents(bin, env), [CLI_UA]);
    }
    assert.ok(statSync(bin).size <= BUNDLE_BYTES_MAX,
      `BUNDLE_BYTES_MAX = ${BUNDLE_BYTES_MAX}: the bundle has ${statSync(bin).size} bytes`);
  });

test('the skill archive runs its bundle as safe-agent-skill, whatever the environment',
  async () => {
    const files = readdirSync(skill, { recursive: true, encoding: 'utf8' }).sort();
    assert.deepEqual(files, ARCHIVE);
    const safe = join(skill, 'safe.mjs');
    assert.equal(statSync(safe).mode & 0o777, 0o755);
    for (const env of [{}, switched('cli')]) {
      assert.deepEqual(await userAgents(safe, env), [SKILL_UA]);
    }
    assert.deepEqual(await userAgents(safe, { SAFE_AGENT_SKILL_TEST: '1' }),
      [`safe-agent-skill/1.0 (+${REPO_URL}; test)`]);
    const dry = await run(safe, [...WRITE, '--dry-run', '--json'], { ...AS_DELEGATE,
      ...switched('cli') });
    assert.equal(JSON.parse(dry.stdout).data.request.body.originName, 'safe-agent-skill/1.0');
  });

test('a bundle runs one entry block: its manifest is the one of node src/cli.ts', () => {
  const manifest = (file: string) => spawnSync(process.execPath, [file, 'manifest', '--json'],
    { encoding: 'utf8', timeout: 30_000 });
  const source = manifest(join(REPO, 'src', 'cli.ts'));
  assert.equal(source.status, 0);
  for (const file of [bin, join(skill, 'safe.mjs')]) {
    const r = manifest(file);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, source.stdout, ''], file);
  }
});

test('two copies of the tree at different paths build the same bundle bytes', () => {
  const [a, b] = [copyTree('a'), copyTree('b', 'c', 'd')].map((root) => {
    execFileSync(process.execPath, [join(root, 'scripts', 'build.ts')]);
    const bytes = readFileSync(join(root, 'dist', 'safe.mjs'));
    for (const path of [DIR, REPO]) assert.ok(!bytes.includes(path), `${root}: holds ${path}`);
    assert.ok(bytes.includes('\n// src/cli.ts\n'), `${root}: no module comment (minified?)`);
    return bytes;
  });
  // Not deepEqual: the diff of two large buffers in an assertion message takes minutes.
  assert.ok(a !== undefined && b?.equals(a), 'the bundles differ');
});

test('each bundle ends with one comment: the license of each bundled package, by name', () => {
  for (const file of [bin, join(skill, 'safe.mjs')]) {
    const text = readFileSync(file, 'utf8');
    const start = text.lastIndexOf(NOTICES);
    assert.ok(start > 0, `${file}: no license comment`);
    assert.equal(text.indexOf('*/', start), text.length - '*/\n'.length,
      `${file}: not one final comment`);
    const at = LICENSED.map((name) => text.indexOf(notice(name), start));
    assert.ok(at.every((i) => i > start), `${file}: a license is missing: ${at.join()}`);
    assert.deepEqual(at, [...at].sort((a, b) => a - b), `${file}: not sorted by name`);
  }
});

test('proposer add labels the registration with the name of the build', async () => {
  const signature = await OWNER.signTypedData(delegateTypedData(DELEGATE,
    totpAt(Date.now() / 1000), CHAIN_ID, SAFE));
  const add = ['proposer', 'add', '--chain', 'local', '--safe', SAFE, '--delegator',
    OWNER.address, '--signature', signature, '--yes', '--json'];
  const builds: [string, string][] = [[bin, 'safe-cli'],
    [join(skill, 'safe.mjs'), 'safe-agent-skill']];
  for (const [file, label] of builds) {
    clearSeen();
    const r = await run(file, add, AS_DELEGATE);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(posts().map((s) => JSON.parse(s.body).label), [label], file);
  }
});
