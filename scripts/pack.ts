import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHIPPED = ['LICENSE', 'README.md', 'package-lock.json', 'package.json', 'scripts/lib.ts',
  'scripts/propose.ts', 'scripts/safe-api.sh', 'scripts/sign-delegate.ts', 'src/delegate.ts',
  'src/errors.ts', 'src/escape.ts', 'src/fs-safe.ts', 'src/lib.ts', 'src/proposal.ts'];
const MTIME = Date.UTC(2026, 0, 1) / 1000;
const OUT = process.argv[2] ?? join(ROOT, 'dist');
const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as
  { version: string };
const RELEASE = `https://github.com/safe-global/safe-agent-skills/releases/download/v${version}`;

function entry(name: string, body: Buffer, mode: number): Buffer {
  const h = Buffer.alloc(512);
  const put = (text: string, at: number) => h.write(text, at, 'ascii');
  const octal = (n: number, width: number) => n.toString(8).padStart(width, '0');
  put(name, 0);
  put(octal(mode, 7), 100);
  put(octal(0, 7), 108);
  put(octal(0, 7), 116);
  put(octal(body.length, 11), 124);
  put(octal(MTIME, 11), 136);
  put(' '.repeat(8), 148);
  put('0', 156);
  put('ustar\x0000', 257);
  put(`${octal(h.reduce((sum, b) => sum + b, 0), 6)}\0 `, 148);
  return Buffer.concat([h, body, Buffer.alloc(-body.length & 511)]);
}

const skills: Record<string, string>[] = [];
mkdirSync(OUT, { recursive: true });
for (const file of readdirSync(join(ROOT, 'skills')).sort()) {
  const name = file.replace(/\.md$/, '');
  const tar = Buffer.concat([
    entry('SKILL.md', readFileSync(join(ROOT, 'skills', file)), 0o644),
    ...SHIPPED.map((path) => entry(path, readFileSync(join(ROOT, path)),
      statSync(join(ROOT, path)).mode & 0o111 ? 0o755 : 0o644)),
    Buffer.alloc(1024),
  ]);
  const gz = gzipSync(tar, { level: 9 });
  gz[9] = 3; // zlib writes a platform-specific OS byte; fix it to Unix so macOS and Linux agree.
  writeFileSync(join(OUT, `${name}.tar.gz`), gz);
  const description = /^---\nname: .*\ndescription: (.*)\n---\n/
    .exec(readFileSync(join(ROOT, 'skills', file), 'utf8'))?.[1];
  if (!description) throw new Error(`${file}: no description in the frontmatter`);
  skills.push({
    name,
    type: 'archive',
    description,
    url: `${RELEASE}/${name}.tar.gz`,
    digest: `sha256:${createHash('sha256').update(gz).digest('hex')}`,
  });
  console.log(`${name} ${skills.at(-1)?.digest}`);
}
// The discovery index of this version. It is a release asset next to the archives it lists.
writeFileSync(join(OUT, 'index.json'), `${JSON.stringify({
  $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
  openapi: 'https://api.safe.global/tx-service/eth/schema/',
  skills,
}, null, 2)}\n`);
