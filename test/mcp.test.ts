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
  const initLatest = await handleMcpMessage(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, COMMANDS, false, runner);
  const initRes = initLatest?.result as { protocolVersion: string; instructions: string };
  assert.equal(initRes.protocolVersion, '2025-06-18');
  assert.match(initRes.instructions, /safe_onboard/);
  assert.match(initRes.instructions, /Keychain/);
  assert.match(initRes.instructions, /0-signature draft/);

  const initCompat = await handleMcpMessage(
    { jsonrpc: '2.0', id: 11, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    COMMANDS, false, runner);
  assert.equal((initCompat?.result as { protocolVersion: string }).protocolVersion, '2024-11-05');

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

test('safe_proposer_setup is exposed and routes to proposer setup --json --yes', async () => {
  assert.ok(mcpTools(COMMANDS, false).some((t) => t.name === 'safe_proposer_setup'));
  const seen: string[][] = [];
  const mockRunner: McpRunner = (argv) => {
    seen.push(argv);
    return Promise.resolve({
      code: 0,
      stdout: '{"ok":true,"data":{"registered":true}}\n',
      stderr: '',
    });
  };
  const reply = await handleMcpMessage({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: {
      name: 'safe_proposer_setup',
      arguments: {
        chain: 'sep',
        safe: '0x0000000000000000000000000000000000000001',
        open: false,
        label: 'agent',
      },
    },
  }, COMMANDS, false, mockRunner);
  assert.deepEqual(seen, [[
    'proposer', 'setup', '--json', '--yes', '--chain', 'sep',
    '--safe', '0x0000000000000000000000000000000000000001', '--no-open', '--label', 'agent',
  ]]);
  const res = reply?.result as { isError: boolean };
  assert.equal(res.isError, false);
});

test('MCP 2.0 advertises resources/prompts and attaches UI _meta', async () => {
  const init = await handleMcpMessage(
    { jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }, COMMANDS, true, runner);
  const caps = (init?.result as { capabilities: Record<string, unknown> }).capabilities;
  assert.ok('tools' in caps && 'resources' in caps && 'prompts' in caps);

  const ro = mcpTools(COMMANDS, false);
  assert.ok(ro.some((t) => t.name === 'safe_auth_status'));
  assert.ok(ro.some((t) => t.name === 'safe_brief'));
  assert.ok(ro.some((t) => t.name === 'safe_prepare'));
  assert.equal(ro.some((t) => t.name === 'safe_tx_approve_plan'), false);

  const rw = mcpTools(COMMANDS, true);
  assert.equal(rw.some((t) => t.name === 'safe_tx_approve_plan'), false);
  for (const name of [
    'safe_queue', 'safe_tx_verify', 'safe_tx_propose', 'safe_brief', 'safe_prepare',
  ]) {
    const tool = rw.find((t) => t.name === name);
    assert.deepEqual(tool?._meta, { ui: { resourceUri: 'ui://safe/tx-review' } });
  }
});

test('MCP 2.0 exposes safe_review_dashboard entrypoint and app-only confirm tool', async () => {
  const rw = mcpTools(COMMANDS, true);
  const dash = rw.find((t) => t.name === 'safe_review_dashboard');
  assert.ok(dash?._meta !== undefined && 'com.google.antigravity/ui' in dash._meta);
  const ob = rw.find((t) => t.name === 'safe_onboard');
  assert.deepEqual(ob?._meta, { ui: { resourceUri: 'ui://safe/tx-review' } });
  const confirm = rw.find((t) => t.name === 'safe_tx_propose_confirm');
  assert.deepEqual(confirm?._meta, { ui: { visibility: ['app'] } });
  assert.equal(mcpTools(COMMANDS, false).some((t) => t.name === 'safe_tx_propose_confirm'), false);

  const dashReply = await handleMcpMessage({
    jsonrpc: '2.0', id: 101, method: 'tools/call',
    params: { name: 'safe_review_dashboard', arguments: {} },
  }, COMMANDS, false, runner);
  const dashRes = dashReply?.result as {
    isError: boolean;
    structuredContent?: { defaultSafe: unknown };
  };
  assert.equal(dashRes.isError, false);
  assert.ok(dashRes.structuredContent !== undefined && 'defaultSafe' in dashRes.structuredContent);
});

test('MCP 2.0 serves ui:// review app and safe:// resources', async () => {
  const resList = await handleMcpMessage(
    { jsonrpc: '2.0', id: 11, method: 'resources/list', params: {} }, COMMANDS, false, runner);
  const uris = (resList?.result as { resources: { uri: string }[] }).resources.map((r) => r.uri);
  assert.deepEqual(uris, [
    'ui://safe/tx-review', 'safe://status', 'safe://auth', 'safe://profiles',
    'safe://labels', 'safe://policy', 'safe://fleet',
  ]);

  const tmplList = await handleMcpMessage(
    { jsonrpc: '2.0', id: 12, method: 'resources/templates/list', params: {} },
    COMMANDS, false, runner);
  const tmpls = (tmplList?.result as { resourceTemplates: { uriTemplate: string }[] })
    .resourceTemplates.map((t) => t.uriTemplate);
  assert.deepEqual(tmpls, [
    'safe://{chain}/{safe}/brief', 'safe://{chain}/{safe}/queue', 'safe://{chain}/{safe}/balances',
  ]);

  const uiRead = await handleMcpMessage({
    jsonrpc: '2.0', id: 13, method: 'resources/read',
    params: { uri: 'ui://safe/tx-review' },
  }, COMMANDS, false, runner);
  const uiContent = (uiRead?.result as { contents: { mimeType: string; text: string }[] })
    .contents[0];
  assert.ok(uiContent !== undefined);
  assert.equal(uiContent.mimeType, 'text/html;profile=mcp-app');
  assert.ok(uiContent.text.includes('ui/initialize'));
  assert.ok(uiContent.text.includes('Prompt-Injection Alert'));
  assert.ok(uiContent.text.includes('renderBrief'));
  assert.ok(uiContent.text.includes('https://app.safe.global/home?safe='));
  assert.ok(uiContent.text.includes('safe_onboard_action'));
  assert.ok(uiContent.text.includes('Step 01'));
  assert.ok(uiContent.text.includes('Step 02'));
  assert.ok(uiContent.text.includes('Step 03'));
  assert.ok(uiContent.text.includes('Discover by Owner'));

  const statusRead = await handleMcpMessage({
    jsonrpc: '2.0', id: 131, method: 'resources/read', params: { uri: 'safe://status' },
  }, COMMANDS, false, runner);
  const stEntry = (statusRead?.result as { contents: { text: string }[] }).contents[0];
  assert.ok(stEntry !== undefined);
  const stJson = JSON.parse(stEntry.text) as Record<string, unknown>;
  assert.ok('auth' in stJson && 'onboarding' in stJson);

  const seen: string[][] = [];
  const mockRunner: McpRunner = (argv) => {
    seen.push(argv);
    return Promise.resolve({ code: 0, stdout: '{"ok":true,"data":[]}\n', stderr: '' });
  };
  const bRead = await handleMcpMessage({
    jsonrpc: '2.0', id: 14, method: 'resources/read',
    params: { uri: 'safe://eth/0x0000000000000000000000000000000000000001/brief' },
  }, COMMANDS, false, mockRunner);
  const bContent = (bRead?.result as { contents: { mimeType: string }[] }).contents[0];
  assert.equal(bContent?.mimeType, 'application/json');
  assert.deepEqual(seen[0], [
    'brief', '--chain', 'eth', '--safe', '0x0000000000000000000000000000000000000001', '--json',
  ]);
});

test('MCP 2.0 rejects unknown safe:// resource URI with -32602', async () => {
  const badUri = await handleMcpMessage({
    jsonrpc: '2.0', id: 15, method: 'resources/read', params: { uri: 'safe://nope' },
  }, COMMANDS, false, runner);
  assert.equal((badUri?.error as { code: number }).code, -32602);
});

test('MCP 2.0 serves all 5 institutional workflow prompts', async () => {
  const pList = await handleMcpMessage(
    { jsonrpc: '2.0', id: 16, method: 'prompts/list', params: {} }, COMMANDS, false, runner);
  const pNames = (pList?.result as { prompts: { name: string }[] }).prompts.map((p) => p.name);
  assert.deepEqual(pNames, [
    'onboard', 'review-queue', 'prepare-transfer', 'audit-governance', 'verify-hardware-tx',
    'incident-pause',
  ]);

  const obGet = await handleMcpMessage({
    jsonrpc: '2.0', id: 161, method: 'prompts/get',
    params: { name: 'onboard', arguments: {} },
  }, COMMANDS, false, runner);
  const obMsg = (obGet?.result as { messages: { content: { text: string } }[] }).messages[0];
  assert.ok(obMsg?.content.text.includes('safe_auth_setup'));

  const safeAddr = '0x0000000000000000000000000000000000000001';
  const pGet = await handleMcpMessage({
    jsonrpc: '2.0', id: 17, method: 'prompts/get',
    params: { name: 'review-queue', arguments: { chain: 'eth', safe: safeAddr } },
  }, COMMANDS, false, runner);
  const pMsg = (pGet?.result as { messages: { content: { text: string } }[] }).messages[0];
  assert.ok(pMsg?.content.text.includes(`safe://eth/${safeAddr}/brief`));

  const pMissing = await handleMcpMessage({
    jsonrpc: '2.0', id: 18, method: 'prompts/get',
    params: { name: 'incident-pause', arguments: { chain: 'eth' } },
  }, COMMANDS, false, runner);
  assert.equal((pMissing?.error as { code: number }).code, -32602);
});

test('MCP curates primary tools by default and sets tool annotations', () => {
  const curated = mcpTools(COMMANDS, false, false);
  const full = mcpTools(COMMANDS, false, true);
  assert.ok(curated.length <= 14, `expected curated <= 14 tools, got ${curated.length}`);
  assert.ok(full.length > 25, `expected full > 25 tools, got ${full.length}`);
  const briefTool = curated.find((t) => t.name === 'safe_brief');
  assert.equal(briefTool?.annotations.readOnlyHint, true);

  const rw = mcpTools(COMMANDS, true, false);
  const confirm = rw.find((t) => t.name === 'safe_tx_propose_confirm');
  assert.ok(confirm !== undefined);
  assert.equal(confirm.annotations.destructiveHint, false);
  assert.ok(confirm.inputSchema.required.includes('expect-hash'));
});

test('safe_tx_propose_confirm pins expect-hash and strips dry-run', async () => {
  const unpinned = await handleMcpMessage({
    jsonrpc: '2.0', id: 90, method: 'tools/call',
    params: {
      name: 'safe_tx_propose_confirm',
      arguments: { chain: 'sep', safe: '0x0000000000000000000000000000000000000001', note: 'x' },
    },
  }, COMMANDS, true, runner);
  assert.equal((unpinned?.error as { code: number }).code, -32602);

  const seen: string[][] = [];
  const mockRunner: McpRunner = (argv) => {
    seen.push(argv);
    return Promise.resolve({ code: 0, stdout: '{"ok":true}\n', stderr: '' });
  };
  const hash = `0x${'ab'.repeat(32)}`;
  const okConfirm = await handleMcpMessage({
    jsonrpc: '2.0', id: 91, method: 'tools/call',
    params: {
      name: 'safe_tx_propose_confirm',
      arguments: {
        chain: 'sep', safe: '0x0000000000000000000000000000000000000001',
        note: 'pay', nonce: '5', 'dry-run': true, 'expect-hash': hash,
      },
    },
  }, COMMANDS, true, mockRunner);
  assert.equal((okConfirm?.result as { isError: boolean }).isError, false);
  const argv = seen[0];
  assert.ok(argv !== undefined);
  assert.ok(argv.includes('--yes') && argv.includes('--expect-hash'));
  assert.ok(!argv.includes('--dry-run'));
});

test('safe_onboard_action is app-only and handles save_safe and new_proposer', async () => {
  const ro = mcpTools(COMMANDS, false, false);
  const tool = ro.find((t) => t.name === 'safe_onboard_action');
  assert.deepEqual(tool?._meta, { ui: { visibility: ['app'] } });

  const calls: string[][] = [];
  const delAddr = '0x0000000000000000000000000000000000000002';
  const mockRunner: McpRunner = (argv) => {
    calls.push(argv);
    if (argv[0] === 'proposer' && argv[1] === 'new-key') {
      return Promise.resolve({
        code: 0, stdout: JSON.stringify({ ok: true, data: { address: delAddr } }), stderr: '',
      });
    }
    return Promise.resolve({ code: 0, stdout: '{"ok":true,"data":{}}\n', stderr: '' });
  };

  const prop = await handleMcpMessage({
    jsonrpc: '2.0', id: 201, method: 'tools/call',
    params: {
      name: 'safe_onboard_action',
      arguments: {
        action: 'new_proposer', storage: 'keychain', target: 'safe-proposer-base',
        chain: 'base', safe: '0x0000000000000000000000000000000000000001',
      },
    },
  }, COMMANDS, false, mockRunner);
  const propRes = prop?.result as { isError: boolean; structuredContent: Record<string, unknown> };
  assert.equal(propRes.isError, false);
  assert.equal(propRes.structuredContent.delegate, delAddr);
  assert.ok(String(propRes.structuredContent.walletSettingsUrl)
    .includes('https://app.safe.global/settings/setup?safe=base'));
  assert.deepEqual(calls[0], ['proposer', 'new-key', '--keychain', 'safe-proposer-base', '--yes',
    '--json']);

  const bad = await handleMcpMessage({
    jsonrpc: '2.0', id: 202, method: 'tools/call',
    params: { name: 'safe_onboard_action', arguments: { action: 'save_safe', safe: 'not-addr' } },
  }, COMMANDS, false, mockRunner);
  assert.equal((bad?.result as { isError: boolean }).isError, true);
});
