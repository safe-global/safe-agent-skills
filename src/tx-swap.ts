import { lstatSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  concat, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, erc20Abi, formatUnits,
  getAddress, hashDomain, isAddress, keccak256, pad, parseAbi, toHex, zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import { findMultiSend, toSafeTx } from './build.ts';
import type { Call } from './build.ts';
import { chainIdOf } from './chains.ts';
import type { Command, Context, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { writeNew } from './export.ts';
import { KEY_SOURCE_OPTIONS } from './key-vault.ts';
import { safeFetch } from './net.ts';
import {
  completeSingleProposal, given, loadDelegate, prepareSingleProposal,
} from './propose.ts';
import type { DelegateAccount } from './propose.ts';
import { CONFIG_URL, isObject, readText, rpc } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';
import { address, connect, resultOf, rpcOption } from './simulate.ts';
import { parseExactUnits } from './tx-transfer.ts';

export const COW_SETTLEMENT: Address = '0x9008D19f58AAbD9eD0D60971565AA8510560ab41';
export const COW_VAULT_RELAYER: Address = '0xC92E8bdf79f0507f65a392b0ab4667716BFE0110';
export const SAFE_APP_CODE = 'Safe Wallet Swaps';
export const SAFE_PARTNER_FEE_BPS = 35;
export const SAFE_FEE_RECIPIENT: Address = '0xE344241493D573428076c022835856a221dB3E26';

const MAX_SLIPPAGE_BPS = 1000;
const MAX_VALID_TO_DELTA_S = 7200;
const UINT32_MAX = 0xffff_ffff;
const DECIMALS_MAX = 36;
const COW_TIMEOUT_MS = 15_000;
const COW_MAX_BYTES = 256 * 1024;
const DECIMAL_RE = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const UINT_RE = /^[0-9]{1,78}$/;

export const COW_API_BASE: Record<string, string> = {
  eth: 'https://api.cow.fi/mainnet/api/v1',
  base: 'https://api.cow.fi/base/api/v1',
  arb1: 'https://api.cow.fi/arbitrum_one/api/v1',
  gno: 'https://api.cow.fi/xdai/api/v1',
  sep: 'https://api.cow.fi/sepolia/api/v1',
};

type TokenEntry = { symbol: string; address: Address; decimals: number };

export const KNOWN_TOKENS: Record<string, readonly TokenEntry[]> = {
  eth: [
    { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
    { symbol: 'EURC', address: '0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c', decimals: 6 },
    { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
    { symbol: 'DAI', address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18 },
    { symbol: 'WETH', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18 },
  ],
  base: [
    { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
    { symbol: 'EURC', address: '0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42', decimals: 6 },
    { symbol: 'WETH', address: '0x4200000000000000000000000000000000000006', decimals: 18 },
    { symbol: 'cbBTC', address: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', decimals: 8 },
  ],
  arb1: [
    { symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
    { symbol: 'USDT', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
    { symbol: 'WETH', address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', decimals: 18 },
  ],
  gno: [
    { symbol: 'USDC', address: '0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83', decimals: 6 },
    { symbol: 'EURe', address: '0xcB444e90D8198415266c6a2724b7900fb12FC56E', decimals: 18 },
    { symbol: 'WXDAI', address: '0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d', decimals: 18 },
  ],
  sep: [
    { symbol: 'USDC', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', decimals: 6 },
    { symbol: 'WETH', address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14', decimals: 18 },
  ],
};

const GPV2_ABI = parseAbi([
  'function vaultRelayer() view returns (address)',
  'function domainSeparator() view returns (bytes32)',
  'function setPreSignature(bytes orderUid, bool signed)',
]);

const COW_ORDER_TYPEHASH = keccak256(toHex(
  'Order(address sellToken,address buyToken,address receiver,uint256 sellAmount,' +
    'uint256 buyAmount,uint32 validTo,bytes32 appData,uint256 feeAmount,' +
    'string kind,bool partiallyFillable,string sellTokenBalance,string buyTokenBalance)',
));

const OPTIONS = {
  chain: { type: 'string', required: true,
    description: 'Chain slug supported by CoW Protocol (eth, base, arb1, gno, sep).' },
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  sell: { type: 'string', required: true,
    description: 'Sell token symbol (e.g. USDC) or ERC-20 0x address.' },
  buy: { type: 'string', required: true,
    description: 'Buy token symbol (e.g. EURC) or ERC-20 0x address.' },
  amount: { type: 'string', required: true,
    description: 'Human-readable sell amount (e.g. 1000).' },
  slippage: { type: 'string',
    description: 'Slippage tolerance in basis points (default: 50 = 0.5%, max 1000).' },
  note: { type: 'string', description: 'Optional public proposal note.' },
  nonce: { type: 'string', description: 'Safe nonce (default: next free nonce).' },
  ...KEY_SOURCE_OPTIONS,
  'expect-hash': { type: 'string',
    description: 'Pin submission to a previously reviewed safeTxHash.' },
  'rpc-url': { type: 'string',
    description: 'JSON-RPC URL (default: public RPC in Safe Config Service).' },
  out: { type: 'string',
    description: 'Write Transaction Builder JSON to this new path (never overwrites).' },
  'dry-run': { type: 'boolean',
    description: 'Quote, simulate, and compute hashes without posting order or proposing.' },
} satisfies Record<string, Option>;

type CowQuoteReply = {
  id?: number;
  quote: {
    sellAmount: string;
    buyAmount: string;
    feeAmount: string;
    validTo: number;
    appDataHash?: string;
    kind?: string;
    partiallyFillable?: boolean;
    sellTokenBalance?: string;
    buyTokenBalance?: string;
  };
};

type OrderUidParams = {
  domainSeparator: Hex;
  sellToken: Address;
  buyToken: Address;
  receiver: Address;
  sellAmount: bigint;
  buyAmount: bigint;
  validTo: number;
  appDataHash: Hex;
  feeAmount?: bigint;
};

type SubCallParams = {
  sellToken: Address;
  vaultRelayer: Address;
  currentAllowance: bigint;
  requiredAllowance: bigint;
  orderUid: Hex;
};

const usage = (msg: string) => new CliError('usage', msg);

/** Validates and parses slippage tolerance in basis points (0..1000, default 50). */
export function parseSlippageBps(raw: string | undefined): number {
  if (raw === undefined) return 50;
  if (!/^\d+$/.test(raw)) throw usage('--slippage must be an integer in basis points (0..1000)');
  const bps = Number(raw);
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > MAX_SLIPPAGE_BPS) {
    throw usage(`--slippage must be between 0 and ${MAX_SLIPPAGE_BPS} bps`);
  }
  return bps;
}

/** Builds Safe's canonical CoW Protocol appData JSON and its keccak256 appDataHash. */
export function buildCowAppData(
  slippageBps: number, partnerFeeBps = SAFE_PARTNER_FEE_BPS,
): { appData: string; appDataHash: Hex } {
  const metadata: Record<string, unknown> = {
    orderClass: { orderClass: 'market' },
    ...(partnerFeeBps > 0
      ? { partnerFee: { bps: partnerFeeBps, recipient: SAFE_FEE_RECIPIENT } }
      : {}),
    quote: { slippageBips: slippageBps },
  };
  const appData = JSON.stringify({ appCode: SAFE_APP_CODE, metadata, version: '1.3.0' });
  return { appData, appDataHash: keccak256(toHex(appData)) };
}

/** Computes EIP-712 orderDigest and canonical 56-byte CoW Protocol orderUid. */
export function computeCowOrderUid(p: OrderUidParams): { orderDigest: Hex; orderUid: Hex } {
  const structHash = keccak256(encodeAbiParameters(
    [
      { type: 'bytes32' }, { type: 'address' }, { type: 'address' }, { type: 'address' },
      { type: 'uint256' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'bytes32' },
      { type: 'uint256' }, { type: 'bytes32' }, { type: 'bool' }, { type: 'bytes32' },
      { type: 'bytes32' },
    ],
    [
      COW_ORDER_TYPEHASH, p.sellToken, p.buyToken, p.receiver, p.sellAmount, p.buyAmount,
      p.validTo, p.appDataHash, p.feeAmount ?? 0n, keccak256(toHex('sell')), false,
      keccak256(toHex('erc20')), keccak256(toHex('erc20')),
    ],
  ));
  const orderDigest = keccak256(concat(['0x1901', p.domainSeparator, structHash]));
  const validToBytes = pad(toHex(p.validTo), { size: 4 });
  return { orderDigest, orderUid: concat([orderDigest, p.receiver, validToBytes]) };
}

/** Builds exact approve (with 0-reset if non-zero < required) + setPreSignature calls. */
export function buildCowSubCalls(p: SubCallParams): Call[] {
  const calls: Call[] = [];
  if (p.currentAllowance < p.requiredAllowance) {
    if (p.currentAllowance > 0n) {
      const resetData = encodeFunctionData({
        abi: erc20Abi, functionName: 'approve', args: [p.vaultRelayer, 0n],
      });
      calls.push({ to: p.sellToken, value: 0n, data: resetData.toLowerCase() as Hex,
        method: 'approve', args: null });
    }
    const approveData = encodeFunctionData({
      abi: erc20Abi, functionName: 'approve', args: [p.vaultRelayer, p.requiredAllowance],
    });
    calls.push({ to: p.sellToken, value: 0n, data: approveData.toLowerCase() as Hex,
      method: 'approve', args: null });
  }
  const preSignData = encodeFunctionData({
    abi: GPV2_ABI, functionName: 'setPreSignature', args: [p.orderUid, true],
  });
  calls.push({ to: COW_SETTLEMENT, value: 0n, data: preSignData.toLowerCase() as Hex,
    method: 'setPreSignature', args: null });
  return calls;
}

function checkAmount(raw: string): string {
  if (!DECIMAL_RE.test(raw) || /^0(?:\.0+)?$/.test(raw)) {
    throw usage('--amount must be a positive decimal number');
  }
  return raw;
}

async function readTokenSymbol(ep: RpcEndpoint, addr: Address): Promise<string> {
  try {
    const symRaw = resultOf(ep, 'eth_call symbol()', await rpc(ep, 'eth_call',
      [{ to: addr, data: encodeFunctionData({ abi: erc20Abi, functionName: 'symbol' }) },
        'latest']));
    return decodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', data: symRaw });
  } catch {
    return addr;
  }
}

async function resolveToken(
  ep: RpcEndpoint, chain: string, input: string,
): Promise<TokenEntry> {
  const needle = input.trim().toLowerCase();
  const known = (KNOWN_TOKENS[chain] ?? []).find(
    (t) => t.symbol.toLowerCase() === needle || t.address.toLowerCase() === needle,
  );
  if (known !== undefined) return known;
  if (!isAddress(input)) {
    throw usage(`unknown token "${input}" on ${chain}: pass a known symbol or checksummed 0x ` +
      'ERC-20 address');
  }
  const addr = getAddress(input);
  if (addr === zeroAddress) throw usage('token address cannot be the zero address');
  const [decRes, symbol] = await Promise.all([
    rpc(ep, 'eth_call',
      [{ to: addr, data: encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' }) },
        'latest']),
    readTokenSymbol(ep, addr),
  ]);
  const decRaw = resultOf(ep, 'eth_call decimals()', decRes);
  const decimals = decodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', data: decRaw });
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > DECIMALS_MAX) {
    throw new CliError('refused', `token ${addr} returned invalid decimals: ${decimals}`);
  }
  return { symbol, address: addr, decimals };
}

function expectedCowDomain(chainId: number): Hex {
  return hashDomain({
    domain: {
      name: 'Gnosis Protocol', version: 'v2', chainId: BigInt(chainId),
      verifyingContract: COW_SETTLEMENT,
    },
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
      ],
    },
  });
}

async function readOnchainSwapContext(
  ep: RpcEndpoint, chainId: number, safe: Address, sellToken: TokenEntry,
) {
  const balData = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [safe] });
  const relData = encodeFunctionData({ abi: GPV2_ABI, functionName: 'vaultRelayer' });
  const domData = encodeFunctionData({ abi: GPV2_ABI, functionName: 'domainSeparator' });
  const [balHex, relHex, domHex] = await Promise.all([
    rpc(ep, 'eth_call', [{ to: sellToken.address, data: balData }, 'latest']),
    rpc(ep, 'eth_call', [{ to: COW_SETTLEMENT, data: relData }, 'latest']),
    rpc(ep, 'eth_call', [{ to: COW_SETTLEMENT, data: domData }, 'latest']),
  ]);
  const balance = decodeFunctionResult({
    abi: erc20Abi, functionName: 'balanceOf', data: resultOf(ep, 'balanceOf()', balHex),
  });
  const vaultRelayer = getAddress(decodeFunctionResult({
    abi: GPV2_ABI, functionName: 'vaultRelayer', data: resultOf(ep, 'vaultRelayer()', relHex),
  }));
  if (vaultRelayer !== COW_VAULT_RELAYER) {
    throw new CliError('refused',
      `unexpected CoW vaultRelayer ${vaultRelayer} (expected ${COW_VAULT_RELAYER})`);
  }
  const domainSeparator = decodeFunctionResult({
    abi: GPV2_ABI, functionName: 'domainSeparator', data: resultOf(ep, 'domainSeparator()', domHex),
  });
  const expectedDomain = expectedCowDomain(chainId);
  if (domainSeparator.toLowerCase() !== expectedDomain.toLowerCase()) {
    throw new CliError('refused',
      `CoW domainSeparator mismatch: onchain ${domainSeparator}, expected ${expectedDomain}`);
  }
  return { balance, vaultRelayer, domainSeparator };
}

async function readAllowance(
  ep: RpcEndpoint, token: Address, owner: Address, spender: Address,
): Promise<bigint> {
  const data = encodeFunctionData({
    abi: erc20Abi, functionName: 'allowance', args: [owner, spender],
  });
  const raw = resultOf(ep, 'allowance()',
    await rpc(ep, 'eth_call', [{ to: token, data }, 'latest']));
  return decodeFunctionResult({ abi: erc20Abi, functionName: 'allowance', data: raw });
}

async function postCowJson(url: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await safeFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(COW_TIMEOUT_MS),
  });
  const text = await readText(res.body, COW_MAX_BYTES);
  if (text === null) {
    throw new CliError('server_error', `CoW API response exceeded ${COW_MAX_BYTES} bytes`);
  }
  if (!res.ok) {
    throw new CliError('rejected', `CoW API HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CliError('server_error', 'CoW API returned invalid JSON');
  }
}

function writeSwapBuilderFile(outFile: string, chainId: number, safe: Address, calls: Call[]) {
  const doc = {
    version: '1.0', chainId: String(chainId), createdAt: Date.now(),
    meta: { name: 'CoW Protocol Swap', createdFromSafeAddress: safe },
    transactions: calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })),
  };
  writeNew(resolve(outFile), `${JSON.stringify(doc, null, 2)}\n`);
}

function parseCowUint(v: unknown, name: string): bigint {
  if (typeof v !== 'string' || !UINT_RE.test(v)) {
    throw new CliError('server_error', `CoW quote returned invalid ${name}`);
  }
  return BigInt(v);
}

function validateQuoteTiming(validTo: unknown, qAppHash: unknown, appDataHash: Hex): number {
  const nowS = Math.floor(Date.now() / 1000);
  if (typeof validTo !== 'number' || !Number.isInteger(validTo) || validTo <= nowS ||
    validTo > nowS + MAX_VALID_TO_DELTA_S || validTo > UINT32_MAX) {
    throw new CliError('refused', `CoW quote validTo (${String(validTo)}) is out of range`);
  }
  if (typeof qAppHash === 'string' && qAppHash.toLowerCase() !== appDataHash.toLowerCase()) {
    throw new CliError('refused', 'CoW quote appDataHash does not match requested appData');
  }
  return validTo;
}

function validateCowQuote(
  raw: unknown, sellRaw: bigint, slippageBps: number, appDataHash: Hex,
): { id?: number; totalSellRaw: bigint; quotedBuyRaw: bigint; minBuyRaw: bigint; validTo: number } {
  if (!isObject(raw) || !isObject(raw.quote)) {
    throw new CliError('server_error', 'CoW API returned an invalid quote payload');
  }
  const q = raw.quote as CowQuoteReply['quote'];
  const totalSellRaw = parseCowUint(q.sellAmount, 'sellAmount') +
    parseCowUint(q.feeAmount, 'feeAmount');
  if (totalSellRaw !== sellRaw) {
    throw new CliError('refused',
      `CoW quote sellAmount+feeAmount (${totalSellRaw}) != requested (${sellRaw})`);
  }
  const quotedBuyRaw = parseCowUint(q.buyAmount, 'buyAmount');
  const minBuyRaw = (quotedBuyRaw * BigInt(10_000 - slippageBps)) / 10_000n;
  if (minBuyRaw <= 0n) throw new CliError('refused', 'CoW quote minBuyAmount must be > 0');
  const validTo = validateQuoteTiming(q.validTo, q.appDataHash, appDataHash);
  const id = typeof raw.id === 'number' ? raw.id : undefined;
  return { id, totalSellRaw, quotedBuyRaw, minBuyRaw, validTo };
}

const FORWARD_KEYS = [
  'nonce', 'expect-hash', 'dry-run',
  'key-file', 'key-ref', 'key-keychain', 'passphrase-stdin',
] as const;

/** Builds the TX_PROPOSE option values from tx swap inputs (using delegatecall boolean). */
export function forwardProposeValues(
  values: Values, safeTx: { to: Address; value: bigint; data: Hex; operation: 0 | 1 }, note: string,
): Values {
  const out: Values = {
    chain: values.chain, safe: values.safe, to: safeTx.to, value: safeTx.value.toString(),
    data: safeTx.data, delegatecall: safeTx.operation === 1, note,
  };
  for (const key of FORWARD_KEYS) {
    if (values[key] !== undefined) out[key] = values[key];
  }
  return out;
}

async function submitSwapProposal(p: {
  dryRun: boolean; cowBase: string; orderUid: Hex;
  orderPayload: Record<string, unknown>; proposeVals: Values; ctx: Context;
  delegate: DelegateAccount; writeOut?: () => void;
}): Promise<Result> {
  const prep = await prepareSingleProposal(p.proposeVals, p.ctx, p.delegate);
  p.writeOut?.();
  if (!p.dryRun) await postPresignOrder(p.cowBase, p.orderUid, p.orderPayload);
  return completeSingleProposal(prep, p.ctx);
}

async function postPresignOrder(
  cowBase: string, orderUid: Hex, payload: Record<string, unknown>,
): Promise<void> {
  const posted = await postCowJson(`${cowBase}/orders`, payload);
  if (typeof posted !== 'string' || posted.toLowerCase() !== orderUid.toLowerCase()) {
    throw new CliError('server_error', `CoW orderUid mismatch: expected ${orderUid}`);
  }
}

function checkOutPath(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const path = resolve(raw);
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    throw new CliError('refused', `--out: ${path} exists; never overwrites an existing file`);
  }
  if (statSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw usage(`--out: ${dirname(path)} is not a directory`);
  }
  return path;
}

function parseSwapInputs(values: Values) {
  const chain = given(values, 'chain') ?? '';
  const cowBase = COW_API_BASE[chain];
  if (cowBase === undefined) {
    throw usage(`CoW Protocol is not supported on "${chain}". Supported: ` +
      Object.keys(COW_API_BASE).join(', '));
  }
  return {
    chain, chainId: chainIdOf(chain), cowBase, safe: address(values, 'safe'),
    sellInput: given(values, 'sell') ?? '', buyInput: given(values, 'buy') ?? '',
    amountStr: checkAmount(given(values, 'amount') ?? ''),
    slippageBps: parseSlippageBps(given(values, 'slippage')),
    dryRun: values['dry-run'] === true, outFile: checkOutPath(given(values, 'out')),
  };
}

async function packSwapCalls(
  ep: RpcEndpoint, chain: string, chainId: number, safe: Address, calls: Call[],
) {
  const msco = calls.length === 1 ? null : await findMultiSend(ep, chain, chainId, safe);
  return toSafeTx(calls, msco === null ? null : msco.address);
}

type SwapSummaryInput = {
  chain: string; safe: Address; sellToken: TokenEntry; buyToken: TokenEntry;
  totalSellRaw: bigint; quotedBuyRaw: bigint; minBuyRaw: bigint; slippageBps: number;
  validTo: number; vaultRelayer: Address; orderDigest: Hex; orderUid: Hex;
  dryRun: boolean; proposeRes: Result;
};

function formatSwapResult(s: SwapSummaryInput): Result {
  const swapData = {
    chain: s.chain, safe: s.safe, appCode: SAFE_APP_CODE, partnerFeeBps: SAFE_PARTNER_FEE_BPS,
    feeRecipient: SAFE_FEE_RECIPIENT, sellToken: s.sellToken.symbol, buyToken: s.buyToken.symbol,
    sellAmount: formatUnits(s.totalSellRaw, s.sellToken.decimals),
    quotedBuyAmount: formatUnits(s.quotedBuyRaw, s.buyToken.decimals),
    minBuyAmount: formatUnits(s.minBuyRaw, s.buyToken.decimals),
    slippageBps: s.slippageBps, validTo: s.validTo, vaultRelayer: s.vaultRelayer,
    orderDigest: s.orderDigest, orderUid: s.orderUid, orderPosted: !s.dryRun,
    cowExplorerUrl: `https://explorer.cow.fi/orders/${s.orderUid}`,
  };
  const swapLines = [
    `CoW Swap (${SAFE_APP_CODE}, ${SAFE_PARTNER_FEE_BPS} bps partner fee): ` +
      `${swapData.sellAmount} ${s.sellToken.symbol} -> ~${swapData.quotedBuyAmount} ` +
      `${s.buyToken.symbol} (min ${swapData.minBuyAmount}, slippage ${s.slippageBps} bps)`,
    `Order UID: ${s.orderUid} (${s.dryRun ? 'dry-run, not posted' : 'posted to CoW orderbook'})`,
  ];
  return {
    data: { swap: swapData, proposal: s.proposeRes.data },
    text: [...swapLines, ...s.proposeRes.text],
  };
}

async function runTxSwap(values: Values, ctx: Context): Promise<Result> {
  const inp = parseSwapInputs(values);
  const delegate = await loadDelegate(values, ctx);
  const ep = await connect({ chain: inp.chain, chainId: inp.chainId, ep: rpcOption(values) },
    CONFIG_URL);
  const [sellToken, buyToken] = await Promise.all([
    resolveToken(ep, inp.chain, inp.sellInput), resolveToken(ep, inp.chain, inp.buyInput),
  ]);
  if (sellToken.address === buyToken.address) {
    throw usage('sell token and buy token must be different');
  }
  const sellRaw = parseExactUnits(inp.amountStr, sellToken.decimals, '--amount');
  const onchain = await readOnchainSwapContext(ep, inp.chainId, inp.safe, sellToken);
  if (onchain.balance < sellRaw) {
    throw new CliError('refused', `insufficient ${sellToken.symbol}: need ${inp.amountStr}, ` +
      `Safe holds ${formatUnits(onchain.balance, sellToken.decimals)}`);
  }

  const { appData, appDataHash } = buildCowAppData(inp.slippageBps);
  const [allowance, rawQuote] = await Promise.all([
    readAllowance(ep, sellToken.address, inp.safe, onchain.vaultRelayer),
    postCowJson(`${inp.cowBase}/quote`, {
      sellToken: sellToken.address, buyToken: buyToken.address, from: inp.safe, receiver: inp.safe,
      sellAmountBeforeFee: sellRaw.toString(), kind: 'sell', signingScheme: 'presign',
      priceQuality: 'verified', appData, appDataHash,
    }),
  ]);
  const q = validateCowQuote(rawQuote, sellRaw, inp.slippageBps, appDataHash);
  const { orderDigest, orderUid } = computeCowOrderUid({
    domainSeparator: onchain.domainSeparator, sellToken: sellToken.address,
    buyToken: buyToken.address, receiver: inp.safe, sellAmount: q.totalSellRaw,
    buyAmount: q.minBuyRaw, validTo: q.validTo, appDataHash, feeAmount: 0n,
  });

  const calls = buildCowSubCalls({
    sellToken: sellToken.address, vaultRelayer: onchain.vaultRelayer,
    currentAllowance: allowance, requiredAllowance: q.totalSellRaw, orderUid,
  });
  const safeTx = await packSwapCalls(ep, inp.chain, inp.chainId, inp.safe, calls);
  const outFile = inp.outFile;
  const writeOut = outFile === undefined
    ? undefined : () => { writeSwapBuilderFile(outFile, inp.chainId, inp.safe, calls); };

  const note = given(values, 'note') ??
    `CoW Swap ${inp.amountStr} ${sellToken.symbol} -> ${buyToken.symbol}`;
  const proposeVals = forwardProposeValues(values, safeTx, note);
  const orderPayload = {
    sellToken: sellToken.address, buyToken: buyToken.address, receiver: inp.safe,
    sellAmount: q.totalSellRaw.toString(), buyAmount: q.minBuyRaw.toString(),
    validTo: q.validTo, appData, appDataHash, feeAmount: '0', kind: 'sell',
    partiallyFillable: false, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20',
    signingScheme: 'presign', signature: '0x', from: inp.safe, quoteId: q.id,
  };
  const proposeRes = await submitSwapProposal({
    dryRun: inp.dryRun, cowBase: inp.cowBase, orderUid, orderPayload, proposeVals, ctx,
    delegate, writeOut,
  });
  return formatSwapResult({
    chain: inp.chain, safe: inp.safe, sellToken, buyToken, totalSellRaw: q.totalSellRaw,
    quotedBuyRaw: q.quotedBuyRaw, minBuyRaw: q.minBuyRaw,
    slippageBps: inp.slippageBps, validTo: q.validTo, vaultRelayer: onchain.vaultRelayer,
    orderDigest, orderUid, dryRun: inp.dryRun, proposeRes,
  });
}

export const TX_SWAP: Command = {
  name: 'tx swap',
  summary: 'Prepare, simulate, and propose a CoW Protocol swap (approve + setPreSignature).',
  writes: true,
  preview: 'dry-run',
  options: OPTIONS,
  run: runTxSwap,
};
