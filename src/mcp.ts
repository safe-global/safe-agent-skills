import { createInterface } from 'node:readline';
import type { Command, Option, Result, Values } from './cli.ts';
import { MCP_PROMPTS, MCP_RESOURCES, MCP_RESOURCE_TEMPLATES, REVIEW_APP_URI, UI_TOOLS,
  getMcpPrompt, readFleetJson, readMcpResource } from './mcp-ui.ts';
import type { McpRunner } from './mcp-ui.ts';
import { isObject } from './rpc.ts';
import { VERSION } from './version.ts';

export type { McpRunner };

export type McpTool = {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
  _meta?: Record<string, unknown>;
};

const PROTOCOL_VERSION = '2024-11-05';
const EXCLUDED = new Set(['mcp', 'init', 'proposer setup', 'tx approve-plan']);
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

const PROPOSE_CONFIRM_TOOL: McpTool = {
  name: 'safe_tx_propose_confirm',
  description: 'App-only human-confirmed proposal submission (hidden from LLM).',
  inputSchema: {
    type: 'object',
    properties: {
      chain: { type: 'string', description: 'Chain slug.' },
      safe: { type: 'string', description: 'Safe address.' },
      to: { type: 'string', description: 'Target address.' },
      value: { type: 'string', description: 'Value in wei.' },
      data: { type: 'string', description: 'Calldata hex.' },
      note: { type: 'string', description: 'Proposal note.' },
    },
    required: [],
    additionalProperties: false,
  },
  _meta: { ui: { visibility: ['app'] } },
};

const toolNameOf = (cmdName: string) => `safe_${cmdName.replaceAll(' ', '_').replaceAll('-', '_')}`;

function optionSchema(opt: Option): Record<string, unknown> {
  if (opt.type === 'boolean') return { type: 'boolean', description: opt.description };
  if (opt.multiple === true) {
    return { type: 'array', items: { type: 'string' }, description: opt.description };
  }
  return { type: 'string', description: opt.description };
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
    ...meta,
  };
}

/** Builds MCP tool definitions from the CLI command registry. */
export function mcpTools(commands: Command[], allowWrites: boolean): McpTool[] {
  const custom = [
    REVIEW_DASHBOARD_TOOL,
    AUTH_SETUP_TOOL,
    PROPOSER_SETUP_TOOL,
    ...(allowWrites ? [PROPOSE_CONFIRM_TOOL] : []),
  ];
  return [
    ...custom,
    ...commands
      .filter((c) => !EXCLUDED.has(c.name) && (allowWrites || !c.writes))
      .map(commandTool),
  ];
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

function proposeConfirmArgv(rawArgs: Record<string, unknown>): string[] {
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

async function callCustomTool(
  id: unknown, name: string, rawArgs: Record<string, unknown>, allowWrites: boolean,
  runner: McpRunner,
) {
  if (name === AUTH_SETUP_TOOL.name) return runMcpArgv(id, authSetupArgv(rawArgs), runner);
  if (name === PROPOSER_SETUP_TOOL.name) return runMcpArgv(id, proposerSetupArgv(rawArgs), runner);
  if (name === REVIEW_DASHBOARD_TOOL.name) return runDashboardTool(id, rawArgs, runner);
  if (name === PROPOSE_CONFIRM_TOOL.name && allowWrites) {
    return runMcpArgv(id, proposeConfirmArgv(rawArgs), runner);
  }
  return null;
}

async function callTool(id: unknown, params: Record<string, unknown>, commands: Command[],
  allowWrites: boolean, runner: McpRunner) {
  const name = typeof params.name === 'string' ? params.name : '';
  const rawArgs = isObject(params.arguments) ? params.arguments : {};
  const custom = await callCustomTool(id, name, rawArgs, allowWrites, runner);
  if (custom !== null) return custom;
  const allowed = commands.filter((c) => !EXCLUDED.has(c.name) && (allowWrites || !c.writes));
  const cmd = allowed.find((c) => toolNameOf(c.name) === name);
  if (cmd === undefined) {
    return jsonRpcError(id, -32602, `unknown or disallowed MCP tool: "${name}"`);
  }
  return runMcpArgv(id, argsToArgv(cmd, rawArgs), runner);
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

function dispatchMcp(id: unknown, method: string, params: Record<string, unknown>,
  commands: Command[], allowWrites: boolean) {
  const staticReplies: Record<string, unknown> = {
    initialize: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: 'safe-cli', version: VERSION },
    },
    ping: {},
    'tools/list': { tools: mcpTools(commands, allowWrites) },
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
  raw: unknown, commands: Command[], allowWrites: boolean, runner: McpRunner,
): Promise<Record<string, unknown> | null> {
  if (!isJsonRpcRequest(raw)) {
    return jsonRpcError(isObject(raw) ? raw.id : null, -32600, 'invalid JSON-RPC 2.0 request');
  }
  if (!Object.hasOwn(raw, 'id')) return null;
  const params = isObject(raw.params) ? raw.params : {};
  if (raw.method === 'tools/call') return callTool(raw.id, params, commands, allowWrites, runner);
  if (raw.method === 'resources/read') return handleResourceRead(raw.id, params, runner);
  return dispatchMcp(raw.id, raw.method, params, commands, allowWrites);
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
    },
    async run(values: Values): Promise<Result> {
      const allowWrites = values['allow-writes'] === true;
      const commands = getCommands();
      const runner: McpRunner = (argv) => runMain(argv, commands);
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      for await (const line of rl) {
        const trimmed = line.trim();
        if (trimmed === '') continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          process.stdout.write(`${JSON.stringify(jsonRpcError(null, -32700, 'parse error'))}\n`);
          continue;
        }
        const reply = await handleMcpMessage(parsed, commands, allowWrites, runner);
        if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
      }
      return { data: null, text: [] };
    },
  };
}
