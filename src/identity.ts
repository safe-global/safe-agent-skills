import { VERSION } from './version.ts';

export type App = 'cli' | 'skill';
export type Identity = { userAgent: string; originName: string; originUrl: string;
  declared: { channel: 'CLI'; appName: string; appUrl: string } };

/** Replaced by the bundle build (esbuild define); a run from source has none. */
declare const SAFE_BUILD_APP: App | undefined;

export const APP: App = typeof SAFE_BUILD_APP === 'undefined' ? 'cli' : SAFE_BUILD_APP;

const REPO_URL = 'https://github.com/safe-global/safe-agent-skills';
// Safe's data team parses these names: the skill name stays fixed for the skill archives.
const NAMES: Record<App, string> = { cli: `safe-cli/${VERSION}`, skill: 'safe-agent-skill/1.0' };
// Safe counts the runs of a command by this comment of the User-Agent, as `export`.
let runComment: 'export' | null = null;

/** Sets the comment of the User-Agent of every later request of this process; null: none. */
export function setRunComment(comment: 'export' | null): void {
  runComment = comment;
}

/** Who calls: the User-Agent of each request and the origin fields of a proposal. */
export function identity(app: App, test: boolean): Identity {
  const name = NAMES[app];
  const appName = test ? `${name}-test` : name;
  const comment = runComment === null ? '' : `; ${runComment}`;
  return {
    userAgent: `${name} (+${REPO_URL}${comment}${test ? '; test' : ''})`,
    originName: appName,
    originUrl: REPO_URL,
    declared: { channel: 'CLI', appName, appUrl: REPO_URL },
  };
}
