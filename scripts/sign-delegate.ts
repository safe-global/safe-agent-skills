import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { hashTypedData, recoverAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { addressArg, api, chainIdOf, isEntry, loadKey } from './lib.ts';
import type { ApiResult } from './lib.ts';

const HOUR = 3600;
const KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const DELEGATES = '/queue/api/v1/delegates';
const USAGE = `usage:
  sign-delegate.ts new-key --out <path>
  sign-delegate.ts typed-data --chain <slug> --safe <address> --delegate <address>
  sign-delegate.ts submit --chain <slug> --safe <address> --delegate <address>
      (--owner-key-env <VAR> | --delegator <address> --signature 0x...) [--label <text>]
  sign-delegate.ts remove --chain <slug> --safe <address> --delegator <address>
      [--key-file <path>]`;

export type DelegateAction = 'add' | 'edit' | 'delete';

/** The Safe Queue Service typed data: the domain binds the chain and the Safe. */
export function delegateTypedData(
  delegate: Address, totp: number, chainId: number, safe: Address, action: DelegateAction = 'add',
) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'safe', type: 'address' },
      ],
      Delegate: [
        { name: 'delegateAddress', type: 'address' },
        { name: 'totp', type: 'uint256' },
        { name: 'action', type: 'string' },
      ],
    },
    primaryType: 'Delegate',
    domain: { name: 'Safe Queue Service', version: '1.0', chainId: BigInt(chainId), safe },
    message: { delegateAddress: delegate, totp: BigInt(totp), action },
  } as const;
}

export const totpAt = (seconds: number) => Math.floor(seconds / HOUR);
/** The service accepts the current and the previous hourly TOTP: valid until this second. */
export const deadlineOf = (totp: number) => (totp + 2) * HOUR;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');

type SignatureStatus = 'valid' | 'expired' | 'future' | 'mismatch';
export type SignatureCheck = { status: SignatureStatus; deadline?: number };
export type Scope = { chainId: number; safe: Address };

function statusAt(totp: number, current: number): SignatureStatus {
  if (totp > current) return 'future';
  return totp >= current - 1 ? 'valid' : 'expired';
}

/** Finds the hour the delegator signed in: the current or previous one is valid. */
export async function checkDelegateSignature(
  signature: Hex, delegate: Address, delegator: Address, scope: Scope, now: number,
): Promise<SignatureCheck> {
  const current = totpAt(now);
  for (let totp = current + 1; totp >= current - 48; totp--) {
    const hash = hashTypedData(delegateTypedData(delegate, totp, scope.chainId, scope.safe));
    const signer = await recoverAddress({ hash, signature }).catch(() => null);
    if (signer !== delegator) continue;
    return { status: statusAt(totp, current), deadline: deadlineOf(totp) };
  }
  return { status: 'mismatch' };
}

function die(message: string, code = 2): never {
  process.stderr.write(`sign-delegate: ${message}\n`);
  process.exit(code);
}

function newKey(out: string | undefined) {
  if (!out) die('new-key needs --out <path>');
  const key = generatePrivateKey();
  try {
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    writeFileSync(out, `${key}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    const { code, syscall, message } = error as NodeJS.ErrnoException;
    if (code === 'EEXIST' && syscall === 'open') {
      die(`${out} exists. An existing key file is never replaced: choose another --out path.`);
    }
    die(`cannot create ${out}: ${message}`);
  }
  console.log(privateKeyToAccount(key).address);
}

/** Wallets may return v as 0 or 1; the service reads only 27 or 28 as an owner signature. */
export function normaliseV(signature: Hex): Hex {
  const v = Number.parseInt(signature.slice(-2), 16);
  return v < 27 ? (`${signature.slice(0, -2)}${(v + 27).toString(16)}` as Hex) : signature;
}

function typedData(chain: string, safe: Address, delegate: Address) {
  const totp = totpAt(Date.now() / 1000);
  const data = delegateTypedData(delegate, totp, chainIdOf(chain), safe);
  const json = (_: string, v: unknown) => (typeof v === 'bigint' ? Number(v) : v);
  console.log(JSON.stringify(data, json, 2));
  process.stderr.write(`Sign with eth_signTypedData_v4 as an owner. The signature is valid until ` +
    `${iso(deadlineOf(totp))} (the end of the next whole UTC hour).\n`);
}

type Options = Record<string, string | undefined>;

async function ownerSignature(o: Options, delegate: Address, scope: Scope) {
  if (o['owner-key-env']) {
    const key = process.env[o['owner-key-env']]?.trim() ?? '';
    if (!KEY_RE.test(key)) die(`${o['owner-key-env']} does not hold a 32-byte hex private key`);
    const owner = privateKeyToAccount(key as Hex);
    const data = delegateTypedData(delegate, totpAt(Date.now() / 1000), scope.chainId, scope.safe);
    return { delegator: owner.address, signature: await owner.signTypedData(data) };
  }
  if (!o.delegator || !/^0x[0-9a-fA-F]{130}$/.test(o.signature ?? '')) {
    die('submit needs --owner-key-env <VAR>, or --delegator <address> and a 65-byte --signature');
  }
  const delegator = addressArg('delegator', o.delegator);
  return { delegator, signature: normaliseV(o.signature as Hex) };
}

function submitOptions(o: Options) {
  if (!o.chain || !o.safe || !o.delegate) die(USAGE);
  const label = o.label ?? 'safe-agent-skill';
  if (label.length > 50) die('--label has more than 50 characters');
  const [safe, delegate] = [addressArg('safe', o.safe), addressArg('delegate', o.delegate)];
  return { chain: o.chain, safe, delegate, label };
}

const CLOCK = 'Check the system clock, and sign again after the hour starts.';

function refuseSignature(check: SignatureCheck, delegator: Address, now: number) {
  if (check.status === 'mismatch') {
    die(`the signature does not recover to ${delegator} for this delegate, Safe and chain in the ` +
      'last 48 hours. Sign the output of typed-data with that owner.');
  }
  if (check.status === 'future') {
    die(`the signature is for the next UTC hour (from ${iso((totpAt(now) + 1) * HOUR)}): the ` +
      `clock of the signer is ahead of this clock. Nothing was sent. ${CLOCK}`);
  }
  if (check.status === 'expired') {
    die(`the signature expired at ${iso(check.deadline ?? 0)}. Nothing was sent. ` +
      'Run typed-data again and ask the owner to sign again.');
  }
}

type DelegateRow = { delegator: string; chainId: string | null; safe: string | null };

const same = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

/** The rows of this delegate for this Safe and chain; none, with a note, when the read fails. */
function rowsOf(chain: string, query: string, chainId: number): DelegateRow[] {
  const r = api(chain, 'GET', query);
  if (r.exit !== 0) {
    process.stderr.write('sign-delegate: could not read the registration back. Check with:\n' +
      `  scripts/safe-api.sh ${chain} GET '${query}'\n`);
    return [];
  }
  const rows = (r.body as { results?: DelegateRow[] } | null)?.results ?? [];
  return rows.filter((row) => row.chainId === null || row.chainId === String(chainId));
}

/** Only a 4xx is a refusal: after a 5xx or a network error the outcome is unknown. */
function registrationFailed(posted: ApiResult, readBack: string): never {
  if (posted.exit === 5) {
    die('the outcome is unknown: the service may have stored the registration. Check with:\n' +
      `  ${readBack}`, 5);
  }
  if (posted.exit !== 4) process.exit(posted.exit);
  const text = JSON.stringify(posted.body);
  const clock = /signature/i.test(text)
    ? ` The signature passed the local check, so the clocks probably differ. ${CLOCK}` : '';
  die(`registration refused: ${text}${clock}`, 4);
}

/** The Queue Service does not check that the delegator owns the Safe; a non-owner's
 * registration is stored but never lets the delegate propose. */
function refuseNonOwner(chain: string, safe: Address, delegator: Address) {
  const r = api(chain, 'GET', `/api/v1/safes/${safe}/`);
  if (r.exit !== 0) process.exit(r.exit);
  const owners = (r.body as { owners?: string[] } | null)?.owners ?? [];
  if (owners.some((owner) => same(owner, delegator))) return;
  die(`${delegator} is not an owner of ${safe} on ${chain} (owners: ${owners.join(', ')}). ` +
    'Nothing was sent. Sign with one of these owners.');
}

async function submit(o: Options) {
  const { chain, safe, delegate, label } = submitOptions(o);
  const scope = { chainId: chainIdOf(chain), safe };
  const { delegator, signature } = await ownerSignature(o, delegate, scope);
  const now = Date.now() / 1000;
  refuseSignature(await checkDelegateSignature(signature, delegate, delegator, scope, now),
    delegator, now);
  refuseNonOwner(chain, safe, delegator);
  const body = { delegate, delegator, signature, label, chainId: scope.chainId, safe };
  const posted = api(chain, 'POST', DELEGATES, body);
  const query = `${DELEGATES}?delegate=${delegate}&safe=${safe}`;
  if (posted.status === 409) {
    // The service already holds this registration: the outcome of an earlier run.
    console.log(JSON.stringify(rowsOf(chain, query, scope.chainId)));
    return void process.stderr.write(`Already registered: ${delegate} may propose to ${safe} ` +
      `on chain ${scope.chainId}.\n`);
  }
  if (posted.exit !== 0) registrationFailed(posted, `scripts/safe-api.sh ${chain} GET '${query}'`);
  console.log(JSON.stringify(rowsOf(chain, query, scope.chainId)));
  process.stderr.write(`Registered: ${delegate} may propose to ${safe} on chain ` +
    `${scope.chainId}. The registration has no expiry: remove it with sign-delegate.ts remove.\n`);
}

/** The delegate key signs its own removal; no owner is needed. */
async function remove(o: Options) {
  if (!o.chain || !o.safe || !o.delegator) die(USAGE);
  const [safe, delegator] = [addressArg('safe', o.safe), addressArg('delegator', o.delegator)];
  const delegate = privateKeyToAccount(loadKey(o['key-file']));
  const chainId = chainIdOf(o.chain);
  const data = delegateTypedData(delegate.address, totpAt(Date.now() / 1000), chainId, safe,
    'delete');
  const signature = await delegate.signTypedData(data);
  const body = { delegate: delegate.address, delegator, signature, chainId, safe };
  const r = api(o.chain, 'DELETE', DELEGATES, body);
  if (r.exit === 5) {
    die('the outcome is unknown: the service may have removed the registration.', 5);
  }
  if (r.status === 404) {
    die(`nothing to remove: no registration of ${delegate.address} by ${delegator} for ${safe} ` +
      `on chain ${chainId} (${JSON.stringify(r.body)}).`, 4);
  }
  if (r.exit === 4) die(`removal refused: ${JSON.stringify(r.body)}`, 4);
  if (r.exit !== 0) process.exit(r.exit);
  process.stderr.write(`Removed: ${delegate.address} may no longer propose to ${safe} on chain ` +
    `${chainId} for ${delegator}.\n`);
}

async function main(argv: string[]) {
  const [command, ...rest] = argv;
  const options = {
    out: { type: 'string' }, chain: { type: 'string' }, safe: { type: 'string' },
    delegate: { type: 'string' }, delegator: { type: 'string' }, signature: { type: 'string' },
    label: { type: 'string' }, 'owner-key-env': { type: 'string' }, 'key-file': { type: 'string' },
  } as const;
  const o: Options = parseArgs({ args: rest, options, strict: true }).values;
  if (command === 'new-key') return newKey(o.out);
  if (command === 'typed-data' && o.chain && o.safe && o.delegate) {
    return typedData(o.chain, addressArg('safe', o.safe), addressArg('delegate', o.delegate));
  }
  if (command === 'submit') return submit(o);
  if (command === 'remove') return remove(o);
  die(USAGE);
}

if (isEntry(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error: Error) => die(error.message));
}
