import { inspect, parseArgs } from 'node:util';
import type { ParseArgsOptionsConfig } from 'node:util';
import { isEntry } from '../scripts/lib.ts';
import { CliError, EXIT } from './errors.ts';
import { VERSION } from './version.ts';

export type Option = { type: 'string' | 'boolean'; description: string;
  required?: boolean; multiple?: boolean };
export type Io = { out(text: string): void; err(text: string): void; isTTY: boolean };
export type Context = { io: Io; json: boolean; yes: boolean };
export type Values = { [name: string]: string | boolean | string[] | boolean[] | undefined };
export type Result = { data: unknown; text: string[] };
export type Command = { name: string; summary: string; writes: boolean;
  options: Record<string, Option>; run(values: Values, ctx: Context): Promise<Result> };

const GLOBALS = {
  json: { type: 'boolean', description: 'Print exactly one JSON object on stdout.' },
  yes: { type: 'boolean',
    description: 'Let a command that writes run with --json or without a terminal.' },
  help: { type: 'boolean', description: 'Print the help (short form: -h).' },
} satisfies Record<string, Option>;
const PARSE_GLOBALS: ParseArgsOptionsConfig = { ...GLOBALS,
  help: { ...GLOBALS.help, short: 'h' } };
const TOP_LEVEL: ParseArgsOptionsConfig = { ...PARSE_GLOBALS, version: { type: 'boolean' } };
const GLOBAL_FLAGS = new Set(['--json', '--yes', '--help', '-h']);
const EXIT_TEXT = {
  0: 'Success',
  2: 'Bad input, or a local rule refused the command. Nothing was sent.',
  3: 'Rate limit or monthly quota reached.',
  4: 'The service refused the request.',
  5: 'Server or network error. For a write, the outcome is unknown.',
};
const WRITE_RULE = 'A run with --json or without a terminal needs --yes.';

// C0 controls but \t and \n, DEL, C1 controls, and the bidi and invisible format characters.
// A terminal acts on them, and JSON.stringify keeps all but C0 raw.
const UNSAFE =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** Writes each unsafe character as \xHH (text, below U+0100) or \uHHHH (JSON, or above). */
function escapeUnsafe(text: string, json: boolean): string {
  return text.replace(UNSAFE, (c) => {
    const code = c.charCodeAt(0);
    const [prefix, width] = code < 0x100 && !json ? ['\\x', 2] : ['\\u', 4];
    return `${prefix}${code.toString(16).padStart(width, '0')}`;
  });
}

const stringify = (value: unknown) => escapeUnsafe(
  JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)), true);

function optionList(options: Record<string, Option>) {
  return Object.entries(options).map(([name, o]) => ({ name, type: o.type,
    required: o.required ?? false, multiple: o.multiple ?? false, description: o.description }));
}

/** The machine-readable contract: commands, options, exit codes and error codes. */
export function manifest(commands: Command[]): unknown {
  return {
    name: 'safe',
    version: VERSION,
    globalOptions: optionList(GLOBALS),
    commands: commands.map((c) => ({ name: c.name, summary: c.summary, writes: c.writes,
      options: optionList(c.options) })),
    exitCodes: EXIT_TEXT,
    errorCodes: EXIT,
  };
}

function table(rows: [string, string][]): string[] {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}

function optionRows(options: Record<string, Option>): [string, string][] {
  return optionList(options).map((o) => {
    const notes = [o.required ? 'required' : '', o.multiple ? 'repeatable' : ''].filter(Boolean);
    const text = notes.length > 0 ? `${o.description} (${notes.join(', ')})` : o.description;
    return [o.type === 'string' ? `--${o.name} <value>` : `--${o.name}`, text];
  });
}

function commandHelp(command: Command): string {
  const lines = [`usage: safe ${command.name} [options]`, '', command.summary];
  if (command.writes) lines.push(`This command writes. ${WRITE_RULE}`);
  const rows = optionRows(command.options);
  if (rows.length > 0) lines.push('', 'Options:', ...table(rows));
  lines.push('', 'Global options:', ...table(optionRows(GLOBALS)));
  return lines.join('\n');
}

/** The help of one command, or of the whole CLI when no command is given. */
export function help(commands: Command[], command?: Command): string {
  if (command) return commandHelp(command);
  return [
    'usage: safe <command> [options]',
    '       safe --version',
    '',
    'Commands:',
    ...table(commands.map((c) => [c.name, c.writes ? `${c.summary} (writes)` : c.summary])),
    '',
    'Global options:',
    ...table(optionRows(GLOBALS)),
    '',
    'Exit codes:',
    ...table(Object.entries(EXIT_TEXT)),
    '',
    'Run "safe <command> --help" for the options of a command.',
  ].join('\n');
}

function usage(message: string, commands: Command[]): CliError {
  return new CliError('usage', `${message}. Known commands: ${
    commands.map((c) => c.name).join(', ')}.`);
}

function isParseError(error: unknown): error is Error {
  return error instanceof Error && 'code' in error &&
    String(error.code).startsWith('ERR_PARSE_ARGS_');
}

function checkRepeats(tokens: { kind: string; name?: string }[], options: ParseArgsOptionsConfig) {
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option' || token.name === undefined) continue;
    if (seen.has(token.name) && options[token.name]?.multiple !== true) {
      throw new CliError('usage', `option --${token.name} is given more than once`);
    }
    seen.add(token.name);
  }
}

function parse(argv: string[], options: ParseArgsOptionsConfig, allowPositionals: boolean) {
  try {
    const parsed = parseArgs({ args: argv, options, strict: true, allowPositionals, tokens: true });
    checkRepeats(parsed.tokens, options);
    return { values: parsed.values as Values, positionals: parsed.positionals };
  } catch (error) {
    if (isParseError(error)) throw new CliError('usage', error.message);
    throw error;
  }
}

/** The parse table of a command: its options plus the globals, which it cannot reuse. */
function parseTable(command: Command): ParseArgsOptionsConfig {
  const config: ParseArgsOptionsConfig = { ...PARSE_GLOBALS };
  for (const [name, o] of Object.entries(command.options)) {
    if (Object.hasOwn(TOP_LEVEL, name)) {
      throw new Error(`${command.name} has the option --${name}, which is a global option`);
    }
    config[name] = { type: o.type, multiple: o.multiple === true };
  }
  return config;
}

/** The positional words before the first option; the global flags take no value. */
function leadingWords(argv: string[]): string[] {
  const words: string[] = [];
  for (const arg of argv) {
    if (GLOBAL_FLAGS.has(arg)) continue;
    if (arg.startsWith('-')) break;
    words.push(arg);
  }
  return words;
}

/** The command whose name words start the argv words; the longest name wins. */
function find(words: string[], commands: Command[]): Command {
  const fits = commands.filter((c) => c.name.split(' ').every((part, i) => words[i] === part));
  const command = fits.toSorted((a, b) => b.name.length - a.name.length)[0];
  if (command === undefined) {
    const shown = words.slice(0, 2).map((word) => JSON.stringify(word)).join(' ');
    throw usage(`unknown command: ${shown}`, commands);
  }
  return command;
}

function topLevel(argv: string[], commands: Command[]): Result {
  const { values } = parse(argv, TOP_LEVEL, false);
  if (values.version === true) return { data: { version: VERSION }, text: [VERSION] };
  if (values.help === true) {
    const text = help(commands);
    return { data: { help: text }, text: [text] };
  }
  throw new CliError('usage', `missing command\n\n${help(commands)}`);
}

function checkRequired(command: Command, values: Values): void {
  const missing = Object.entries(command.options)
    .filter(([name, o]) => o.required === true && values[name] === undefined)
    .map(([name]) => `--${name}`);
  if (missing.length > 0) {
    throw new CliError('usage', `missing required option: ${missing.join(', ')}`);
  }
}

async function dispatch(argv: string[], commands: Command[], io: Io, json: boolean) {
  const words = leadingWords(argv);
  if (words.length === 0) return topLevel(argv, commands);
  const command = find(words, commands);
  const { values, positionals } = parse(argv, parseTable(command), true);
  const extra = positionals.slice(command.name.split(' ').length);
  if (extra.length > 0) {
    throw usage(`unexpected argument "${extra.join(' ')}" after "${command.name}"`, commands);
  }
  if (values.help === true) {
    const text = help(commands, command);
    return { data: { help: text }, text: [text] };
  }
  checkRequired(command, values);
  const yes = values.yes === true;
  const unattended = json || !io.isTTY;
  if (command.writes && !yes && unattended) {
    throw new CliError('refused', `${command.name} writes. ${WRITE_RULE}`);
  }
  return command.run(values, { io, json, yes });
}

/** A thrown value as a CliError: anything but a CliError with a known code is internal. */
function asCliError(error: unknown): CliError {
  if (error instanceof CliError && Object.hasOwn(EXIT, error.code)) return error;
  if (error instanceof Error) return new CliError('internal', `internal error: ${error.message}`);
  const text = typeof error === 'string' ? error : inspect(error);
  return new CliError('internal', `internal error: ${text}`);
}

/**
 * Runs one command line and returns the exit code. With --json, stdout gets exactly one
 * JSON object, success or failure; without it, errors go to stderr.
 */
export async function main(argv: string[], commands: Command[], io: Io): Promise<number> {
  const json = argv.some((arg) => arg === '--json' || arg.startsWith('--json='));
  try {
    const result = await dispatch(argv, commands, io, json);
    if (json) io.out(`${stringify({ ok: true, data: result.data ?? null })}\n`);
    else if (result.text.length > 0) io.out(`${escapeUnsafe(result.text.join('\n'), false)}\n`);
    return 0;
  } catch (error) {
    const e = asCliError(error);
    if (json) io.out(`${stringify({ ok: false, error: { code: e.code, message: e.message } })}\n`);
    else io.err(`safe: ${escapeUnsafe(e.message, false)}\n`);
    return e.exit;
  }
}

export const COMMANDS: Command[] = [{
  name: 'manifest', writes: false, options: {},
  summary: 'Print the commands, options, exit codes and error codes as JSON.',
  async run() {
    const data = manifest(COMMANDS);
    return { data, text: [JSON.stringify(data, null, 2)] };
  },
}];

/** The Io of this process: a run is interactive when stdin is a terminal. */
export function processIo(): Io {
  return { out: (text) => { process.stdout.write(text); },
    err: (text) => { process.stderr.write(text); }, isTTY: Boolean(process.stdin.isTTY) };
}

if (isEntry(import.meta.url)) {
  // A reader that closes early (`| head`) is not a failure of the command.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
  process.exitCode = await main(process.argv.slice(2), COMMANDS, processIo());
}
