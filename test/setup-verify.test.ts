import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress } from 'viem';
import type { ChainSetup } from '../src/export.ts';
import { compareChain, loadSpec } from '../src/setup-verify.ts';

const DIR = mkdtempSync(join(tmpdir(), 'setup-verify-'));
const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const SINGLETON = getAddress(`0x${'29'.repeat(20)}`);
const OWNER1 = getAddress(`0x${'11'.repeat(20)}`);
const OWNER2 = getAddress(`0x${'22'.repeat(20)}`);
const MODULE1 = getAddress(`0x${'33'.repeat(20)}`);
const GUARD1 = getAddress(`0x${'44'.repeat(20)}`);
const FALLBACK = getAddress(`0x${'55'.repeat(20)}`);

after(() => { rmSync(DIR, { recursive: true, force: true }); });

function writeSpecFile(name: string, yaml: string): string {
  const file = join(DIR, name);
  writeFileSync(file, yaml);
  return file;
}

const SAMPLE_YAML = [
  `safe: "${SAFE}"`,
  'chains:',
  '  sep:',
  '    chainId: 11155111',
  '    version: "1.4.1"',
  `    singleton: "${SINGLETON}"`,
  '    threshold: 1',
  '    owners:',
  `      "${OWNER1}": "no code"`,
  '    modules: []',
  '    guard: null',
  `    fallbackHandler: "${FALLBACK}"`,
  '    nested: {}',
].join('\n');

function liveSep(over: Partial<ChainSetup['setup']> = {}): ChainSetup {
  return {
    chain: 'sep', chainId: 11155111, block: 100n,
    setup: {
      version: '1.4.1', singleton: SINGLETON, threshold: 1,
      owners: { [OWNER1]: 'no code' }, modules: [], guard: null,
      fallbackHandler: FALLBACK, ...over,
    },
    nested: {},
    orderedOwners: [OWNER1],
    orderedModules: [],
  };
}

test('loadSpec parses valid export YAML and rejects invalid specs', () => {
  const file = writeSpecFile('valid.yaml', SAMPLE_YAML);
  const spec = loadSpec(file);
  assert.equal(spec.safe, SAFE);
  const sep = spec.chains.sep;
  if (sep === undefined) throw new Error('expected sep');
  assert.equal(sep.threshold, 1);
  assert.deepEqual(sep.owners, { [OWNER1]: 'no code' });

  const bad = writeSpecFile('bad.yaml', 'safe: "not-an-address"\nchains: {}\n');
  assert.throws(() => loadSpec(bad), /not a valid address/);
});

test('compareChain reports zero drift when matching and exact drifts on changes', () => {
  const spec = loadSpec(writeSpecFile('match.yaml', SAMPLE_YAML));
  const sep = spec.chains.sep;
  if (sep === undefined) throw new Error('expected sep in spec');
  assert.deepEqual(compareChain('sep', sep, liveSep()), []);

  const absent = compareChain('sep', sep, undefined);
  assert.deepEqual(absent, [{ chain: 'sep', field: 'deployment',
    expected: 'deployed', actual: 'absent' }]);

  const drifted = compareChain('sep', sep, liveSep({
    threshold: 2,
    owners: { [OWNER1]: 'no code', [OWNER2]: 'no code' },
    modules: [MODULE1],
    guard: GUARD1,
  }));
  assert.deepEqual(drifted.map((d) => d.field), ['threshold', 'owners', 'modules', 'guard']);
});
