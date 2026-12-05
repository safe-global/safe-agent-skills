import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The outputs of an esbuild metafile: the bytes of each input file in each output. */
export type Outputs = Record<string, { inputs: Record<string, { bytesInOutput: number }> }>;

// The directory of the package of a bundled file; the last node_modules is its own.
const PACKAGE_RE = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//;
// The license file of a package in any case: LICENSE, LICENCE, license.md, LICENSE.txt.
const LICENSE_FILE_RE = /^licen[cs]e(\.[a-z]+)?$/i;

/** One comment with the license text of each package that has code in the bundle, by name. */
export function notices(outputs: Outputs, root: string): string {
  const dirs = new Set<string>();
  for (const output of Object.values(outputs)) {
    for (const [path, input] of Object.entries(output.inputs)) {
      const dir = PACKAGE_RE.exec(path)?.[1];
      if (dir !== undefined && input.bytesInOutput > 0) dirs.add(dir);
    }
  }
  const texts = [...dirs].map((dir) => {
    const { name, version } = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) as
      { name: string; version: string };
    const file = readdirSync(join(root, dir)).sort().find((f) => LICENSE_FILE_RE.test(f));
    if (file === undefined) throw new Error(`${name}: no license file (LICENSE, LICENCE…)`);
    return `${name}@${version}\n\n${readFileSync(join(root, dir, file), 'utf8').trim()}`;
  }).sort();
  const text = texts.join('\n\n');
  if (text.includes('*/')) throw new Error('a license text holds "*/", which ends the comment');
  return `/*! Licenses of the bundled packages:\n\n${text}\n*/\n`;
}
