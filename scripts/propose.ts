import { parseArgs } from 'node:util';
import { formatEther, getAddress, hashTypedData, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { addressArg, api, chainIdOf, isEntry, loadKey } from './lib.ts';

const NAME = 'safe-agent-skill/1.0';
const URL_ = 'https://github.com/safe-global/safe-agent-skills';
const NOTE_MAX = 200;
const MULTISIG = '/queue/api/v1/multisig-transactions';
const USAGE = `usage: propose.ts --chain <slug> --safe <address> --to <address> --note <one line>
    [--value <wei>] [--data 0x...] [--delegatecall] [--nonce <n>] [--key-file <path>] [--dry-run]
    [--expect-hash <safeTxHash>]
  --dry-run prints what would be proposed and signs and sends nothing.
  --expect-hash stops unless the transaction hashes to this safeTxHash of the dry run.
  --note is public: anyone who knows the Safe address can read it.
  The delegate key comes from SAFE_DELEGATE_PRIVATE_KEY or --key-file.`;
// Tab, newline and carriage return fold into spaces. Other control and format characters
// (bidi, zero-width, tags), private-use and unassigned code points are refused.
const CONTROL_RE = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/u;
// Variation selectors and characters that render blank: Hangul fillers, braille blank, CGJ.
const BLANK_RE = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u3164\u115F\u1160\u2800\u034F\uFFA0]/u;
const INVISIBLE_RE = new RegExp(`${CONTROL_RE.source}|${BLANK_RE.source}`, 'u');
const SERVICE_UNREADABLE = '(not shown: not an http(s) URL)';

export type SafeTx = { to: Address; value: bigint; data: Hex; operation: 0 | 1; nonce: bigint };
export type DelegateRow = { safe: string | null; delegator: string; chainId: string | null };
export type Refusal = { kind: 'rejected' | 'not-registered'; message: string };
export type DelegateStatus = { kind: 'registered' | 'not-registered'; message: string };
export type NonceKind = 'next' | 'given' | 'replaces';
export type Summary = { chain: string; chainId: number; safe: Address; tx: SafeTx;
  nonceKind: NonceKind; note: string; hash: Hex; services?: string[]; delegate: string };

const VERSION_RE = /^(\d+)\.(\d+)\.\d+(\+[0-9A-Za-z.]+)?$/;

/** EIP-712 SafeTx; the domain has chainId from Safe 1.3.0, and baseGas was dataGas before 1.0.0. */
export function safeTxHash(
  tx: SafeTx, safe: Address, chainId: number, version: string | null,
): Hex {
  const parts = VERSION_RE.exec(version ?? '');
  if (!parts) throw new Error(`unknown Safe version ${JSON.stringify(version)}: no hash computed`);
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
  const message = { ...tx, safeTxGas: 0n, [gasField]: 0n, gasPrice: 0n,
    gasToken: zeroAddress, refundReceiver: zeroAddress };
  const domain = withChainId ? { chainId, verifyingContract: safe } : { verifyingContract: safe };
  return hashTypedData({ domain, types, primaryType: 'SafeTx', message });
}

export const nextNonce = (safeNonce: number, highestPending: number | null) =>
  Math.max(safeNonce, highestPending === null ? 0 : highestPending + 1);

export function wantedNonce(wanted: string, safeNonce: number): number {
  const nonce = Number(wanted);
  if (!/^\d+$/.test(wanted) || !Number.isSafeInteger(nonce) || nonce < safeNonce) {
    throw new Error(`--nonce must be a whole number from ${safeNonce} to 2^53 - 1`);
  }
  return nonce;
}

/** The public note of the proposal; the service stores at most 200 characters. */
export function buildNote(note: string): string {
  const control = INVISIBLE_RE.exec(note)?.[0];
  if (control !== undefined) {
    const code = (control.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
    throw new Error(`--note has an invisible or control character (U+${code}): write plain text`);
  }
  const chars = Array.from(note.replace(/\s+/g, ' ').trim());
  if (chars.length === 0) throw new Error('--note is empty: describe the transaction in one line');
  if (chars.length <= NOTE_MAX) return chars.join('');
  return `${chars.slice(0, NOTE_MAX - 1).join('')}…`;
}

/** Who proposed: originName and originUrl, and declared for the metrics (not verified). */
export function attribution(test: boolean) {
  const name = test ? `${NAME}-test` : NAME;
  return { originName: name, originUrl: URL_,
    declared: { channel: 'CLI', appName: name, appUrl: URL_ } };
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

function die(message: string, code = 2): never {
  process.stderr.write(`propose: ${message}\n`);
  process.exit(code);
}

type SafeInfo = { nonce: string; threshold: number; owners: string[]; version: string | null };

function read<T>(chain: string, path: string): T {
  const r = api(chain, 'GET', path);
  if (r.exit !== 0) process.exit(r.exit);
  return r.body as T;
}

type Picked = { nonce: number; kind: NonceKind };
type Target = { chain: string; chainId: number; safe: Address };

/** The pending proposals of the Safe with this nonce. */
const atNonce = (t: Target, nonce: number) =>
  `/queue/api/v1/safes/${t.safe}/multisig-transactions?chainId=${t.chainId}&nonce=${nonce}` +
  '&executed=false';

function pickNonce(t: Target, safeNonce: number, wanted?: string): Picked {
  if (wanted !== undefined) {
    const nonce = wantedNonce(wanted, safeNonce);
    const pending = read<{ count?: number; results?: unknown[] }>(t.chain, atNonce(t, nonce));
    const count = pending.count ?? pending.results?.length ?? 0;
    return { nonce, kind: count > 0 ? 'replaces' : 'given' };
  }
  // The queue holds only nonces from the Safe nonce up; nonceOrder must be camel case.
  const last = read<{ results: { nonce: string }[] }>(t.chain,
    `${MULTISIG}/queue?safes=${t.safe}:${t.chainId}&nonceOrder=desc&limit=1`);
  const highest = last.results.length ? Number(last.results[0].nonce) : null;
  return { nonce: nextNonce(safeNonce, highest), kind: 'next' };
}

function parse(argv: string[]) {
  const options = {
    chain: { type: 'string' }, safe: { type: 'string' }, to: { type: 'string' },
    value: { type: 'string', default: '0' }, data: { type: 'string', default: '0x' },
    note: { type: 'string', default: '' }, nonce: { type: 'string' },
    'key-file': { type: 'string' }, delegatecall: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false }, 'expect-hash': { type: 'string' },
  } as const;
  const { values: o } = parseArgs({ args: argv, options, strict: true });
  if (!o.chain || !o.safe || !o.to) die(USAGE);
  if (!/^\d+$/.test(o.value)) die('--value is a whole number of wei');
  if (!/^0x([0-9a-fA-F]{2})*$/.test(o.data)) die('--data is 0x-prefixed hex bytes');
  const expected = o['expect-hash'];
  if (expected !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(expected)) {
    die(`--expect-hash: ${expected} is not a 32-byte hex safeTxHash`);
  }
  return { ...o, chain: o.chain, safe: addressArg('safe', o.safe), to: addressArg('to', o.to) };
}

/** Stops unless the transaction hashes to the safeTxHash that --expect-hash gives. */
function checkExpectedHash(expected: string | undefined, hash: Hex, nonce: number) {
  if (expected === undefined || expected.toLowerCase() === hash.toLowerCase()) return;
  die(`the transaction is not the one of the dry run: --expect-hash is ${expected}, it now ` +
    `hashes to ${hash} (nonce ${nonce}). Nothing was signed or sent. Run the dry run again and ` +
    'check its summary.');
}

type Options = ReturnType<typeof parse>;

type Request = { method: string; path: string;
  body: ReturnType<typeof proposalBody> & { signatures?: Hex[] } };

const checkLines = (chain: string, hash: Hex) => `  safeTxHash: ${hash}\n` +
  `  Check: scripts/safe-api.sh ${chain} GET ${MULTISIG}/${hash}`;

function unknownOutcome(chain: string, hash: Hex): never {
  die('the outcome is unknown: the service may have stored the proposal.\n' +
    `${checkLines(chain, hash)}\n  200: it is proposed. 404: it is not; run propose.ts again.`, 5);
}

/** After a stored proposal every read-back failure exits 5, except a 429 (3). */
function readBack(chain: string, hash: Hex): Record<string, unknown> {
  const back = api(chain, 'GET', `${MULTISIG}/${hash}`);
  if (back.exit === 0) return back.body as Record<string, unknown>;
  die('proposed: the service stored the proposal, but the read-back failed. Do not propose ' +
    `it again.\n${checkLines(chain, hash)}`, back.exit === 3 ? 3 : 5);
}

/** Separate runs do not coordinate, so two proposals can share a nonce. */
function warnSameNonce(t: Target, nonce: number) {
  const r = api(t.chain, 'GET', atNonce(t, nonce));
  const body = r.body;
  const counted = typeof body === 'object' && body !== null && 'count' in body;
  const count = counted ? Number(body.count) : 0;
  if (r.exit !== 0) {
    process.stderr.write(`propose: could not list the proposals with nonce ${nonce}.\n`);
  } else if (count > 1) {
    process.stderr.write(`propose: WARNING ${count} proposals have nonce ${nonce}; only one ` +
      'can execute. Tell the owners which one to confirm in Safe{Wallet}.\n');
  }
}

type Report = { rows: DelegateRow[]; summary: string[]; nonce: number; threshold: number };

/** The JSON line of a stored proposal: sent now, or already stored by an earlier run. */
function report(mode: 'sent' | 'exists', t: Record<string, unknown>, r: Report) {
  const { safeTxHash: h, nonce, proposer, proposedVia, proposedBy, originName, notes } = t;
  const confirmations = (t.confirmations as unknown[] | null)?.length ?? 0;
  console.log(JSON.stringify({ mode, safeTxHash: h, nonce, proposer, proposedVia, proposedBy,
    originName, notes, confirmations, confirmationsRequired: r.threshold, summary: r.summary }));
  return h;
}

function send(o: Options, t: Target, hash: Hex, request: Request, r: Report) {
  const posted = api(o.chain, request.method, request.path, request.body);
  if (posted.status === 409) {
    // The service answers 409 only after every other check passed: the proposal is pending.
    report('exists', readBack(o.chain, hash), r);
    process.stderr.write('propose: already proposed; nothing new was stored.\n');
    return warnSameNonce(t, r.nonce);
  }
  if (posted.exit === 5) unknownOutcome(o.chain, hash);
  if (posted.exit === 4) die(explainRefusal(posted.body, r.rows).message, 4);
  if (posted.exit !== 0) process.exit(posted.exit);
  const body = posted.body as Record<string, unknown> | null;
  const h = report('sent', body?.safeTxHash ? body : readBack(o.chain, hash), r);
  process.stderr.write('propose: proposed. Owners confirm and execute it in Safe{Wallet}.\n');
  if (typeof h !== 'string' || h.toLowerCase() !== hash.toLowerCase()) {
    process.stderr.write(`propose: WARNING the service returned safeTxHash ${String(h)}, not ` +
      `${hash}. Check the proposal in Safe{Wallet} before anyone confirms it.\n`);
  }
  warnSameNonce(t, r.nonce);
}

/** The delegatecall warning, if any, then the summary. */
function writeSummary(o: Options, summary: string[]) {
  if (o.delegatecall) {
    process.stderr.write(`propose: WARNING operation 1 (delegatecall): ${o.to} runs with the ` +
      "Safe's storage and funds. Owners must trust that contract.\n");
  }
  process.stderr.write(`propose: summary\n${summary.map((line) => `  ${line}\n`).join('')}`);
}

/** The proposal without its signature; the service computes the safeTxHash itself. */
function proposalBody(t: Target, tx: SafeTx, note: string) {
  return { chainId: t.chainId, safe: t.safe, to: tx.to, value: tx.value.toString(),
    data: tx.data === '0x' ? null : tx.data, operation: tx.operation, safeTxGas: 0, baseGas: 0,
    gasPrice: 0, gasToken: zeroAddress, refundReceiver: zeroAddress, nonce: Number(tx.nonce),
    notes: note, ...attribution(process.env.SAFE_AGENT_SKILL_TEST === '1') };
}

function dryRun(o: Options, hash: Hex, request: Request, summary: string[], s: DelegateStatus) {
  console.log(JSON.stringify({ mode: 'dry-run', safeTxHash: hash, summary,
    delegate: { status: s.kind, message: s.message }, request, next: { expectHash: hash } },
  null, 2));
  writeSummary(o, summary);
  checkExpectedHash(o['expect-hash'], hash, request.body.nonce);
  process.stderr.write('propose: to send, run again without --dry-run and with ' +
    `--expect-hash ${hash}\n`);
  process.stderr.write('propose: dry run only; nothing was signed or sent.\n');
}

async function main(argv: string[]) {
  const o = parse(argv);
  const note = buildNote(o.note);
  const delegate = privateKeyToAccount(loadKey(o['key-file']));
  const info = read<SafeInfo>(o.chain, `/api/v1/safes/${o.safe}/`);
  if (info.owners.some((owner) => getAddress(owner) === delegate.address)) {
    die('this key is an owner of the Safe. propose.ts signs only as a delegate; owners use ' +
      'Safe{Wallet}.');
  }
  const t: Target = { chain: o.chain, chainId: chainIdOf(o.chain), safe: o.safe };
  const picked = pickNonce(t, Number(info.nonce), o.nonce);
  const tx: SafeTx = { to: o.to, value: BigInt(o.value), data: o.data as Hex,
    operation: o.delegatecall ? 1 : 0, nonce: BigInt(picked.nonce) };
  const hash = safeTxHash(tx, o.safe, t.chainId, info.version);
  const { results: all } = read<{ results: DelegateRow[] }>(o.chain,
    `/queue/api/v1/delegates?delegate=${delegate.address}&limit=100`);
  const rows = rowsByOwners(rowsForChain(rowsForSafe(all, o.safe), t.chainId), info.owners);
  const status = delegateStatus(rows);
  const summary = summaryLines({ chain: o.chain, chainId: t.chainId, safe: o.safe, tx,
    nonceKind: picked.kind, note, hash, delegate: status.message,
    services: serviceLines(process.env.SAFE_TX_SERVICE_URL, process.env.SAFE_QUEUE_SERVICE_URL) });
  const request = { method: 'POST', path: MULTISIG, body: proposalBody(t, tx, note) };
  if (o['dry-run']) return dryRun(o, hash, request, summary, status);
  writeSummary(o, summary);
  checkExpectedHash(o['expect-hash'], hash, picked.nonce);
  if (status.kind === 'not-registered') die(status.message, 4);
  const signature = await delegate.sign({ hash });
  send(o, t, hash, { ...request, body: { ...request.body, signatures: [signature] } },
    { rows, summary, nonce: picked.nonce, threshold: info.threshold });
}

if (isEntry(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error: Error) => die(error.message));
}
