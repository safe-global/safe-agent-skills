import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildMcpb } from '../scripts/mcpb.ts';
import { VERSION } from '../src/version.ts';

function assertGeneratedRegistry(dir: string, mcpbPath: string): void {
  const expectedSha = createHash('sha256').update(readFileSync(mcpbPath)).digest('hex');
  const genSrv = JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8')) as {
    name: string; version: string;
    packages: { registryType: string; identifier: string; fileSha256: string;
      transport: { type: string } }[];
  };
  assert.equal(genSrv.name, 'io.github.safe-global/safe-cli');
  assert.equal(genSrv.version, VERSION);
  const entry = genSrv.packages[0];
  assert.ok(entry !== undefined, 'missing packages[0]');
  assert.equal(entry.registryType, 'mcpb');
  assert.equal(entry.fileSha256, expectedSha);
  assert.equal(entry.transport.type, 'stdio');
  const sums = readFileSync(join(dir, 'SHA256SUMS'), 'utf8');
  assert.ok(sums.includes('  safe.mjs\n'), 'SHA256SUMS must list safe.mjs');
  assert.ok(sums.includes(`${expectedSha}  b.mcpb\n`), 'SHA256SUMS must list mcpb digest');
}

test('buildMcpb produces a valid, reproducible .mcpb Claude Desktop extension', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safe-mcpb-'));
  try {
    const a = buildMcpb(join(dir, 'a.mcpb'));
    const b = buildMcpb(join(dir, 'b.mcpb'));
    assert.ok(readFileSync(a).equals(readFileSync(b)), 'mcpb archive must be reproducible');

    execFileSync('unzip', ['-t', a], { stdio: 'pipe' });
    const out = join(dir, 'unpacked');
    execFileSync('unzip', ['-q', a, '-d', out]);
    for (const file of ['manifest.json', 'icon.png', 'LICENSE', 'README.md', 'server/safe.mjs']) {
      assert.ok(existsSync(join(out, file)), `missing ${file} in .mcpb`);
    }

    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as {
      manifest_version: string;
      name: string;
      version: string;
      icon: string;
      server: { type: string; entry_point: string; mcp_config: { args: string[] } };
      user_config: { api_key: { sensitive: boolean; required: boolean } };
    };
    assert.equal(manifest.manifest_version, '0.3');
    assert.equal(manifest.name, 'safe-cli');
    assert.equal(manifest.version, VERSION);
    assert.equal(manifest.icon, 'icon.png');
    assert.equal(manifest.server.type, 'node');
    assert.equal(manifest.server.entry_point, 'server/safe.mjs');
    assert.ok(manifest.server.mcp_config.args.includes('--allow-writes'));
    assert.equal(manifest.user_config.api_key.sensitive, true);
    assert.equal(manifest.user_config.api_key.required, false);

    const server = join(out, 'server/safe.mjs');
    const ver = execFileSync(process.execPath, [server, '--version'], { encoding: 'utf8' });
    assert.equal(ver.trim(), VERSION);

    const cfgDir = join(dir, 'cfg');
    const authOut = execFileSync(process.execPath, [server, 'auth', 'status', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, XDG_CONFIG_HOME: cfgDir, SAFE_API_KEY: '${user_config.api_key}' },
    });
    const authJson = JSON.parse(authOut) as { ok: boolean; data: { configured: boolean;
      source: string } };
    assert.equal(authJson.ok, true);
    assert.equal(authJson.data.configured, false);
    assert.equal(authJson.data.source, 'none');

    const rpcIn = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    ].join('\n') + '\n';
    const rpcOut = execFileSync(process.execPath, [server, 'mcp'], {
      encoding: 'utf8', input: rpcIn,
      env: { ...process.env, XDG_CONFIG_HOME: cfgDir, SAFE_API_KEY: '' },
    });
    const lines = rpcOut.trim().split('\n').map((l) => JSON.parse(l) as {
      result?: { tools?: { name: string }[] };
    });
    const toolNames = lines[1]?.result?.tools?.map((t) => t.name) ?? [];
    assert.ok(toolNames.includes('safe_onboard'), 'safe_onboard tool must be exposed');
    assertGeneratedRegistry(dir, a);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('.claude-plugin/plugin.json configures the local MCP server via CLAUDE_PLUGIN_ROOT', () => {
  const root = new URL('../', import.meta.url);
  const plugin = JSON.parse(readFileSync(new URL('.claude-plugin/plugin.json', root), 'utf8')) as {
    mcpServers?: { safe?: { command?: string; args?: string[] } };
  };
  const safeSrv = plugin.mcpServers?.safe;
  assert.ok(safeSrv !== undefined, 'missing mcpServers.safe');
  assert.equal(safeSrv.command, 'node');
  const scriptArg = safeSrv.args?.[0] ?? '';
  assert.ok(scriptArg.startsWith('${CLAUDE_PLUGIN_ROOT}/'), 'must use ${CLAUDE_PLUGIN_ROOT}');
  const rel = scriptArg.slice('${CLAUDE_PLUGIN_ROOT}/'.length);
  assert.ok(existsSync(new URL(rel, root)), `missing plugin MCP script: ${rel}`);
  assert.ok(safeSrv.args?.includes('mcp'));
});

test('server.json MCP Registry manifest targets GitHub Release mcpb with sha256', () => {
  const root = new URL('../', import.meta.url);
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
    version: string; mcpName: string;
  };
  const srv = JSON.parse(readFileSync(new URL('server.json', root), 'utf8')) as {
    name: string; version: string;
    packages: { registryType: string; identifier: string; version: string; fileSha256: string;
      transport: { type: string } }[];
  };
  assert.equal(srv.name, pkg.mcpName);
  assert.equal(srv.name, 'io.github.safe-global/safe-cli');
  assert.equal(srv.version, pkg.version);
  const mcpbPkg = srv.packages[0];
  assert.ok(mcpbPkg !== undefined, 'missing packages[0] in server.json');
  assert.equal(mcpbPkg.registryType, 'mcpb');
  assert.equal(mcpbPkg.identifier,
    'https://github.com/safe-global/safe-agent-skills/releases/download/' +
      `v${pkg.version}/safe-cli.mcpb`);
  assert.equal(mcpbPkg.version, pkg.version);
  assert.match(mcpbPkg.fileSha256, /^[0-9a-f]{64}$/);
  assert.equal(mcpbPkg.transport.type, 'stdio');
});
