import { formatEther, hashTypedData, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { CliError } from './errors.ts';

const NOTE_MAX = 200;
// Tab, newline and carriage return fold into spaces. Other control and format characters
// (bidi, zero-width, tags), private-use and unassigned code points are refused.
const CONTROL_RE = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/u;
// Variation selectors and characters that render blank: Hangul fillers, braille blank, CGJ.
/* eslint-disable no-misleading-character-class -- each code point is a member on its own */
export const BLANK_RE = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u3164\u115F\u1160\u2800\u034F\uFFA0]/u;
const INVISIBLE_RE = new RegExp(`${CONTROL_RE.source}|${BLANK_RE.source}`, 'u');
/* eslint-enable no-misleading-character-class */
const SERVICE_UNREADABLE = '(not shown: not an http(s) URL)';

export type SafeTx = { to: Address; value: bigint; data: Hex; operation: 0 | 1; nonce: bigint };
/** The gas refund fields of a SafeTx; a proposal of this CLI has them all 0. */
export type Refund = { safeTxGas: bigint; baseGas: bigint; gasPrice: bigint; gasToken: Address;
  refundReceiver: Address };
export type DelegateRow = { safe: string | null; delegator: string; chainId: string | null };
export type Refusal = { kind: 'rejected' | 'not-registered'; message: string };
export type DelegateStatus = { kind: 'registered' | 'not-registered'; message: string };
export type NonceKind = 'next' | 'given' | 'replaces';
export type Summary = { chain: string; chainId: number; safe: Address; tx: SafeTx;
  nonceKind: NonceKind; note: string; hash: Hex; services?: string[]; delegate: string };

export const VERSION_RE = /^(\d+)\.(\d+)\.\d+(\+[0-9A-Za-z.]+)?$/;
export const NO_REFUND: Refund = { safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: zeroAddress,
  refundReceiver: zeroAddress };

/** EIP-712 SafeTx; the domain has chainId from Safe 1.3.0, and baseGas was dataGas before 1.0.0. */
export function safeTxHash(
  tx: SafeTx, safe: Address, chainId: number, version: string | null, refund = NO_REFUND,
): Hex {
  const parts = VERSION_RE.exec(version ?? '');
  if (!parts) {
    throw new CliError('refused', `unknown Safe version ${JSON.stringify(version)}: no hash computed`);
  }
  const [major, minor] = [Number(parts[1]), Number(parts[2])];
  const gasField = major >= 1 ? 'baseGas' : 'dataGas';
  const withChainId = major > 1 || (major === 1 && minor >= 3);
  const types = {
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
  const domain = withChainId ? { chainId, verifyingContract: safe } : { verifyingContract: safe };
  return hashTypedData({ domain, types, primaryType: 'SafeTx', message });
}

export const nextNonce = (safeNonce: number, highestPending: number | null) =>
  Math.max(safeNonce, highestPending === null ? 0 : highestPending + 1);

export function wantedNonce(wanted: string, safeNonce: number): number {
  const nonce = Number(wanted);
  if (!/^\d+$/.test(wanted) || !Number.isSafeInteger(nonce) || nonce < safeNonce) {
    throw new CliError('usage', `--nonce must be a whole number from ${safeNonce} to 2^53 - 1`);
  }
  return nonce;
}

/** The public note of the proposal; the service stores at most 200 characters. */
export function buildNote(note: string): string {
  const control = INVISIBLE_RE.exec(note)?.[0];
  if (control !== undefined) {
    const code = (control.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
    throw new CliError('usage',
      `--note has an invisible or control character (U+${code}): write plain text`);
  }
  const chars = Array.from(note.replace(/\s+/g, ' ').trim());
  if (chars.length === 0) {
    throw new CliError('usage', '--note is empty: describe the transaction in one line');
  }
  if (chars.length <= NOTE_MAX) return chars.join('');
  return `${chars.slice(0, NOTE_MAX - 1).join('')}…`;
}

/** Origin and path of the service URL, without credentials, query or fragment. */
export function serviceName(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return SERVICE_UNREADABLE;
    return `${url.origin}${url.pathname}`.replace(/\/$/, '');
  } catch {
    return SERVICE_UNREADABLE;
  }
}

/** The self-hosted services: the Transaction Service gives the owners, nonce and Safe version
 * that decide the safeTxHash; the Queue Service stores the proposal. */
export function serviceLines(txUrl?: string, queueUrl?: string): string[] {
  const services = [['Transaction Service', txUrl], ['Queue Service', queueUrl]] as const;
  return services.flatMap(([name, url]) => (url ? [`${name}: ${serviceName(url)}`] : []));
}

/** The rows the service checks for this Safe: its own, and those for every Safe (safe null). */
export const rowsForSafe = (rows: DelegateRow[], safe: Address) =>
  rows.filter((r) => r.safe === null || r.safe.toLowerCase() === safe.toLowerCase());

/** The rows for this chain: its own, and those for every chain (chainId null). */
export const rowsForChain = (rows: DelegateRow[], chainId: number) =>
  rows.filter((r) => r.chainId === null || r.chainId === String(chainId));

/** The rows whose delegator is an owner; the service ignores the others. */
export const rowsByOwners = (rows: DelegateRow[], owners: string[]) =>
  rows.filter((r) => owners.some((owner) => owner.toLowerCase() === r.delegator.toLowerCase()));

const REGISTER = 'An owner must register it with the register-delegate skill. Registrations ' +
  'made with version 1.0.0 of the skills were not moved to the Safe Queue Service: register ' +
  'again.';

/** The rows are the registrations that apply to this Safe, chain and its owners. */
export function delegateStatus(rows: DelegateRow[]): DelegateStatus {
  if (rows.length > 0) {
    return { kind: 'registered', message: 'The delegate is registered for this Safe and chain.' };
  }
  const message = 'The delegate is not registered for this Safe and chain, and the service ' +
    `refuses its proposals. ${REGISTER}`;
  return { kind: 'not-registered', message };
}

/** Explains a 4xx refusal of a proposal; rows are the registrations that apply to it. */
export function explainRefusal(body: unknown, rows: DelegateRow[]): Refusal {
  const text = JSON.stringify(body);
  if (rows.length > 0) {
    return { kind: 'rejected', message: `The service refused the proposal: ${text}` };
  }
  return { kind: 'not-registered',
    message: `The service refused the proposal: ${text}. ${delegateStatus(rows).message}` };
}

export const valueLine = (value: bigint) =>
  `Value: ${value} wei (${formatEther(value)} in the native coin)`;

export function dataLine(data: Hex): string {
  const bytes = (data.length - 2) / 2;
  if (bytes === 0) return 'Data: none';
  if (bytes < 4) return `Data: ${bytes} bytes, no selector`;
  return `Data: ${bytes} bytes, selector ${data.slice(0, 10)}`;
}

export function nonceLine(nonce: bigint, kind: NonceKind): string {
  if (kind === 'next') return `Nonce: ${nonce} (next free)`;
  if (kind === 'replaces') return `Nonce: ${nonce} (REPLACES pending nonce ${nonce})`;
  return `Nonce: ${nonce}`;
}

/** The lines that report the proposal. */
export function summaryLines(s: Summary): string[] {
  return [
    `Chain: ${s.chain} (${s.chainId})`,
    `Safe: ${s.safe}`,
    `To: ${s.tx.to}`,
    valueLine(s.tx.value),
    dataLine(s.tx.data),
    `Operation: ${s.tx.operation} (${s.tx.operation === 1 ? 'delegatecall' : 'call'})`,
    nonceLine(s.tx.nonce, s.nonceKind),
    `Note (public): ${s.note}`,
    `safeTxHash: ${s.hash}`,
    ...(s.services ?? []),
    `Delegate: ${s.delegate}`,
  ];
}
