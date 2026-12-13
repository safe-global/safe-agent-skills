import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { isEntry } from '../src/lib.ts';
import { pool } from '../src/lookup.ts';

// Writes or checks the single generated CLI reference file docs/cli-reference.md:
// node scripts/docs.ts [--check] [--file <markdown file>].
type Listed = { name: string; summary: string; writes: boolean };
type Manifest = { commands: Listed[]; exitCodes: Record<string, string> };

export const START = '<!-- generated: do not edit -->';
export const END = '<!-- end of generated part -->';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'src', 'cli.ts');
const DEFAULT_FILE = join(ROOT, 'docs', 'cli-reference.md');
const NEW_DOC = `# Safe CLI Reference\n\n${START}\n${END}\n`;
const CLI_TIMEOUT_MS = 30_000;
const CLI_OUTPUT_BYTES_MAX = 1024 * 1024;

const execCli = promisify(execFile);

const anchorOf = (command: string) => `safe-${command.replaceAll(' ', '-')}`;

async function cli(args: string[]): Promise<string> {
  const { stdout } = await execCli(process.execPath, [CLI, ...args],
    { timeout: CLI_TIMEOUT_MS, maxBuffer: CLI_OUTPUT_BYTES_MAX, encoding: 'utf8' });
  return stdout;
}

/** The generated part of a command from its --help text; a text that holds a marker throws. */
export function helpPart(help: string): string {
  if (help.includes(START) || help.includes(END)) {
    throw new Error(`a --help text holds "${START}" or "${END}": no page could keep it`);
  }
  return `\`\`\`text\n${help.trimEnd()}\n\`\`\``;
}

function buildBody({ commands, exitCodes }: Manifest, helps: [string, string][]): string {
  const table = [
    '| Command | What it does | Writes |',
    '|---|---|---|',
    ...commands.map((c) => `| [\`safe ${c.name}\`](#${anchorOf(c.name)}) | ${
      c.summary.replaceAll('|', '\\|')} | ${c.writes ? 'yes' : 'no'} |`),
    '',
    '| Exit code | Meaning |',
    '|---|---|',
    ...Object.entries(exitCodes).map(([code, text]) =>
      `| ${code} | ${text.replaceAll('|', '\\|')} |`),
  ];
  const sections = helps.flatMap(([name, help]) => ['', `## \`safe ${name}\``, '', helpPart(help)]);
  return [...table, ...sections].join('\n');
}

async function generate(): Promise<{ count: number; body: string }> {
  const { data } = JSON.parse(await cli(['manifest', '--json'])) as { data: Manifest };
  const helps = await pool(data.commands, async (c): Promise<[string, string]> =>
    [c.name, await cli([...c.name.split(' '), '--help'])]);
  return { count: data.commands.length, body: buildBody(data, helps) };
}

function withPart(page: string, part: string): string | null {
  const start = page.indexOf(START);
  const end = page.indexOf(END, start);
  if (start === -1 || end === -1) return null;
  return `${page.slice(0, start + START.length)}\n\n${part}\n\n${page.slice(end)}`;
}

function syncFile(path: string, part: string, write: boolean): string | null {
  const page = existsSync(path) ? readFileSync(path, 'utf8').replaceAll('\r\n', '\n') : null;
  const next = withPart(page ?? NEW_DOC, part);
  if (next === null) return `no "${START}" line before a "${END}" line`;
  if (next === page) return null;
  if (write) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next);
    return null;
  }
  return page === null ? 'missing' : 'differs from the CLI';
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, strict: true,
    options: { check: { type: 'boolean' }, file: { type: 'string' } } });
  const target = values.file ?? DEFAULT_FILE;
  const { count, body } = await generate();
  const problem = syncFile(target, body, values.check !== true);
  if (problem !== null) {
    process.stderr.write(`docs: cli-reference.md: ${problem}\n`);
    process.stderr.write('docs: run "npm run docs" to write the generated parts.\n');
    return 1;
  }
  process.stdout.write(`docs: cli-reference.md matches the CLI (${count} commands).\n`);
  return 0;
}

if (isEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
