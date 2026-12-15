import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { CliError } from './errors.ts';
import { readRegularFileSync } from './fs-safe.ts';

const KEY_FILE_MAX_BYTES = 16_384;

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
