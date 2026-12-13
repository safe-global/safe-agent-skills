import { concat, getAddress, hashDomain, hashStruct, isAddress, keccak256, maxUint256,
  zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { adminRisks, risks, safeChanges } from './guard.ts';
import { call, failure } from './http.ts';
import { dataLine, NO_REFUND, valueLine, VERSION_RE } from './proposal.ts';
import type { Refund, SafeTx } from './proposal.ts';
import { chainIdOf, given, HASH_RE, MULTISIG, trustedOf } from './propose.ts';
import type { SafeInfo } from './propose.ts';
import { isObject } from './rpc.ts';
import { address, isHex, WEI_RE } from './simulate.ts';

export type SafeTxDigests = { domainHash: Hex; messageHash: Hex; safeTxHash: Hex };
export type ParsedWalletUrl = { chain: string; safe: Address; hash: Hex };

const DEADLINE_MS = 60_000;
const SAFE_PARAM_RE = /^([a-z0-9_-]+):(0x[0-9a-fA-F]{40})$/;
const ID_PARAM_RE = /^multisig_(0x[0-9a-fA-F]{40})_(0x[0-9a-fA-F]{64})$/;
const WHOLE_RE = /^[0-9]{1,78}$/;

const OPTIONS = {
  url: { type: 'string',
    description: 'Safe{Wallet} transaction URL (provides chain, safe, and safeTxHash).' },
  chain: { type: 'string', description: 'The chain slug, for example sep (in place of --url).' },
  safe: { type: 'string', description: 'The address of the Safe (in place of --url).' },
  hash: { type: 'string', description: 'The 32-byte safeTxHash to verify (in place of --url).' },
  'expect-to': { type: 'string',
    description: 'Refuse unless the transaction target matches this address.' },
  'expect-value': { type: 'string',
    description: 'Refuse unless the transaction value (wei) matches this number.' },
  'expect-data': { type: 'string',
    description: 'Refuse unless the transaction calldata matches this hex.' },
  'expect-nonce': { type: 'string',
    description: 'Refuse unless the transaction nonce matches this number.' },
  'expect-operation': { type: 'string',
    description: 'Refuse unless the transaction operation matches 0 (call) or 1 (delegatecall).' },
} satisfies Record<string, Option>;

const usage = (msg: string) => new CliError('usage', msg);

function matchPair(re: RegExp, raw: string | null): [string, string] | null {
  const m = re.exec(raw ?? '');
  return m?.[1] !== undefined && m[2] !== undefined ? [m[1], m[2]] : null;
}

function extractUrlParams(url: URL): { chain: string; safeA: Address; safeB: Address; hash: Hex } {
  const safePair = matchPair(SAFE_PARAM_RE, url.searchParams.get('safe'));
  const idPair = matchPair(ID_PARAM_RE, url.searchParams.get('id'));
  if (safePair === null || idPair === null) {
    throw usage('--url must include safe=<chain>:<address> and id=multisig_<address>_<hash>');
  }
  const [chain, rawA] = safePair;
  const [rawB, rawHash] = idPair;
  return { chain, safeA: getAddress(rawA), safeB: getAddress(rawB), hash: rawHash as Hex };
}

/** Parses a Safe{Wallet} transaction URL into chain shortName/slug, safe address, and hash. */
export function parseSafeWalletUrl(raw: string): ParsedWalletUrl {
  const url = URL.parse(raw);
  if (url?.protocol !== 'https:' || url.hostname !== 'app.safe.global') {
    throw usage('--url must be an https://app.safe.global/transactions/tx?... URL');
  }
  const { chain, safeA, safeB, hash } = extractUrlParams(url);
  if (safeA.toLowerCase() !== safeB.toLowerCase()) {
    throw usage('--url safe parameter and id parameter name different Safe addresses');
  }
  return { chain, safe: safeA, hash };
}

/** Independently computes EIP-712 domainHash, messageHash, and safeTxHash for hardware wallets. */
export function safeTxDigests(tx: SafeTx, safe: Address, chainId: number,
  version: string | null, refund: Refund = NO_REFUND): SafeTxDigests {
  const parts = VERSION_RE.exec(version ?? '');
  if (parts === null) {
    throw new CliError('refused', `unknown Safe version ${JSON.stringify(version)}`);
  }
  const [major, minor] = [Number(parts[1]), Number(parts[2])];
  const gasField = major >= 1 ? 'baseGas' : 'dataGas';
  const withChainId = major > 1 || (major === 1 && minor >= 3);
  const domainHash = withChainId
    ? hashDomain({ domain: { chainId: BigInt(chainId), verifyingContract: safe },
      types: { EIP712Domain: [{ name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' }] } })
    : hashDomain({ domain: { verifyingContract: safe },
      types: { EIP712Domain: [{ name: 'verifyingContract', type: 'address' }] } });
  const txTypes = {
    SafeTx: [
      { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' },
      { name: 'safeTxGas', type: 'uint256' }, { name: gasField, type: 'uint256' },
      { name: 'gasPrice', type: 'uint256' }, { name: 'gasToken', type: 'address' },
      { name: 'refundReceiver', type: 'address' }, { name: 'nonce', type: 'uint256' },
    ],
  };
  const message = { ...tx, safeTxGas: refund.safeTxGas, [gasField]: refund.baseGas,
    gasPrice: refund.gasPrice, gasToken: refund.gasToken, refundReceiver: refund.refundReceiver };
  const messageHash = hashStruct({ data: message, primaryType: 'SafeTx', types: txTypes });
  const safeTxHash = keccak256(concat(['0x1901', domainHash, messageHash]));
  return { domainHash, messageHash, safeTxHash };
}

function resolveTarget(values: Values): ParsedWalletUrl {
  const rawUrl = given(values, 'url');
  if (rawUrl !== undefined) {
    const conflict = ['chain', 'safe', 'hash'].find((k) => values[k] !== undefined);
    if (conflict !== undefined) throw usage(`--url does not combine with --${conflict}`);
    return parseSafeWalletUrl(rawUrl);
  }
  const chain = given(values, 'chain');
  const hash = given(values, 'hash');
  if (chain === undefined || values.safe === undefined || hash === undefined) {
    throw usage('give --url <Safe{Wallet} URL>, or --chain, --safe, and --hash');
  }
  if (!isHex(hash, HASH_RE)) throw usage('--hash must be a 32-byte 0x-prefixed hex safeTxHash');
  return { chain, safe: address(values, 'safe'), hash };
}

function parseWhole(v: unknown, name: string): bigint {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v) : '';
  if (!WHOLE_RE.test(s) || BigInt(s) > maxUint256) {
    throw new CliError('server_error', `the service gave a bad ${name}`);
  }
  return BigInt(s);
}

function parseZeroAddr(v: unknown, name: string): Address {
  const raw = v ?? zeroAddress;
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) {
    throw new CliError('server_error', `the service gave a bad ${name}`);
  }
  return getAddress(raw);
}

function parseQueuedTx(q: Record<string, unknown>): { tx: SafeTx; refund: Refund } {
  const data = q.data ?? '0x';
  if (!isHex(data)) throw new CliError('server_error', 'the service gave bad data');
  if (q.operation !== 0 && q.operation !== 1) {
    throw new CliError('server_error', 'the service gave bad operation');
  }
  return {
    tx: { to: parseZeroAddr(q.to, 'to'), value: parseWhole(q.value, 'value'), data,
      operation: q.operation, nonce: parseWhole(q.nonce, 'nonce') },
    refund: { safeTxGas: parseWhole(q.safeTxGas, 'safeTxGas'),
      baseGas: parseWhole(q.baseGas, 'baseGas'), gasPrice: parseWhole(q.gasPrice, 'gasPrice'),
      gasToken: parseZeroAddr(q.gasToken, 'gasToken'),
      refundReceiver: parseZeroAddr(q.refundReceiver, 'refundReceiver') },
  };
}

function checkWholeExpect(values: Values, name: string, actual: bigint): string | null {
  const raw = given(values, name);
  if (raw === undefined) return null;
  if (!WEI_RE.test(raw)) throw usage(`--${name} must be a whole number`);
  return actual === BigInt(raw) ? null : `${name.replace('expect-', '')}: expected ${raw}, ` +
    `actual ${actual}`;
}

function checkToExpect(values: Values, actual: Address): string | null {
  if (values['expect-to'] === undefined) return null;
  const exp = address(values, 'expect-to');
  return actual.toLowerCase() === exp.toLowerCase()
    ? null : `to: expected ${exp}, actual ${actual}`;
}

function checkDataExpect(values: Values, actual: Hex): string | null {
  if (values['expect-data'] === undefined) return null;
  const raw = given(values, 'expect-data') ?? '';
  if (!isHex(raw)) throw usage('--expect-data must be 0x-prefixed hex');
  return actual.toLowerCase() === raw.toLowerCase() ? null
    : `data: expected ${raw}, actual ${actual}`;
}

function checkOpExpect(values: Values, actual: 0 | 1): string | null {
  if (values['expect-operation'] === undefined) return null;
  const raw = given(values, 'expect-operation') ?? '';
  if (raw !== '0' && raw !== '1') {
    throw usage('--expect-operation must be 0 (call) or 1 (delegatecall)');
  }
  return String(actual) === raw ? null : `operation: expected ${raw}, actual ${actual}`;
}

function checkExpectations(values: Values, tx: SafeTx): string[] {
  const out: (string | null)[] = [
    checkWholeExpect(values, 'expect-value', tx.value),
    checkWholeExpect(values, 'expect-nonce', tx.nonce),
    checkToExpect(values, tx.to),
    checkDataExpect(values, tx.data),
    checkOpExpect(values, tx.operation),
  ];
  return out.filter((m): m is string => m !== null);
}

function refundWarn(r: Refund): string[] {
  const active = r.gasPrice > 0n || r.gasToken !== zeroAddress || r.refundReceiver !== zeroAddress;
  return active ? [`gas refund is set (gasPrice ${r.gasPrice}, gasToken ${r.gasToken}, ` +
    `refundReceiver ${r.refundReceiver})`] : [];
}

async function fetchQueued(chain: string, safe: Address, chainId: number, hash: Hex,
  signal: AbortSignal): Promise<Record<string, unknown>> {
  const reply = await call(chain, 'GET', `${MULTISIG}/${hash}`, undefined, signal);
  const err = failure(reply);
  if (err !== null) throw err;
  if (!isObject(reply.body)) throw new CliError('server_error', 'bad transaction response');
  const q = reply.body;
  if (String(q.safe).toLowerCase() !== safe.toLowerCase() ||
    String(q.chainId) !== String(chainId)) {
    throw new CliError('refused', `transaction ${hash} belongs to another Safe or chain`);
  }
  return q;
}

async function txVerify(values: Values): Promise<Result> {
  const target = resolveTarget(values);
  const chainId = await chainIdOf(target.chain);
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const infoReply = await call(target.chain, 'GET', `/api/v1/safes/${target.safe}/`,
    undefined, signal);
  const infoErr = failure(infoReply);
  if (infoErr !== null) throw infoErr;
  if (!isObject(infoReply.body)) throw new CliError('server_error', 'bad Safe info response');
  const info = infoReply.body as SafeInfo;
  const q = await fetchQueued(target.chain, target.safe, chainId, target.hash, signal);
  const { tx, refund } = parseQueuedTx(q);
  const digests = safeTxDigests(tx, target.safe, chainId, info.version, refund);
  if (digests.safeTxHash.toLowerCase() !== target.hash.toLowerCase()) {
    throw new CliError('refused', `HASH MISMATCH: fields hash to ${digests.safeTxHash}, ` +
      `not ${target.hash}. Do not sign!`);
  }
  const mismatches = checkExpectations(values, tx);
  if (mismatches.length > 0) {
    throw new CliError('refused', ['Expectation mismatch — do not sign:', ...mismatches]);
  }
  const warnings = [
    ...safeChanges(tx, target.safe, trustedOf(info)),
    ...risks(tx),
    ...adminRisks(tx),
    ...refundWarn(refund),
  ];
  const text = [
    `VERIFIED: Safe ${target.safe} (${info.version ?? '?'}) on ${target.chain} (${chainId})`,
    'Hardware wallet screen checklist:',
    `  domainHash:  ${digests.domainHash}`,
    `  messageHash: ${digests.messageHash}`,
    `  safeTxHash:  ${digests.safeTxHash}`,
    `Nonce: ${tx.nonce}`,
    `To: ${tx.to}`,
    valueLine(tx.value),
    `Operation: ${tx.operation} (${tx.operation === 1 ? 'delegatecall' : 'call'})`,
    dataLine(tx.data),
    `Warnings:${warnings.length === 0 ? ' none' : ''}`,
    ...warnings.map((w) => `  - ${w}`),
  ];
  return {
    data: { chain: target.chain, chainId, safe: target.safe, version: info.version,
      verified: true, digests, tx, refund, warnings },
    text,
  };
}

export const TX_VERIFY: Command = {
  name: 'tx verify', writes: false, options: OPTIONS, run: txVerify,
  summary: 'Independently compute domainHash, messageHash, and safeTxHash for hardware-wallet ' +
    'signing verification. Read only.',
};
