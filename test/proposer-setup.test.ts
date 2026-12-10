import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { delegateTypedData } from '../src/delegate.ts';
import { CliError } from '../src/errors.ts';
import type { ExecRunner } from '../src/key-vault.ts';
import { formatProposerSetupLine, runProposerSetup } from '../src/proposer-setup.ts';

const TEST_SAFE = '0x0000000000000000000000000000000000000001';

function extractCsrf(html: string): string {
  const m = /const CSRF = "([0-9a-f]+)";/.exec(html);
  assert.ok(m?.[1] !== undefined, 'expected CSRF token in HTML');
  return m[1];
}

function rawGetWithHost(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1', port, path, method: 'GET', headers: { Host: host },
    }, (res) => {
      res.resume();
      res.on('end', () => { resolve(res.statusCode ?? 0); });
    });
    req.on('error', reject);
    req.end();
  });
}

test('proposer setup stores key in vault and verifies owner EIP-712 sig', async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const nonOwner = privateKeyToAccount(generatePrivateKey());
  const execCalls: { cmd: string; args: string[]; input?: string }[] = [];
  const mockExec: ExecRunner = (cmd, args, input) => {
    execCalls.push({ cmd, args, input });
    if (args[0] === 'find-generic-password') throw new Error('not found');
    return '';
  };
  const submitted: Record<string, unknown>[] = [];
  let setupUrl = '';
  let urlReady!: () => void;
  const waitUrl = new Promise<void>((r) => { urlReady = r; });

  const setupPromise = runProposerSetup({
    chain: 'sep',
    safe: TEST_SAFE,
    noOpen: true,
    timeoutMs: 10_000,
    exec: mockExec,
    platform: 'darwin',
    fetchOwners: () => Promise.resolve([owner.address]),
    resolveChainId: () => Promise.resolve(11155111),
    submitDelegate: (_c, body) => {
      submitted.push(body);
      return Promise.resolve({ status: 201, body: {} });
    },
    onUrl: (u) => { setupUrl = u; urlReady(); },
  });
  await waitUrl;
  const parsed = new URL(setupUrl);
  const base = parsed.origin;

  // 1. Hardened HTML & Host check
  const pageRes = await fetch(setupUrl);
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get('x-frame-options'), 'DENY');
  const html = await pageRes.text();
  assert.ok(html.includes(owner.address) && html.includes('eth_signTypedData_v4'));
  const csrf = extractCsrf(html);
  assert.equal(await rawGetWithHost(Number(parsed.port), parsed.pathname, 'evil.example:9'), 403);
  const badCsrf = await fetch(`${base}/prepare`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csrf: '00', storage: 'keychain', target: 'safe-proposer-sep' }),
  });
  assert.equal(badCsrf.status, 403);

  // 3. Step 1: Prepare generates key into macOS Keychain via stdin, never leaks key in HTTP JSON
  const prepRes = await fetch(`${base}/prepare`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csrf, storage: 'keychain', target: 'safe-proposer-sep' }),
  });
  assert.equal(prepRes.status, 200);
  const prepText = await prepRes.text();
  const prep = JSON.parse(prepText) as {
    ok: boolean;
    delegate: string;
    typedData: {
      domain: { name: string; version: string; chainId: number; safe: `0x${string}` };
      types: {
        EIP712Domain: readonly { name: string; type: string }[];
        Delegate: readonly { name: string; type: string }[];
      };
      primaryType: 'Delegate';
      message: { delegateAddress: `0x${string}`; totp: number; action: 'add' };
    };
  };
  assert.equal(prep.ok, true);
  const addCall = execCalls.find((c) => c.args[0] === '-i');
  assert.ok(addCall !== undefined);
  assert.ok(!addCall.args.join(' ').includes('0x'));
  const keyMatch = /-w (0x[0-9a-fA-F]{64})/.exec(addCall.input ?? '');
  assert.ok(keyMatch?.[1] !== undefined, 'expected private key written via stdin');
  assert.ok(!prepText.includes(keyMatch[1]), 'private key must never appear in HTTP response');

  // 4. Reject non-owner delegator
  const badOwner = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      csrf, delegator: nonOwner.address, signature: `0x${'11'.repeat(65)}`, label: 'agent',
    }),
  });
  assert.equal(badOwner.status, 400);

  // 5. Real owner EIP-712 signature succeeds and shuts down server
  const sig = await owner.signTypedData(delegateTypedData(
    prep.typedData.message.delegateAddress,
    prep.typedData.message.totp,
    prep.typedData.domain.chainId,
    prep.typedData.domain.safe,
  ));
  const regRes = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csrf, delegator: owner.address, signature: sig, label: 'agent' }),
  });
  assert.equal(regRes.status, 200);

  const result = await setupPromise;
  assert.equal(result.registered, true);
  assert.equal(result.mode, 'registered');
  assert.equal(result.delegate, prep.delegate);
  assert.equal(result.delegator, owner.address);
  assert.equal(result.target, 'safe-cli-proposer/safe-proposer-sep');
  assert.equal(submitted.length, 1);
  assert.ok(formatProposerSetupLine(result).includes(prep.delegate));
});

test('proposer setup times out cleanly', async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  await assert.rejects(
    () => runProposerSetup({
      chain: 'sep',
      safe: TEST_SAFE,
      noOpen: true,
      timeoutMs: 60,
      fetchOwners: () => Promise.resolve([owner.address]),
      resolveChainId: () => Promise.resolve(11155111),
    }),
    (err: unknown) => err instanceof CliError && err.code === 'refused',
  );
});
