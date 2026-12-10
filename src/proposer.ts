import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hashTypedData, recoverAddress, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Command, Context, Option, Result, Values } from './cli.ts';
import { configForInit } from './config.ts';
import {
  checkDelegateSignature, deadlineOf, delegateTypedData, normaliseV, totpAt,
} from './delegate.ts';
import { CliError } from './errors.ts';
import { APP } from './identity.ts';
import type { App } from './identity.ts';
import { call, failure } from './http.ts';
import type { Method, Reply } from './http.ts';
import {
  decryptKey, encryptKey, KEY_SOURCE_OPTIONS, readKeychain, readOnePassword, readPassphrase,
  resolveProposerKey, shredFile, writeEncryptedKeyFile, writeKeychain, writeOnePassword,
} from './key-vault.ts';
import { addressArg, loadKey } from './lib.ts';
import {
  BAD_KEY, READ_BACK_EXITS, chainIdOf, given, guard, linesOf, read,
} from './propose.ts';
import { formatProposerSetupLine, runProposerSetup } from './proposer-setup.ts';

const DELEGATES = '/queue/api/v1/delegates';
const EVERY_CHAIN = 0;
const HOUR_S = 3600;
const LABEL_MAX_CHARS = 50;
const ROWS_MAX = 100;
const PAGES_MAX = 5;
const MAX_OWNERS_READ = 20;
const DEFAULT_LABELS: Record<App, string> = { cli: 'safe-cli', skill: 'safe-agent-skill' };
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;
const CLOCK = 'Check the system clock, and sign again after the hour starts.';
const UNCHECKED = 'Not every registration of the proposer was checked.';
// A newline or a line separator adds a line to the text output; a bidi mark reorders it.
const LABEL_UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const KEY_DIR_MODE = 0o700;
const KEY_FILE_MODE = 0o600;

const SCOPE = {
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
} satisfies Record<string, Option>;
const ALL_CHAINS = {
  'all-chains': { type: 'boolean', description: 'Every chain: chainId 0 in the typed data and ' +
    'the request. --chain still names the service.' },
} satisfies Record<string, Option>;
const PROPOSER = { ...KEY_SOURCE_OPTIONS,
  delegate: { type: 'string', description: 'The proposer address (default: the address of ' +
    'the proposer key).' },
} satisfies Record<string, Option>;

type Scope = { chain: string; safe: Address; allChains: boolean };
type Row = { delegate: string; delegator: string; label: string | null; chainId: number | null;
  safe: string | null; delegatorIsOwner: boolean };
type ServiceRow = { delegate: string; delegator: string; label: string | null;
  safe: string | null; chainId: string | number | null };
/** A row whose safe is an address or null: a missing safe would drop a registration unseen. */
const isRow = (row: unknown): row is ServiceRow => typeof row === 'object' && row !== null &&
  'safe' in row && (row.safe === null || typeof row.safe === 'string');
/** filter: the query text of an optional proposer, as "&delegate=0x…", else empty. */
type Query = { s: Scope; chainId: number; owners: string[]; filter: string };
type Registration = { s: Scope; delegate: Address; delegator: Address; signature: Hex;
  label: string };
/** complete: no limit cut the read. */
type Found = { rows: Row[]; complete: boolean };

const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const owns = (owners: string[], address: string) => owners.some((owner) => same(owner, address));
const where = (s: Scope) => (s.allChains ? 'every chain' : s.chain);
const chainLine = (s: Scope, chainId: number) =>
  `Chain: ${s.allChains ? 'every chain (chainId 0)' : `${s.chain} (${chainId})`}`;
const listCommand = (s: Scope, delegate: Address) =>
  `safe proposer list --chain ${s.chain} --safe ${s.safe} --delegate ${delegate}`;
const addressOf = (values: Values, name: string) =>
  guard('usage', () => addressArg(name, String(values[name])));

function rowLine(r: Row): string {
  const chain = r.chainId === null ? 'every chain' : `chain ${r.chainId}`;
  const label = r.label === null ? '' : `, label ${JSON.stringify(r.label)}`;
  const inactive = r.delegatorIsOwner ? '' : ` (inactive: ${r.delegator} is not an owner)`;
  return `${r.delegate} by ${r.delegator} on ${chain}${r.safe === null ? ', every Safe' : ''}` +
    `${label}${inactive}`;
}

async function proposerKey(values: Values, ctx: Context) {
  let key: Hex;
  try {
    key = await resolveProposerKey(values, ctx);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('usage', error instanceof Error ? error.message : String(error));
  }
  return guard('usage', () => privateKeyToAccount(key), BAD_KEY);
}

function scopeOf(values: Values): Scope {
  const safe = addressOf(values, 'safe');
  if (safe === zeroAddress) {
    throw new CliError('usage', '--safe is the zero address, which means every Safe: name one ' +
      'Safe');
  }
  return { chain: String(values.chain), safe, allChains: values['all-chains'] === true };
}

/** The proposer from --delegate, else the address of the proposer key. */
async function proposerOf(values: Values, ctx: Context): Promise<Address> {
  if (values.delegate === undefined) return (await proposerKey(values, ctx)).address;
  const conflict = ['key-file', 'key-ref', 'key-keychain'].find((k) => values[k] !== undefined);
  if (conflict !== undefined) {
    throw new CliError('usage', `--delegate and --${conflict} both name the proposer: give one`);
  }
  return addressOf(values, 'delegate');
}

/** The chainId of the typed data and of the request: 0 for every chain. */
async function signedChainId(s: Scope): Promise<number> {
  return s.allChains ? EVERY_CHAIN : chainIdOf(s.chain);
}

async function typedData(values: Values, ctx: Context): Promise<Result> {
  const s = scopeOf(values);
  const delegate = await proposerOf(values, ctx);
  const chainId = await signedChainId(s);
  const totp = totpAt(Date.now() / 1000);
  const d = delegateTypedData(delegate, totp, chainId, s.safe);
  // eth_signTypedData_v4 takes JSON numbers.
  const typed = { ...d, domain: { ...d.domain, chainId }, message: { ...d.message, totp } };
  const deadline = deadlineOf(totp);
  return { data: { typedData: typed, delegate, chainId, safe: s.safe, deadline }, text: [
    ...JSON.stringify(typed, null, 2).split('\n'),
    `Sign with eth_signTypedData_v4 as an owner of ${s.safe}. Valid until ${iso(deadline)}.`] };
}

function labelOf(values: Values): string {
  const label = given(values, 'label') ?? DEFAULT_LABELS[APP];
  const unsafe = LABEL_UNSAFE_RE.exec(label)?.[0];
  if (unsafe !== undefined) {
    const code = (unsafe.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
    throw new CliError('usage', `--label has a control or format character (U+${code}): ` +
      'write plain text');
  }
  // eslint-disable-next-line @typescript-eslint/no-misused-spread -- counts code points
  if ([...label].length > LABEL_MAX_CHARS) {
    throw new CliError('usage', `--label has more than ${LABEL_MAX_CHARS} characters`);
  }
  return label;
}

async function registration(values: Values, ctx: Context): Promise<Registration> {
  const s = scopeOf(values);
  const delegator = addressOf(values, 'delegator');
  const signature = String(values.signature);
  if (!SIGNATURE_RE.test(signature)) {
    throw new CliError('usage', '--signature is 65 bytes of 0x-prefixed hex');
  }
  return { s, delegator, signature: normaliseV(signature as Hex), label: labelOf(values),
    delegate: await proposerOf(values, ctx) };
}

async function mismatch(r: Registration, chainId: number, now: number): Promise<string> {
  const hash = hashTypedData(delegateTypedData(r.delegate, totpAt(now), chainId, r.s.safe));
  const signer = await recoverAddress({ hash, signature: r.signature }).catch(() => null);
  const recovered = signer === null ? ''
    : ` (on the typed data of this hour it recovers to ${signer})`;
  const command = `safe proposer typed-data --chain ${r.s.chain} --safe ${r.s.safe} --delegate ` +
    `${r.delegate}${r.s.allChains ? ' --all-chains' : ''}`;
  return `the signature does not recover to ${r.delegator} for this delegate, Safe and chain in ` +
    `the last 48 hours${recovered}. Nothing was sent. Sign the output of "${command}" with ` +
    `${r.delegator}.`;
}

/** Refuses a signature that the service would refuse: another signer, typed data or hour. */
async function checkSignature(r: Registration, chainId: number): Promise<void> {
  const now = Date.now() / 1000;
  const check = await checkDelegateSignature(r.signature, r.delegate, r.delegator,
    { chainId, safe: r.s.safe }, now);
  if (check.status === 'valid') return;
  if (check.status === 'future') {
    throw new CliError('refused', `the signature is for the next UTC hour (from ${
      iso((totpAt(now) + 1) * HOUR_S)}): the clock of the signer is ahead of this clock. ` +
      `Nothing was sent. ${CLOCK}`);
  }
  if (check.status === 'expired') {
    throw new CliError('refused', `the signature expired at ${iso(check.deadline ?? 0)}. ` +
      'Nothing was sent. Run safe proposer typed-data again and ask the owner to sign again.');
  }
  throw new CliError('refused', await mismatch(r, chainId, now));
}

async function ownersOf(s: Scope): Promise<string[]> {
  const reply = await call(s.chain, 'GET', `/api/v1/safes/${s.safe}/`);
  if (reply.status === 404) {
    throw new CliError('rejected', `the Safe ${s.safe} is not known on ${s.chain}`);
  }
  const error = failure(reply);
  if (error !== null) throw error;
  // Trusted as read() trusts a body: the Transaction Service schema of a Safe.
  const info = reply.body as { owners: string[] };
  return info.owners;
}

/** tx propose refuses a proposer key that owns the Safe, so such a proposer is useless. */
function refuseOwner(owners: string[], delegate: Address, nothing: string): void {
  if (!owns(owners, delegate)) return;
  throw new CliError('refused', `the proposer ${delegate} is an owner of the Safe. A proposer ` +
    `key must not own the Safe; owners use Safe{Wallet}. ${nothing}`);
}

/** The service stores a registration by a non-owner, but it never lets the delegate propose. */
async function checkOwners(r: Registration): Promise<string[]> {
  const owners = await ownersOf(r.s);
  refuseOwner(owners, r.delegate, 'Nothing was sent.');
  if (owns(owners, r.delegator)) return owners;
  throw new CliError('refused', `${r.delegator} is not an owner of ${r.s.safe} on ${r.s.chain} ` +
    `(owners: ${owners.join(', ')}). Nothing was sent. Sign with one of these owners.`);
}

async function confirm(ctx: Context, summary: string[], question: string): Promise<void> {
  ctx.io.err('safe: summary\n');
  for (const line of summary) ctx.io.err(`  ${line}\n`);
  if (ctx.yes || (await ctx.io.confirm(`${question} [y/N] `))) return;
  throw new CliError('refused', 'not confirmed; nothing was signed or sent');
}

function unknownOutcome(cause: CliError, done: string, check: string): CliError {
  return new CliError(cause.code, [`the outcome is unknown: the service may have ${done}. ` +
    `Check with: ${check}`, ...cause.lines]);
}

/** The write; after a 5xx or with no answer the outcome is unknown. */
async function send(s: Scope, method: Method, body: unknown, done: string, check: string) {
  const reply = await call(s.chain, method, DELEGATES, body).catch((error: unknown) => {
    if (!(error instanceof CliError) || error.code === 'usage') throw error;
    throw unknownOutcome(error, done, check);
  });
  const error = failure(reply);
  if (error?.code === 'server_error') throw unknownOutcome(error, done, check);
  return reply;
}

/** A 409 is an earlier registration; a signature refusal after the local check is the clock. */
function registrationError(reply: Reply): CliError | null {
  const error = reply.status === 409 ? null : failure(reply);
  if (error?.code !== 'rejected') return error;
  const text = JSON.stringify(reply.body);
  const clock = /signature/i.test(text)
    ? ` The signature passed the local check, so the clocks probably differ. ${CLOCK}` : '';
  return new CliError('rejected', `registration refused: ${error.message} ${text}${clock}`);
}

function readBackFailed(cause: unknown, check: string,
  done = 'the service holds the registration'): CliError {
  const kept = cause instanceof CliError && READ_BACK_EXITS.has(cause.exit);
  return new CliError(kept ? cause.code : 'server_error', [`${done}, but the read-back failed. ` +
    `Check with: ${check}`, ...linesOf(cause)]);
}

const thisChain = (row: ServiceRow, chainId: number) =>
  row.chainId === null || String(row.chainId) === String(chainId);

function asRow(row: ServiceRow, owners: string[]): Row {
  return { delegate: row.delegate, delegator: row.delegator, label: row.label ?? null,
    chainId: row.chainId === null ? null : Number(row.chainId), safe: row.safe,
    delegatorIsOwner: owns(owners, row.delegator) };
}

/** The registrations of a query, at most PAGES_MAX pages; complete: no page is left. The next
 * page starts after the rows received: the next URL of the service is never fetched. A page with
 * a next but no rows ends the read. The chainId filter of the service is exact: none is sent. */
async function pages(ctx: Context, chain: string, query: string, what: string) {
  const results: ServiceRow[] = [];
  for (let n = 0; n < PAGES_MAX; n++) {
    const offset = n === 0 ? '' : `&offset=${results.length}`;
    const body = await read<{ results?: unknown[]; next?: unknown } | null>(chain,
      `${DELEGATES}?${query}&limit=${ROWS_MAX}${offset}`);
    if (!Array.isArray(body?.results)) {
      throw new CliError('server_error', `the service gave no list of the registrations of ${
        what}: the HTTP 200 body has no results array`);
    }
    if (!body.results.every(isRow)) {
      throw new CliError('server_error', `the service gave a registration of ${what} whose ` +
        'safe is not an address or null');
    }
    results.push(...body.results);
    if (!body.next) return { results, complete: true };
    if (body.results.length === 0) break;
  }
  ctx.io.err(`safe: WARNING only ${results.length} registrations of ${what} are read; the ` +
    'service has more.\n');
  return { results, complete: false };
}

/** The registrations scoped to this Safe, on this chain or every chain. */
async function safeRows(ctx: Context, q: Query): Promise<Found> {
  const found = await pages(ctx, q.s.chain, `safe=${q.s.safe}${q.filter}`, 'this Safe');
  return { rows: found.results.filter((row) => row.safe !== null && same(row.safe, q.s.safe) &&
    thisChain(row, q.chainId)).map((row) => asRow(row, q.owners)), complete: found.complete };
}

/** A safe filter misses the registrations for every Safe, so they are read by owner. */
async function everySafeRows(ctx: Context, q: Query): Promise<Found> {
  let complete = q.owners.length <= MAX_OWNERS_READ;
  if (!complete) {
    ctx.io.err('safe: WARNING only the registrations for every Safe of the first ' +
      `${MAX_OWNERS_READ} of ${q.owners.length} owners are read.\n`);
  }
  const rows: Row[] = [];
  for (const owner of q.owners.slice(0, MAX_OWNERS_READ)) {
    const found = await pages(ctx, q.s.chain, `delegator=${owner}${q.filter}`, `owner ${owner}`);
    complete &&= found.complete;
    rows.push(...found.results.filter((row) => row.safe === null && same(row.delegator, owner) &&
      thisChain(row, q.chainId)).map((row) => asRow(row, q.owners)));
  }
  return { rows, complete };
}

/** The registrations of this Safe, then those for every Safe: list and remove read the same. */
async function proposerRows(ctx: Context, q: Query): Promise<Found> {
  const own = await safeRows(ctx, q);
  const every = await everySafeRows(ctx, q);
  return { rows: [...own.rows, ...every.rows], complete: own.complete && every.complete };
}

async function add(values: Values, ctx: Context): Promise<Result> {
  const r = await registration(values, ctx);
  const chainId = await chainIdOf(r.s.chain);
  const signedId = r.s.allChains ? EVERY_CHAIN : chainId;
  await checkSignature(r, signedId);
  const owners = await checkOwners(r);
  await confirm(ctx, [`Proposer: ${r.delegate}`, `Safe: ${r.s.safe}`, chainLine(r.s, chainId),
    `Owner: ${r.delegator}`, `Label: ${r.label}`],
  `Register ${r.delegate} as a proposer of ${r.s.safe} on ${where(r.s)}?`);
  const check = listCommand(r.s, r.delegate);
  const body = { delegate: r.delegate, delegator: r.delegator, signature: r.signature,
    label: r.label, chainId: signedId, safe: r.s.safe };
  const reply = await send(r.s, 'POST', body, 'stored the registration', check);
  const error = registrationError(reply);
  if (error !== null) throw error;
  const q = { s: r.s, chainId, owners, filter: `&delegate=${r.delegate}` };
  const { rows } = await safeRows(ctx, q)
    .catch((cause: unknown) => { throw readBackFailed(cause, check); });
  if (!rows.some((row) => same(row.delegate, r.delegate))) {
    ctx.io.err(`safe: WARNING the read-back shows no registration of ${r.delegate}. Check ` +
      `with: ${check}\n`);
  }
  const mode = reply.status === 409 ? 'exists' : 'registered';
  const done = `${mode === 'exists' ? 'Already registered' : 'Registered'}: ${r.delegate} may ` +
    `propose to ${r.s.safe} on ${where(r.s)}. It has no expiry: safe proposer remove ends it.`;
  return { data: { mode, rows }, text: [...rows.map(rowLine), done] };
}

async function list(values: Values, ctx: Context): Promise<Result> {
  const s = scopeOf(values);
  const filter = values.delegate === undefined ? '' : `&delegate=${addressOf(values, 'delegate')}`;
  const chainId = await chainIdOf(s.chain);
  const q: Query = { s, chainId, owners: await ownersOf(s), filter };
  const { rows, complete } = await proposerRows(ctx, q);
  const text = rows.map(rowLine);
  if (!complete) text.push('Not every registration was checked.');
  if (text.length === 0) text.push(`No proposers of ${s.safe} on ${s.chain} or on every chain.`);
  return { data: { rows, complete }, text };
}

/** A refusal other than a 404 stops the run; a 404 means that no registration matched. */
function removalError(reply: Reply): CliError | null {
  if (reply.status === 404) return null;
  const error = failure(reply);
  if (error?.code !== 'rejected') return error;
  const text = JSON.stringify(reply.body);
  return new CliError('rejected', `removal refused: ${error.message} ${text}`);
}

const removeCommand = (s: Scope, row: Row) => `safe proposer remove --chain ${s.chain} --safe ` +
  `${s.safe} --delegator ${row.delegator}${row.chainId === null ? ' --all-chains' : ''}`;

/** The registrations of the proposer that still let it propose to this Safe, read after the
 * DELETE. remove sends the Safe, so it cannot remove one for every Safe. A 404 removed nothing:
 * it is an error that names them. */
async function leftAfter(ctx: Context, q: Query, reply: Reply, searched: string,
  check: string): Promise<Found> {
  const removed = reply.status !== 404;
  const left = await proposerRows(ctx, q).catch((cause: unknown) => {
    throw readBackFailed(cause, check, removed ? 'the service removed the registration'
      : 'the service removed nothing (HTTP 404)');
  });
  const lines = left.rows.map((row) => `WARNING ${rowLine(row)} remains${row.safe === null
    ? ` and still lets ${row.delegate} propose to ${q.s.safe}. This CLI cannot remove a ` +
      'registration for every Safe.'
    : `. Remove it with: ${removeCommand(q.s, row)}`}`);
  if (!removed) {
    throw new CliError('rejected', [`nothing to remove: no registration of ${searched} ` +
      `(${JSON.stringify(reply.body)}).`, ...lines, ...(left.complete ? [] : [UNCHECKED])],
    { data: { remaining: left.rows, complete: left.complete } });
  }
  for (const line of lines) ctx.io.err(`safe: ${line}\n`);
  return left;
}

/** The last line of remove: "may no longer propose" only after a complete read-back that
 * found nothing. */
function doneLine(s: Scope, delegate: Address, left: Found, check: string): string {
  if (left.complete && left.rows.length === 0) {
    return `Removed: ${delegate} may no longer propose to ${s.safe} on ${where(s)}.`;
  }
  const remain = left.rows.length === 0 ? '' : `, but ${left.rows.length} other ` +
    `registration(s) of ${delegate} for ${s.safe} remain`;
  const unchecked = left.complete ? '' : ` ${UNCHECKED} Check with: ${check}`;
  return `Removed the registration on ${where(s)}${remain}.${unchecked}`;
}

/** The proposer key signs its own removal; no owner signs, and the key must not own the Safe. */
async function remove(values: Values, ctx: Context): Promise<Result> {
  const s = scopeOf(values);
  const delegator = addressOf(values, 'delegator');
  const key = await proposerKey(values, ctx);
  const delegate = key.address;
  const id = await chainIdOf(s.chain);
  const chainId = s.allChains ? EVERY_CHAIN : id;
  const owners = await ownersOf(s);
  refuseOwner(owners, delegate, 'Nothing was signed or sent.');
  await confirm(ctx, [`Proposer: ${delegate}`, `Safe: ${s.safe}`, chainLine(s, chainId),
    `Owner: ${delegator}`], `Remove ${delegate} as a proposer of ${s.safe} on ${where(s)}?`);
  const signature = await key.signTypedData(
    delegateTypedData(delegate, totpAt(Date.now() / 1000), chainId, s.safe, 'delete'));
  const body = { delegate, delegator, signature, chainId, safe: s.safe };
  const check = listCommand(s, delegate);
  const reply = await send(s, 'DELETE', body, 'removed the registration', check);
  const error = removalError(reply);
  if (error !== null) throw error;
  const q = { s, chainId: id, owners, filter: `&delegate=${delegate}` };
  const searched = `${delegate} by ${delegator} for ${s.safe} on ${where(s)}`;
  const left = await leftAfter(ctx, q, reply, searched, check);
  return { data: { mode: 'removed', delegate, delegator, chainId, remaining: left.rows,
    complete: left.complete }, text: [doneLine(s, delegate, left, check)] };
}

function writePlainKey(out: string, key: Hex): void {
  try {
    mkdirSync(dirname(out), { recursive: true, mode: KEY_DIR_MODE });
    writeFileSync(out, `${key}\n`, { mode: KEY_FILE_MODE, flag: 'wx' });
  } catch (error) {
    const { code, syscall, message } = error as NodeJS.ErrnoException;
    if (code === 'EEXIST' && syscall === 'open') {
      throw new CliError('refused', `${out} exists. An existing key file is never replaced: ` +
        'choose another --out path.');
    }
    throw new CliError('usage', `cannot create ${out}: ${message}`);
  }
}

/** A new proposer key in a file, encrypted keystore, macOS Keychain, or 1Password. */
async function newKey(values: Values, ctx: Context): Promise<Result> {
  const out = given(values, 'out');
  const kc = given(values, 'keychain');
  const op = given(values, 'onepassword');
  if ([out, kc, op].filter((v) => v !== undefined).length !== 1) {
    throw new CliError('usage', 'give exactly one of --out, --keychain, or --onepassword');
  }
  const encrypt = values.encrypt === true;
  if (encrypt && out === undefined) throw new CliError('usage', '--encrypt requires --out');
  const key = generatePrivateKey();
  const { address } = privateKeyToAccount(key);
  if (kc !== undefined) {
    writeKeychain(kc, key);
    return { data: { address, keychain: kc },
      text: [address, `Stored in macOS Keychain under "${kc}". Use --key-keychain ${kc}.`] };
  }
  if (op !== undefined) {
    const ref = writeOnePassword(op, key, address);
    return { data: { address, keyRef: ref },
      text: [address, `Stored in 1Password. Use --key-ref "${ref}".`] };
  }
  const outPath = out ?? '';
  if (!encrypt) {
    writePlainKey(outPath, key);
    return { data: { address }, text: [address] };
  }
  const pass = await readPassphrase(ctx, values['passphrase-stdin'] === true, true);
  writeEncryptedKeyFile(outPath, encryptKey(key, pass));
  return { data: { address, encrypted: true, file: outPath },
    text: [address, `Wrote encrypted keystore (AES-256-GCM + scrypt) to ${outPath}.`] };
}

async function migrateToTarget(key: Hex, address: Address, values: Values, ctx: Context) {
  const [toEnc, toKc, toOp] = [given(values, 'to-encrypted'), given(values, 'to-keychain'),
    given(values, 'to-onepassword')];
  if (toEnc !== undefined) {
    const pass = await readPassphrase(ctx, values['passphrase-stdin'] === true, true);
    const store = encryptKey(key, pass);
    writeEncryptedKeyFile(toEnc, store);
    return { target: toEnc, verifiedKey: decryptKey(store, pass) };
  }
  if (toKc !== undefined) {
    writeKeychain(toKc, key);
    return { target: `keychain:${toKc}`, verifiedKey: readKeychain(toKc) };
  }
  const ref = writeOnePassword(toOp ?? '', key, address);
  return { target: ref, verifiedKey: readOnePassword(ref) };
}

/** Migrates a plaintext key file to encrypted keystore, macOS Keychain, or 1Password. */
async function keyMigrate(values: Values, ctx: Context): Promise<Result> {
  const from = given(values, 'from-file') ?? '';
  const targets = [given(values, 'to-encrypted'), given(values, 'to-keychain'),
    given(values, 'to-onepassword')];
  if (targets.filter((v) => v !== undefined).length !== 1) {
    throw new CliError('usage',
      'give exactly one of --to-encrypted, --to-keychain, or --to-onepassword');
  }
  const key = guard('usage', () => loadKey(from));
  const { address } = privateKeyToAccount(key);
  const { target, verifiedKey } = await migrateToTarget(key, address, values, ctx);
  if (privateKeyToAccount(verifiedKey).address.toLowerCase() !== address.toLowerCase()) {
    throw new CliError('internal', 'migrated key read-back did not match original address');
  }
  const shredded = values['shred-source'] === true;
  if (shredded) shredFile(from);
  return {
    data: { address, from, target, shredded },
    text: [`Migrated proposer key ${address} -> ${target}.`,
      ...(shredded ? [`Shredded plaintext source file ${from}.`] : [])],
  };
}

async function setup(values: Values, ctx: Context): Promise<Result> {
  const safe = values.safe === undefined
    ? configForInit().config.safe : addressOf(values, 'safe');
  if (safe === undefined) {
    throw new CliError('usage', 'give --safe <address> or save a default Safe with safe init');
  }
  const res = await runProposerSetup({
    chain: String(values.chain),
    safe,
    allChains: values['all-chains'] === true,
    noOpen: values['no-open'] === true,
    defaultLabel: given(values, 'label'),
    ioErr: (t) => { ctx.io.err(t); },
  });
  return { data: res, text: [formatProposerSetupLine(res)] };
}

export const PROPOSER_COMMANDS: Command[] = [{
  name: 'proposer new-key', writes: false, run: newKey,
  summary: 'Create a proposer key (file, encrypted keystore, macOS Keychain, or 1Password) ' +
    'and print its address, never the key.',
  options: {
    out: { type: 'string', description: 'The new key file, mode 0600 (or encrypted keystore ' +
      'with --encrypt). Never overwrites.' },
    encrypt: { type: 'boolean',
      description: 'With --out: encrypt the key file with AES-256-GCM + scrypt.' },
    'passphrase-stdin': { type: 'boolean',
      description: 'With --encrypt: read the keystore passphrase from stdin.' },
    keychain: { type: 'string',
      description: 'Store the new key in macOS Keychain under this name instead of a file.' },
    onepassword: { type: 'string',
      description: 'Store the new key in 1Password (<vault>/<title>) via the op CLI.' },
  },
}, {
  name: 'proposer key-migrate', writes: false, run: keyMigrate,
  summary: 'Migrate a plaintext proposer key file into an encrypted keystore, macOS Keychain, ' +
    'or 1Password.',
  options: {
    'from-file': { type: 'string', required: true,
      description: 'Existing plaintext proposer key file (mode 0600).' },
    'to-encrypted': { type: 'string',
      description: 'Write an AES-256-GCM + scrypt encrypted keystore to this new path.' },
    'to-keychain': { type: 'string',
      description: 'Store the key in macOS Keychain under this account name.' },
    'to-onepassword': { type: 'string',
      description: 'Store the key in 1Password (<vault>/<title>) via the op CLI.' },
    'passphrase-stdin': { type: 'boolean',
      description: 'With --to-encrypted: read the passphrase from stdin.' },
    'shred-source': { type: 'boolean',
      description: 'After verified read-back, overwrite the plaintext source with zeros and ' +
        'delete it.' },
  },
}, {
  name: 'proposer typed-data', writes: false, run: typedData,
  options: { ...SCOPE, ...PROPOSER, ...ALL_CHAINS },
  summary: 'Print the typed data that an owner signs in a wallet to register a proposer.',
}, {
  name: 'proposer add', writes: true, run: add,
  summary: 'Register a proposer of a Safe with the typed-data signature of an owner.',
  options: { ...SCOPE, ...PROPOSER, ...ALL_CHAINS,
    delegator: { type: 'string', required: true, description: 'The owner that signed.' },
    signature: { type: 'string', required: true,
      description: 'The 65-byte eth_signTypedData_v4 signature of the owner.' },
    label: { type: 'string', description: `A label of at most ${LABEL_MAX_CHARS} characters ` +
      `(default ${DEFAULT_LABELS.cli}; ${DEFAULT_LABELS.skill} in the skill archives).` } },
}, {
  name: 'proposer list', writes: false, run: list,
  summary: 'List the proposers of a Safe on this chain and on every chain, also those for ' +
    'every Safe.',
  options: { ...SCOPE,
    delegate: { type: 'string', description: 'Only the registrations of this proposer.' } },
}, {
  name: 'proposer remove', writes: true, run: remove,
  summary: 'Remove a proposer of a Safe; the proposer key signs its own removal.',
  options: { ...SCOPE, ...KEY_SOURCE_OPTIONS, ...ALL_CHAINS,
    delegator: { type: 'string', required: true, description: 'The owner that registered it.' } },
}, {
  name: 'proposer setup', writes: true, run: setup,
  summary: 'Open a one-shot localhost browser wizard to create a vault-backed proposer key ' +
    '(Keychain or 1Password) and register it via an owner wallet EIP-712 signature.',
  options: {
    chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
    safe: { type: 'string',
      description: 'The Safe address (default: saved Safe from safe init).' },
    ...ALL_CHAINS,
    'no-open': { type: 'boolean',
      description: 'Print the local setup URL without opening the browser automatically.' },
    label: { type: 'string', description: `Default label of at most ${LABEL_MAX_CHARS} ` +
      `characters (default ${DEFAULT_LABELS.cli}).` },
  },
}];
