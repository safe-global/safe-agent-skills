import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import pkg from '../package.json' with { type: 'json' };
import {
  APP, classifyMcpClient, identity, publicUserAgent, setMcpContext, withRunComment,
} from '../src/identity.ts';

const REPO = 'https://github.com/safe-global/safe-agent-skills';
const SCRIPT = readFileSync(new URL('../scripts/safe-api.sh', import.meta.url), 'utf8');

/** The User-Agent that scripts/safe-api.sh builds, from its own UA lines. */
function scriptUserAgent(test: boolean): string {
  const lines = SCRIPT.split('\n').filter((line) => /^UA=|\|\| UA=/.test(line));
  assert.equal(lines.length, 2);
  const env = { PATH: process.env.PATH ?? '', ...(test ? { SAFE_AGENT_SKILL_TEST: '1' } : {}) };
  return execFileSync('bash', ['-c', `${lines.join('\n')}\nprintf %s "$UA"`],
    { env, encoding: 'utf8' });
}

test('the CLI identity has the exact strings that Safe parses', () => {
  const name = `safe-cli/${pkg.version}`;
  assert.equal(APP, 'cli');
  assert.deepEqual(identity('cli', false), { userAgent: `${name} (+${REPO})`, originName: name,
    originUrl: REPO, declared: { channel: 'CLI', appName: name, appUrl: REPO } });
  assert.deepEqual(identity('cli', true), { userAgent: `${name} (+${REPO}; test)`,
    originName: `${name}-test`, originUrl: REPO,
    declared: { channel: 'CLI', appName: `${name}-test`, appUrl: REPO } });
});

test('the skill identity is the one of safe-api.sh; a test run adds -test to both names', () => {
  assert.equal(identity('skill', false).userAgent, `safe-agent-skill/1.0 (+${REPO})`);
  assert.equal(identity('skill', true).userAgent, `safe-agent-skill/1.0 (+${REPO}; test)`);
  for (const test of [false, true]) {
    const name = test ? 'safe-agent-skill/1.0-test' : 'safe-agent-skill/1.0';
    const { userAgent, ...origin } = identity('skill', test);
    assert.deepEqual(origin, { originName: name, originUrl: REPO,
      declared: { channel: 'CLI', appName: name, appUrl: REPO } });
    assert.equal(userAgent, scriptUserAgent(test));
  }
});

test('an export run adds an export comment to the User-Agent only; the names stay', () => {
  withRunComment('export', () => {
    for (const [app, name] of [['cli', `safe-cli/${pkg.version}`],
      ['skill', 'safe-agent-skill/1.0']] as const) {
      assert.equal(identity(app, false).userAgent, `${name} (+${REPO}; export)`);
      assert.equal(identity(app, true).userAgent, `${name} (+${REPO}; export; test)`);
      assert.equal(identity(app, true).originName, `${name}-test`);
    }
  });
  assert.equal(identity('cli', false).userAgent, `safe-cli/${pkg.version} (+${REPO})`);
});

test('withRunComment isolates concurrent async tasks (no User-Agent bleed in MCP)', async () => {
  const name = `safe-cli/${pkg.version}`;
  const delay = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
  const [exported, sibling] = await Promise.all([
    withRunComment('export', async () => {
      await delay(15);
      return identity('cli', false).userAgent;
    }),
    (async () => {
      await delay(5);
      return identity('cli', false).userAgent;
    })(),
  ]);
  assert.equal(exported, `${name} (+${REPO}; export)`);
  assert.equal(sibling, `${name} (+${REPO})`);
});

test('MCP context tags User-Agent with mcp + allowlisted client and survives export reset', () => {
  const name = `safe-cli/${pkg.version}`;
  assert.equal(classifyMcpClient('claude-ai'), 'claude');
  assert.equal(classifyMcpClient('Claude Code'), 'claude');
  assert.equal(classifyMcpClient('codex-cli'), 'codex');
  assert.equal(classifyMcpClient('Cursor'), 'cursor');
  assert.equal(classifyMcpClient('antigravity'), 'antigravity');
  assert.equal(classifyMcpClient('windsurf'), 'windsurf');
  assert.equal(classifyMcpClient('evil\r\nheader'), 'other');
  assert.equal(classifyMcpClient(undefined), 'other');

  setMcpContext(true);
  try {
    assert.equal(identity('cli', false).userAgent, `${name} (+${REPO}; mcp)`);
    setMcpContext(true, classifyMcpClient('claude-ai'));
    assert.equal(identity('cli', false).userAgent, `${name} (+${REPO}; mcp; claude)`);
    assert.equal(identity('cli', true).userAgent, `${name} (+${REPO}; mcp; claude; test)`);
    withRunComment('export', () => {
      assert.equal(identity('cli', false).userAgent, `${name} (+${REPO}; mcp; claude; export)`);
    });
    assert.equal(identity('cli', false).userAgent, `${name} (+${REPO}; mcp; claude)`);
    assert.equal(publicUserAgent('cli'), `${name} (+${REPO})`);
    assert.equal(publicUserAgent('skill'), `safe-agent-skill/1.0 (+${REPO})`);
  } finally {
    setMcpContext(false);
  }
  assert.equal(identity('cli', false).userAgent, `${name} (+${REPO})`);
});
