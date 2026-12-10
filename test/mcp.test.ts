import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { handleMcpMessage, mcpTools } from '../src/mcp.ts';
import type { McpRunner } from '../src/mcp.ts';

const runner: McpRunner = async (argv) => {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    out: (t) => { stdout += t; },
    err: (t) => { stderr += t; },
    isTTY: false,
    confirm: () => Promise.resolve(false),
  };
  const code = await main(argv, COMMANDS, io);
  return { code, stdout, stderr };
};

test('mcpTools excludes write commands by default and includes them with allowWrites', () => {
  const ro = mcpTools(COMMANDS, false);
  const rw = mcpTools(COMMANDS, true);
  assert.ok(ro.some((t) => t.name === 'safe_auth_setup'));
  assert.ok(ro.some((t) => t.name === 'safe_status'));
  assert.ok(ro.some((t) => t.name === 'safe_tx_verify'));
  assert.ok(!ro.some((t) => t.name === 'safe_tx_propose'));
  assert.ok(!ro.some((t) => t.name === 'safe_mcp'));
  assert.ok(!ro.some((t) => t.name === 'safe_init'));
  assert.ok(rw.some((t) => t.name === 'safe_auth_setup'));
  assert.ok(rw.some((t) => t.name === 'safe_tx_propose'));
});

test('handleMcpMessage serves initialize, ping, tools/list, and tools/call', async () => {
  const init = await handleMcpMessage(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, COMMANDS, false, runner);
  assert.equal((init?.result as { protocolVersion: string }).protocolVersion, '2024-11-05');

  const notif = await handleMcpMessage(
    { jsonrpc: '2.0', method: 'notifications/initialized' }, COMMANDS, false, runner);
  assert.equal(notif, null);

  const ping = await handleMcpMessage(
    { jsonrpc: '2.0', id: 2, method: 'ping' }, COMMANDS, false, runner);
  assert.deepEqual(ping?.result, {});

  const call = await handleMcpMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'safe_manifest', arguments: {} },
  }, COMMANDS, false, runner);
  const res = call?.result as { isError: boolean; content: { text: string }[] };
  assert.equal(res.isError, false);
  assert.equal(JSON.parse(res.content[0]?.text ?? '{}').ok, true);

  const denied = await handleMcpMessage({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'safe_tx_propose', arguments: {} },
  }, COMMANDS, false, runner);
  assert.equal((denied?.error as { code: number }).code, -32602);
});

test('safe_auth_setup routes to init --web --json with optional flags', async () => {
  const seen: string[][] = [];
  const mockRunner: McpRunner = (argv) => {
    seen.push(argv);
    return Promise.resolve({
      code: 0,
      stdout: '{"ok":true,"data":{"verified":true,"backend":"keychain"}}\n',
      stderr: '',
    });
  };
  const reply = await handleMcpMessage({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: {
      name: 'safe_auth_setup',
      arguments: { open: false, safe: '0x0000000000000000000000000000000000000001' },
    },
  }, COMMANDS, false, mockRunner);
  assert.deepEqual(seen, [[
    'init', '--web', '--json', '--no-open', '--safe',
    '0x0000000000000000000000000000000000000001',
  ]]);
  const res = reply?.result as { isError: boolean; content: { text: string }[] };
  assert.equal(res.isError, false);
  assert.equal(JSON.parse(res.content[0]?.text ?? '{}').ok, true);
});
