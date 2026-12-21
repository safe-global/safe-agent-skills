import { hasAuthenticatedHeaders } from './auth-store.ts';
import { parseChainSlugs } from './chains.ts';
import type { Command, Result, Values } from './cli.ts';
import { addressOption } from './command-input.ts';
import { configPath } from './config.ts';
import { CliError } from './errors.ts';
import { apiKey, call, failure } from './http.ts';
import type { Reply } from './http.ts';
import { lookup } from './lookup.ts';
import type { ChainState } from './lookup.ts';
import { quote } from './lib.ts';

/** The rate limit of the API key, from the X-RateLimit headers of one hosted API reply. */
type Quota = { limit: number; remaining: number; resetInSeconds: number | null };
type QuotaRead = { quota: Quota; why?: undefined } | { quota: null; why: string };

const DIGITS_RE = /^[0-9]{1,15}$/;
const ABOUT = '/api/v1/about/';

function header(headers: Headers, name: string): number | null {
  const value = headers.get(name) ?? '';
  return DIGITS_RE.test(value) ? Number(value) : null;
}

function quotaOf(reply: Reply): QuotaRead {
  const failed = failure(reply);
  if (failed !== null) return { quota: null, why: failed.message };
  if (!hasAuthenticatedHeaders(reply.headers)) {
    return { quota: null, why: 'API key was not recognised by the hosted API ' +
      '(missing X-Consumer-Id / X-RateLimit-Plan headers)' };
  }
  const limit = header(reply.headers, 'x-ratelimit-limit');
  const remaining = header(reply.headers, 'x-ratelimit-remaining');
  if (limit === null || remaining === null) {
    return { quota: null, why: `HTTP ${reply.status} without ` +
      'X-RateLimit-Limit and X-RateLimit-Remaining headers' };
  }
  return { quota: { limit, remaining,
    resetInSeconds: header(reply.headers, 'x-ratelimit-reset') } };
}

/** The quota from one call of the hosted API on a chain of the Safe; never invented. */
export async function readQuota(
  chain: string | undefined, signal?: AbortSignal,
): Promise<QuotaRead> {
  if (chain === undefined) return { quota: null, why: 'the Safe is on no chain' };
  if (process.env.SAFE_TX_SERVICE_URL) {
    return { quota: null, why: 'SAFE_TX_SERVICE_URL is set; the quota is of the hosted API' };
  }
  if (!apiKey()) {
    return { quota: null, why: `SAFE_API_KEY is not set, and the config ${configPath()} has ` +
      'no API key' };
  }
  try {
    return quotaOf(await call(chain, 'GET', ABOUT, undefined, signal));
  } catch (error) {
    if (error instanceof CliError) return { quota: null, why: error.message };
    throw error;
  }
}

const FROM_API = ' (from the API)';

function chainLine(c: Extract<ChainState, { status: 'deployed' }>): string {
  const parts = [`${c.chain}: ${quote(c.version)} ${c.flavour}`,
    `threshold ${c.threshold}/${c.owners.length}`, `nonce ${c.nonce}`];
  if (c.guard !== null) parts.push(`guard ${c.guard}`);
  if (c.modules.length > 0) parts.push(`modules: ${c.modules.length}${c.moreModules ? '+' : ''}`);
  return parts.join(', ') + (c.source === 'api' ? FROM_API : '');
}

export function quotaLine(read: QuotaRead): string {
  if (read.quota === null) return `Quota: unknown: ${read.why}`;
  const { limit, remaining, resetInSeconds } = read.quota;
  const reset = resetInSeconds === null ? '' : `, resets in ${resetInSeconds} s`;
  return `Quota: ${remaining} of ${limit} requests left${reset}.`;
}

/** Runs the command. Exit 5 only when every chain fails. */
async function status(values: Values): Promise<Result> {
  const safe = addressOption(values, 'safe');
  const slugs = typeof values.chains === 'string' ? parseChainSlugs(values.chains) : undefined;
  const chains = await lookup(safe, slugs);
  const errors = chains.flatMap((c) => (c.status === 'error' ? [`${c.chain}: ${c.error}`] : []));
  if (errors.length === chains.length) {
    throw new CliError('network_error', ['no chain answered:', ...errors]);
  }
  const deployed = chains.filter((c) => c.status === 'deployed');
  const absent = chains.filter((c) => c.status === 'absent').map((c) => c.chain);
  const deployedOn = deployed.map((c) => c.chain);
  const read = await readQuota(deployedOn[0]);
  const head = `Safe ${safe}: deployed on ${deployed.length} ` +
    `of ${chains.length} chains.`;
  return {
    data: { safe, chains, deployedOn, quota: read.quota },
    text: [head,
      ...deployed.map(chainLine), ...(absent.length > 0 ? [`Absent: ${absent.join(', ')}`] : []),
      ...errors.map((line) => `Error on ${line}`), quotaLine(read)],
  };
}

export const STATUS: Command = {
  name: 'status', writes: false,
  summary: 'Show the chains where a Safe is deployed, its state on each, and the API quota.',
  options: {
    safe: { type: 'string', required: true, description: 'The Safe address.' },
    chains: { type: 'string', description: 'The chain slugs to check, separated by commas ' +
      '(default: every chain).' },
  },
  run: status,
};
