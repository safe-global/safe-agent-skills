import { VERSION } from './version.ts';

export type App = 'cli' | 'skill';
type McpClient = 'claude' | 'codex' | 'cursor' | 'antigravity' | 'windsurf' | 'other';
type Identity = { userAgent: string; originName: string; originUrl: string;
  declared: { channel: 'CLI'; appName: string; appUrl: string } };

/** Replaced by the bundle build (esbuild define); a run from source has none. */
declare const SAFE_BUILD_APP: App | undefined;

export const APP: App = typeof SAFE_BUILD_APP === 'undefined' ? 'cli' : SAFE_BUILD_APP;

const REPO_URL = 'https://github.com/safe-global/safe-agent-skills';
// Safe's data team parses these names: the skill name stays fixed for the skill archives.
const NAMES: Record<App, string> = { cli: `safe-cli/${VERSION}`, skill: 'safe-agent-skill/1.0' };
const MCP_CLIENT_PATTERNS: readonly [RegExp, McpClient][] = [
  [/claude/i, 'claude'],
  [/codex|openai/i, 'codex'],
  [/cursor/i, 'cursor'],
  [/antigravity|gemini/i, 'antigravity'],
  [/windsurf|codeium/i, 'windsurf'],
];
let mcpActive = false;
let mcpClient: McpClient | null = null;

/** Maps an MCP initialize clientInfo.name to an allowlisted host family (never raw text). */
export function classifyMcpClient(name: unknown): McpClient {
  if (typeof name !== 'string' || name.trim() === '') return 'other';
  return MCP_CLIENT_PATTERNS.find(([re]) => re.test(name))?.[1] ?? 'other';
}

/** Marks this process as an MCP server (optionally with an allowlisted host family). */
export function setMcpContext(active: boolean, client: McpClient | null = null): void {
  mcpActive = active;
  mcpClient = active ? client : null;
}

/** Minimal User-Agent without MCP/client tags, for third-party hosts such as public RPC nodes. */
export function publicUserAgent(app: App): string {
  return `${NAMES[app]} (+${REPO_URL})`;
}

/** Who calls: the User-Agent of each request and the origin fields of a proposal. */
export function identity(app: App, test: boolean): Identity {
  const name = NAMES[app];
  const appName = test ? `${name}-test` : name;
  const comments = [mcpActive ? 'mcp' : null, mcpClient, test ? 'test' : null]
    .filter((comment) => comment !== null).map((comment) => `; ${comment}`);
  return {
    userAgent: `${name} (+${REPO_URL}${comments.join('')})`,
    originName: appName,
    originUrl: REPO_URL,
    declared: { channel: 'CLI', appName, appUrl: REPO_URL },
  };
}
