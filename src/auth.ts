import { VERIFY_TIMEOUT_MS, authSourceInfo } from './auth-store.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { config } from './config.ts';
import { envApiKey } from './http.ts';
import { readQuota } from './status.ts';

const OPTIONS = {
  'check-quota': { type: 'boolean',
    description: 'Also query /api/v1/about/ to report live remaining API quota.' },
} satisfies Record<string, Option>;

export type AuthStatus = {
  configured: boolean;
  source: 'env' | 'config' | 'keychain' | 'onepassword' | 'none';
  target: string | null;
  quotaRemaining: number | null;
};

/** Inspects API key configuration without ever reading or exposing the secret value. */
export function currentAuthStatus(): Omit<AuthStatus, 'quotaRemaining'> {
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

async function authStatus(values: Values): Promise<Result> {
  const base = currentAuthStatus();
  let quotaRemaining: number | null = null;
  if (values['check-quota'] === true && base.configured) {
    const read = await readQuota('eth', AbortSignal.timeout(VERIFY_TIMEOUT_MS));
    quotaRemaining = read.quota?.remaining ?? null;
  }
  const data: AuthStatus = { ...base, quotaRemaining };
  const qLine = quotaRemaining === null ? '' : `, quota remaining: ${quotaRemaining}`;
  const line = base.configured
    ? `Safe API key: configured (source: ${base.source}, target: ${base.target ?? ''}${qLine}).`
    : 'Safe API key: not configured. Run "safe init" to configure one.';
  return { data, text: [line] };
}

export const AUTH_STATUS: Command = {
  name: 'auth status', writes: false, options: OPTIONS, run: authStatus,
  summary: 'Show whether a Safe API key is configured, its storage source, and optional quota ' +
    '(never prints the key).',
};
