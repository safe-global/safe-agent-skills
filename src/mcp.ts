import { createInterface } from 'node:readline';
import type { Command, Option, Result, Values } from './cli.ts';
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
const MCP_INSTRUCTIONS = [
  'Safe{Labs} local MCP server: call safe_onboard inline in chat whenever the user wants to ' +
    'set up Safe, add an API key, connect a Safe, or register a proposer.',
  'Never ask the user to paste API keys, private keys, or passphrases into chat; secrets stay ' +
    'in macOS Keychain, 1Password, or the local 127.0.0.1 handoff.',
  'A Safe proposer cannot sign as an owner, move funds, or execute transactions onchain; ' +
    'safe_tx_propose and safe_tx_swap only stage a 0-signature draft in the Safe{Wallet} queue ' +
    'for human owners to verify and sign.',
  'When the user asks to propose a transaction or swap, simulate/verify and propose it directly ' +
    'with yes: true in one flow; only pause if policy.yaml requires an ApprovalToken, ' +
    'simulation fails, Safe-change protection triggers, or securitySignals flags untrusted input.',
].join(' ');
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const EXCLUDED = new Set(['mcp', 'init', 'proposer setup', 'tx approve-plan']);
const PRIMARY_COMMANDS = new Set([
  'manifest', 'auth status', 'status', 'brief', 'prepare', 'queue', 'balances',
  'owner safes', 'tx verify', 'tx propose', 'tx swap',
]);
const LOCAL_MUTATE = new Set([
  'label set', 'label remove', 'profile add', 'profile use', 'profile remove',
]);
const LOCAL_READ = new Set(['manifest', 'auth status', 'label list', 'profile list']);
const PROPOSE_COMMANDS = new Set(['tx propose', 'tx swap']);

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

const AUTH_SETUP_TOOL: McpTool = {
  name: 'safe_auth_setup',
  description: 'Start a one-shot localhost (127.0.0.1) browser handoff so the user can paste ' +
    'and verify their Safe API key into macOS Keychain, 1Password, or 0600 config without ' +
    'exposing the secret to the agent.',
  inputSchema: {
    type: 'object',
    properties: {
      open: { type: 'boolean',
        description: 'Open the setup URL in the default browser automatically (default: true).' },
      safe: { type: 'string',
        description: 'Optional default Safe address to pre-fill and save.' },
    },
    required: [],
    additionalProperties: false,
  },
  annotations: ONBOARD_ANNOT,
};

const PROPOSER_SETUP_TOOL: McpTool = {
  name: 'safe_proposer_setup',
  description: 'Start a one-shot localhost (127.0.0.1) browser wizard to create a vault-backed ' +
    'proposer key (macOS Keychain or 1Password) and authorize it with an owner wallet EIP-712 ' +
    'signature without exposing private keys to the agent.',
  inputSchema: {
    type: 'object',
    properties: {
      chain: { type: 'string', description: 'Chain slug, for example sep, basesep, or eth.' },
      safe: { type: 'string', description: 'Optional Safe address (defaults to saved Safe).' },
      'all-chains': { type: 'boolean', description: 'Register on every chain (chainId 0).' },
      open: { type: 'boolean',
        description: 'Open the setup URL in the default browser automatically (default: true).' },
      label: { type: 'string', description: 'Optional label for the proposer registration.' },
    },
    required: ['chain'],
    additionalProperties: false,
  },
  annotations: ONBOARD_ANNOT,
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
  if (LOCAL_MUTATE.has(c.name)) {
    return {
      readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    };
  }
  return LOCAL_READ.has(c.name) ? LOCAL_READ_ANNOT : READ_ANNOT;
}

function commandTool(c: Command): McpTool {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, opt] of Object.entries(c.options)) {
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
  const properties: Record<string, unknown> = {};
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
    AUTH_SETUP_TOOL,
    PROPOSER_SETUP_TOOL,
    ONBOARD_ACTION_TOOL,
    ...(allowWrites ? [buildProposeConfirmTool(commands)] : []),
  ];
  return [...custom, ...visibleCommands(commands, allowWrites, allTools).map(commandTool)];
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

function authSetupArgv(rawArgs: Record<string, unknown>): string[] {
  const argv = ['init', '--web', '--json'];
  if (rawArgs.open === false) argv.push('--no-open');
  if (typeof rawArgs.safe === 'string' && rawArgs.safe !== '') argv.push('--safe', rawArgs.safe);
  return argv;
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

async function runDashboardTool(id: unknown, rawArgs: Record<string, unknown>, runner: McpRunner) {
  const chain = typeof rawArgs.chain === 'string' ? rawArgs.chain.trim() : '';
  const safe = typeof rawArgs.safe === 'string' ? rawArgs.safe.trim() : '';
  if (chain !== '' && safe !== '') {
    return runMcpArgv(id, ['queue', '--chain', chain, '--safe', safe, '--json'], runner);
  }
  const text = await readFleetJson(runner);
  return jsonRpcOk(id, {
    content: [{ type: 'text', text }],
    structuredContent: parseStructured(text),
    isError: false,
  });
}

function proposeConfirmArgv(rawArgs: Record<string, unknown>): string[] | null {
  const hash = typeof rawArgs['expect-hash'] === 'string' ? rawArgs['expect-hash'].trim() : '';
  if (!HASH_RE.test(hash)) return null;
  const argv = ['tx', 'propose', '--json', '--yes'];
  for (const [key, val] of Object.entries(rawArgs)) {
    if (key !== 'dry-run' && key !== 'yes') pushArg(argv, key, val);
  }
  return argv;
}

function pushOptStr(argv: string[], flag: string, val: unknown): void {
  if (typeof val === 'string' && val !== '') argv.push(flag, val);
}

function proposerSetupArgv(rawArgs: Record<string, unknown>): string[] {
  const argv = ['proposer', 'setup', '--json', '--yes'];
  pushOptStr(argv, '--chain', rawArgs.chain);
  pushOptStr(argv, '--safe', rawArgs.safe);
  if (rawArgs['all-chains'] === true) argv.push('--all-chains');
  if (rawArgs.open === false) argv.push('--no-open');
  pushOptStr(argv, '--label', rawArgs.label);
  return argv;
}

function runProposeConfirm(id: unknown, rawArgs: Record<string, unknown>, runner: McpRunner) {
  const argv = proposeConfirmArgv(rawArgs);
  if (argv === null) {
    return Promise.resolve(jsonRpcError(id, -32602,
      'safe_tx_propose_confirm requires a 32-byte 0x expect-hash pinned to the reviewed plan'));
  }
  return runMcpArgv(id, argv, runner);
}

async function callCustomTool(
  id: unknown, name: string, rawArgs: Record<string, unknown>, allowWrites: boolean,
  runner: McpRunner,
) {
  if (name === AUTH_SETUP_TOOL.name) return runMcpArgv(id, authSetupArgv(rawArgs), runner);
  if (name === PROPOSER_SETUP_TOOL.name) return runMcpArgv(id, proposerSetupArgv(rawArgs), runner);
  if (name === REVIEW_DASHBOARD_TOOL.name) return runDashboardTool(id, rawArgs, runner);
  if (name === ONBOARD_TOOL.name) return runDashboardTool(id, {}, runner);
  if (name === ONBOARD_ACTION_NAME) {
    const res = await runOnboardAction(rawArgs, runner);
    return jsonRpcOk(id, {
      content: [{ type: 'text', text: res.text }],
      structuredContent: res.structuredContent,
      isError: res.isError,
    });
  }
  if (name === PROPOSE_CONFIRM_NAME && allowWrites) return runProposeConfirm(id, rawArgs, runner);
  return null;
}

type McpOpts = { commands: Command[]; allowWrites: boolean; allTools: boolean; runner: McpRunner };

async function callTool(id: unknown, params: Record<string, unknown>, opts: McpOpts) {
  const name = typeof params.name === 'string' ? params.name : '';
  const rawArgs = isObject(params.arguments) ? params.arguments : {};
  const custom = await callCustomTool(id, name, rawArgs, opts.allowWrites, opts.runner);
  if (custom !== null) return custom;
  const allowed = visibleCommands(opts.commands, opts.allowWrites, opts.allTools);
  const cmd = allowed.find((c) => toolNameOf(c.name) === name);
  if (cmd === undefined) {
    return jsonRpcError(id, -32602, `unknown or disallowed MCP tool: "${name}"`);
  }
  return runMcpArgv(id, argsToArgv(cmd, rawArgs), opts.runner);
}

function handlePromptGet(id: unknown, params: Record<string, unknown>) {
  const name = typeof params.name === 'string' ? params.name : '';
  const args = isObject(params.arguments) ? params.arguments : {};
  const prompt = getMcpPrompt(name, args);
  return 'error' in prompt ? jsonRpcError(id, -32602, prompt.error) : jsonRpcOk(id, prompt);
}

async function handleResourceRead(id: unknown, params: Record<string, unknown>, runner: McpRunner) {
  const uri = typeof params.uri === 'string' ? params.uri : '';
  const res = await readMcpResource(uri, runner);
  return 'error' in res ? jsonRpcError(id, -32602, res.error) : jsonRpcOk(id, res);
}

function negotiateProtocol(params: Record<string, unknown>): string {
  const req = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
  return SUPPORTED_PROTOCOLS.has(req) ? req : LATEST_PROTOCOL;
}

function dispatchMcp(id: unknown, method: string, params: Record<string, unknown>, opts: McpOpts) {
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

/** Handles one parsed JSON-RPC 2.0 MCP message; returns response object or null (notification). */
export async function handleMcpMessage(
  raw: unknown, commands: Command[], allowWrites: boolean, runner: McpRunner, allTools = false,
): Promise<Record<string, unknown> | null> {
  if (!isJsonRpcRequest(raw)) {
    return jsonRpcError(isObject(raw) ? raw.id : null, -32600, 'invalid JSON-RPC 2.0 request');
  }
  if (!Object.hasOwn(raw, 'id')) return null;
  const params = isObject(raw.params) ? raw.params : {};
  const opts: McpOpts = { commands, allowWrites, allTools, runner };
  if (raw.method === 'tools/call') return callTool(raw.id, params, opts);
  if (raw.method === 'resources/read') return handleResourceRead(raw.id, params, runner);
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
  const job = handleMcpMessage(parsed, opts.commands, opts.allowWrites, opts.runner, opts.allTools)
    .then(writeReply)
    .catch((e: unknown) => {
      const id = isObject(parsed) ? parsed.id : null;
      writeReply(jsonRpcError(id, -32603, e instanceof Error ? e.message : String(e)));
    })
    .finally(() => { inflight.delete(job); });
  inflight.add(job);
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
      const commands = getCommands();
      const opts: McpOpts = {
        commands,
        allowWrites: values['allow-writes'] === true,
        allTools: values['all-tools'] === true,
        runner: (argv) => runMain(argv, commands),
      };
      const inflight = new Set<Promise<void>>();
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      for await (const line of rl) enqueueLine(line, inflight, opts);
      await Promise.allSettled([...inflight]);
      return { data: null, text: [] };
    },
  };
}
