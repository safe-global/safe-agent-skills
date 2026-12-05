import { readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress } from 'viem';
import type { Address, Hex } from 'viem';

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

/** The delegate key from a file only its owner can read, or from SAFE_DELEGATE_PRIVATE_KEY. */
export function loadKey(file: string | undefined): Hex {
  if (file && (statSync(file).mode & 0o077) !== 0) {
    throw new Error(`${file} is readable by others: chmod 600`);
  }
  const raw = file ? readFileSync(file, 'utf8') : process.env.SAFE_DELEGATE_PRIVATE_KEY ?? '';
  const key = raw.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('set SAFE_DELEGATE_PRIVATE_KEY or pass --key-file <path> ' +
      '(from safe proposer new-key)');
  }
  return key as Hex;
}
