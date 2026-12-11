import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress } from 'viem';
import type { Address, Hex } from 'viem';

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
    throw new Error(`--${option}: ${value} is not a valid address (wrong EIP-55 checksum?)`);
  }
  return getAddress(value);
}

/** Reads a small 0600 regular key file in a single non-blocking, no-follow open. */
export function readPrivateKeyFile(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`${file} is readable by others: chmod 600`);
    }
    if (!stat.isFile() || stat.size > KEY_FILE_MAX_BYTES) {
      throw new Error(`${file} must be a regular file <= ${KEY_FILE_MAX_BYTES} bytes`);
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** The delegate key from a file only its owner can read, or from SAFE_DELEGATE_PRIVATE_KEY. */
export function loadKey(file: string | undefined): Hex {
  const raw = file ? readPrivateKeyFile(file) : process.env.SAFE_DELEGATE_PRIVATE_KEY ?? '';
  const key = raw.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('set SAFE_DELEGATE_PRIVATE_KEY or pass --key-file <path> ' +
      '(from safe proposer new-key)');
  }
  return key as Hex;
}
