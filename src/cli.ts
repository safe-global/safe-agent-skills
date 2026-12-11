import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { inspect, parseArgs } from 'node:util';
import type { ParseArgsOptionsConfig } from 'node:util';
import { isEntry } from './lib.ts';
import { config, configPath } from './config.ts';
import { CliError, EXIT } from './errors.ts';
import { escapeLine, escapeUnsafe } from './escape.ts';
import { TX_APPROVE_PLAN } from './approval.ts';
import { AUTH_STATUS } from './auth.ts';
import { BALANCES } from './balances.ts';
import { BRIEF } from './brief.ts';
import { BUILD } from './build.ts';
import { EXPORT_SETUP } from './export.ts';
import { HISTORY } from './history.ts';
import { INIT } from './init.ts';
import { LABEL_COMMANDS } from './labels.ts';
import { createMcpCommand } from './mcp.ts';
import { MESSAGES } from './messages.ts';
import { OWNER_SAFES } from './owner-safes.ts';
import { OWNER } from './owner.ts';
import { POLICY_CHECK } from './policy.ts';
import { PREPARE } from './prepare.ts';
import { activeProfileSafe, PROFILE_COMMANDS } from './profiles.ts';
import { TX_PROPOSE } from './propose.ts';
import { PROPOSER_COMMANDS } from './proposer.ts';
import { QUEUE } from './queue.ts';
import { SETUP_SYNC } from './setup-sync.ts';
import { SETUP_VERIFY } from './setup-verify.ts';
import { SIMULATE } from './simulate.ts';
import { STATUS } from './status.ts';
import { TX_APPROVE_HASH } from './tx-approve-hash.ts';
import { TX_CONFIG_COMMANDS } from './tx-config.ts';
import { TX_DECODE } from './tx-decode.ts';
import { TX_REJECT } from './tx-reject.ts';
import { TX_SWAP } from './tx-swap.ts';
import { TX_TRANSFER } from './tx-transfer.ts';
import { TX_VERIFY } from './tx-verify.ts';
import { VERSION } from './version.ts';

export type Option = { type: 'string' | 'boolean'; description: string;
  required?: boolean; multiple?: boolean };
/** answer: a typed line, not echoed when hidden, or null after Ctrl-C or the end of the input;
 * only the Io of a process has it. */
export type Io = { out(text: string): void; err(text: string): void; isTTY: boolean;
  confirm(question: string): Promise<boolean>;
  answer?: (question: string, hidden: boolean) => Promise<string | null> };
export type Context = { io: Io; json: boolean; yes: boolean };
export type Values = Record<string, string | boolean | string[] | boolean[] | undefined>;
/** text: one element per line; in an element main() shows \n and \t as escapes. */
export type Result = { data: unknown; text: string[] };
/** preview: a boolean option under which the command writes nothing and needs no --yes;
 * secretArgs: an unexpected argument is not shown, as it can be a key. */
export type Command = { name: string; summary: string; writes: boolean; preview?: string;
  secretArgs?: boolean; options: Record<string, Option>;
  run(values: Values, ctx: Context): Promise<Result> };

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
  2: 'Bad input, or a local rule refused the command. Nothing was signed, and nothing was ' +
    'written to a service.',
  3: 'Rate limit or monthly quota reached.',
  4: 'The service refused the request.',
  5: 'Server or network error. For a write, the outcome is unknown.',
};
const WRITE_RULE = 'A run with --json or without a terminal needs --yes.';
const NO_DEFAULT_SAFE = '. A command that writes never uses the default Safe of safe init.';
const YES_RE = /^y(es)?$/i;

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
      preview: c.preview ?? null, options: optionList(c.options) })),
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
  if (command.preview) {
    lines.push(`With --${command.preview} it writes nothing and needs no --yes.`);
  }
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

// Node writes only this parse error on several lines, from option names of the table; the
// other parse errors hold argv text, so they stay one line.
const MULTILINE_PARSE_ERROR = 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE';

function isParseError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' &&
    error.code.startsWith('ERR_PARSE_ARGS_');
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
  const parsed = parseArgs({ args: argv, options, strict: true, allowPositionals, tokens: true });
  checkRepeats(parsed.tokens, options);
  return { values: parsed.values as Values, positionals: parsed.positionals };
}

/** The parse table of a command: its options plus the globals, which it cannot reuse. */
function parseTable(command: Command): ParseArgsOptionsConfig {
  const { preview } = command;
  if (preview !== undefined && command.options[preview]?.type !== 'boolean') {
    throw new Error(`${command.name} has the preview --${preview}, which is not a boolean ` +
      'option of the command');
  }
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
    return { data: { help: text }, text: text.split('\n') };
  }
  throw new CliError('usage', ['missing command', '', ...help(commands).split('\n')]);
}

/** A command that needs --safe and does not write takes the active profile or default Safe. */
function defaultSafe(command: Command, values: Values, io: Io): void {
  const missing = command.options.safe?.required === true && values.safe === undefined;
  if (!missing || command.writes) return;
  const profile = activeProfileSafe();
  if (profile !== null) {
    values.safe = profile.safe;
    io.err(`safe: no --safe: using profile "${profile.name}" Safe ${profile.safe}\n`);
    return;
  }
  const { safe } = config();
  if (safe === undefined) return;
  values.safe = safe;
  io.err(`safe: no --safe: using the default Safe ${safe} of ${configPath()}\n`);
}

function checkRequired(command: Command, values: Values): void {
  const missing = Object.entries(command.options)
    .filter(([name, o]) => o.required === true && values[name] === undefined)
    .map(([name]) => `--${name}`);
  if (missing.length === 0) return;
  const note = command.writes && missing.includes('--safe') ? NO_DEFAULT_SAFE : '';
  throw new CliError('usage', `missing required option: ${missing.join(', ')}${note}`);
}

/** Refuses a write with --json or without a terminal, unless --yes or the preview option. */
function checkWrite(command: Command, values: Values, io: Io, json: boolean): void {
  const previewing = command.preview !== undefined && values[command.preview] === true;
  if (!command.writes || values.yes === true || previewing) return;
  if (json || !io.isTTY) throw new CliError('refused', `${command.name} writes. ${WRITE_RULE}`);
}

/** A write of a command: each \n and \t is escaped, but a \n at the very end. */
const escapeWrite = (text: string) =>
  (text.endsWith('\n') ? `${escapeLine(text.slice(0, -1))}\n` : escapeLine(text));

/** The Io of a command: a write ends at most one line, and a question is one line. */
function escapedIo(io: Io): Io {
  const { answer } = io;
  return { isTTY: io.isTTY, out: (text) => { io.out(escapeWrite(text)); },
    err: (text) => { io.err(escapeWrite(text)); },
    confirm: (question) => io.confirm(escapeLine(question)),
    answer: answer && ((question, hidden) => answer(escapeLine(question), hidden)) };
}

async function dispatch(argv: string[], commands: Command[], io: Io, json: boolean) {
  const words = leadingWords(argv);
  if (words.length === 0) return topLevel(argv, commands);
  const command = find(words, commands);
  const { values, positionals } = parse(argv, parseTable(command), true);
  const extra = positionals.slice(command.name.split(' ').length);
  if (extra.length > 0) {
    const shown = command.secretArgs ? '(not shown, as it can be a key)' : `"${extra.join(' ')}"`;
    throw usage(`unexpected argument ${shown} after "${command.name}"`, commands);
  }
  if (values.help === true) {
    const text = help(commands, command);
    return { data: { help: text }, text: text.split('\n') };
  }
  const commandIo = escapedIo(io);
  defaultSafe(command, values, commandIo);
  checkRequired(command, values);
  checkWrite(command, values, io, json);
  return command.run(values, { io: commandIo, json, yes: values.yes === true });
}

/**
 * A thrown value as a CliError: a parseArgs error is a usage error, and anything else but a
 * CliError with a known code is internal.
 */
function asCliError(error: unknown): CliError {
  if (error instanceof CliError && Object.hasOwn(EXIT, error.code)) return error;
  if (isParseError(error)) {
    const split = error.code === MULTILINE_PARSE_ERROR;
    return new CliError('usage', split ? error.message.split('\n') : error.message);
  }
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
    else if (result.text.length > 0) io.out(`${result.text.map(escapeLine).join('\n')}\n`);
    return 0;
  } catch (error) {
    const e = asCliError(error);
    const errObj = {
      code: e.code,
      message: e.message,
      ...(e.retryable === undefined ? {} : { retryable: e.retryable }),
      ...(e.fixCommand === undefined ? {} : { fixCommand: e.fixCommand }),
    };
    const failed = { ok: false, error: errObj, data: e.data };
    if (json) io.out(`${stringify(failed)}\n`);
    else io.err(`safe: ${e.lines.map(escapeLine).join('\n')}\n`);
    return e.exit;
  }
}

async function runForMcp(argv: string[], commands: Command[]) {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    out: (t) => { stdout += t; },
    err: (t) => { stderr += t; },
    isTTY: false,
    confirm: () => Promise.resolve(false),
  };
  const code = await main(argv, commands, io);
  return { code, stdout, stderr };
}

export const COMMANDS: Command[] = [{
  name: 'manifest', writes: false, options: {},
  summary: 'Print the commands, options, exit codes and error codes as JSON.',
  run() {
    const data = manifest(COMMANDS);
    return Promise.resolve({ data, text: JSON.stringify(data, null, 2).split('\n') });
  },
}, INIT, AUTH_STATUS, TX_PROPOSE, ...PROPOSER_COMMANDS, BUILD, OWNER, SIMULATE, TX_DECODE,
TX_VERIFY, TX_REJECT, TX_TRANSFER, TX_SWAP, ...TX_CONFIG_COMMANDS, TX_APPROVE_HASH, TX_APPROVE_PLAN,
POLICY_CHECK, STATUS, BRIEF, PREPARE, QUEUE, BALANCES, HISTORY, OWNER_SAFES, MESSAGES,
EXPORT_SETUP, SETUP_VERIFY, SETUP_SYNC, ...LABEL_COMMANDS, ...PROFILE_COMMANDS,
createMcpCommand(() => COMMANDS, runForMcp)];

/** Asks on output and reads one line; hidden: the typed text is not echoed. The end of the
 * input and Ctrl-C give null. */
export async function prompt(question: string, input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream, hidden: boolean): Promise<string | null> {
  // Hidden: readline echoes the keys itself in terminal mode, into a screen muted after the
  // question.
  let muted = false;
  const screen = new Writable({ write(chunk: Uint8Array | string, _encoding, done) {
    if (!muted) output.write(chunk);
    done();
  } });
  const rl = createInterface({ input, output: hidden ? screen : output,
    terminal: hidden || undefined, historySize: 0 });
  const { promise, resolve } = Promise.withResolvers<string | null>();
  rl.once('close', () => { resolve(null); });
  rl.once('SIGINT', () => { rl.close(); });
  // ponytail: Node has no tcflush, so a line typed before the question counts as the answer.
  rl.question(question, resolve);
  muted = true;
  try {
    return (await promise)?.trim() ?? null;
  } finally {
    rl.close();
    if (hidden) output.write('\n');
  }
}

/** Asks on output and reads one line: true only for y or yes in any case. The end of the input
 * and Ctrl-C mean no. */
export async function ask(question: string, input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream): Promise<boolean> {
  return YES_RE.test(await prompt(question, input, output, false) ?? '');
}

/** The Io of this process: a run is interactive when stdin and stderr are terminals. */
export function processIo(): Io {
  return { out: (text) => { process.stdout.write(text); },
    err: (text) => { process.stderr.write(text); },
    isTTY: [process.stdin, process.stderr].every((stream) => stream.isTTY),
    confirm: (question) => ask(question, process.stdin, process.stderr),
    answer: (question, hidden) => prompt(question, process.stdin, process.stderr, hidden) };
}

if (isEntry(import.meta.url)) {
  // A reader that closes early (`| head`) is not a failure of the command.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
  process.exitCode = await main(process.argv.slice(2), COMMANDS, processIo());
}
