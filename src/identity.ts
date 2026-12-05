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

/** Who calls: the User-Agent of each request and the origin fields of a proposal. */
export function identity(app: App, test: boolean): Identity {
  const name = NAMES[app];
  const appName = test ? `${name}-test` : name;
  return {
    userAgent: `${name} (+${REPO_URL}${test ? '; test' : ''})`,
    originName: appName,
    originUrl: REPO_URL,
    declared: { channel: 'CLI', appName, appUrl: REPO_URL },
  };
}
