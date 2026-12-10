import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { chainIdOf } from './chains.ts';
import type { Command, Context, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { defaultPorts, err, ok } from './runtime.ts';
import type { DomainResult, Ports } from './runtime.ts';
import { isObject } from './rpc.ts';

export type ApprovalPayload = {
  v: 1;
  jti: string;
  safeTxHash: Hex;
  chainId: number;
  safe: Address;
  policyDigest: string;
  nonce: string;
  expiresAt: number;
};

export type MintApprovalInput = {
  safeTxHash: Hex;
  chainId: number;
  safe: Address;
  policyDigest?: string;
  nonce: string;
  ttlSeconds?: number;
};

export type VerifyApprovalExpected = {
  safeTxHash: Hex;
  chainId: number;
  safe: Address;
  policyDigest?: string;
  nonce: string;
};

const PREFIX = 'sat1';
const DEFAULT_TTL_S = 300;
const MAX_TTL_S = 3600;
const MAX_USED_ENTRIES = 256;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const WHOLE_RE = /^[0-9]{1,30}$/;

const keyPath = (dir: string) => join(dir, '.approval.key');
const usedPath = (dir: string) => join(dir, '.approval-used.json');

function atomicWriteSecret(path: string, text: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (!lstatSync(dir).isSymbolicLink()) chmodSync(dir, DIR_MODE);
  const tmp = join(dir, `.approval.${randomUUID()}.tmp`);
  try {
    const fd = openSync(tmp, 'wx', FILE_MODE);
    try {
      fchmodSync(fd, FILE_MODE);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw new CliError('usage', `cannot write ${path}: ${
      error instanceof Error ? error.message : String(error)}`);
  }
}

function loadOrCreateKey(dir: string): Buffer {
  const path = keyPath(dir);
  if (existsSync(path)) {
    const stat = statSync(path);
    if ((stat.mode & 0o077) !== 0) {
      throw new CliError('usage', `${path} is open to other users: run chmod 600 ${path}`);
    }
    const raw = readFileSync(path, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  }
  const secret = randomBytes(32);
  atomicWriteSecret(path, `${secret.toString('hex')}\n`);
  return secret;
}

function loadUsed(dir: string, now: number): Record<string, number> {
  const path = usedPath(dir);
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isObject(parsed)) return {};
    const pruned: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && v > now) pruned[k] = v;
    }
    return pruned;
  } catch {
    return {};
  }
}

function markUsed(dir: string, jti: string, expiresAt: number, now: number): void {
  const used = loadUsed(dir, now);
  used[jti] = expiresAt;
  const entries = Object.entries(used);
  const trimmed = entries.length > MAX_USED_ENTRIES
    ? Object.fromEntries(entries.slice(entries.length - MAX_USED_ENTRIES)) : used;
  atomicWriteSecret(usedPath(dir), `${JSON.stringify(trimmed)}\n`);
}

function signBody(secret: Buffer, bodyB64: string): string {
  return createHmac('sha256', secret).update(bodyB64).digest('base64url');
}

/** Computes a stable SHA-256 digest for a policy file, or 'none' when no policy is active. */
export function policyDigestOf(policyPath: string | undefined): string {
  if (policyPath === undefined || !existsSync(policyPath)) return 'none';
  return createHash('sha256').update(readFileSync(policyPath)).digest('hex');
}

/** Mints a single-use, short-lived HMAC-SHA256 ApprovalToken bound to a Safe tx plan. */
export function mintApprovalToken(
  input: MintApprovalInput, ports: Ports = defaultPorts(),
): { token: string; payload: ApprovalPayload } {
  const ttlS = input.ttlSeconds ?? DEFAULT_TTL_S;
  if (!Number.isInteger(ttlS) || ttlS < 1 || ttlS > MAX_TTL_S) {
    throw new CliError('usage', `ttlSeconds must be an integer between 1 and ${MAX_TTL_S}`);
  }
  if (!HASH_RE.test(input.safeTxHash)) {
    throw new CliError('usage', 'safeTxHash must be a 32-byte 0x-prefixed hex hash');
  }
  const payload: ApprovalPayload = {
    v: 1,
    jti: randomBytes(12).toString('hex'),
    safeTxHash: input.safeTxHash.toLowerCase() as Hex,
    chainId: input.chainId,
    safe: getAddress(input.safe),
    policyDigest: input.policyDigest ?? 'none',
    nonce: input.nonce,
    expiresAt: ports.clock() + ttlS * 1000,
  };
  const bodyB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signBody(loadOrCreateKey(ports.configDir), bodyB64);
  return { token: `${PREFIX}.${bodyB64}.${sig}`, payload };
}

const isPayloadShape = (p: Record<string, unknown>) =>
  p.v === 1 && typeof p.jti === 'string' && typeof p.safeTxHash === 'string' &&
  typeof p.chainId === 'number' && typeof p.safe === 'string' && typeof p.nonce === 'string' &&
  typeof p.policyDigest === 'string' && typeof p.expiresAt === 'number';

function decodePayload(bodyB64: string): ApprovalPayload | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
    return isObject(parsed) && isPayloadShape(parsed) ? parsed as ApprovalPayload : null;
  } catch {
    return null;
  }
}

function bindingMatches(p: ApprovalPayload, exp: VerifyApprovalExpected): boolean {
  const sameHash = p.safeTxHash.toLowerCase() === exp.safeTxHash.toLowerCase();
  const sameSafe = p.safe.toLowerCase() === exp.safe.toLowerCase();
  const samePolicy = exp.policyDigest === undefined || p.policyDigest === exp.policyDigest;
  return sameHash && sameSafe && samePolicy && p.chainId === exp.chainId && p.nonce === exp.nonce;
}

function checkHmac(secret: Buffer, bodyB64: string, sigB64: string): boolean {
  const expectedSig = signBody(secret, bodyB64);
  const a = Buffer.from(sigB64, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseSignedToken(token: string, secret: Buffer): DomainResult<ApprovalPayload> {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) {
    return err(new CliError('refused', 'invalid approval token format'));
  }
  const [, bodyB64 = '', sigB64 = ''] = parts;
  if (!checkHmac(secret, bodyB64, sigB64)) {
    return err(new CliError('refused', 'approval token signature is invalid'));
  }
  const payload = decodePayload(bodyB64);
  return payload === null
    ? err(new CliError('refused', 'malformed approval token payload')) : ok(payload);
}

/** Verifies signature, expiry, tx binding, and single-use replay; consumes token on success. */
export function verifyAndConsumeApprovalToken(
  token: string, expected: VerifyApprovalExpected, ports: Ports = defaultPorts(),
): DomainResult<ApprovalPayload> {
  const parsed = parseSignedToken(token, loadOrCreateKey(ports.configDir));
  if (!parsed.ok) return parsed;
  const payload = parsed.value;
  const now = ports.clock();
  if (now >= payload.expiresAt) return err(new CliError('refused', 'approval token expired'));
  if (!bindingMatches(payload, expected)) {
    return err(new CliError('refused', 'approval token does not match this transaction plan'));
  }
  if (Object.hasOwn(loadUsed(ports.configDir, now), payload.jti)) {
    return err(new CliError('refused', 'approval token has already been used'));
  }
  markUsed(ports.configDir, payload.jti, payload.expiresAt, now);
  return ok(payload);
}

const OPTIONS = {
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  safe: { type: 'string', required: true, description: 'The Safe address.' },
  hash: { type: 'string', required: true, description: 'The 32-byte dry-run safeTxHash.' },
  nonce: { type: 'string', required: true, description: 'The planned Safe nonce.' },
  'policy-digest': { type: 'string', description: 'Optional policy SHA-256 digest to bind.' },
  'ttl-seconds': { type: 'string',
    description: `Token lifetime in seconds (default ${DEFAULT_TTL_S}, max ${MAX_TTL_S}).` },
} satisfies Record<string, Option>;

function parseApproveArgs(values: Values) {
  const chain = String(values.chain);
  const safeRaw = String(values.safe);
  if (!isAddress(safeRaw)) throw new CliError('usage', '--safe must be a checksummed address');
  const hash = String(values.hash);
  if (!HASH_RE.test(hash)) throw new CliError('usage', '--hash must be 32-byte 0x hex');
  const nonce = String(values.nonce);
  if (!WHOLE_RE.test(nonce)) throw new CliError('usage', '--nonce must be a whole number');
  const ttlRaw = typeof values['ttl-seconds'] === 'string'
    ? Number(values['ttl-seconds']) : undefined;
  const policyDigest = typeof values['policy-digest'] === 'string'
    ? values['policy-digest'] : 'none';
  return { chain, safe: getAddress(safeRaw), hash: hash as Hex, nonce, ttlRaw, policyDigest };
}

async function approvePlan(values: Values, ctx: Context): Promise<Result> {
  if (!ctx.io.isTTY || ctx.json) {
    throw new CliError('refused',
      'tx approve-plan requires an interactive human terminal (never --json or non-TTY).',
      { fixCommand: 'safe tx approve-plan --chain <c> --safe <s> --hash <h> --nonce <n>' });
  }
  const { chain, safe, hash, nonce, ttlRaw, policyDigest } = parseApproveArgs(values);
  const chainId = chainIdOf(chain);
  const question = `Approve plan ${hash} for Safe ${safe} on ${chain} (nonce ${nonce})? [y/N] `;
  if (!(await ctx.io.confirm(question))) {
    throw new CliError('refused', 'not approved; no token was minted');
  }
  const { token, payload } = mintApprovalToken({
    safeTxHash: hash, chainId, safe, nonce, policyDigest, ttlSeconds: ttlRaw,
  });
  return {
    data: { token, expiresAt: payload.expiresAt, safeTxHash: payload.safeTxHash },
    text: [
      `ApprovalToken (single-use, expires ${new Date(payload.expiresAt).toISOString()}):`,
      token,
    ],
  };
}

export const TX_APPROVE_PLAN: Command = {
  name: 'tx approve-plan', writes: false, options: OPTIONS, run: approvePlan,
  summary: 'Human-confirmed interactive command that mints a single-use ApprovalToken for ' +
    'tx propose --approval-token.',
};
