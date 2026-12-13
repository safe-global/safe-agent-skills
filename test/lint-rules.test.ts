import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { COMMANDS } from '../src/cli.ts';
import { MCP_COMMAND_SETS, mcpTools } from '../src/mcp.ts';
import { UI_TOOLS } from '../src/mcp-ui.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PROBE_FILE = join(ROOT, 'src', 'status.ts');

async function lintProbe(code: string) {
  const eslint = new ESLint({ cwd: ROOT });
  const [res] = await eslint.lintText(code, { filePath: PROBE_FILE });
  return res?.messages ?? [];
}

test('ESLint bans raw readFileSync/writeFileSync in src/ and names ./fs-safe.ts', async () => {
  const msgs = await lintProbe(
    "import { readFileSync } from 'node:fs';\nexport const x = readFileSync('a', 'utf8');\n",
  );
  const hit = msgs.find((m) => m.ruleId === 'no-restricted-imports');
  assert.ok(hit, `expected no-restricted-imports, got: ${JSON.stringify(msgs)}`);
  assert.match(hit.message, /fs-safe\.ts/);
});

test('ESLint bans bare fetch and globalThis.fetch in src/ and names safeFetch', async () => {
  const bare = await lintProbe("export const f = () => fetch('https://example.com');\n");
  const bareHit = bare.find((m) => m.ruleId === 'no-restricted-globals');
  assert.ok(bareHit, `expected no-restricted-globals, got: ${JSON.stringify(bare)}`);
  assert.match(bareHit.message, /safeFetch/);

  const global = await lintProbe(
    "export const f = () => globalThis.fetch('https://example.com');\n",
  );
  const globalHit = global.find((m) => m.ruleId === 'no-restricted-syntax');
  assert.ok(globalHit, `expected no-restricted-syntax, got: ${JSON.stringify(global)}`);
  assert.match(globalHit.message, /safeFetch/);
});

test('ESLint bans unbounded response .text()/.json() in src/ and names readText', async () => {
  const msgs = await lintProbe('export async function f(r: Response) { return r.json(); }\n');
  const hit = msgs.find((m) => m.ruleId === 'no-restricted-syntax');
  assert.ok(hit, `expected no-restricted-syntax, got: ${JSON.stringify(msgs)}`);
  assert.match(hit.message, /readText/);
});

test('ESLint bans viem/chains imports and double-casts (as unknown as) in src/', async () => {
  const chains = await lintProbe(
    "import { mainnet } from 'viem/chains';\nexport const id = mainnet.id;\n",
  );
  const chainsHit = chains.find((m) => m.ruleId === 'no-restricted-imports');
  assert.ok(chainsHit, `expected no-restricted-imports, got: ${JSON.stringify(chains)}`);
  assert.match(chainsHit.message, /src\/chains\.ts/);

  const cast = await lintProbe('export const x = (1 as unknown as string);\n');
  const castHit = cast.find((m) => m.ruleId === 'no-restricted-syntax');
  assert.ok(castHit, `expected no-restricted-syntax, got: ${JSON.stringify(cast)}`);
  assert.match(castHit.message, /double casts/i);
});

test('ESLint enforces <= 70 lines per function in src/ and disable reasons', async () => {
  const body = Array.from({ length: 72 }, (_, i) => `  const v${i} = ${i};`).join('\n');
  const longFn = await lintProbe(`export function big() {\n${body}\n  return v0;\n}\n`);
  assert.ok(longFn.some((m) => m.ruleId === 'max-lines-per-function'),
    `expected max-lines-per-function, got: ${JSON.stringify(longFn)}`);

  const directive = ['//', 'eslint-disable-next-line', 'eqeqeq'].join(' ');
  const noReason = await lintProbe(`${directive}\nexport const a = 1;\n`);
  assert.ok(noReason.some((m) => m.ruleId === 'local/disable-reason'),
    `expected local/disable-reason, got: ${JSON.stringify(noReason)}`);
});

test('MCP command registries and UI_TOOLS stay in sync with registered CLI commands', () => {
  const commandNames = new Set(COMMANDS.map((c) => c.name));
  for (const [group, names] of Object.entries(MCP_COMMAND_SETS)) {
    for (const name of names) {
      assert.ok(commandNames.has(name), `MCP_COMMAND_SETS.${group} names unknown CLI "${name}"`);
    }
  }
  const allTools = mcpTools(COMMANDS, true, true);
  const allToolNames = new Set(allTools.map((t) => t.name));
  for (const tool of UI_TOOLS) {
    assert.ok(allToolNames.has(tool), `UI_TOOLS names unknown MCP tool "${tool}"`);
  }
  for (const excluded of ['safe_proposer_new_key', 'safe_proposer_key_migrate']) {
    assert.equal(allToolNames.has(excluded), false, `${excluded} must not be exposed in MCP`);
  }
  for (const tool of allTools) {
    assert.equal('out' in tool.inputSchema.properties, false,
      `${tool.name} must not expose --out in MCP`);
  }
});
