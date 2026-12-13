import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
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
  assert.ok(ro.some((t) => t.name === 'safe_onboard'));
  assert.ok(ro.some((t) => t.name === 'safe_status'));
  assert.ok(ro.some((t) => t.name === 'safe_tx_verify'));
  assert.ok(!ro.some((t) => t.name === 'safe_tx_propose'));
  assert.ok(!ro.some((t) => t.name === 'safe_mcp'));
  assert.ok(!ro.some((t) => t.name === 'safe_init'));
  assert.ok(rw.some((t) => t.name === 'safe_onboard'));
  assert.ok(rw.some((t) => t.name === 'safe_tx_propose'));
  assert.ok(rw.some((t) => t.name === 'safe_tx_swap'));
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

test('MCP 2.0 advertises resources/prompts and attaches UI _meta', async () => {
  const init = await handleMcpMessage(
    { jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }, COMMANDS, true, runner);
  const caps = (init?.result as { capabilities: Record<string, unknown> }).capabilities;
  assert.ok('tools' in caps && 'resources' in caps && 'prompts' in caps);

  const ro = mcpTools(COMMANDS, false);
  assert.ok(ro.some((t) => t.name === 'safe_auth_status'));
  assert.ok(ro.some((t) => t.name === 'safe_brief'));

  const rw = mcpTools(COMMANDS, true);
  for (const name of [
    'safe_queue', 'safe_tx_verify', 'safe_tx_propose', 'safe_tx_swap', 'safe_brief',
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
    'ui://safe/tx-review', 'safe://status', 'safe://auth', 'safe://fleet',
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
  assert.ok(uiContent.text.includes('#7ffab7'));
  assert.ok(uiContent.text.includes('--on-accent:#0a0a0a'));
  assert.ok(uiContent.text.includes('0px'));
  assert.ok(uiContent.text.includes('<svg'));
  assert.ok(!uiContent.text.includes('badge ok'));
  assert.ok(uiContent.text.includes('badge neutral'));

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
  ]);

  const obGet = await handleMcpMessage({
    jsonrpc: '2.0', id: 161, method: 'prompts/get',
    params: { name: 'onboard', arguments: {} },
  }, COMMANDS, false, runner);
  const obMsg = (obGet?.result as { messages: { content: { text: string } }[] }).messages[0];
  assert.ok(obMsg?.content.text.includes('safe_onboard'));

  const safeAddr = '0x0000000000000000000000000000000000000001';
  const pGet = await handleMcpMessage({
    jsonrpc: '2.0', id: 17, method: 'prompts/get',
    params: { name: 'review-queue', arguments: { chain: 'eth', safe: safeAddr } },
  }, COMMANDS, false, runner);
  const pMsg = (pGet?.result as { messages: { content: { text: string } }[] }).messages[0];
  assert.ok(pMsg?.content.text.includes(`safe://eth/${safeAddr}/brief`));

  const pMissing = await handleMcpMessage({
    jsonrpc: '2.0', id: 18, method: 'prompts/get',
    params: { name: 'verify-hardware-tx', arguments: {} },
  }, COMMANDS, false, runner);
  assert.equal((pMissing?.error as { code: number }).code, -32602);
});

test('MCP curates primary tools by default and sets tool annotations', () => {
  const curated = mcpTools(COMMANDS, false, false);
  const full = mcpTools(COMMANDS, false, true);
  assert.ok(curated.length <= 14, `expected curated <= 14 tools, got ${curated.length}`);
  assert.ok(full.length > curated.length, `expected full > curated, got ${full.length}`);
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

test('MCP enforces _appToken on app-only tools and blocks flag injection and export --out',
  async () => {
    const token = 'session_secret_token_abc';
    const noTok = await handleMcpMessage({
      jsonrpc: '2.0', id: 301, method: 'tools/call',
      params: { name: 'safe_onboard_action', arguments: { action: 'save_safe', safe: '0x1' } },
    }, COMMANDS, true, runner, { appToken: token });
    assert.equal((noTok?.error as { code: number }).code, -32602);

    const injected = await handleMcpMessage({
      jsonrpc: '2.0', id: 302, method: 'tools/call',
      params: { name: 'safe_status', arguments: { safe: '0x1', 'help=true': true } },
    }, COMMANDS, false, runner, { appToken: token });
    assert.equal((injected?.error as { code: number }).code, -32602);

    const exportOut = await handleMcpMessage({
      jsonrpc: '2.0', id: 303, method: 'tools/call',
      params: {
        name: 'safe_export_setup',
        arguments: { safe: '0x0000000000000000000000000000000000000001', out: '/tmp/x' },
      },
    }, COMMANDS, false, runner, { allTools: true, appToken: token });
    assert.equal((exportOut?.error as { code: number }).code, -32602);

    const transferOut = await handleMcpMessage({
      jsonrpc: '2.0', id: 304, method: 'tools/call',
      params: {
        name: 'safe_tx_transfer',
        arguments: {
          chain: 'sep', safe: '0x0000000000000000000000000000000000000001',
          to: '0x0000000000000000000000000000000000000002', amount: '1', out: '/tmp/x',
        },
      },
    }, COMMANDS, true, runner, { allTools: true, appToken: token });
    assert.equal((transferOut?.error as { code: number }).code, -32602);

    const keyMigrate = await handleMcpMessage({
      jsonrpc: '2.0', id: 305, method: 'tools/call',
      params: { name: 'safe_proposer_key_migrate', arguments: {} },
    }, COMMANDS, true, runner, { allTools: true, appToken: token });
    assert.equal((keyMigrate?.error as { code: number }).code, -32602);
  });

test('safe_review_dashboard rejects unknown, partial, and bad-checksum arguments', async () => {
  const badChecksum = '0x49f2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
  for (const args of [
    { foo: 'bar' },
    { chain: 'eth' },
    { chain: '--bad', safe: '0x0000000000000000000000000000000000000001' },
    { chain: 'eth', safe: badChecksum },
  ]) {
    const r = await handleMcpMessage({
      jsonrpc: '2.0', id: 401, method: 'tools/call',
      params: { name: 'safe_review_dashboard', arguments: args },
    }, COMMANDS, false, runner);
    assert.equal((r?.error as { code: number }).code, -32602);
  }
});

test('MCP rejects bad EIP-55 checksums on safe:// and onboard, and bounds UI callRpc', async () => {
  const badChecksum = '0x49f2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
  const badUri = await handleMcpMessage({
    jsonrpc: '2.0', id: 402, method: 'resources/read',
    params: { uri: `safe://eth/${badChecksum}/brief` },
  }, COMMANDS, false, runner);
  assert.equal((badUri?.error as { code: number }).code, -32602);

  const badSave = await handleMcpMessage({
    jsonrpc: '2.0', id: 403, method: 'tools/call',
    params: {
      name: 'safe_onboard_action',
      arguments: { action: 'save_safe', safe: badChecksum },
    },
  }, COMMANDS, false, runner);
  assert.equal((badSave?.result as { isError: boolean }).isError, true);
});

test('ui://safe/tx-review inline <script> parses cleanly as valid JavaScript with RPC timeout',
  async () => {
    const uiRead = await handleMcpMessage({
      jsonrpc: '2.0', id: 404, method: 'resources/read',
      params: { uri: 'ui://safe/tx-review' },
    }, COMMANDS, false, runner);
    const html = (uiRead?.result as { contents: { text: string }[] }).contents[0]?.text ?? '';
    assert.ok(html.includes('RPC_TIMEOUT_MS') && html.includes('clearTimeout'));
    const scriptBody = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? '';
    assert.ok(scriptBody.length > 0, 'missing inline <script> in ui://safe/tx-review');
    assert.doesNotThrow(() => new Script(scriptBody));
  });
