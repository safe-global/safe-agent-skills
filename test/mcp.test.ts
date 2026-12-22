import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, main } from '../src/cli.ts';
import type { Command, Context, Values } from '../src/cli.ts';
import { CliError } from '../src/errors.ts';
import { identity } from '../src/identity.ts';
import { mcpCommand, parseRpcs, serve } from '../src/mcp.ts';

type Message = { id?: number | string; result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown } };
type Tool = { name: string; inputSchema: { properties: Record<string, unknown>;
  required: string[] }; annotations: { readOnlyHint: boolean } };

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const META = 'io.modelcontextprotocol/';
const MODERN = { [`${META}protocolVersion`]: '2026-07-28',
  [`${META}clientInfo`]: { name: 'claude-code', version: '1' }, [`${META}clientCapabilities`]: {} };

let seen: { values: Values; ctx: Context }[] = [];
let answer: (values: Values, ctx: Context) => Promise<unknown> = () => Promise.resolve('done');
const option = (more = {}) => ({ type: 'string', description: 'd', ...more }) as const;
const command = (name: string, more: Partial<Command> = {}): Command => ({ name, writes: false,
  summary: `Does ${name}.`, options: {}, agent: true, ...more,
  run: async (values, ctx) => {
    seen.push({ values, ctx });
    return { data: await answer(values, ctx), text: [] };
  } });
const TOY = [command('tx look', { options: { safe: option({ required: true }),
  to: option({ required: true }), deep: { type: 'boolean', description: 'd' },
  url: option({ userOnly: true }) } }), command('hidden', { agent: false }),
command('send', { writes: true })];

/** A session with the server in this process: ask() sends a request and gives its reply. */
function session(commands: Command[] = TOY, settings: Parameters<typeof serve>[4] = {}) {
  seen = [];
  answer = () => Promise.resolve('done');
  const input = new PassThrough();
  const replies: Message[] = [];
  const news = new EventTarget();
  const ended = serve(input, (text) => {
    assert.match(text, /^[^\n]+\n$/);
    replies.push(JSON.parse(text) as Message);
    news.dispatchEvent(new Event('reply'));
  }, commands, (argv, io, signal) => main(argv, commands, io, signal), settings);
  const next = async (count: number) => {
    while (replies.length < count) await once(news, 'reply');
    return replies[count - 1];
  };
  const raw = (text: string | Buffer) => { input.write(text); };
  const notify = (method: string, params = {}) => {
    raw(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
  let id = 0;
  const ask = async (method: string, params: object = {}) => {
    const count = replies.length + 1;
    raw(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    const reply = await next(count);
    assert.equal(reply?.id, id);
    return reply;
  };
  const call = async (name: string, args: unknown = {}) => {
    const { result, error } = await ask('tools/call', { name, arguments: args });
    const content = (result?.content ?? []) as { type: string; text: string }[];
    return { error, isError: result?.isError, texts: content.map((c) => c.text) };
  };
  const end = async () => {
    input.end();
    await ended;
  };
  return { ask, call, raw, notify, next, replies, end };
}

test('an agent gets exactly these tools and arguments, and none that writes', async () => {
  const s = session(COMMANDS);
  const { result } = await s.ask('tools/list');
  const tools = result?.tools as Tool[];
  assert.deepEqual(Object.fromEntries(tools.map((tool) =>
    [tool.name, [Object.keys(tool.inputSchema.properties), tool.inputSchema.required]])), {
    safe_status: [['safe', 'chains'], []],
    safe_auth_status: [['check-quota'], []],
    safe_tx_build: [['chain', 'safe', 'batch'], ['chain']],
    safe_tx_simulate: [['chain', 'safe', 'to', 'value', 'data', 'delegatecall', 'check-guard',
      'pinpoint-batch', 'diff'], ['chain', 'to']],
    safe_tx_owner: [['chain', 'safe', 'swap', 'add', 'remove', 'threshold'], ['chain']],
  });
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  for (const name of ['safe_init', 'safe_mcp', 'safe_manifest', 'init', '', 7]) {
    const { error } = await s.ask('tools/call', { name, arguments: {} });
    assert.deepEqual([error?.code, error?.message], [-32602, 'unknown tool']);
  }
  for (const [name, args, said] of [['tx_simulate', { 'rpc-url': 'http://127.0.0.1' }, 'rpc-url'],
    ['tx_build', { 'from-file': '/etc/passwd' }, 'from-file'], ['status', { yes: true }, 'yes'],
    ['tx_owner', { __proto__x: 1 }, '__proto__x']] as const) {
    assert.deepEqual(await s.call(`safe_${name}`, args),
      { error: undefined, isError: true, texts: [`unknown argument: "${said}"`] });
  }
  await s.end();
});

test('a call runs the command with its values; a value never becomes an option', async () => {
  const s = session();
  answer = (_values, { io }) => {
    io.err('safe: warning: look twice\n');
    return Promise.resolve({ wei: 5n });
  };
  const args = { safe: '--yes', to: '--deep=x y\n"z"', deep: false };
  assert.deepEqual(await s.call('safe_tx_look', args), { error: undefined, isError: false,
    texts: ['{"ok":true,"data":{"wei":"5"}}', 'safe: warning: look twice'] });
  const { values, ctx } = seen[0] ?? {};
  assert.deepEqual({ ...values }, { json: true, safe: '--yes', to: '--deep=x y\n"z"' });
  assert.deepEqual([ctx?.yes, ctx?.io.isTTY, await ctx?.io.confirm('?')], [false, false, false]);

  const refused = await s.call('safe_tx_look', { safe: 'a' });
  assert.deepEqual([refused.isError, JSON.parse(refused.texts[0] ?? '')], [true, { ok: false,
    error: { code: 'usage', message: 'missing required option: --to' } }]);
  assert.deepEqual((await s.call('safe_tx_look', { to: 5 })).texts, ['to must be a string']);
  assert.deepEqual((await s.call('safe_tx_look', { deep: 'true' })).texts,
    ['deep must be a boolean']);
  assert.equal((await s.call('safe_tx_look', ['a'])).error?.code, -32602);
  assert.equal(seen.length, 1);
  await s.end();
});

test('clients with a handshake and clients without one both work', async () => {
  const s = session();
  for (const [asked, given] of [['2025-11-25', '2025-11-25'], ['2024-11-05', '2024-11-05'],
    ['2030-01-01', '2025-11-25'], [undefined, '2025-11-25']]) {
    const { result } = await s.ask('initialize', { protocolVersion: asked, capabilities: {},
      clientInfo: { name: 'Cursor', version: '1' } });
    assert.deepEqual([result?.protocolVersion, result?.capabilities], [given, { tools: {} }]);
    assert.match(String(result?.instructions), /No tool signs/);
  }
  assert.match(identity('cli', false).userAgent, /; mcp; cursor\)$/);
  s.notify('notifications/initialized');
  assert.equal((await s.ask('ping')).error, undefined);

  const { result } = await s.ask('server/discover', { _meta: MODERN });
  assert.deepEqual([result?.supportedVersions, result?.resultType, result?.cacheScope],
    [['2026-07-28'], 'complete', 'public']);
  assert.match(identity('cli', false).userAgent, /; mcp; claude\)$/);
  const { result: list } = await s.ask('tools/list', { _meta: MODERN });
  assert.deepEqual(((list?.tools ?? []) as Tool[]).map((tool) => tool.name), ['safe_tx_look']);
  assert.ok(Number(list?.ttlMs) > 0);
  const newer = await s.ask('tools/list',
    { _meta: { ...MODERN, [`${META}protocolVersion`]: '2027-01-01' } });
  assert.deepEqual(newer.error, { code: -32022, message: 'Unsupported protocol version',
    data: { supported: ['2026-07-28'], requested: '2027-01-01' } });
  assert.equal((await s.ask('resources/list')).error?.code, -32601);
  await s.end();
  assert.doesNotMatch(identity('cli', false).userAgent, /mcp/);
});

test('a message that is not valid gets an error, and the next one still works', async () => {
  const s = session();
  s.raw('{bad\n\n[]\n{"jsonrpc":"2.0","id":null,"method":"ping"}\n{"id":4,"method":"ping"}\n');
  s.raw(`"${'a'.repeat(4 * 1024 * 1024)}`);
  s.raw('still the same line"\n');
  await s.next(5);
  assert.deepEqual(s.replies.map((r) => [r.id, r.error?.code]), [[undefined, -32700],
    [undefined, -32600], [undefined, -32600], [4, -32600], [undefined, -32600]]);
  // A character of several bytes can come in two chunks.
  const line = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 'x', method: 'tools/call',
    params: { name: 'safe_tx_look', arguments: { safe: 'é', to: '€' } } })}\n`);
  const cut = line.indexOf('€') + 1;
  s.raw(line.subarray(0, cut));
  await new Promise((resolve) => { setImmediate(resolve); });
  s.raw(line.subarray(cut));
  assert.equal((await s.next(6))?.id, 'x');
  assert.equal(seen[0]?.values.to, '€');
  await s.end();
});

const untilAborted = (signal: AbortSignal | undefined) => new Promise<never>((_, reject) => {
  signal?.addEventListener('abort', () => { reject(new Error('stopped')); });
});

test('a cancelled call stops and gets no reply; the end of the input stops the rest', async () => {
  const s = session();
  answer = (_values, { signal }) => untilAborted(signal);
  const start = (id: number) => {
    s.raw(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'safe_tx_look', arguments: { safe: 'a', to: 'b' } } })}\n`);
  };
  for (let id = 100; id < 116; id++) start(id);
  start(100);
  start(200);
  await s.next(2);
  assert.deepEqual(s.replies.map((r) => [r.id, r.error?.code, r.result?.isError]),
    [[100, -32600, undefined], [200, undefined, true]]);
  s.notify('notifications/cancelled', { requestId: 100 });
  s.notify('notifications/cancelled', { requestId: 'unknown' });
  await s.ask('ping');
  assert.deepEqual(seen.map(({ ctx }) => ctx.signal?.aborted).filter(Boolean), [true]);
  await s.end();
  assert.equal(seen.every(({ ctx }) => ctx.signal?.aborted), true);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(s.replies.length, 3);
});

test('a call that takes too long gets a result, and its command is stopped', async () => {
  const s = session(TOY, { deadlineMs: 20 });
  answer = (_values, { signal }) => untilAborted(signal);
  const { isError, texts } = await s.call('safe_tx_look', { safe: 'a', to: 'b' });
  assert.deepEqual([isError, texts], [true,
    ['no answer in 20 ms. Ask for less, for example fewer chains, or try again.']]);
  assert.equal(seen[0]?.ctx.signal?.aborted, true);
  await s.end();
});

test('a call uses the RPC that the user chose for its chain, and only there', async () => {
  const look = command('look', { options: { chain: option(), 'rpc-url': option({ userOnly: true }) } });
  const rpcs = parseRpcs(['sep=https://rpc.example/?a=b', 'gno=http://127.0.0.1:8545']);
  const s = session([look, command('far', { options: { chain: option() } })], { rpcs });
  for (const args of [{ chain: 'sep' }, { chain: 'eth' }, {}]) await s.call('safe_look', args);
  await s.call('safe_far', { chain: 'sep' });
  assert.deepEqual(seen.map(({ values }) => values['rpc-url']),
    ['https://rpc.example/?a=b', undefined, undefined, undefined]);
  await s.end();
  for (const pairs of [['https://key.example'], ['nochain=https://rpc.example'],
    ['sep=ftp://key.example'], ['sep=https://u:key@example.com'], ['sep=https://a.b', 'sep=https://key.c']]) {
    assert.throws(() => parseRpcs(pairs), (error: unknown) =>
      error instanceof CliError && error.code === 'usage' && !error.message.includes('key'));
  }
});

test('safe mcp serves a client over its pipes and ends when the input ends', async (t) => {
  const child = spawn(process.execPath, [CLI, 'mcp'], { stdio: 'pipe',
    env: { ...process.env, SAFE_API_KEY: 'k' } });
  t.after(() => { child.kill(); });
  const out: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk.toString()));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'safe_auth_status', arguments: {} } })}\n`);
  while (!out.join('').endsWith('\n')) await once(child.stdout, 'data');
  const { result } = JSON.parse(out.join('')) as Message;
  assert.match(JSON.stringify(result?.content), /SAFE_API_KEY/);
  child.stdin.end();
  assert.deepEqual(await once(child, 'close'), [0, null]);
});

test('safe mcp refuses --json, and a terminal has no client', async () => {
  const mcp = mcpCommand(() => [], () => Promise.resolve(0));
  const io = { out: () => {}, err: () => {}, isTTY: true, confirm: () => Promise.resolve(false) };
  await assert.rejects(mcp.run({}, { io, json: true, yes: false }), { code: 'usage' });
});
