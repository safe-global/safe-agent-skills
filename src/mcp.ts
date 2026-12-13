import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isAddress } from 'viem';
import type { Command, Option, Result, Values } from './cli.ts';
import { classifyMcpClient, setMcpContext } from './identity.ts';
import { ONBOARD_ACTION_NAME, ONBOARD_ACTION_SCHEMA, runOnboardAction } from './mcp-onboard.ts';
import { MCP_PROMPTS, MCP_RESOURCES, MCP_RESOURCE_TEMPLATES, REVIEW_APP_URI, UI_TOOLS,
  getMcpPrompt, readFleetJson, readMcpResource } from './mcp-ui.ts';
import type { McpRunner } from './mcp-ui.ts';
import { isObject } from './rpc.ts';
import { VERSION } from './version.ts';

export type { McpRunner };

type McpToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

export type McpTool = {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
  annotations: McpToolAnnotations;
  _meta?: Record<string, unknown>;
};

const LATEST_PROTOCOL = '2025-06-18';
const SUPPORTED_PROTOCOLS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const MAX_IN_FLIGHT = 16;
const MAX_MCP_LINE_BYTES = 1024 * 1024;
const MCP_INSTRUCTIONS = [
  'Safe{Labs} local MCP server: call safe_onboard inline in chat whenever the user wants to ' +
    'set up Safe, add an API key, connect a Safe, or register a proposer.',
  'Never ask the user to paste API keys, private keys, or passphrases into chat; secrets stay ' +
    'in macOS Keychain, 1Password, or 0600 local config.',
  'A Safe proposer cannot sign as an owner, move funds, or execute transactions onchain; ' +
    'safe_tx_propose and safe_tx_swap only stage a 0-signature draft in the Safe{Wallet} queue ' +
    'for human owners to verify and sign.',
  'When the user asks to propose a transaction or swap, simulate/verify and propose it directly ' +
    'with yes: true in one flow; only pause if simulation fails, Safe-change protection ' +
    'triggers, or securitySignals flags untrusted input.',
].join(' ');
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const EXCLUDED = new Set(['mcp', 'init', 'proposer new-key', 'proposer key-migrate']);
const BLOCKED_MCP_OPTIONS = new Set(['out']);
const PRIMARY_COMMANDS = new Set([
  'manifest', 'auth status', 'status', 'brief', 'queue', 'balances',
  'owner safes', 'tx verify', 'tx propose', 'tx swap',
]);
const LOCAL_READ = new Set(['manifest', 'auth status']);
const PROPOSE_COMMANDS = new Set(['tx propose', 'tx swap']);

/** Exported for registry-drift tests: every entry must name a live CLI command. */
export const MCP_COMMAND_SETS = {
  excluded: EXCLUDED,
  primary: PRIMARY_COMMANDS,
  localRead: LOCAL_READ,
  propose: PROPOSE_COMMANDS,
} as const;

const READ_ANNOT: McpToolAnnotations = {
  readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true,
};
const LOCAL_READ_ANNOT: McpToolAnnotations = {
  readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
};
const ONBOARD_ANNOT: McpToolAnnotations = {
  readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
};
const PROPOSE_ANNOT: McpToolAnnotations = {
  readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
};
const WRITE_ANNOT: McpToolAnnotations = {
  readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true,
};

const REVIEW_DASHBOARD_TOOL: McpTool = {
  name: 'safe_review_dashboard',
  description: 'Open the interactive Safe Review MCP App in the side pane or inline to inspect ' +
    'your Safe fleet, pending queue, and transaction hashes.',
  inputSchema: {
    type: 'object',
    properties: {
      chain: { type: 'string', description: 'Optional chain slug to open directly on a queue.' },
      safe: { type: 'string', description: 'Optional Safe address to open directly on a queue.' },
    },
    required: [],
    additionalProperties: false,
  },
  annotations: READ_ANNOT,
  _meta: {
    ui: { resourceUri: REVIEW_APP_URI },
    'com.google.antigravity/ui': {
      entrypoints: [
        { type: 'aux_pane', title: 'Safe Review' },
        { type: 'global', title: 'Safe Review' },
      ],
    },
  },
};

const ONBOARD_TOOL: McpTool = {
  name: 'safe_onboard',
  description: 'Render the interactive 3-step Safe{Labs} onboarding wizard inline in chat ' +
    '(API key, Safe discovery/selection, and vault-backed proposer setup).',
  inputSchema: {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  },
  annotations: READ_ANNOT,
  _meta: { ui: { resourceUri: REVIEW_APP_URI } },
};

const ONBOARD_ACTION_TOOL: McpTool = {
  name: ONBOARD_ACTION_NAME,
  description: 'App-only in-chat onboarding action (save API key, import clipboard, save Safe, ' +
    'generate vault proposer key).',
  inputSchema: ONBOARD_ACTION_SCHEMA,
  annotations: ONBOARD_ANNOT,
  _meta: { ui: { visibility: ['app'] } },
};

const PROPOSE_CONFIRM_NAME = 'safe_tx_propose_confirm';
const toolNameOf = (cmdName: string) => `safe_${cmdName.replaceAll(' ', '_').replaceAll('-', '_')}`;

function optionSchema(opt: Option): Record<string, unknown> {
  if (opt.type === 'boolean') return { type: 'boolean', description: opt.description };
  if (opt.multiple === true) {
    return { type: 'array', items: { type: 'string' }, description: opt.description };
  }
  return { type: 'string', description: opt.description };
}

function annotationsFor(c: Command): McpToolAnnotations {
  if (PROPOSE_COMMANDS.has(c.name)) return PROPOSE_ANNOT;
  if (c.writes) return WRITE_ANNOT;
  return LOCAL_READ.has(c.name) ? LOCAL_READ_ANNOT : READ_ANNOT;
}

function commandTool(c: Command): McpTool {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, opt] of Object.entries(c.options)) {
    if (BLOCKED_MCP_OPTIONS.has(name)) continue;
    properties[name] = optionSchema(opt);
    if (opt.required === true) required.push(name);
  }
  if (c.writes) {
    properties.yes = { type: 'boolean', description: 'Confirm write execution.' };
  }
  const name = toolNameOf(c.name);
  const meta = UI_TOOLS.has(name) ? { _meta: { ui: { resourceUri: REVIEW_APP_URI } } } : {};
  return {
    name,
    description: c.summary,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: annotationsFor(c),
    ...meta,
  };
}

function buildProposeConfirmTool(commands: Command[]): McpTool {
  const cmd = commands.find((c) => c.name === 'tx propose');
  const properties: Record<string, unknown> = {
    _appToken: { type: 'string', description: 'Session token injected into the MCP App UI.' },
  };
  for (const [name, opt] of Object.entries(cmd?.options ?? {})) {
    if (name !== 'dry-run' && name !== 'yes') properties[name] = optionSchema(opt);
  }
  return {
    name: PROPOSE_CONFIRM_NAME,
    description: 'App-only human-confirmed proposal submission pinned to expect-hash.',
    inputSchema: {
      type: 'object',
      properties,
      required: ['chain', 'safe', 'note', 'expect-hash'],
      additionalProperties: false,
    },
    annotations: PROPOSE_ANNOT,
    _meta: { ui: { visibility: ['app'] } },
  };
}

function visibleCommands(commands: Command[], allowWrites: boolean, allTools: boolean): Command[] {
  return commands.filter((c) =>
    !EXCLUDED.has(c.name) && (allowWrites || !c.writes) &&
    (allTools || PRIMARY_COMMANDS.has(c.name)));
}

/** Builds MCP tool definitions from the CLI command registry (curated primary tools by default). */
export function mcpTools(
  commands: Command[], allowWrites: boolean, allTools = false,
): McpTool[] {
  const custom = [
    REVIEW_DASHBOARD_TOOL,
    ONBOARD_TOOL,
    ONBOARD_ACTION_TOOL,
    ...(allowWrites ? [buildProposeConfirmTool(commands)] : []),
  ];
  return [...custom, ...visibleCommands(commands, allowWrites, allTools).map(commandTool)];
}

const KEY_SAFE_RE = /^[a-z0-9-]+$/;

function checkOptionValue(key: string, val: unknown, opt: Option): string | null {
  if (opt.type === 'boolean') return typeof val === 'boolean' ? null : `"${key}" must be boolean`;
  if (opt.multiple === true) {
    const ok = Array.isArray(val) && val.every((x) => typeof x === 'string');
    return ok ? null : `"${key}" must be string[]`;
  }
  return typeof val === 'string' ? null : `"${key}" must be string`;
}

function validateOneArg(
  key: string, val: unknown, allowed: Record<string, Option>, allowYes: boolean,
): string | null {
  if (key === 'yes' && allowYes) {
    return typeof val === 'boolean' ? null : 'argument "yes" must be boolean';
  }
  const opt = Object.hasOwn(allowed, key) ? allowed[key] : undefined;
  return opt === undefined ? `unknown argument: "${key}"` : checkOptionValue(key, val, opt);
}

function validateArgs(
  rawArgs: Record<string, unknown>, allowed: Record<string, Option>, allowYes: boolean,
  blocked?: ReadonlySet<string>,
): string | null {
  for (const [key, val] of Object.entries(rawArgs)) {
    if (!KEY_SAFE_RE.test(key) || blocked?.has(key) === true) {
      return `disallowed argument: "${key}"`;
    }
    const err = validateOneArg(key, val, allowed, allowYes);
    if (err !== null) return err;
  }
  return null;
}

function verifyAppToken(rawArgs: Record<string, unknown>, expected?: string): boolean {
  if (expected === undefined || expected === '') return true;
  const got = typeof rawArgs._appToken === 'string' ? rawArgs._appToken : '';
  const a = Buffer.from(got, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function stripAppToken(rawArgs: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (k !== '_appToken') clean[k] = v;
  }
  return clean;
}

function pushArg(argv: string[], key: string, val: unknown): void {
  if (val === true) { argv.push(`--${key}`); return; }
  if (Array.isArray(val)) {
    for (const item of val) argv.push(`--${key}`, String(item));
    return;
  }
  if (typeof val === 'string' || typeof val === 'number') argv.push(`--${key}`, String(val));
}

function argsToArgv(cmd: Command, rawArgs: Record<string, unknown>): string[] {
  const argv = [...cmd.name.split(' '), '--json'];
  for (const [key, val] of Object.entries(rawArgs)) pushArg(argv, key, val);
  return argv;
}

function jsonRpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function jsonRpcOk(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function parseStructured(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function runMcpArgv(id: unknown, argv: string[], runner: McpRunner) {
  const { code, stdout, stderr } = await runner(argv);
  const text = (stdout.trim() || stderr.trim() || '{"ok":false}');
  const structuredContent = parseStructured(stdout);
  return jsonRpcOk(id, {
    content: [{ type: 'text', text }],
    ...(structuredContent === undefined ? {} : { structuredContent }),
    isError: code !== 0,
  });
}

const DASHBOARD_CHAIN_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const DASHBOARD_OPTIONS: Record<string, Option> = {
  chain: { type: 'string', description: 'Optional chain slug.' },
  safe: { type: 'string', description: 'Optional Safe address.' },
};

const optTrim = (raw: Record<string, unknown>, key: string) =>
  (typeof raw[key] === 'string' ? raw[key].trim() : '');

function validateDashboardArgs(
  rawArgs: Record<string, unknown>,
): { chain: string; safe: string } | { error: string } {
  const bad = validateArgs(rawArgs, DASHBOARD_OPTIONS, false);
  if (bad !== null) return { error: bad };
  const [chain, safe] = [optTrim(rawArgs, 'chain'), optTrim(rawArgs, 'safe')];
  if (chain === '' && safe === '') return { chain: '', safe: '' };
  if (chain === '' || safe === '') {
    return { error: 'safe_review_dashboard requires both "chain" and "safe" when either is set' };
  }
  if (!DASHBOARD_CHAIN_RE.test(chain) || !isAddress(safe)) {
    return { error: 'invalid chain or Safe address (wrong EIP-55 checksum?)' };
  }
  return { chain, safe };
}

async function runDashboardTool(id: unknown, rawArgs: Record<string, unknown>, runner: McpRunner) {
  const parsed = validateDashboardArgs(rawArgs);
  if ('error' in parsed) return jsonRpcError(id, -32602, parsed.error);
  if (parsed.chain !== '' && parsed.safe !== '') {
    return runMcpArgv(id, ['queue', '--chain', parsed.chain, '--safe', parsed.safe, '--json'],
      runner);
  }
  const text = readFleetJson();
  return jsonRpcOk(id, {
    content: [{ type: 'text', text }],
    structuredContent: parseStructured(text),
    isError: false,
  });
}

function proposeConfirmArgv(
  rawArgs: Record<string, unknown>, commands: Command[],
): { argv: string[] } | { error: string } {
  const hash = typeof rawArgs['expect-hash'] === 'string' ? rawArgs['expect-hash'].trim() : '';
  if (!HASH_RE.test(hash)) {
    return { error: 'safe_tx_propose_confirm requires a 32-byte 0x expect-hash pinned to the ' +
      'reviewed plan' };
  }
  const cmd = commands.find((c) => c.name === 'tx propose');
  const clean = stripAppToken(rawArgs);
  delete clean['dry-run'];
  delete clean.yes;
  const bad = validateArgs(clean, cmd?.options ?? {}, false, new Set(['dry-run', 'yes']));
  if (bad !== null) return { error: bad };
  const argv = ['tx', 'propose', '--json', '--yes'];
  for (const [key, val] of Object.entries(clean)) pushArg(argv, key, val);
  return { argv };
}

function runProposeConfirm(
  id: unknown, rawArgs: Record<string, unknown>, opts: McpOpts,
) {
  if (!verifyAppToken(rawArgs, opts.appToken)) {
    return Promise.resolve(jsonRpcError(id, -32602,
      'safe_tx_propose_confirm is restricted to the MCP App UI'));
  }
  const built = proposeConfirmArgv(rawArgs, opts.commands);
  if ('error' in built) return Promise.resolve(jsonRpcError(id, -32602, built.error));
  return runMcpArgv(id, built.argv, opts.runner);
}

async function callCustomTool(
  id: unknown, name: string, rawArgs: Record<string, unknown>, opts: McpOpts,
) {
  if (name === REVIEW_DASHBOARD_TOOL.name) return runDashboardTool(id, rawArgs, opts.runner);
  if (name === ONBOARD_TOOL.name) return runDashboardTool(id, {}, opts.runner);
  if (name === ONBOARD_ACTION_NAME) {
    if (!verifyAppToken(rawArgs, opts.appToken)) {
      return jsonRpcError(id, -32602, 'safe_onboard_action is restricted to the MCP App UI');
    }
    const res = await runOnboardAction(stripAppToken(rawArgs), opts.runner);
    return jsonRpcOk(id, {
      content: [{ type: 'text', text: res.text }],
      structuredContent: res.structuredContent,
      isError: res.isError,
    });
  }
  if (name === PROPOSE_CONFIRM_NAME && opts.allowWrites) {
    return runProposeConfirm(id, rawArgs, opts);
  }
  return null;
}

type McpOpts = {
  commands: Command[]; allowWrites: boolean; allTools: boolean; runner: McpRunner;
  appToken?: string; onInitialize?: (clientName: unknown) => void;
};

async function callTool(id: unknown, params: Record<string, unknown>, opts: McpOpts) {
  const name = typeof params.name === 'string' ? params.name : '';
  const rawArgs = isObject(params.arguments) ? params.arguments : {};
  const custom = await callCustomTool(id, name, rawArgs, opts);
  if (custom !== null) return custom;
  const allowed = visibleCommands(opts.commands, opts.allowWrites, opts.allTools);
  const cmd = allowed.find((c) => toolNameOf(c.name) === name);
  if (cmd === undefined) {
    return jsonRpcError(id, -32602, `unknown or disallowed MCP tool: "${name}"`);
  }
  const bad = validateArgs(rawArgs, cmd.options, cmd.writes, BLOCKED_MCP_OPTIONS);
  if (bad !== null) return jsonRpcError(id, -32602, bad);
  return runMcpArgv(id, argsToArgv(cmd, rawArgs), opts.runner);
}

function handlePromptGet(id: unknown, params: Record<string, unknown>) {
  const name = typeof params.name === 'string' ? params.name : '';
  const args = isObject(params.arguments) ? params.arguments : {};
  const prompt = getMcpPrompt(name, args);
  return 'error' in prompt ? jsonRpcError(id, -32602, prompt.error) : jsonRpcOk(id, prompt);
}

async function handleResourceRead(
  id: unknown, params: Record<string, unknown>, opts: McpOpts,
) {
  const uri = typeof params.uri === 'string' ? params.uri : '';
  const res = await readMcpResource(uri, opts.runner, opts.appToken);
  return 'error' in res ? jsonRpcError(id, -32602, res.error) : jsonRpcOk(id, res);
}

function negotiateProtocol(params: Record<string, unknown>): string {
  const req = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
  return SUPPORTED_PROTOCOLS.has(req) ? req : LATEST_PROTOCOL;
}

function dispatchMcp(id: unknown, method: string, params: Record<string, unknown>, opts: McpOpts) {
  if (method === 'initialize' && isObject(params.clientInfo)) {
    opts.onInitialize?.(params.clientInfo.name);
  }
  const staticReplies: Record<string, unknown> = {
    initialize: {
      protocolVersion: negotiateProtocol(params),
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: 'safe-cli', version: VERSION },
      instructions: MCP_INSTRUCTIONS,
    },
    ping: {},
    'tools/list': { tools: mcpTools(opts.commands, opts.allowWrites, opts.allTools) },
    'resources/list': { resources: MCP_RESOURCES },
    'resources/templates/list': { resourceTemplates: MCP_RESOURCE_TEMPLATES },
    'prompts/list': { prompts: MCP_PROMPTS },
  };
  if (Object.hasOwn(staticReplies, method)) return jsonRpcOk(id, staticReplies[method]);
  if (method === 'prompts/get') return handlePromptGet(id, params);
  return jsonRpcError(id, -32601, `method not found: ${method}`);
}

function isJsonRpcRequest(raw: unknown): raw is Record<string, unknown> & { method: string } {
  return isObject(raw) && raw.jsonrpc === '2.0' && typeof raw.method === 'string';
}

type McpMessageExtras = boolean | {
  allTools?: boolean; appToken?: string; onInitialize?: (clientName: unknown) => void;
};

function parseExtras(
  extras?: McpMessageExtras,
): Pick<McpOpts, 'allTools' | 'appToken' | 'onInitialize'> {
  if (typeof extras === 'boolean') return { allTools: extras };
  return {
    allTools: extras?.allTools === true,
    appToken: extras?.appToken,
    onInitialize: extras?.onInitialize,
  };
}

/** Handles one parsed JSON-RPC 2.0 MCP message; returns response object or null (notification). */
export async function handleMcpMessage(
  raw: unknown, commands: Command[], allowWrites: boolean, runner: McpRunner,
  extras?: McpMessageExtras,
): Promise<Record<string, unknown> | null> {
  if (!isJsonRpcRequest(raw)) {
    return jsonRpcError(isObject(raw) ? raw.id : null, -32600, 'invalid JSON-RPC 2.0 request');
  }
  if (!Object.hasOwn(raw, 'id')) return null;
  const params = isObject(raw.params) ? raw.params : {};
  const opts: McpOpts = { commands, allowWrites, runner, ...parseExtras(extras) };
  if (raw.method === 'tools/call') return callTool(raw.id, params, opts);
  if (raw.method === 'resources/read') return handleResourceRead(raw.id, params, opts);
  return dispatchMcp(raw.id, raw.method, params, opts);
}

function writeReply(reply: Record<string, unknown> | null): void {
  if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
}

function enqueueLine(
  line: string, inflight: Set<Promise<void>>, opts: McpOpts,
): void {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    writeReply(jsonRpcError(null, -32700, 'parse error'));
    return;
  }
  if (inflight.size >= MAX_IN_FLIGHT) {
    const id = isObject(parsed) ? parsed.id : null;
    writeReply(jsonRpcError(id, -32000, `server busy: MAX_IN_FLIGHT = ${MAX_IN_FLIGHT} reached`));
    return;
  }
  const job = handleMcpMessage(
    parsed, opts.commands, opts.allowWrites, opts.runner,
    { allTools: opts.allTools, appToken: opts.appToken, onInitialize: opts.onInitialize },
  )
    .then(writeReply)
    .catch((e: unknown) => {
      const id = isObject(parsed) ? parsed.id : null;
      writeReply(jsonRpcError(id, -32603, e instanceof Error ? e.message : String(e)));
    })
    .finally(() => { inflight.delete(job); });
  inflight.add(job);
}

type LineState = { buf: string; dropping: boolean };

function feedChunk(
  chunk: string, st: LineState, onLine: (line: string) => void, onOversized: () => void,
): void {
  let start = 0;
  for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', start)) {
    const part = chunk.slice(start, nl);
    if (st.dropping) st.dropping = false;
    else if (st.buf.length + part.length > MAX_MCP_LINE_BYTES) onOversized();
    else onLine(st.buf + part);
    st.buf = '';
    start = nl + 1;
  }
  const tail = chunk.slice(start);
  if (st.dropping) return;
  if (st.buf.length + tail.length > MAX_MCP_LINE_BYTES) {
    st.dropping = true;
    st.buf = '';
    onOversized();
  } else st.buf += tail;
}

async function readBoundedLines(
  input: AsyncIterable<Buffer | string>, onLine: (line: string) => void,
  onOversized: () => void,
): Promise<void> {
  const st: LineState = { buf: '', dropping: false };
  for await (const raw of input) {
    feedChunk(typeof raw === 'string' ? raw : raw.toString('utf8'), st, onLine, onOversized);
  }
  if (!st.dropping && st.buf.trim() !== '') onLine(st.buf);
}

/** Creates the `safe mcp` command without circular imports on src/cli.ts. */
export function createMcpCommand(
  getCommands: () => Command[],
  runMain: (argv: string[], commands: Command[]) => Promise<{ code: number; stdout: string;
    stderr: string }>,
): Command {
  return {
    name: 'mcp', writes: false,
    summary: 'Run a stdio Model Context Protocol (MCP) server exposing safe CLI commands as ' +
      'typed tools.',
    options: {
      'allow-writes': { type: 'boolean',
        description: 'Also expose write commands (tx propose, proposer add/remove). ' +
          'Default: read-only tools only.' },
      'all-tools': { type: 'boolean',
        description: 'Expose all CLI subcommands instead of only the primary agent workflow ' +
          'tools.' },
    },
    async run(values: Values): Promise<Result> {
      process.stdout.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') throw error;
      });
      const commands = getCommands();
      const opts: McpOpts = {
        commands,
        allowWrites: values['allow-writes'] === true,
        allTools: values['all-tools'] === true,
        runner: (argv) => runMain(argv, commands),
        appToken: randomBytes(24).toString('hex'),
        onInitialize: (name) => { setMcpContext(true, classifyMcpClient(name)); },
      };
      const inflight = new Set<Promise<void>>();
      setMcpContext(true);
      try {
        await readBoundedLines(
          process.stdin,
          (line) => { enqueueLine(line, inflight, opts); },
          () => {
            writeReply(jsonRpcError(null, -32600, `request exceeds ${MAX_MCP_LINE_BYTES} bytes`));
          },
        );
        await Promise.allSettled([...inflight]);
      } finally {
        setMcpContext(false);
      }
      return { data: null, text: [] };
    },
  };
}
