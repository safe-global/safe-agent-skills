import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { CliError } from './errors.ts';
import { readRegularFileSync } from './fs-safe.ts';

const KEY_FILE_MAX_BYTES = 16_384;
const MAX_TEXT_CHARS = 1000;
const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
/** A JSON-RPC quantity of at most 32 bytes. */
export const QUANTITY_RE = /^0x[0-9a-fA-F]{1,64}$/;
/** The form of an address, with no check of its checksum. */
export const ADDRESS_FORM_RE = /^0x[0-9a-fA-F]{40}$/;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Hex data in whole bytes, or a value in the form of re. */
export const isHex = (value: unknown, re = HEX_RE): value is Hex =>
  typeof value === 'string' && re.test(value);

/** A field of a service answer as String() gives it, absent for null and undefined; the
 * callers compare the text with an expected value. */
export const fieldText = (value: unknown, absent: string): string =>
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- unchecked service JSON
  String(value ?? absent);

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Untrusted text for a message, cut to MAX_TEXT_CHARS with its full length; show formats the
 * part that is kept. */
export function cut(text: string, show: (part: string) => string = String): string {
  if (text.length <= MAX_TEXT_CHARS) return show(text);
  return `${show(text.slice(0, MAX_TEXT_CHARS))}... (cut, ${text.length} characters)`;
}

/** Untrusted text on one line: cut as by cut(), with the kept part quoted as JSON. */
export const quote = (text: string) => cut(text, JSON.stringify);

/** True when node runs this module as its script; import.meta.main is missing before 24.2. */
export function isEntry(moduleUrl: string): boolean {
  const script = process.argv[1];
  try {
    return script !== undefined && realpathSync(script) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

/** A strict address argument: getAddress alone re-checksums a mixed-case typo silently. */
export function addressArg(option: string, value: string): Address {
  if (!isAddress(value)) {
    throw new CliError('usage',
      `--${option}: ${value} is not a valid address (wrong EIP-55 checksum?)`);
  }
  return getAddress(value);
}

/** Reads a small 0600 regular key file in a single non-blocking open (fstat on the same fd). */
export function readPrivateKeyFile(file: string): string {
  const read = readRegularFileSync(file, {
    maxBytes: KEY_FILE_MAX_BYTES,
    noFollow: false,
    rejectOpenToOthers: true,
  });
  if (read.ok) return read.value.text;
  const err = read.error;
  if (err.kind === 'open_to_others') {
    throw new CliError('usage', `${file} is readable by others: chmod 600`);
  }
  if (err.kind === 'not_regular' || err.kind === 'too_large') {
    throw new CliError('usage', `${file} must be a regular file <= ${KEY_FILE_MAX_BYTES} bytes`);
  }
  throw new CliError('usage', err.message);
}

/** The delegate key from a file only its owner can read, or from SAFE_DELEGATE_PRIVATE_KEY. */
export function loadKey(file: string | undefined): Hex {
  const raw = file ? readPrivateKeyFile(file) : process.env.SAFE_DELEGATE_PRIVATE_KEY ?? '';
  const key = raw.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new CliError('usage', 'set SAFE_DELEGATE_PRIVATE_KEY or pass --key-file <path> ' +
      '(from safe proposer new-key)');
  }
  return key as Hex;
}
