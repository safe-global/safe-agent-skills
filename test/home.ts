import { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The config home of this test process and of the CLI runs that it starts, so that no test
 * reads or writes the config of the user. */
export const CONFIG_HOME = mkdtempSync(join(tmpdir(), 'safe-config-'));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;
after(() => { rmSync(CONFIG_HOME, { recursive: true, force: true }); });
