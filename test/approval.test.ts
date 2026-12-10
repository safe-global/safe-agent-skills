import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  mintApprovalToken, policyDigestOf, verifyAndConsumeApprovalToken,
} from '../src/approval.ts';
import { COMMANDS, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import type { Ports } from '../src/runtime.ts';

const HASH = `0x${'ab'.repeat(32)}` as const;
const SAFE = '0x0000000000000000000000000000000000000001' as const;

function makePorts(dir: string, nowRef: { now: number }): Ports {
  return {
    clock: () => nowRef.now,
    env: {},
    configDir: dir,
    fetch: globalThis.fetch,
  };
}

test('ApprovalToken verifies binding, rejects tamper/expiry, and is strictly single-use', () => {
  const dir = mkdtempSync(join(tmpdir(), 'safe-approval-'));
  const nowRef = { now: 1_700_000_000_000 };
  const ports = makePorts(dir, nowRef);
  try {
    const policyFile = join(dir, 'policy.yaml');
    writeFileSync(policyFile, 'requireApprovalToken: true\n');
    const digest = policyDigestOf(policyFile);
    assert.equal(digest.length, 64);

    const { token } = mintApprovalToken({
      safeTxHash: HASH, chainId: 11155111, safe: SAFE, nonce: '7',
      policyDigest: digest, ttlSeconds: 60,
    }, ports);

    // Wrong nonce refused
    const wrongNonce = verifyAndConsumeApprovalToken(token, {
      safeTxHash: HASH, chainId: 11155111, safe: SAFE, nonce: '8', policyDigest: digest,
    }, ports);
    assert.equal(wrongNonce.ok, false);

    // Tampered token refused
    const tampered = verifyAndConsumeApprovalToken(`${token}x`, {
      safeTxHash: HASH, chainId: 11155111, safe: SAFE, nonce: '7', policyDigest: digest,
    }, ports);
    assert.equal(tampered.ok, false);

    // Valid token consumed once
    const good = verifyAndConsumeApprovalToken(token, {
      safeTxHash: HASH, chainId: 11155111, safe: SAFE, nonce: '7', policyDigest: digest,
    }, ports);
    assert.equal(good.ok, true);

    // Replay refused
    const replay = verifyAndConsumeApprovalToken(token, {
      safeTxHash: HASH, chainId: 11155111, safe: SAFE, nonce: '7', policyDigest: digest,
    }, ports);
    assert.equal(replay.ok, false);
    assert.match(replay.error.message, /already been used/);

    // Expired token refused
    const { token: expToken } = mintApprovalToken({
      safeTxHash: HASH, chainId: 11155111, safe: SAFE, nonce: '9', ttlSeconds: 5,
    }, ports);
    nowRef.now += 6_000;
    const expired = verifyAndConsumeApprovalToken(expToken, {
      safeTxHash: HASH, chainId: 11155111, safe: SAFE, nonce: '9',
    }, ports);
    assert.equal(expired.ok, false);
    assert.match(expired.error.message, /expired/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tx approve-plan refuses non-TTY / --json so agents cannot mint tokens', async () => {
  let stdout = '';
  const io: Io = {
    out: (t) => { stdout += t; }, err: () => { /* noop */ },
    isTTY: false, confirm: () => Promise.resolve(true),
  };
  const code = await main([
    'tx', 'approve-plan', '--chain', 'sep', '--safe', SAFE, '--hash', HASH, '--nonce', '1',
    '--yes', '--json',
  ], COMMANDS, io);
  assert.equal(code, 2);
  const body = JSON.parse(stdout) as { ok: boolean; error: { message: string } };
  assert.equal(body.ok, false);
  assert.match(body.error.message, /interactive human terminal/);
});
