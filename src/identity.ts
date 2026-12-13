import { VERSION } from './version.ts';

export type App = 'cli' | 'skill';
export type McpClient = 'claude' | 'codex' | 'cursor' | 'antigravity' | 'windsurf' | 'other';
export type Identity = { userAgent: string; originName: string; originUrl: string;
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
// Safe counts the runs of a command by this comment of the User-Agent, as `export`.
let runComment: 'export' | null = null;
let mcpActive = false;
let mcpClient: McpClient | null = null;

/** Sets the comment of the User-Agent of every later request of this process; null: none. */
export function setRunComment(comment: 'export' | null): void {
  runComment = comment;
}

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

/** Who calls: the User-Agent of each request and the origin fields of a proposal. */
export function identity(app: App, test: boolean): Identity {
  const name = NAMES[app];
  const appName = test ? `${name}-test` : name;
  const parts = [
    ...(mcpActive ? ['mcp'] : []),
    ...(mcpActive && mcpClient !== null ? [mcpClient] : []),
    ...(runComment === null ? [] : [runComment]),
    ...(test ? ['test'] : []),
  ];
  const suffix = parts.length === 0 ? '' : `; ${parts.join('; ')}`;
  return {
    userAgent: `${name} (+${REPO_URL}${suffix})`,
    originName: appName,
    originUrl: REPO_URL,
    declared: { channel: 'CLI', appName, appUrl: REPO_URL },
  };
}
