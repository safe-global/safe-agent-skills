import { appendFileSync, chmodSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { notices } from './notices.ts';

// Builds src/cli.ts into one ESM file: node scripts/build.ts [cli|skill] [output file].
// The identity is fixed here: cli for the npm package, skill for the skill archives.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APPS = ['cli', 'skill'];
const [app = 'cli', out = join(ROOT, 'dist', 'safe.mjs')] = process.argv.slice(2);
if (!APPS.includes(app)) throw new Error(`usage: build.ts [cli|skill] [file]: not an app: ${app}`);
const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as
  { version: string };

const outfile = resolve(out);
const { warnings, metafile } = await build({
  absWorkingDir: ROOT,
  entryPoints: ['src/cli.ts'],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  banner: { js: '#!/usr/bin/env node' },
  // Only the version: a bundle that imported package.json would change with each dev dependency.
  define: { SAFE_BUILD_APP: JSON.stringify(app), SAFE_BUILD_VERSION: JSON.stringify(version) },
  minify: false,
  legalComments: 'eof',
  sourcemap: false,
  // The module comments name each file relative to ROOT, also with a linked node_modules.
  preserveSymlinks: true,
  metafile: true,
  logLevel: 'warning',
});
if (warnings.length > 0) throw new Error(`esbuild gave ${warnings.length} warning(s); allowed: 0`);
appendFileSync(outfile, notices(metafile.outputs, ROOT));
chmodSync(outfile, 0o755);
