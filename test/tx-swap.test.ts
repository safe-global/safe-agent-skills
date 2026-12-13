import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getAddress, keccak256, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { CliError } from '../src/errors.ts';
import { prepareSingleProposal } from '../src/propose.ts';
import {
  buildCowAppData, buildCowSubCalls, computeCowOrderUid, COW_API_BASE, COW_SETTLEMENT,
  COW_VAULT_RELAYER, forwardProposeValues, KNOWN_TOKENS, parseSlippageBps, SAFE_APP_CODE,
  SAFE_FEE_RECIPIENT, SAFE_PARTNER_FEE_BPS, TX_SWAP,
} from '../src/tx-swap.ts';

const SAFE: Address = '0x10Fe547873dE05DB85E2488023D7402deA8762CC';
const USDC_BASE: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const EURC_BASE: Address = '0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42';
const RELAYER: Address = '0xC92E8bdf79f0507f65a392b0ab4667716BFE0110';
const DOMAIN_SEP: Hex = '0xd72ffa789b6fae41254d0b5a13e6e1e92ed947ec6a251edf1cf0b6c02c257b4b';

test('buildCowAppData embeds Safe Wallet Swaps appCode and 35 bps partnerFee', () => {
  const { appData, appDataHash } = buildCowAppData(50);
  const parsed = JSON.parse(appData) as {
    appCode: string;
    version: string;
    metadata: {
      orderClass: { orderClass: string };
      partnerFee: { bps: number; recipient: string };
      quote: { slippageBips: number };
    };
  };
  assert.equal(parsed.appCode, SAFE_APP_CODE);
  assert.equal(parsed.appCode, 'Safe Wallet Swaps');
  assert.equal(parsed.version, '1.3.0');
  assert.equal(parsed.metadata.orderClass.orderClass, 'market');
  assert.equal(parsed.metadata.partnerFee.bps, SAFE_PARTNER_FEE_BPS);
  assert.equal(parsed.metadata.partnerFee.bps, 35);
  assert.equal(parsed.metadata.partnerFee.recipient, SAFE_FEE_RECIPIENT);
  assert.equal(parsed.metadata.quote.slippageBips, 50);
  assert.equal(appDataHash, keccak256(toHex(appData)));

  const zeroFee = JSON.parse(buildCowAppData(25, 0).appData) as {
    metadata: { partnerFee?: unknown };
  };
  assert.equal(zeroFee.metadata.partnerFee, undefined);
});

test('computeCowOrderUid produces deterministic 56-byte orderUid', () => {
  const { appDataHash } = buildCowAppData(50);
  const { orderDigest, orderUid } = computeCowOrderUid({
    domainSeparator: DOMAIN_SEP,
    sellToken: USDC_BASE,
    buyToken: EURC_BASE,
    receiver: SAFE,
    sellAmount: 1_000_000_000n,
    buyAmount: 918_000_000n,
    validTo: 1_796_982_240,
    appDataHash,
    feeAmount: 0n,
  });
  assert.match(orderDigest, /^0x[0-9a-f]{64}$/);
  // 56 bytes = 112 hex chars + 0x prefix = 114 chars
  assert.equal(orderUid.length, 114);
  assert.ok(orderUid.toLowerCase().startsWith(orderDigest.toLowerCase()));
  assert.ok(orderUid.toLowerCase().includes(SAFE.slice(2).toLowerCase()));
});

test('buildCowSubCalls includes exact approve only when allowance is insufficient', () => {
  const { orderUid } = computeCowOrderUid({
    domainSeparator: DOMAIN_SEP, sellToken: USDC_BASE, buyToken: EURC_BASE, receiver: SAFE,
    sellAmount: 1_000_000_000n, buyAmount: 918_000_000n, validTo: 1_796_982_240,
    appDataHash: buildCowAppData(50).appDataHash,
  });

  const [first, second] = buildCowSubCalls({
    sellToken: USDC_BASE, vaultRelayer: RELAYER,
    currentAllowance: 0n, requiredAllowance: 1_000_000_000n, orderUid,
  });
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(first.to, USDC_BASE);
  assert.equal(first.method, 'approve');
  assert.equal(second.to, COW_SETTLEMENT);
  assert.equal(second.method, 'setPreSignature');

  const noApprove = buildCowSubCalls({
    sellToken: USDC_BASE, vaultRelayer: RELAYER,
    currentAllowance: 1_000_000_000n, requiredAllowance: 1_000_000_000n, orderUid,
  });
  assert.equal(noApprove.length, 1);
  assert.equal(noApprove[0]?.to, COW_SETTLEMENT);

  const resetApprove = buildCowSubCalls({
    sellToken: USDC_BASE, vaultRelayer: RELAYER,
    currentAllowance: 500n, requiredAllowance: 1_000_000_000n, orderUid,
  });
  assert.equal(resetApprove.length, 3);
  assert.equal(resetApprove[0]?.method, 'approve');
  assert.equal(resetApprove[1]?.method, 'approve');
  assert.equal(resetApprove[2]?.method, 'setPreSignature');
});

test('parseSlippageBps validates bounds and KNOWN_TOKENS have valid EIP-55 checksums', () => {
  assert.equal(parseSlippageBps(undefined), 50);
  assert.equal(parseSlippageBps('0'), 0);
  assert.equal(parseSlippageBps('1000'), 1000);
  assert.throws(() => parseSlippageBps('1001'), /between 0 and 1000/);
  assert.throws(() => parseSlippageBps('-1'), /integer/);
  assert.throws(() => parseSlippageBps('abc'), /integer/);

  assert.equal(getAddress(COW_SETTLEMENT), COW_SETTLEMENT);
  assert.equal(getAddress(COW_VAULT_RELAYER), COW_VAULT_RELAYER);
  assert.equal(getAddress(SAFE_FEE_RECIPIENT), SAFE_FEE_RECIPIENT);
  for (const [chain, tokens] of Object.entries(KNOWN_TOKENS)) {
    assert.ok(COW_API_BASE[chain] !== undefined, `missing COW_API_BASE for ${chain}`);
    for (const t of tokens) {
      assert.equal(getAddress(t.address), t.address, `${chain} ${t.symbol}`);
    }
  }
  assert.equal(TX_SWAP.name, 'tx swap');
  assert.equal(TX_SWAP.writes, true);
  assert.equal(TX_SWAP.preview, 'dry-run');
  for (const keyOpt of ['key-file', 'key-ref', 'key-keychain', 'passphrase-stdin']) {
    assert.ok(keyOpt in TX_SWAP.options, `missing option ${keyOpt}`);
  }
});

test('forwardProposeValues forwards vault key options and sets delegatecall boolean', () => {
  const vals = {
    chain: 'base', safe: SAFE, 'key-keychain': 'safe-proposer-base', 'key-ref': 'op://v/i/f',
    'key-file': '/tmp/k', 'passphrase-stdin': true, 'rpc-url': 'https://mainnet.base.org',
    'dry-run': true, nonce: '3',
  };
  const batch = forwardProposeValues(vals, { to: COW_SETTLEMENT, value: 0n, data: '0x1234',
    operation: 1 }, 'swap');
  assert.equal(batch.delegatecall, true);
  assert.equal(batch.operation, undefined);
  assert.equal(batch['rpc-url'], undefined);
  assert.equal(batch['key-keychain'], 'safe-proposer-base');
  assert.equal(batch['key-ref'], 'op://v/i/f');
  assert.equal(batch['key-file'], '/tmp/k');
  assert.equal(batch['passphrase-stdin'], true);

  const single = forwardProposeValues(vals, { to: COW_SETTLEMENT, value: 0n, data: '0x1234',
    operation: 0 }, 'swap');
  assert.equal(single.delegatecall, false);
});

test('tx swap fails fast on missing proposer key before touching network', async () => {
  const prev = process.env.SAFE_DELEGATE_PRIVATE_KEY;
  delete process.env.SAFE_DELEGATE_PRIVATE_KEY;
  const ctx = {
    io: { out() {}, err() {}, isTTY: false, confirm: () => Promise.resolve(false) },
    json: true, yes: false,
  };
  try {
    await assert.rejects(
      () => TX_SWAP.run({ chain: 'base', safe: SAFE, sell: 'USDC', buy: 'EURC',
        amount: '1000', 'dry-run': true }, ctx),
      (err: unknown) => err instanceof CliError && err.code === 'usage' && err.exit === 2 &&
        /SAFE_DELEGATE_PRIVATE_KEY|--key-file/.test(err.message),
    );
  } finally {
    if (prev !== undefined) process.env.SAFE_DELEGATE_PRIVATE_KEY = prev;
  }
});

test('tx swap refuses an existing --out file before key lookup or network', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'safe-swap-out-'));
  const existing = join(dir, 'swap.json');
  writeFileSync(existing, '{}\n');
  const prev = process.env.SAFE_DELEGATE_PRIVATE_KEY;
  delete process.env.SAFE_DELEGATE_PRIVATE_KEY;
  const ctx = {
    io: { out() {}, err() {}, isTTY: false, confirm: () => Promise.resolve(false) },
    json: true, yes: false,
  };
  try {
    await assert.rejects(
      () => TX_SWAP.run({ chain: 'base', safe: SAFE, sell: 'USDC', buy: 'EURC',
        amount: '1000', out: existing, 'dry-run': true }, ctx),
      (err: unknown) => err instanceof CliError && err.code === 'refused' &&
        err.message.includes('exists; never overwrites'),
    );
  } finally {
    if (prev !== undefined) process.env.SAFE_DELEGATE_PRIVATE_KEY = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareSingleProposal uses a preloaded delegate without re-reading key env', async () => {
  const prev = process.env.SAFE_DELEGATE_PRIVATE_KEY;
  delete process.env.SAFE_DELEGATE_PRIVATE_KEY;
  const ctx = {
    io: { out() {}, err() {}, isTTY: false, confirm: () => Promise.resolve(false) },
    json: true, yes: false,
  };
  const preloaded = {
    address: '0x0000000000000000000000000000000000000001' as Address,
    sign: () => Promise.resolve('0x00' as Hex),
  };
  try {
    await assert.rejects(
      () => prepareSingleProposal({
        chain: 'not-a-real-chain', safe: SAFE, to: COW_SETTLEMENT, value: '0',
        data: '0x', note: 'swap', 'dry-run': true,
      }, ctx, preloaded),
      (err: unknown) => err instanceof CliError &&
        !err.message.includes('SAFE_DELEGATE_PRIVATE_KEY'),
    );
  } finally {
    if (prev !== undefined) process.env.SAFE_DELEGATE_PRIVATE_KEY = prev;
  }
});
