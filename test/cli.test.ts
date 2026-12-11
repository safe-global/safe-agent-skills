import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { COMMANDS, ask, help, main, manifest, processIo, prompt } from '../src/cli.ts';
import type { Command, Context, Io, Values } from '../src/cli.ts';
import { CliError, EXIT } from '../src/errors.ts';
import type { ErrorCode } from '../src/errors.ts';
import { VERSION } from '../src/version.ts';
import './home.ts';

type Captured = Io & { stdout: string; stderr: string };
type Shape = { globalOptions: { name: string }[];
  commands: { name: string; options: { name: string }[] }[] };

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const BIG = 2n ** 70n;
const REFUSED = 'item writes. A run with --json or without a terminal needs --yes.';
let runs: { name: string; values: Values; ctx: Context }[] = [];
let asked: string[] = [];
const HEAD = {
  name: 'safe',
  version: VERSION,
  globalOptions: ['json', 'yes', 'help'].map((name) =>
    ({ name, type: 'boolean', required: false, multiple: false, description: 'string' })),
  exitCodes: {
    0: 'Success',
    2: 'Bad input, or a local rule refused the command. Nothing was signed, and nothing was ' +
      'written to a service.',
    3: 'Rate limit or monthly quota reached.',
    4: 'The service refused the request.',
    5: 'Server or network error. For a write, the outcome is unknown.',
  },
  errorCodes: EXIT,
};

/** The manifest JSON, with each description and summary replaced by its type. */
const contract = (text: string): unknown => JSON.parse(text, (key, value: unknown) =>
  (key === 'description' || key === 'summary' ? typeof value : value));

const isErrorCode = (code: unknown): code is ErrorCode =>
  typeof code === 'string' && Object.hasOwn(EXIT, code);

const THROWN: Record<string, unknown> = { plain: new Error('boom'), string: 'not an error',
  nullproto: Object.create(null), badcode: new CliError('nonsense' as ErrorCode, 'cast'),
  data: new CliError('rejected', ['first', 'second'], { data: { rows: [1n] } }) };

const READ: Command = {
  name: 'item show', summary: 'Show an item.', writes: false,
  options: {
    id: { type: 'string', description: 'The item id.', required: true },
    tag: { type: 'string', description: 'A tag to match.', multiple: true },
    full: { type: 'boolean', description: 'Show every field.' },
    fail: { type: 'string', description: 'Fail with this error code, or a THROWN key.' },
  },
  run(values, ctx) {
    runs.push({ name: 'item show', values, ctx });
    const fail = values.fail;
    if (typeof fail === 'string' && Object.hasOwn(THROWN, fail)) throw THROWN[fail];
    if (isErrorCode(fail)) throw new CliError(fail, `failed with ${fail}`);
    if (values.id === 'quiet') return Promise.resolve({ data: undefined, text: [] });
    return Promise.resolve({ data: { id: values.id, tags: values.tag,
      amounts: [BIG, { nested: 1n }] }, text: [`id ${String(values.id)}`, 'second line'] });
  },
};

const WRITE: Command = {
  name: 'item', summary: 'Write an item.', writes: true, options: {},
  run(values, ctx) {
    runs.push({ name: 'item', values, ctx });
    return Promise.resolve({ data: { written: true }, text: ['written'] });
  },
};

const REGISTRY = [READ, WRITE];

async function call(argv: string[], isTTY = false, commands: Command[] = REGISTRY) {
  runs = [];
  asked = [];
  const io: Captured = { stdout: '', stderr: '', isTTY,
    out: (text) => { io.stdout += text; }, err: (text) => { io.stderr += text; },
    confirm: (question) => Promise.resolve(asked.push(question) < 0) };
  const code = await main(argv, commands, io);
  return { code, stdout: io.stdout, stderr: io.stderr };
}

test('a read command gets its options; --json and --yes reach the context', async () => {
  const r = await call(['item', 'show', '--id', '7', '--tag', 'a', '--tag', 'b', '--full',
    '--yes']);
  assert.deepEqual(r, { code: 0, stdout: 'id 7\nsecond line\n', stderr: '' });
  assert.deepEqual(runs.map((x) => [x.name, x.values.id, x.values.tag, x.values.full,
    x.ctx.json, x.ctx.yes]), [['item show', '7', ['a', 'b'], true, false, true]]);
  assert.deepEqual(await call(['--json', 'item', 'show', '--id', '7']), { code: 0, stderr: '',
    stdout: `{"ok":true,"data":{"id":"7","amounts":["${BIG}",{"nested":"1"}]}}\n` });
  assert.deepEqual(runs.map((x) => [x.ctx.json, x.ctx.yes]), [[true, false]]);
});

test('with --json an error prints its data, and only an error with data has the key', async () => {
  const argv = ['item', 'show', '--id', '1', '--fail'];
  const printed = '{"ok":false,"error":{"code":"rejected","message":"first\\nsecond"},' +
    '"data":{"rows":["1"]}}\n';
  assert.deepEqual(await call(['--json', ...argv, 'data']),
    { code: 4, stderr: '', stdout: printed });
  assert.deepEqual(await call([...argv, 'data']),
    { code: 4, stdout: '', stderr: 'safe: first\nsecond\n' });
  assert.deepEqual(await call(['--json', ...argv, 'rejected']), { code: 4, stderr: '',
    stdout: '{"ok":false,"error":{"code":"rejected","message":"failed with rejected"}}\n' });
});

test('the longest run of leading words names the command', async () => {
  await call(['item', 'show', '--id', '1']);
  assert.deepEqual(runs.map((r) => r.name), ['item show']);
  await call(['item', '--yes']);
  assert.deepEqual(runs.map((r) => r.name), ['item']);
  assert.deepEqual(await call(['-h', 'item', 'show']),
    { code: 0, stdout: `${help(REGISTRY, READ)}\n`, stderr: '' });
  assert.deepEqual(await call(['--yes', 'item']), { code: 0, stdout: 'written\n', stderr: '' });
  assert.deepEqual(runs.map((r) => r.name), ['item']);
});

test('an unknown command or a word after the command is a usage error', async () => {
  const cases: [string[], string][] = [
    [['nope'], 'unknown command: "nope"'],
    [['nope', 'more'], 'unknown command: "nope" "more"'],
    [['item show', '--id', '1'], 'unknown command: "item show"'],
    [['item show', 'extra', '--id', '1'], 'unknown command: "item show" "extra"'],
    [['item', 'show', 'extra', '--id', '1'], 'unexpected argument "extra" after "item show"'],
    [['item', 'show', '--id', '1', 'extra'], 'unexpected argument "extra" after "item show"'],
    [['item', 'extra', '--yes'], 'unexpected argument "extra" after "item"'],
    [['item', '--yes', '--', 'x'], 'unexpected argument "x" after "item"'],
  ];
  for (const [argv, message] of cases) {
    const r = await call(argv);
    const stderr = `safe: ${message}. Known commands: item show, item.\n`;
    assert.deepEqual(r, { code: 2, stdout: '', stderr }, argv.join(' '));
    assert.equal(runs.length, 0);
  }
});

test('a bad option is a usage error', async () => {
  const cases: [string[], RegExp][] = [
    [['item', 'show', '--id', '1', '--bogus'], /^safe: Unknown option '--bogus'/],
    [['item', 'show', '--id'], /^safe: Option '--id <value>' argument missing/],
    [['item', 'show', '--id', '1', '--full=yes'], /^safe: Option '--full' does not take/],
    [['item', 'show'], /^safe: missing required option: --id\n$/],
    [['--version', 'item'], /^safe: Unexpected argument 'item'/],
    [['--bogus'], /^safe: Unknown option '--bogus'/],
    [['item', 'show', '--id', '1', '--id', '2'], /^safe: option --id is given more than once\n$/],
    [['item', 'show', '--id', '1', '--full', '--full'],
      /^safe: option --full is given more than once\n$/],
    [['item', '--yes', '--yes'], /^safe: option --yes is given more than once\n$/],
  ];
  for (const [argv, stderr] of cases) {
    const r = await call(argv);
    assert.deepEqual([r.code, r.stdout, runs.length], [2, '', 0], argv.join(' '));
    assert.match(r.stderr, stderr);
  }
});

test('the ambiguous-value error of parseArgs keeps its lines; argv text stays on one line',
  async () => {
    assert.deepEqual(await call(['item', 'show', '--id', '-x']), { code: 2, stdout: '', stderr:
      "safe: Option '--id' argument is ambiguous.\nDid you forget to specify the option " +
      "argument for '--id'?\nTo specify an option argument starting with a dash use " +
      "'--id=-XYZ'.\n" });
    for (const argv of [['item', 'show', '--id', '1', '--a\nb'], ['--version', 'a\nb']]) {
      const r = await call(argv);
      assert.deepEqual([r.code, r.stderr.split('\n').length], [2, 2], r.stderr);
      assert.match(r.stderr, /'(--)?a\\nb'/);
    }
  });

test('help goes to stdout with exit 0, and the command does not run', async () => {
  assert.deepEqual(await call([]), { code: 2, stdout: '',
    stderr: `safe: missing command\n\n${help(REGISTRY)}\n` });
  for (const argv of [['--help'], ['-h']]) {
    assert.deepEqual(await call(argv), { code: 0, stdout: `${help(REGISTRY)}\n`, stderr: '' });
  }
  const show = await call(['item', 'show', '--help']);
  assert.deepEqual(show, { code: 0, stdout: `${help(REGISTRY, READ)}\n`, stderr: '' });
  const write = await call(['item', '-h', '--json']);
  assert.equal(write.code, 0);
  assert.deepEqual(JSON.parse(write.stdout), { ok: true, data: { help: help(REGISTRY, WRITE) } });
  assert.equal(runs.length, 0);
  assert.match(help(REGISTRY, WRITE),
    /This command writes\. A run with --json or without a terminal needs --yes\./);
  assert.match(help(REGISTRY),
    /--yes +Let a command that writes run with --json or without a terminal\./);
  for (const command of [undefined, ...COMMANDS]) {
    const argv = command === undefined ? ['--help'] : [...command.name.split(' '), '--help'];
    assert.deepEqual(await call(argv, false, COMMANDS),
      { code: 0, stdout: `${help(COMMANDS, command)}\n`, stderr: '' }, argv.join(' '));
  }
});

test('--version prints the version of package.json', async () => {
  const pkg: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url),
    'utf8'));
  assert.ok(pkg !== null && typeof pkg === 'object' && 'version' in pkg);
  assert.equal(VERSION, pkg.version);
  assert.deepEqual(await call(['--version']), { code: 0, stdout: `${VERSION}\n`, stderr: '' });
  assert.deepEqual(await call(['--version', '--json']),
    { code: 0, stdout: `{"ok":true,"data":{"version":"${VERSION}"}}\n`, stderr: '' });
});

test('a command that writes needs --yes with --json or without a terminal', async () => {
  const body = { ok: false, error: { code: 'refused', message: REFUSED } };
  const refused = `${JSON.stringify(body)}\n`;
  assert.deepEqual(await call(['item']), { code: 2, stdout: '', stderr: `safe: ${REFUSED}\n` });
  assert.equal(runs.length, 0);
  for (const tty of [false, true]) {
    assert.deepEqual(await call(['item', '--json'], tty), { code: 2, stdout: refused, stderr: '' });
    assert.equal(runs.length, 0);
    assert.deepEqual(await call(['item', '--json', '--yes'], tty),
      { code: 0, stdout: '{"ok":true,"data":{"written":true}}\n', stderr: '' });
  }
  assert.deepEqual(await call(['item', '--yes']), { code: 0, stdout: 'written\n', stderr: '' });
  assert.equal(runs.length, 1);
  assert.deepEqual(await call(['item'], true), { code: 0, stdout: 'written\n', stderr: '' });
  assert.deepEqual([runs.length, runs[0]?.ctx.yes], [1, false]);
});

test('the preview option of a write lifts the --yes rule; the option alone does not', async () => {
  const dry: Command = { ...WRITE, preview: 'dry', options: { dry: { type: 'boolean',
    description: 'Write nothing.' }, other: { type: 'boolean', description: 'x' } } };
  for (const tty of [false, true]) {
    assert.equal((await call(['item', '--dry', '--json'], tty, [dry])).code, 0);
    assert.equal((await call(['item', '--other', '--json'], tty, [dry])).code, 2);
  }
  assert.equal((await call(['item', '--dry'], false, [dry])).code, 0);
  assert.equal((await call(['item'], false, [dry])).code, 2);
  assert.equal(runs.length, 0);
  assert.match(help([dry], dry), /\nWith --dry it writes nothing and needs no --yes\.\n/);
  const wrong: Command[] = [{ ...dry, preview: 'json' }, { ...dry, preview: 'nope' },
    { ...dry, preview: 'tag', options: { tag: { type: 'string', description: 'x' } } }];
  for (const bad of wrong) {
    assert.deepEqual(await call(['item', '--json'], true, [bad]), { code: 5, stderr: '',
      stdout: `${JSON.stringify({ ok: false, error: { code: 'internal', message: 'internal ' +
        `error: item has the preview --${String(bad.preview)}, which is not a boolean option ` +
        'of the command' } })}\n` });
    assert.equal(runs.length, 0);
  }
});

test('Ctrl-C at a terminal prompt means no', async () => {
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  const input = new PassThrough();
  const answer = ask('q? ', input, output);
  input.write('\x03');
  assert.equal(await answer, false);
});

test('a hidden answer: raw mode, not echoed; shown: echoed; Ctrl-C or the end give null',
  async () => {
    for (const hidden of [true, false]) {
      const modes: boolean[] = [];
      const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
      let screen = '';
      output.on('data', (chunk: Buffer) => (screen += String(chunk)));
      const input: PassThrough = Object.assign(new PassThrough(), { isTTY: true,
        setRawMode: (mode: boolean) => modes.push(mode) && input });
      const answer = prompt('Key: ', input, output, hidden);
      input.end(' s3cr3t-key \r');
      assert.equal(await answer, 's3cr3t-key');
      const text = stripVTControlCharacters(screen);
      assert.deepEqual([text.slice(0, 5), text.includes('s3cr3t')], ['Key: ', !hidden], screen);
      // Raw mode; readline echoes into the muted screen. The raw output must not hold the key.
      if (hidden) assert.deepEqual([modes, screen.includes('s3cr3t')], [[true, false], false]);
    }
    for (const typed of ['abc\x03', '']) {
      const input = new PassThrough();
      const answer = prompt('Key: ', input, new PassThrough(), true);
      input.end(typed);
      assert.equal(await answer, null, JSON.stringify(typed));
    }
  });

test('text that a command writes through its Io gets the escapes of main()', async () => {
  const echo: Command = { name: 'echo', summary: 'Echo.', writes: false, options: {},
    async run(_values, ctx) {
      ctx.io.out('a\rb\x1b[2K\n');
      ctx.io.err('a\rb\x1b[2K\n');
      await ctx.io.confirm('a\rb\x1b[2K?');
      return { data: null, text: [] };
    } };
  const shown = 'a\\x0db\\x1b[2K';
  assert.deepEqual(await call(['echo'], true, [echo]),
    { code: 0, stdout: `${shown}\n`, stderr: `${shown}\n` });
  assert.deepEqual(asked, [`${shown}?`]);
});

test('a text element, a write, a question and an error message are each one line', async () => {
  const lines: Command = { name: 'lines', summary: 'Lines.', writes: false,
    options: { fail: { type: 'string', description: 'Fail with one line or with lines.' } },
    async run(values, ctx) {
      if (!ctx.json) ctx.io.out('o\tp\nq\n');
      ctx.io.err('x\ny\n');
      ctx.io.err('\tz\n\n');
      ctx.io.err('end');
      await ctx.io.confirm('q\n\t?\n');
      if (values.fail === 'one') throw new CliError('rejected', 'e\nResult: f\tg\n');
      if (values.fail === 'lines') throw new CliError('rejected', ['head', '  x\nResult: ok']);
      return { data: { text: 'a\nb' }, text: ['a\nb', 'a\tb'] };
    } };
  const stderr = 'x\\ny\n\\tz\\n\nend';
  assert.deepEqual(await call(['lines'], true, [lines]),
    { code: 0, stdout: 'o\\tp\\nq\na\\nb\na\\tb\n', stderr });
  assert.deepEqual(asked, ['q\\n\\t?\\n']);
  assert.deepEqual(await call(['lines', '--fail', 'one'], true, [lines]), { code: 4,
    stdout: 'o\\tp\\nq\n', stderr: `${stderr}safe: e\\nResult: f\\tg\\n\n` });
  assert.deepEqual(await call(['lines', '--fail', 'lines'], true, [lines]), { code: 4,
    stdout: 'o\\tp\\nq\n', stderr: `${stderr}safe: head\n  x\\nResult: ok\n` });
  assert.deepEqual(await call(['lines', '--json'], true, [lines]),
    { code: 0, stdout: '{"ok":true,"data":{"text":"a\\nb"}}\n', stderr });
  const failures: [string, string][] = [['one', 'e\nResult: f\tg\n'],
    ['lines', 'head\n  x\nResult: ok']];
  for (const [fail, message] of failures) {
    const failed = await call(['lines', '--fail', fail, '--json'], true, [lines]);
    assert.deepEqual(JSON.parse(failed.stdout),
      { ok: false, error: { code: 'rejected', message } });
  }
});

test('empty text prints nothing; --json prints undefined data as null', async () => {
  assert.deepEqual(await call(['item', 'show', '--id', 'quiet']),
    { code: 0, stdout: '', stderr: '' });
  assert.deepEqual(await call(['item', 'show', '--id', 'quiet', '--json']),
    { code: 0, stdout: '{"ok":true,"data":null}\n', stderr: '' });
});

test('a thrown error gives its exit code; any other value is internal', async () => {
  const exits = { usage: 2, refused: 2, rate_limited: 3, quota_exhausted: 3, rejected: 4,
    server_error: 5, network_error: 5, internal: 5 };
  const cases: [string, string, number, string][] = [
    ...Object.entries(exits).map(([c, exit]): [string, string, number, string] =>
      [c, c, exit, `failed with ${c}`]),
    ['plain', 'internal', 5, 'internal error: boom'],
    ['string', 'internal', 5, 'internal error: not an error'],
    ['nullproto', 'internal', 5, 'internal error: [Object: null prototype] {}'],
    ['badcode', 'internal', 5, 'internal error: cast'],
  ];
  for (const [fail, code, exit, message] of cases) {
    const argv = ['item', 'show', '--id', '1', '--fail', fail];
    assert.deepEqual(await call(argv), { code: exit, stdout: '', stderr: `safe: ${message}\n` });
    assert.deepEqual(await call([...argv, '--json']), { code: exit, stderr: '',
      stdout: `${JSON.stringify({ ok: false, error: { code, message } })}\n` });
  }
});

test('with --json, stdout holds exactly one JSON object in every case', async () => {
  const cases = [[], ['--help'], ['--version'], ['nope'], ['item'], ['item', 'show'],
    ['item', 'show', '--bogus'], ['item', 'show', '--id', '1', 'extra'],
    ['item', 'show', '--id', '1', '--fail', 'plain'], ['item', 'show', '--id', '1'],
    ['item', 'show', '--help'], ['--version', 'item']];
  const raw = [['--json', 'item', 'show', '--id'], ['item', 'show', '--id', '1', '--json=1'],
    ['--json=true', 'item', 'show', '--id', '1']];
  for (const argv of [...cases.map((c) => [...c, '--json']), ...raw]) {
    const r = await call(argv);
    assert.match(r.stdout, /^[^\n]+\n$/, argv.join(' '));
    assert.equal(r.stderr, '');
    const body: unknown = JSON.parse(r.stdout);
    assert.ok(body !== null && typeof body === 'object' && 'ok' in body);
    assert.equal(body.ok, r.code === 0, argv.join(' '));
  }
});

test('--json escapes U+2028, U+2029 and U+0085, so every line splitter sees one line', async () => {
  // Python str.splitlines() ends a line at each character of this class.
  // eslint-disable-next-line no-control-regex -- the class names the line splitters on purpose
  const oneLine = /^[^\n\v\f\r\x1c-\x1e\x85\u2028\u2029]+\n$/;
  for (const word of ['a\u2028b', 'a\u2029b', 'a\u0085b']) {
    const usage = await call([word, '--json']);
    const data = await call(['item', 'show', '--id', word, '--json']);
    for (const r of [usage, data]) assert.match(r.stdout, oneLine, JSON.stringify(word));
    assert.deepEqual(JSON.parse(usage.stdout), { ok: false, error: { code: 'usage',
      message: `unknown command: ${JSON.stringify(word)}. Known commands: item show, item.` } });
    assert.deepEqual(JSON.parse(data.stdout),
      { ok: true, data: { id: word, amounts: [`${BIG}`, { nested: '1' }] } });
  }
});

test('text output shows control and format characters as escapes; --json is lossless', async () => {
  const word = 'a\rb\x1b[2Kc\u202ed\u200be\u009bf\tg';
  const shown = 'a\\x0db\\x1b[2Kc\\u202ed\\u200be\\x9bf\\tg';
  const leftover = (w: string) =>
    `unexpected argument "${w}" after "item show". Known commands: item show, item.`;
  assert.deepEqual(await call(['item', 'show', '--id', word]),
    { code: 0, stdout: `id ${shown}\nsecond line\n`, stderr: '' });
  assert.deepEqual(await call(['item', 'show', word, '--id', '1']),
    { code: 2, stdout: '', stderr: `safe: ${leftover(shown)}\n` });
  const data = await call(['item', 'show', '--id', word, '--json']);
  const usage = await call(['item', 'show', word, '--id', '1', '--json']);
  // eslint-disable-next-line no-control-regex -- the escapes must remove these characters
  for (const r of [data, usage]) assert.doesNotMatch(r.stdout, /[\r\x1b\u202e\u200b\x9b\t]/);
  assert.deepEqual(JSON.parse(data.stdout),
    { ok: true, data: { id: word, amounts: [`${BIG}`, { nested: '1' }] } });
  assert.deepEqual(JSON.parse(usage.stdout),
    { ok: false, error: { code: 'usage', message: leftover(word) } });
});

test('each end of each unsafe range is escaped in text and lossless in JSON', async () => {
  // [code point, its text escape]; null marks a neighbour outside the ranges, which stays.
  const cases: [number, string | null][] = [
    [0x00, '\\x00'], [0x08, '\\x08'], [0x0b, '\\x0b'], [0x1f, '\\x1f'], [0x7f, '\\x7f'],
    [0x80, '\\x80'], [0x9f, '\\x9f'], [0x061c, '\\u061c'], [0x200b, '\\u200b'],
    [0x200f, '\\u200f'], [0x2028, '\\u2028'], [0x2029, '\\u2029'], [0x202a, '\\u202a'],
    [0x202e, '\\u202e'], [0x2060, '\\u2060'], [0x2064, '\\u2064'], [0x2066, '\\u2066'],
    [0x2069, '\\u2069'], [0xfeff, '\\ufeff'], [0x09, '\\t'], [0x0a, '\\n'],
    ...[0x20, 0x7e, 0xa0, 0x061b, 0x061d, 0x200a, 0x2010, 0x2027, 0x202f, 0x205f,
      0x2065, 0x206a, 0xfefe, 0xff00].map((cp): [number, null] => [cp, null]),
  ];
  for (const [cp, escape] of cases) {
    const s = String.fromCharCode(cp);
    const label = `U+${cp.toString(16).padStart(4, '0')}`;
    const text = await call(['item', 'show', '--id', s]);
    assert.equal(text.stdout, `id ${escape ?? s}\nsecond line\n`, label);
    const json = await call(['item', 'show', '--id', s, '--json']);
    if (escape !== null) assert.equal(json.stdout.slice(0, -1).includes(s), false, label);
    assert.deepEqual(JSON.parse(json.stdout),
      { ok: true, data: { id: s, amounts: [`${BIG}`, { nested: '1' }] } }, label);
  }
});

test('a bad option table is an internal error, and the command does not run', async () => {
  for (const name of ['json', 'yes', 'help', 'version']) {
    const clash: Command = { ...WRITE, options: { [name]: { type: 'string', description: 'x' } } };
    assert.deepEqual(await call(['item'], true, [clash]), { code: 5, stdout: '',
      stderr: `safe: internal error: item has the option --${name}, which is a global option\n` });
    assert.equal(runs.length, 0);
  }
  const broken: Command = { ...WRITE,
    options: { n: { type: 'number' as never, description: 'x' } } };
  const r = await call(['item'], true, [broken]);
  assert.deepEqual([r.code, r.stdout, runs.length], [5, '', 0]);
  assert.match(r.stderr, /^safe: internal error: /);
  const loose: Command = { ...WRITE,
    options: { n: { type: 'string', description: 'x', multiple: undefined } } };
  assert.equal((await call(['item', '--n', 'a'], true, [loose])).code, 0);
});

test('the Io of the process takes isTTY from stdin, not from stdout', () => {
  const saved = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
  const stderr = process.stderr.isTTY;
  try {
    for (const tty of [true, false]) {
      Object.assign(process.stdin, { isTTY: tty });
      Object.assign(process.stdout, { isTTY: !tty });
      Object.assign(process.stderr, { isTTY: true });
      assert.equal(processIo().isTTY, tty);
    }
  } finally {
    Object.assign(process.stdin, { isTTY: saved.stdin });
    Object.assign(process.stdout, { isTTY: saved.stdout });
    Object.assign(process.stderr, { isTTY: stderr });
  }
});

const opt = (name: string, type: string, required = false, multiple = false) =>
  ({ name, type, required, multiple, description: 'string' });

function expectedReadAndOpsCommands() {
  return [
    { name: 'status', summary: 'string', writes: false, preview: null, options: [
      opt('safe', 'string', true), opt('chains', 'string')] },
    { name: 'brief', summary: 'string', writes: false, preview: null, options: [
      opt('safe', 'string', true), opt('chain', 'string'), opt('chains', 'string'),
      opt('simulate', 'boolean'), opt('limit', 'string')] },
    { name: 'prepare', summary: 'string', writes: false, preview: null, options: [
      opt('intent', 'string', true), opt('policy', 'string'), opt('rpc-url', 'string'),
      opt('skip-simulation', 'boolean')] },
    { name: 'queue', summary: 'string', writes: false, preview: null, options: [
      opt('safe', 'string', true), opt('chain', 'string'), opt('chains', 'string'),
      opt('hash', 'string'), opt('simulate', 'boolean'), opt('rpc-url', 'string')] },
    { name: 'balances', summary: 'string', writes: false, preview: null, options: [
      opt('safe', 'string', true), opt('chain', 'string'), opt('chains', 'string'),
      opt('trusted', 'boolean'), opt('include-spam', 'boolean'), opt('limit', 'string')] },
    { name: 'history', summary: 'string', writes: false, preview: null, options: [
      opt('safe', 'string', true), opt('chain', 'string', true), opt('limit', 'string'),
      opt('offset', 'string'), opt('type', 'string')] },
    { name: 'owner safes', summary: 'string', writes: false, preview: null, options: [
      opt('owner', 'string', true), opt('chain', 'string'), opt('chains', 'string')] },
    { name: 'messages', summary: 'string', writes: false, preview: null, options: [
      opt('safe', 'string', true), opt('chain', 'string', true), opt('hash', 'string'),
      opt('limit', 'string')] },
    { name: 'export setup', summary: 'string', writes: false, preview: null, options: [
      opt('safe', 'string', true), opt('chains', 'string'), opt('out', 'string')] },
    { name: 'setup verify', summary: 'string', writes: false, preview: null, options: [
      opt('spec', 'string', true), opt('chains', 'string')] },
    { name: 'setup sync', summary: 'string', writes: false, preview: null, options: [
      opt('spec', 'string'), opt('safe', 'string'), opt('from-chain', 'string'),
      opt('chains', 'string'), opt('out-dir', 'string')] },
    { name: 'label set', summary: 'string', writes: false, preview: null, options: [
      opt('address', 'string', true), opt('name', 'string', true)] },
    { name: 'label remove', summary: 'string', writes: false, preview: null, options: [
      opt('address', 'string', true)] },
    { name: 'label list', summary: 'string', writes: false, preview: null, options: [] },
    { name: 'profile add', summary: 'string', writes: false, preview: null, options: [
      opt('name', 'string', true), opt('safe', 'string', true),
      opt('description', 'string')] },
    { name: 'profile use', summary: 'string', writes: false, preview: null, options: [
      opt('name', 'string'), opt('clear', 'boolean')] },
    { name: 'profile remove', summary: 'string', writes: false, preview: null, options: [
      opt('name', 'string', true)] },
    { name: 'profile list', summary: 'string', writes: false, preview: null, options: [] },
    { name: 'mcp', summary: 'string', writes: false, preview: null, options: [
      opt('allow-writes', 'boolean'), opt('all-tools', 'boolean')] },
  ];
}

function expectedCommands() {
  const option = opt;
  const propose = ['chain', 'chains', 'safe', 'to', 'value', 'data', 'swap-owner', 'add-owner',
    'remove-owner', 'threshold', 'from-file', 'note', 'nonce', 'key-file', 'key-ref',
    'key-keychain', 'passphrase-stdin', 'delegatecall', 'allow-safe-changes', 'dry-run',
    'expect-hash', 'expect-plan', 'policy', 'approval-token'].map((name) =>
    option(name, ['passphrase-stdin', 'delegatecall', 'allow-safe-changes', 'dry-run']
      .includes(name) ? 'boolean'
      : 'string', ['safe', 'note'].includes(name), name === 'from-file'));
  const proposer = (name: string, writes: boolean, names: string[]) => ({ name: `proposer ${name}`,
    summary: 'string', writes, preview: null, options: names.map((o) => option(o,
      ['all-chains', 'passphrase-stdin'].includes(o) ? 'boolean' : 'string',
      ['chain', 'safe', 'delegator', 'signature'].includes(o))) });
  const scope = ['chain', 'safe'];
  const keySrc = ['key-file', 'key-ref', 'key-keychain', 'passphrase-stdin'];
  return [
    { name: 'manifest', summary: 'string', writes: false, preview: null, options: [] },
    { name: 'init', summary: 'string', writes: false, preview: null,
      options: [option('api-key-stdin', 'boolean'), option('safe', 'string'),
        option('web', 'boolean'), option('no-open', 'boolean'),
        option('from-clipboard', 'boolean'), option('api-key-ref', 'string'),
        option('api-key-keychain', 'string')] },
    { name: 'auth status', summary: 'string', writes: false, preview: null,
      options: [option('check-quota', 'boolean')] },
    { name: 'tx propose', summary: 'string', writes: true, preview: 'dry-run', options: propose },
    { name: 'proposer new-key', summary: 'string', writes: false, preview: null, options: [
      option('out', 'string'), option('encrypt', 'boolean'),
      option('passphrase-stdin', 'boolean'), option('keychain', 'string'),
      option('onepassword', 'string')] },
    { name: 'proposer key-migrate', summary: 'string', writes: false, preview: null, options: [
      option('from-file', 'string', true), option('to-encrypted', 'string'),
      option('to-keychain', 'string'), option('to-onepassword', 'string'),
      option('passphrase-stdin', 'boolean'), option('shred-source', 'boolean')] },
    proposer('typed-data', false, [...scope, ...keySrc, 'delegate', 'all-chains']),
    proposer('add', true, [...scope, ...keySrc, 'delegate', 'all-chains', 'delegator',
      'signature', 'label']),
    proposer('list', false, [...scope, 'delegate']),
    proposer('remove', true, [...scope, ...keySrc, 'all-chains', 'delegator']),
    { name: 'proposer setup', summary: 'string', writes: true, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string'), option('all-chains', 'boolean'),
      option('no-open', 'boolean'), option('label', 'string')] },
    { name: 'tx build', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true),
      option('from-file', 'string', true), option('rpc-url', 'string')] },
    { name: 'tx owner', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true), option('swap', 'string'),
      option('add', 'string'), option('remove', 'string'), option('threshold', 'string'),
      option('rpc-url', 'string')] },
    { name: 'tx simulate', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true),
      option('to', 'string', true), option('value', 'string'), option('data', 'string'),
      option('delegatecall', 'boolean'), option('check-guard', 'boolean'),
      option('pinpoint-batch', 'boolean'), option('rpc-url', 'string')] },
    { name: 'tx decode', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('to', 'string'), option('value', 'string'),
      option('data', 'string'), option('delegatecall', 'boolean'), option('from-file', 'string'),
      option('safe', 'string')] },
    { name: 'tx verify', summary: 'string', writes: false, preview: null, options: [
      option('url', 'string'), option('chain', 'string'), option('safe', 'string'),
      option('hash', 'string'), option('expect-to', 'string'), option('expect-value', 'string'),
      option('expect-data', 'string'), option('expect-nonce', 'string')] },
    { name: 'tx reject', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true),
      option('nonce', 'string', true)] },
    { name: 'tx transfer', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true), option('to', 'string'),
      option('amount', 'string'), option('token', 'string'), option('batch', 'string'),
      option('out', 'string'), option('skip-balance-check', 'boolean'),
      option('rpc-url', 'string')] },
    { name: 'tx swap', summary: 'string', writes: true, preview: 'dry-run', options: [
      option('chain', 'string', true), option('safe', 'string', true),
      option('sell', 'string', true), option('buy', 'string', true),
      option('amount', 'string', true), option('slippage', 'string'), option('note', 'string'),
      option('nonce', 'string'), option('policy', 'string'), option('approval-token', 'string'),
      option('expect-hash', 'string'), option('rpc-url', 'string'), option('out', 'string'),
      option('dry-run', 'boolean')] },
    { name: 'tx module', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true), option('rpc-url', 'string'),
      option('enable', 'string'), option('disable', 'string')] },
    { name: 'tx guard', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true), option('rpc-url', 'string'),
      option('set', 'string'), option('remove', 'boolean'), option('module-guard', 'boolean')] },
    { name: 'tx fallback', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true), option('rpc-url', 'string'),
      option('set', 'string'), option('remove', 'boolean')] },
    { name: 'tx approve-hash', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true),
      option('owner-safe', 'string', true), option('hash', 'string', true)] },
    { name: 'tx approve-plan', summary: 'string', writes: false, preview: null, options: [
      option('chain', 'string', true), option('safe', 'string', true),
      option('hash', 'string', true), option('nonce', 'string', true),
      option('policy-digest', 'string'), option('ttl-seconds', 'string')] },
    { name: 'policy check', summary: 'string', writes: false, preview: null, options: [
      option('policy', 'string', true), option('chain', 'string', true),
      option('safe', 'string', true), option('to', 'string'), option('value', 'string'),
      option('data', 'string'), option('delegatecall', 'boolean'), option('from-file', 'string')] },
    ...expectedReadAndOpsCommands(),
  ];
}

test('safe manifest describes the commands, options and codes', async () => {
  const r = await call(['manifest'], false, COMMANDS);
  assert.deepEqual([r.code, r.stderr], [0, '']);
  assert.equal(r.stdout, `${JSON.stringify(manifest(COMMANDS), null, 2)}\n`);
  const option = (name: string, type: string, required = false, multiple = false) =>
    ({ name, type, required, multiple, description: 'string' });
  assert.deepEqual(contract(r.stdout), { ...HEAD, commands: expectedCommands() });
  const j = await call(['manifest', '--json'], false, COMMANDS);
  assert.deepEqual(JSON.parse(j.stdout), { ok: true, data: manifest(COMMANDS) });
  assert.deepEqual(contract(JSON.stringify(manifest(REGISTRY))), { ...HEAD, commands: [
    { name: 'item show', summary: 'string', writes: false, preview: null, options: [
      option('id', 'string', true), option('tag', 'string', false, true),
      option('full', 'boolean'), option('fail', 'string')] },
    { name: 'item', summary: 'string', writes: true, preview: null, options: [] },
  ] });
});

test('help and the manifest name the same commands and options', () => {
  for (const commands of [REGISTRY, COMMANDS]) {
    // manifest() returns unknown by contract; the manifest test pins this shape.
    const m = manifest(commands) as Shape;
    const top = help(commands);
    for (const o of m.globalOptions) assert.ok(top.includes(`--${o.name}`), o.name);
    for (const c of m.commands) {
      assert.ok(top.split('\n').some((line) => line.startsWith(`  ${c.name}  `)), c.name);
      const command = commands.find((x) => x.name === c.name);
      const text = help(commands, command);
      for (const o of [...c.options, ...m.globalOptions]) {
        assert.ok(text.includes(`--${o.name}`), `${c.name} --${o.name}`);
      }
    }
  }
});

test('node src/cli.ts sets the exit code and prints one JSON line', () => {
  const run = (args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30_000 });
  const ok = run(['manifest', '--json']);
  assert.equal(ok.stdout, `${JSON.stringify({ ok: true, data: manifest(COMMANDS) })}\n`);
  assert.equal(ok.status, 0);
  const bad = run(['nope', '--json']);
  assert.equal(bad.stdout, '{"ok":false,"error":{"code":"usage",' +
    '"message":"unknown command: \\"nope\\". Known commands: manifest, init, auth status, ' +
    'tx propose, proposer new-key, proposer key-migrate, proposer typed-data, proposer add, ' +
    'proposer list, proposer remove, proposer setup, tx build, tx owner, tx simulate, tx decode, ' +
    'tx verify, tx reject, tx transfer, tx swap, tx module, tx guard, tx fallback, ' +
    'tx approve-hash, ' +
    'tx approve-plan, policy check, status, brief, prepare, queue, balances, history, ' +
    'owner safes, messages, export setup, setup verify, setup sync, label set, label remove, ' +
    'label list, profile add, profile use, profile remove, profile list, mcp."}}\n');
  assert.equal(bad.status, 2);
});

test('a reader that closes stdout early does not fail the run', async () => {
  const child = spawn(process.execPath, [CLI, 'manifest'], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.destroy();
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += String(chunk)));
  const [code] = (await once(child, 'close')) as [number | null];
  assert.deepEqual([code, stderr], [0, '']);
});
