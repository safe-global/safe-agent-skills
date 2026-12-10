import { createInterface } from 'node:readline';
import type { Command, Option, Result, Values } from './cli.ts';
import { MCP_PROMPTS, MCP_RESOURCES, MCP_RESOURCE_TEMPLATES, REVIEW_APP_URI, UI_TOOLS,
  getMcpPrompt, readMcpResource } from './mcp-app.ts';
import type { McpRunner } from './mcp-app.ts';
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
const EXCLUDED = new Set(['mcp', 'init']);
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
  return [
    AUTH_SETUP_TOOL,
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

async function callTool(id: unknown, params: Record<string, unknown>, commands: Command[],
  allowWrites: boolean, runner: McpRunner) {
  const name = typeof params.name === 'string' ? params.name : '';
  const rawArgs = isObject(params.arguments) ? params.arguments : {};
  if (name === AUTH_SETUP_TOOL.name) return runMcpArgv(id, authSetupArgv(rawArgs), runner);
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
