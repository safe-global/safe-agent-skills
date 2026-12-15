import { readFileSync } from 'node:fs';

declare const SAFE_BUILD_VERSION: string | undefined;

/** The version that the build fixes in a bundle; a run from the source reads package.json. */
export const VERSION: string = typeof SAFE_BUILD_VERSION === 'string' ? SAFE_BUILD_VERSION
  : (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as
    { version: string }).version;
