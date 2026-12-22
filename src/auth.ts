import { VERIFY_TIMEOUT_MS, authSourceInfo } from './auth-store.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { config } from './config.ts';
import { CliError } from './errors.ts';
import { envApiKey } from './http.ts';
import { quotaLine, readQuota } from './status.ts';

const OPTIONS = {
  'check-quota': { type: 'boolean',
    description: 'Also query /api/v1/about/ for the live quota; fail when the API key ' +
      'cannot be read or is refused.' },
} satisfies Record<string, Option>;

/** quotaError: why --check-quota gave no quota; null when it did, or without --check-quota. */
type AuthStatus = {
  configured: boolean;
  source: 'env' | 'config' | 'keychain' | 'onepassword' | 'none';
  target: string | null;
  quotaRemaining: number | null;
  quotaError: string | null;
};

type KeySource = Omit<AuthStatus, 'quotaRemaining' | 'quotaError'>;

/** Where the API key comes from. It never returns the key, and never asks a vault for it. */
function currentAuthStatus(): KeySource {
  if (envApiKey() !== undefined) {
    return { configured: true, source: 'env', target: 'SAFE_API_KEY' };
  }
  if (config().apiKey !== undefined) {
    return { configured: true, source: 'config', target: 'config.json' };
  }
  const ptr = authSourceInfo();
  if (ptr !== null) return { configured: true, source: ptr.source, target: ptr.target };
  return { configured: false, source: 'none', target: null };
}

function keyLine(key: KeySource, state = 'configured'): string {
  if (!key.configured) {
    return 'Safe API key: not configured. Run "safe init" to configure one.';
  }
  return `Safe API key: ${state} (source: ${key.source}, target: ${key.target ?? ''}).`;
}

async function authStatus(values: Values): Promise<Result> {
  const key = currentAuthStatus();
  if (values['check-quota'] !== true) {
    const data: AuthStatus = { ...key, quotaRemaining: null, quotaError: null };
    return { data, text: [keyLine(key)] };
  }
  const read = await readQuota('eth', AbortSignal.timeout(VERIFY_TIMEOUT_MS));
  const data: AuthStatus = { ...key, quotaRemaining: read.quota?.remaining ?? null,
    quotaError: read.quotaError };
  if (read.keyError === null) return { data, text: [keyLine(key), quotaLine(read)] };
  throw new CliError(read.keyError,
    [keyLine(key, 'configured, but it does not work'), quotaLine(read)], { data });
}

export const AUTH_STATUS: Command = {
  name: 'auth status', writes: false, agent: true, options: OPTIONS, run: authStatus,
  summary: 'Show whether a Safe API key is configured, its storage source, and optional quota ' +
    '(never prints the key).',
};
