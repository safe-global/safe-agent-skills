import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { isEntry } from '../src/lib.ts';
import { pool } from '../src/lookup.ts';

// Writes the generated part of each page of docs/cli from the CLI of this checkout:
// node scripts/docs.ts [--check] [--dir <pages directory>].
type Listed = { name: string; summary: string; writes: boolean };
type Manifest = { commands: Listed[]; exitCodes: Record<string, string> };

export const START = '<!-- generated: do not edit -->';
export const END = '<!-- end of generated part -->';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'src', 'cli.ts');
const PAGES = join(ROOT, 'docs', 'cli');
const INDEX = 'README.md';
const NEW_PAGE = `${START}\n${END}\n`;
const CLI_TIMEOUT_MS = 30_000;
const CLI_OUTPUT_BYTES_MAX = 1024 * 1024;

const execCli = promisify(execFile);

/** The page of a command: its name with a - for each space. */
export const pageOf = (command: string) => `${command.replaceAll(' ', '-')}.md`;

async function cli(args: string[]): Promise<string> {
  const { stdout } = await execCli(process.execPath, [CLI, ...args],
    { timeout: CLI_TIMEOUT_MS, maxBuffer: CLI_OUTPUT_BYTES_MAX, encoding: 'utf8' });
  return stdout;
}

function index({ commands, exitCodes }: Manifest): string {
  return ['| Command | What it does | Writes |', '|---|---|---|',
    ...commands.map((c) => `| [\`safe ${c.name}\`](${pageOf(c.name)}) | ${
      c.summary.replaceAll('|', '\\|')} | ${c.writes ? 'yes' : 'no'} |`),
    '', '| Exit code | Meaning |', '|---|---|',
    ...Object.entries(exitCodes).map(([code, text]) =>
      `| ${code} | ${text.replaceAll('|', '\\|')} |`)].join('\n');
}

/** The generated part of a page from a --help text; a text that holds a marker throws. */
export function helpPart(help: string): string {
  if (help.includes(START) || help.includes(END)) {
    throw new Error(`a --help text holds "${START}" or "${END}": no page could keep it`);
  }
  return `\`\`\`text\n${help.trimEnd()}\n\`\`\``;
}

/** The generated part of each page by file name: the --help of each command, and the list. */
export async function generate(): Promise<Map<string, string>> {
  const { data } = JSON.parse(await cli(['manifest', '--json'])) as { data: Manifest };
  const parts = await pool(data.commands, async (c): Promise<[string, string]> =>
    [pageOf(c.name), helpPart(await cli([...c.name.split(' '), '--help']))]);
  return new Map([...parts, [INDEX, index(data)]]);
}

/** The page with this generated part, or null when it has no start line and end line. */
export function withPart(page: string, part: string): string | null {
  const start = page.indexOf(START);
  const end = page.indexOf(END, start);
  if (start === -1 || end === -1) return null;
  return `${page.slice(0, start + START.length)}\n\n${part}\n\n${page.slice(end)}`;
}

/** The problem of one page, or null; with write, a missing or old page is written. A page with
 * CRLF line ends counts as the same page with LF line ends. */
function syncPage(path: string, part: string, write: boolean): string | null {
  const page = existsSync(path) ? readFileSync(path, 'utf8').replaceAll('\r\n', '\n') : null;
  const next = withPart(page ?? NEW_PAGE, part);
  if (next === null) return `no "${START}" line before a "${END}" line`;
  if (next === page) return null;
  if (write) {
    writeFileSync(path, next);
    return null;
  }
  return page === null ? 'missing' : 'differs from the CLI';
}

/** The pages that differ, are missing, have no marker lines, or have no command. */
export function sync(dir: string, parts: Map<string, string>, write: boolean): string[] {
  const found = [...parts].flatMap(([file, part]) => {
    const problem = syncPage(join(dir, file), part, write);
    return problem === null ? [] : [`${file}: ${problem}`];
  });
  const unknown = readdirSync(dir).filter((file) => file.endsWith('.md') && !parts.has(file));
  return [...found, ...unknown.map((file) => `${file}: no command`)];
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, strict: true,
    options: { check: { type: 'boolean' }, dir: { type: 'string' } } });
  const parts = await generate();
  const found = sync(values.dir ?? PAGES, parts, values.check !== true);
  for (const line of found) process.stderr.write(`docs: ${line}\n`);
  if (found.length > 0) {
    process.stderr.write('docs: run "npm run docs" to write the generated parts.\n');
    return 1;
  }
  process.stdout.write(`docs: ${parts.size} pages match the CLI.\n`);
  return 0;
}

if (isEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
