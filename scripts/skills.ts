import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// Writes the generated files of each skill folder skills/<name>/ from the files at the root:
// node scripts/skills.ts (npm run skills). A folder then holds what its release archive holds,
// so an agent can install a skill from a checkout of the repository with no build.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const SKILLS = join(ROOT, 'skills');

/** The files of a skill folder in the order of its archive, with their modes. */
export const FILES = [
  { path: 'SKILL.md', mode: 0o644 },
  { path: 'LICENSE', mode: 0o644 },
  { path: 'README.md', mode: 0o644 },
  { path: 'scripts/safe-api.sh', mode: 0o755 },
  { path: 'safe.mjs', mode: 0o755 },
] as const;

/** The CLI bundle with the skill identity, built once for every skill. */
function skillBundle(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'skill-bundle-'));
  try {
    const file = join(dir, 'safe.mjs');
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'build.ts'), 'skill', file],
      { stdio: 'inherit' });
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Writes the file only when its bytes or its mode differ. The rename makes the change atomic,
 * so a pack.ts that runs at the same time never reads a part of the file.
 */
function put(file: string, body: Buffer, mode: number): void {
  const same = existsSync(file) && (statSync(file).mode & 0o777) === mode &&
    readFileSync(file).equals(body);
  if (same) return;
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, body);
  chmodSync(part, mode);
  renameSync(part, file);
  console.error(`skills: wrote ${relative(ROOT, file)}`);
}

/** Writes the generated files of each folder of skills/; returns the names, sorted. */
export function writeSkills(): string[] {
  const names = readdirSync(SKILLS, { withFileTypes: true })
    .filter((item) => item.isDirectory()).map((item) => item.name).sort();
  for (const name of names) {
    if (!existsSync(join(SKILLS, name, 'SKILL.md'))) {
      throw new Error(`skills/${name}: no SKILL.md`);
    }
  }
  const bundle = skillBundle();
  for (const name of names) {
    for (const { path, mode } of FILES) {
      if (path === 'SKILL.md') continue;
      const body = path === 'safe.mjs' ? bundle : readFileSync(join(ROOT, path));
      put(join(SKILLS, name, path), body, mode);
    }
  }
  return names;
}

if (import.meta.main) writeSkills();
