import { parseArgs } from 'node:util';
import { getAddress, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  buildNote, dataLine, delegateStatus, explainRefusal, nextNonce, nonceLine, rowsByOwners,
  rowsForChain, rowsForSafe, safeTxHash, serviceLines, serviceName, summaryLines, valueLine,
  wantedNonce,
} from '../src/proposal.ts';
import type {
  DelegateRow, DelegateStatus, NonceKind, Refusal, SafeTx, Summary,
} from '../src/proposal.ts';
import { escapeLine, escapeUnsafe } from '../src/escape.ts';
import { addressArg, api, chainIdOf, isEntry, isObject, loadKey } from './lib.ts';

export {
  buildNote, dataLine, delegateStatus, explainRefusal, nextNonce, nonceLine, rowsByOwners,
  rowsForChain, rowsForSafe, safeTxHash, serviceLines, serviceName, summaryLines, valueLine,
  wantedNonce,
};
export type { DelegateRow, DelegateStatus, NonceKind, Refusal, SafeTx, Summary };

const NAME = 'safe-agent-skill/1.0';
const URL_ = 'https://github.com/safe-global/safe-agent-skills';
const MULTISIG = '/queue/api/v1/multisig-transactions';
const USAGE = `usage: propose.ts --chain <slug> --safe <address> --to <address> --note <one line>
    [--value <wei>] [--data 0x...] [--delegatecall] [--nonce <n>] [--key-file <path>] [--dry-run]
    [--expect-hash <safeTxHash>]
  --dry-run prints what would be proposed and signs and sends nothing.
  --expect-hash stops unless the transaction hashes to this safeTxHash of the dry run.
  --note is public: anyone who knows the Safe address can read it.
  The delegate key comes from SAFE_DELEGATE_PRIVATE_KEY or --key-file.`;

/** Who proposed: originName and originUrl, and declared for the metrics (not verified). */
export function attribution(test: boolean) {
  const name = test ? `${NAME}-test` : NAME;
  return { originName: name, originUrl: URL_,
    declared: { channel: 'CLI', appName: name, appUrl: URL_ } };
}

/** The message can quote the service, so its control characters are escaped. */
function die(message: string, code = 2): never {
  process.stderr.write(`propose: ${escapeUnsafe(message, false)}\n`);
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

/** The body when it is the transaction with this safeTxHash; else null. */
function transactionOf(body: unknown, hash: Hex): Record<string, unknown> | null {
  if (!isObject(body) || typeof body.safeTxHash !== 'string') return null;
  return body.safeTxHash.toLowerCase() === hash.toLowerCase() ? body : null;
}

/** After a stored proposal every read-back failure exits 5, except a 429 (3). A reply that is not
 * the transaction with this safeTxHash is a failure too: it does not show that it is stored. */
function readBack(chain: string, hash: Hex): Record<string, unknown> {
  const back = api(chain, 'GET', `${MULTISIG}/${hash}`);
  const stored = back.exit === 0 ? transactionOf(back.body, hash) : null;
  if (stored !== null) return stored;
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
  const confirmations = Array.isArray(t.confirmations) ? t.confirmations.length : 0;
  console.log(JSON.stringify({ mode, safeTxHash: h, nonce, proposer, proposedVia, proposedBy,
    originName, notes, confirmations, confirmationsRequired: r.threshold, summary: r.summary }));
}

/** The transaction in the reply to the POST. When the reply has none, or another one, the read by
 * hash decides whether this proposal is stored. */
function postedTransaction(chain: string, hash: Hex, body: unknown): Record<string, unknown> {
  const posted = transactionOf(body, hash);
  if (posted !== null) return posted;
  if (isObject(body) && typeof body.safeTxHash === 'string') {
    process.stderr.write('propose: WARNING the service returned safeTxHash ' +
      `${escapeLine(body.safeTxHash)}, not ${hash}. Check the proposal in Safe{Wallet} before ` +
      'anyone confirms it.\n');
  }
  return readBack(chain, hash);
}

let sentTarget: { chain: string; hash: Hex } | null = null;

function send(o: Options, t: Target, hash: Hex, request: Request, r: Report) {
  sentTarget = { chain: o.chain, hash };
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
  report('sent', postedTransaction(o.chain, hash, posted.body), r);
  process.stderr.write('propose: proposed. Owners confirm and execute it in Safe{Wallet}.\n');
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
  sentTarget = null;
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

function handleUncaught(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (sentTarget !== null) {
    die('the outcome is unknown: the proposal may be stored; do not send it again ' +
      `(${escapeLine(message)}).\n${checkLines(sentTarget.chain, sentTarget.hash)}`, 5);
  }
  die(message, 2);
}

if (isEntry(import.meta.url)) {
  await main(process.argv.slice(2)).catch(handleUncaught);
}
