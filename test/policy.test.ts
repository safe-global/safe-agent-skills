import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFunctionData, erc20Abi, getAddress, maxUint256, parseAbi } from 'viem';
import { multiSendData } from '../src/build.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import { evaluatePolicy, loadPolicy } from '../src/policy.ts';

const DIR = mkdtempSync(join(tmpdir(), 'policy-'));
const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
const ALLOWED = getAddress(`0x${'11'.repeat(20)}`);
const BLOCKED = getAddress(`0x${'22'.repeat(20)}`);
const SPENDER = getAddress(`0x${'33'.repeat(20)}`);
const MSCO = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';

const ADMIN_ABI = parseAbi(['function upgradeTo(address newImplementation)']);

after(() => { rmSync(DIR, { recursive: true, force: true }); });

async function run(args: string[]) {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    out: (t) => { stdout += t; },
    err: (t) => { stderr += t; },
    isTTY: false,
    confirm: () => Promise.resolve(false),
  };
  const code = await main(args, COMMANDS, io);
  return { code, stdout, stderr };
}

test('loadPolicy and evaluatePolicy enforce chain, target, selector, value, and risk rules', () => {
  const file = join(DIR, 'policy.yaml');
  writeFileSync(file, [
    'allowedChains:',
    '  - sep',
    'allowedTargets:',
    `  - "${ALLOWED}"`,
    'blockedTargets:',
    `  - "${BLOCKED}"`,
    'blockedSelectors:',
    '  - "0xdeadbeef"',
    'maxNativeValueWei: "1000"',
    'allowDelegatecall: false',
    'allowSafeChanges: false',
    'allowUnlimitedApprovals: false',
    'allowAdminCalls: false',
  ].join('\n'));
  const policy = loadPolicy(file);

  assert.deepEqual(evaluatePolicy(policy, {
    chain: 'sep', safe: SAFE,
    tx: { to: ALLOWED, value: 500n, data: '0x', operation: 0 },
  }), []);

  const badBatch = multiSendData([
    { to: BLOCKED, value: 600n, data: '0xdeadbeef00', method: null, args: null },
    { to: ALLOWED, value: 600n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve',
        args: [SPENDER, maxUint256] }), method: null, args: null },
    { to: ALLOWED, value: 0n,
      data: encodeFunctionData({ abi: ADMIN_ABI, functionName: 'upgradeTo',
        args: [SPENDER] }), method: null, args: null },
  ]);
  const v = evaluatePolicy(policy, {
    chain: 'eth', safe: SAFE,
    tx: { to: MSCO, value: 0n, data: badBatch, operation: 1 },
  });
  assert.ok(v.some((m) => m.includes('allowedChains')));
  assert.ok(v.some((m) => m.includes('blockedTargets')));
  assert.ok(v.some((m) => m.includes('blockedSelectors')));
  assert.ok(v.some((m) => m.includes('maxNativeValueWei')));
  assert.ok(v.some((m) => m.includes('unlimited approval')));
  assert.ok(v.some((m) => m.includes('admin/upgrade call')));
});

test('safe policy check CLI exits 0 when allowed and 2 when violated', async () => {
  const file = join(DIR, 'cli-policy.yaml');
  writeFileSync(file, 'allowedChains:\n  - sep\nmaxNativeValueWei: "100"\n');
  const ok = await run(['policy', 'check', '--policy', file, '--chain', 'sep', '--safe', SAFE,
    '--to', ALLOWED, '--value', '50', '--json']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).data.allowed, true);

  const bad = await run(['policy', 'check', '--policy', file, '--chain', 'sep', '--safe', SAFE,
    '--to', ALLOWED, '--value', '500', '--json']);
  assert.equal(bad.code, 2);
  assert.equal(JSON.parse(bad.stdout).data.allowed, false);
});
