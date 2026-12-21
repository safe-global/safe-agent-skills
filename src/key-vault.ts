import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  realpathSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { getAddress, isAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Context, Option, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { writeFileExclusiveSync } from './fs-safe.ts';
import { isObject, loadKey, readPrivateKeyFile } from './lib.ts';

export type KeystoreV1 = {
  format: 'safe-cli-keystore-v1';
  address: Address;
  kdf: 'scrypt';
  kdfParams: { N: number; r: number; p: number; dklen: number; salt: string };
  cipher: 'aes-256-gcm';
  cipherParams: { iv: string; tag: string };
  ciphertext: string;
};

export type ExecRunner = (cmd: string, args: string[], input?: string) => string;

const KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX_RE = /^[0-9a-fA-F]+$/;
const OP_SEG = '[A-Za-z0-9](?:[A-Za-z0-9._ -]*[A-Za-z0-9._-])?';
const OP_VAULT = '[A-Za-z0-9][A-Za-z0-9._-]*';
const OP_REF_RE = new RegExp(`^op://${OP_VAULT}/${OP_SEG}(?:/${OP_SEG}){1,2}$`);
const OP_SPEC_RE = new RegExp(`^(${OP_VAULT})/(${OP_SEG})$`);
const KEYCHAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const KEYCHAIN_SECRET_RE = /^[A-Za-z0-9._~+/=-]{1,4096}$/;
const KEYCHAIN_SERVICE = 'safe-cli-proposer';
const PASSPHRASE_MIN_LEN = 12;
const SCRYPT_N = 131_072;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_DKLEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const SCRYPT_MAXMEM_BUDGET = SCRYPT_MAXMEM / 2;
const EXEC_TIMEOUT_MS = 30_000;
const EXEC_MAX_BYTES = 8 * 1024;
const STDIN_TIMEOUT_MS = 10_000;
const PASSPHRASE_MAX_BYTES = 4096;
const SHRED_CHUNK_BYTES = 64 * 1024;
const SHRED_MAX_BYTES = 64 * 1024;
const KEY_DIR_MODE = 0o700;
const KEY_FILE_MODE = 0o600;
const OP_NOT_INSTALLED = '1Password CLI (op) is not installed; install with: ' +
  'brew install --cask 1password-cli';
const TRUSTED_OP_PATHS = [
  '/opt/homebrew/bin/op', '/usr/local/bin/op', '/usr/bin/op', '/bin/op',
  '/run/current-system/sw/bin/op',
];

export const KEY_SOURCE_OPTIONS = {
  'key-file': { type: 'string',
    description: 'A proposer key file (mode 0600 plaintext, or encrypted keystore JSON; ' +
      'default SAFE_DELEGATE_PRIVATE_KEY).' },
  'key-ref': { type: 'string',
    description: 'A 1Password secret reference (op://<vault>/<item>/<field>) via the op CLI.' },
  'key-keychain': { type: 'string',
    description: 'A macOS Keychain account name under service "safe-cli-proposer".' },
  'passphrase-stdin': { type: 'boolean',
    description: 'Read the encrypted keystore passphrase from the first line of stdin.' },
} satisfies Record<string, Option>;

const usage = (msg: string) => new CliError('usage', msg);
const refused = (msg: string) => new CliError('refused', msg);
const aadOf = (addr: Address) => Buffer.from(`safe-cli-keystore-v1:${addr.toLowerCase()}`);

export function defaultExec(cmd: string, args: string[], input?: string): string {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BYTES,
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n >= 1024 && n <= 1_048_576 && (n & (n - 1)) === 0;
}

/** Encrypts a 32-byte hex private key using scrypt + AES-256-GCM with address-bound AAD. */
export function encryptKey(privateKey: Hex, passphrase: string, scryptN = SCRYPT_N): KeystoreV1 {
  if (!KEY_RE.test(privateKey)) throw usage('private key must be 32-byte 0x-prefixed hex');
  if (passphrase.length < PASSPHRASE_MIN_LEN) {
    throw usage(`passphrase must be at least ${PASSPHRASE_MIN_LEN} characters`);
  }
  if (!isPowerOfTwo(scryptN)) throw usage('invalid scrypt N parameter');
  const { address } = privateKeyToAccount(privateKey);
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const derived = scryptSync(passphrase, salt, SCRYPT_DKLEN,
    { N: scryptN, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM });
  const plain = Buffer.from(privateKey, 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', derived, iv);
    cipher.setAAD(aadOf(address));
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      format: 'safe-cli-keystore-v1', address, kdf: 'scrypt',
      kdfParams: { N: scryptN, r: SCRYPT_R, p: SCRYPT_P, dklen: SCRYPT_DKLEN,
        salt: salt.toString('hex') },
      cipher: 'aes-256-gcm',
      cipherParams: { iv: iv.toString('hex'), tag: tag.toString('hex') },
      ciphertext: ct.toString('hex'),
    };
  } finally {
    derived.fill(0);
    plain.fill(0);
  }
}

const isHexLen = (s: string, len: number) => HEX_RE.test(s) && s.length === len;

const inIntRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

function validKdfNumbers(N: unknown, r: unknown, p: unknown, dklen: unknown): boolean {
  if (typeof N !== 'number' || !isPowerOfTwo(N) || dklen !== SCRYPT_DKLEN) return false;
  if (!inIntRange(r, 1, 16) || !inIntRange(p, 1, 4)) return false;
  return 128 * N * r <= SCRYPT_MAXMEM_BUDGET;
}

function checkKdf(kdf: unknown): kdf is KeystoreV1['kdfParams'] {
  if (!isObject(kdf)) return false;
  const { N, r, p, dklen, salt } = kdf;
  return typeof salt === 'string' && isHexLen(salt, 64) && validKdfNumbers(N, r, p, dklen);
}

function checkCipher(store: KeystoreV1): boolean {
  if (!isObject(store.cipherParams)) return false;
  const { iv, tag } = store.cipherParams;
  return typeof iv === 'string' && typeof tag === 'string' &&
    typeof store.ciphertext === 'string' &&
    isHexLen(iv, 24) && isHexLen(tag, 32) && HEX_RE.test(store.ciphertext);
}

function checkKeystoreShape(store: KeystoreV1): void {
  const raw = store as Record<string, unknown>;
  const okHeader = raw.format === 'safe-cli-keystore-v1' && raw.kdf === 'scrypt' &&
    raw.cipher === 'aes-256-gcm' && typeof store.address === 'string' && isAddress(store.address);
  if (!okHeader || !checkKdf(store.kdfParams) || !checkCipher(store)) {
    throw usage('invalid encrypted keystore format');
  }
}

/** Decrypts a safe-cli-keystore-v1 object and verifies AAD + recovered address. */
export function decryptKey(store: KeystoreV1, passphrase: string): Hex {
  checkKeystoreShape(store);
  if (passphrase.length === 0) throw usage('keystore passphrase cannot be empty');
  const { N, r, p, dklen, salt } = store.kdfParams;
  let derived: Buffer | undefined;
  const plain: Buffer[] = [];
  try {
    derived = scryptSync(passphrase, Buffer.from(salt, 'hex'), dklen,
      { N, r, p, maxmem: SCRYPT_MAXMEM });
    const decipher = createDecipheriv('aes-256-gcm', derived,
      Buffer.from(store.cipherParams.iv, 'hex'));
    decipher.setAAD(aadOf(getAddress(store.address)));
    decipher.setAuthTag(Buffer.from(store.cipherParams.tag, 'hex'));
    plain.push(decipher.update(Buffer.from(store.ciphertext, 'hex')), decipher.final());
    const out = Buffer.concat(plain);
    const key = out.toString('utf8').trim();
    out.fill(0);
    if (!KEY_RE.test(key)) throw refused('decrypted keystore does not hold a valid private key');
    if (privateKeyToAccount(key as Hex).address.toLowerCase() !== store.address.toLowerCase()) {
      throw refused('decrypted key address does not match keystore metadata');
    }
    return key as Hex;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw refused('cannot decrypt keystore: wrong passphrase or corrupted file');
  } finally {
    derived?.fill(0);
    for (const buf of plain) buf.fill(0);
  }
}

/** True when text is a JSON object with format === "safe-cli-keystore-v1". */
export function isKeystoreJson(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isObject(parsed) && parsed.format === 'safe-cli-keystore-v1';
  } catch {
    return false;
  }
}

/** Validates a 1Password secret reference (`op://<vault>/<item>/<field>`); label names the
 * source of the value, such as its flag, in the message. */
export function validateOpRef(ref: string, label = 'the 1Password reference'): string {
  if (!OP_REF_RE.test(ref) || ref.includes('..')) {
    throw usage(`${label} must be a valid op://<vault>/<item>/<field> reference`);
  }
  return ref;
}

/** Validates a macOS Keychain account name. */
export function validateKeychainName(name: string): string {
  if (!KEYCHAIN_NAME_RE.test(name)) {
    throw usage('keychain name must be 1 to 80 letters, digits, dots, underscores, or hyphens');
  }
  return name;
}

function isInsideDir(target: string, dir: string): boolean {
  const rel = relative(dir, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function realOrRaw(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function checkPathSafety(
  target: string, cwd: string, allowCwd: boolean, prefix: string,
): string | null {
  if (!isAbsolute(target)) return `${prefix} is not an absolute path`;
  if (target.split(sep).includes('node_modules')) return `${prefix} is inside node_modules`;
  if (!allowCwd && isInsideDir(target, cwd)) {
    return `${prefix} is inside the current working directory`;
  }
  return null;
}

type OpCandidateCheck =
  | { status: 'ok' }
  | { status: 'missing' }
  | { status: 'rejected'; reason: string };

function checkResolvedTarget(
  real: string, resolvedCwd: string, allowCwd: boolean,
): OpCandidateCheck {
  const st = statSync(real);
  if (!st.isFile()) return { status: 'missing' };
  const realErr = checkPathSafety(real, resolvedCwd, allowCwd, 'resolved target');
  if (realErr !== null) return { status: 'rejected', reason: realErr };
  if ((statSync(dirname(real)).mode & 0o002) !== 0) {
    return { status: 'rejected', reason: 'resolved target directory is world-writable' };
  }
  if ((st.mode & 0o002) !== 0) {
    return { status: 'rejected', reason: 'binary is world-writable' };
  }
  try {
    accessSync(real, constants.X_OK);
  } catch {
    return { status: 'rejected', reason: 'binary is not executable' };
  }
  return { status: 'ok' };
}

function inspectOpCandidate(
  candidate: string, resolvedCwd: string, allowCwd: boolean,
): OpCandidateCheck {
  try {
    if (lstatSync(candidate).isDirectory()) return { status: 'missing' };
  } catch {
    return { status: 'missing' };
  }
  const pathErr = checkPathSafety(candidate, resolvedCwd, allowCwd, 'path');
  if (pathErr !== null) return { status: 'rejected', reason: pathErr };
  try {
    const realParent = realpathSync(dirname(candidate));
    const parentErr = checkPathSafety(
      join(realParent, basename(candidate)), resolvedCwd, allowCwd, 'path',
    );
    if (parentErr !== null) return { status: 'rejected', reason: parentErr };
    if ((statSync(realParent).mode & 0o002) !== 0) {
      return { status: 'rejected', reason: 'parent directory is world-writable' };
    }
    return checkResolvedTarget(realpathSync(candidate), resolvedCwd, allowCwd);
  } catch {
    return { status: 'missing' };
  }
}

function collectOpCandidates(
  trustedPaths: readonly string[], pathEnv: string, allowPathInCwd: boolean,
): Array<{ path: string; allowCwd: boolean }> {
  const seen = new Set<string>();
  const out: Array<{ path: string; allowCwd: boolean }> = [];
  const add = (path: string, allowCwd: boolean) => {
    if (seen.has(path)) return;
    seen.add(path);
    out.push({ path, allowCwd });
  };
  for (const path of trustedPaths) add(path, true);
  for (const dir of pathEnv.split(delimiter)) {
    if (dir !== '' && isAbsolute(dir)) add(join(dir, 'op'), allowPathInCwd);
  }
  return out;
}

/** Resolves the 1Password CLI binary from trusted absolute locations, never node_modules/.bin. */
export function resolveOpBinary(
  pathEnv = process.env.PATH ?? '',
  cwd = process.cwd(),
  homeDir = homedir(),
  trustedPaths: readonly string[] = TRUSTED_OP_PATHS,
): string {
  const resolvedCwd = realOrRaw(cwd);
  const resolvedHome = realOrRaw(homeDir);
  const allowPathInCwd = resolvedCwd === '/' || isInsideDir(resolvedHome, resolvedCwd);
  const candidates = collectOpCandidates(trustedPaths, pathEnv, allowPathInCwd);
  let firstRejected: { path: string; reason: string } | null = null;
  for (const { path, allowCwd } of candidates) {
    const check = inspectOpCandidate(path, resolvedCwd, allowCwd);
    if (check.status === 'ok') return path;
    if (check.status === 'rejected' && firstRejected === null) {
      firstRejected = { path, reason: check.reason };
    }
  }
  if (firstRejected !== null) {
    throw usage(`refusing untrusted 1Password CLI at ${firstRejected.path}: ${firstRejected.reason}`);
  }
  throw usage(OP_NOT_INSTALLED);
}

/** Reads a raw secret string from 1Password via `op read --no-newline` (no shell). */
export function execOnePasswordRead(
  ref: string, exec: ExecRunner = defaultExec, failMessage = `1Password read failed for ${ref}`,
  opBin?: string,
): string {
  const bin = opBin ?? resolveOpBinary();
  try {
    return exec(bin, ['read', '--no-newline', ref]).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw usage(OP_NOT_INSTALLED);
    throw refused(failMessage);
  }
}

/** Creates a 1Password item via stdin JSON template (secret never in argv). */
export function execOnePasswordCreate(
  vault: string, template: Record<string, unknown>, exec: ExecRunner = defaultExec, opBin?: string,
): string {
  const bin = opBin ?? resolveOpBinary();
  try {
    return exec(bin, ['item', 'create', '--vault', vault, '--format', 'json', '-'],
      JSON.stringify(template));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw usage(OP_NOT_INSTALLED);
    throw new CliError('server_error',
      `1Password item creation failed in vault "${vault}" (outcome unknown)`);
  }
}

/** Reads a raw secret string from macOS Keychain via `/usr/bin/security`. */
export function readKeychainSecret(opts: {
  service: string; account: string; label: string; notDarwinMessage: string;
  exec?: ExecRunner; platform?: string;
}): string {
  if ((opts.platform ?? process.platform) !== 'darwin') throw usage(opts.notDarwinMessage);
  const service = validateKeychainName(opts.service);
  const account = validateKeychainName(opts.account);
  try {
    return (opts.exec ?? defaultExec)('/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account, '-w']).trim();
  } catch {
    throw refused(`macOS Keychain has no ${opts.label} "${account}" ` +
      `(service ${service})`);
  }
}

/** Writes a secret string to macOS Keychain via `security -i` stdin (secret not in argv). */
export function writeKeychainSecret(opts: {
  service: string; account: string; secret: string; label: string; update: boolean;
  exec?: ExecRunner; platform?: string;
}): void {
  if ((opts.platform ?? process.platform) !== 'darwin') {
    throw usage('macOS Keychain is only available on macOS');
  }
  const service = validateKeychainName(opts.service);
  const account = validateKeychainName(opts.account);
  if (!KEYCHAIN_SECRET_RE.test(opts.secret)) {
    throw usage(`${opts.label} contains characters unsafe for macOS Keychain`);
  }
  const flag = opts.update ? '-U ' : '';
  const cmd = `add-generic-password ${flag}-s ${service} -a ${account} -w ${opts.secret}\n`;
  try {
    (opts.exec ?? defaultExec)('/usr/bin/security', ['-i'], cmd);
  } catch {
    throw new CliError('server_error',
      `failed to store ${opts.label} "${account}" in macOS Keychain (outcome unknown)`);
  }
}

/** Reads a proposer private key from 1Password via `op read` (never invokes a shell). */
export function readOnePassword(
  ref: string, exec: ExecRunner = defaultExec, opBin?: string,
): Hex {
  const valid = validateOpRef(ref, '--key-ref');
  const key = execOnePasswordRead(
    valid, exec, `1Password read failed for ${valid}: ensure op is signed in and item exists`,
    opBin,
  );
  if (!KEY_RE.test(key)) {
    throw refused(`1Password item ${valid} does not contain a valid 32-byte hex private key`);
  }
  return key as Hex;
}

/** Parses a 1Password "<vault>/<title>" target without path traversal segments. */
export function parseOnePasswordSpec(
  spec: string, label: string,
): { vault: string; title: string } {
  const m = OP_SPEC_RE.exec(spec);
  const vault = m?.[1];
  const title = m?.[2];
  if (vault === undefined || title === undefined || spec.includes('..')) {
    throw usage(`${label} must have the form <vault>/<title>`);
  }
  return { vault, title };
}

/** Stores a proposer private key in 1Password via stdin JSON template (secret never in argv). */
export function writeOnePassword(spec: string, key: Hex, address: Address,
  exec: ExecRunner = defaultExec, opBin?: string): string {
  const { vault, title } = parseOnePasswordSpec(spec, '--onepassword / --to-onepassword');
  execOnePasswordCreate(vault, {
    title, category: 'PASSWORD',
    fields: [
      { id: 'private_key', label: 'private_key', type: 'CONCEALED', value: key },
      { id: 'address', label: 'address', type: 'STRING', value: address },
    ],
  }, exec, opBin);
  return `op://${vault}/${title}/private_key`;
}

/** Reads a proposer private key from macOS Keychain via `/usr/bin/security`. */
export function readKeychain(name: string, exec: ExecRunner = defaultExec,
  platform: string = process.platform): Hex {
  const key = readKeychainSecret({
    service: KEYCHAIN_SERVICE, account: name, label: 'proposer key',
    notDarwinMessage: 'macOS Keychain is only available on macOS; use --key-ref op://... or an ' +
      'encrypted --key-file',
    exec, platform,
  });
  if (!KEY_RE.test(key)) {
    throw refused(`macOS Keychain item "${name}" does not hold a valid 32-byte hex private key`);
  }
  return key as Hex;
}

/** Stores a proposer private key in macOS Keychain via `security -i` stdin (secret not in argv). */
export function writeKeychain(name: string, key: Hex, exec: ExecRunner = defaultExec,
  platform: string = process.platform): void {
  if (platform !== 'darwin') {
    throw usage('macOS Keychain is only available on macOS; use --onepassword or --encrypt');
  }
  if (!KEY_RE.test(key)) throw usage('private key must be 32-byte 0x-prefixed hex');
  const account = validateKeychainName(name);
  let exists: boolean;
  try {
    exec('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account]);
    exists = true;
  } catch {
    exists = false;
  }
  if (exists) {
    throw refused(`macOS Keychain already has proposer key "${account}": never overwrites`);
  }
  writeKeychainSecret({
    service: KEYCHAIN_SERVICE, account, secret: key, label: 'proposer key', update: false, exec,
    platform,
  });
}

async function readBoundedLine(input: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const end = chunk.indexOf('\n');
    const part = end === -1 ? chunk : chunk.subarray(0, end);
    size += part.length;
    if (size > PASSPHRASE_MAX_BYTES) {
      throw usage(`--passphrase-stdin exceeds ${PASSPHRASE_MAX_BYTES} bytes`);
    }
    chunks.push(part);
    if (end !== -1) break;
  }
  if (chunks.length === 0) throw usage('--passphrase-stdin: stdin ended with no passphrase');
  return Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
}

async function readLineStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw usage('--passphrase-stdin reads a pipe, not a terminal');
  }
  const deadline = AbortSignal.timeout(STDIN_TIMEOUT_MS);
  addAbortSignal(deadline, process.stdin);
  return readBoundedLine(process.stdin).catch((error: unknown) => {
    throw deadline.aborted ? usage('--passphrase-stdin: timed out waiting for passphrase') : error;
  });
}

async function promptPassphrase(ctx: Context, confirmNew: boolean): Promise<string> {
  if (!ctx.io.isTTY || ctx.io.answer === undefined) {
    throw usage('encrypted keystore requires a terminal prompt, --passphrase-stdin, or ' +
      'SAFE_KEYSTORE_PASSPHRASE');
  }
  const first = await ctx.io.answer('Keystore passphrase: ', true);
  if (first === null || first === '') throw refused('cancelled: no passphrase entered');
  if (!confirmNew) return first;
  const second = await ctx.io.answer('Confirm passphrase: ', true);
  if (second !== first) throw refused('passphrases do not match');
  return first;
}

/** Reads a keystore passphrase from stdin, SAFE_KEYSTORE_PASSPHRASE, or hidden TTY prompt. */
export async function readPassphrase(ctx: Context, fromStdin: boolean,
  confirmNew: boolean): Promise<string> {
  if (fromStdin) return readLineStdin();
  const envPass = process.env.SAFE_KEYSTORE_PASSPHRASE;
  if (envPass !== undefined && envPass !== '') return envPass;
  return promptPassphrase(ctx, confirmNew);
}

/** Writes an encrypted keystore JSON file with mode 0600, never overwriting an existing file. */
export function writeEncryptedKeyFile(out: string, store: KeystoreV1): void {
  try {
    mkdirSync(dirname(out), { recursive: true, mode: KEY_DIR_MODE });
    writeFileExclusiveSync(out, `${JSON.stringify(store, null, 2)}\n`, KEY_FILE_MODE);
  } catch (error) {
    const { code, syscall, message } = error as NodeJS.ErrnoException;
    if (code === 'EEXIST' && syscall === 'open') {
      throw refused(`${out} exists. An existing key file is never replaced: choose another path.`);
    }
    throw usage(`cannot create ${out}: ${message}`);
  }
}

/** Overwrites a plaintext key file with zeros, fsyncs, and unlinks it. */
export function shredFile(path: string): void {
  try {
    const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw usage(`cannot shred ${path}: not a regular file`);
      if (stat.size > SHRED_MAX_BYTES) {
        throw usage(`cannot shred ${path}: exceeds ${SHRED_MAX_BYTES} bytes`);
      }
      const total = Math.max(stat.size, 1);
      const chunk = Buffer.alloc(Math.min(total, SHRED_CHUNK_BYTES), 0);
      for (let pos = 0; pos < total; pos += chunk.length) {
        const len = Math.min(chunk.length, total - pos);
        writeSync(fd, chunk, 0, len, pos);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    unlinkSync(path);
  } catch (error) {
    if (error instanceof CliError) throw error;
    const { code, message } = error as NodeJS.ErrnoException;
    throw usage(`cannot shred ${path}: ${code ?? message}`);
  }
}

function readKeyFileSmart(file: string): { kind: 'keystore'; store: KeystoreV1 }
  | { kind: 'plain'; key: Hex } {
  const raw = readPrivateKeyFile(file);
  if (isKeystoreJson(raw)) return { kind: 'keystore', store: JSON.parse(raw) as KeystoreV1 };
  const key = raw.trim();
  if (!KEY_RE.test(key)) {
    throw usage('set SAFE_DELEGATE_PRIVATE_KEY or pass --key-file <path> ' +
      '(from safe proposer new-key)');
  }
  return { kind: 'plain', key: key as Hex };
}

const optStr = (values: Values, name: string) =>
  (typeof values[name] === 'string' ? values[name] : undefined);

async function loadFromFileOrKeystore(file: string, values: Values, ctx: Context): Promise<Hex> {
  const loaded = readKeyFileSmart(file);
  if (loaded.kind === 'plain') return loaded.key;
  const pass = await readPassphrase(ctx, values['passphrase-stdin'] === true, false);
  return decryptKey(loaded.store, pass);
}

/** Resolves the proposer private key from --key-ref, --key-keychain, --key-file, or env. */
export async function resolveProposerKey(values: Values, ctx: Context): Promise<Hex> {
  const [file, ref, kc] = [optStr(values, 'key-file'), optStr(values, 'key-ref'),
    optStr(values, 'key-keychain')];
  if ([file, ref, kc].filter((v) => v !== undefined).length > 1) {
    throw usage('give at most one of --key-file, --key-ref, or --key-keychain');
  }
  if (ref !== undefined) return readOnePassword(ref);
  if (kc !== undefined) return readKeychain(kc);
  if (file !== undefined) return loadFromFileOrKeystore(file, values, ctx);
  const envRef = process.env.SAFE_KEY_REF;
  return envRef !== undefined && envRef !== '' ? readOnePassword(envRef) : loadKey(undefined);
}
