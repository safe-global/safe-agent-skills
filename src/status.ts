import { hasAuthenticatedHeaders, parseQuota } from './auth-store.ts';
import type { AuthQuota } from './auth-store.ts';
import { parseChainSlugs } from './chains.ts';
import type { Command, Context, Result, Values } from './cli.ts';
import { addressOption } from './command-input.ts';
import { configPath } from './config.ts';
import { CliError } from './errors.ts';
import type { ErrorCode } from './errors.ts';
import { apiKey, call, failure } from './http.ts';
import type { Reply } from './http.ts';
import { lookup } from './lookup.ts';
import type { ChainState } from './lookup.ts';
import { quote } from './lib.ts';

/** quotaError: why there is no quota. keyError: the exit code of a command that checks the key,
 * when the key or its configuration cannot work; null when the key can still be good. */
type QuotaRead = { quota: AuthQuota; quotaError: null; keyError: null } |
  { quota: null; quotaError: string; keyError: ErrorCode | null };

const ABOUT = '/api/v1/about/';
const SHORT_LOOKUP_MS = 40_000;
const QUOTA_MS = 10_000;

const noQuota = (quotaError: string, keyError: ErrorCode | null = null): QuotaRead =>
  ({ quota: null, quotaError, keyError });

function quotaOf(reply: Reply): QuotaRead {
  const failed = failure(reply);
  if (failed !== null) {
    const refused = reply.status === 401 || reply.status === 403;
    return noQuota(failed.message, refused ? failed.code : null);
  }
  if (!hasAuthenticatedHeaders(reply.headers)) {
    return noQuota('API key was not recognised by the hosted API ' +
      '(missing X-Consumer-Id / X-RateLimit-Plan headers)', 'rejected');
  }
  const quota = parseQuota(reply.headers);
  if (quota !== null) return { quota, quotaError: null, keyError: null };
  return noQuota(`HTTP ${reply.status} without ` +
    'X-RateLimit-Limit and X-RateLimit-Remaining headers');
}

/** The quota from one call of the hosted API on a chain, or why there is none; never invented. */
export async function readQuota(chain: string, signal?: AbortSignal): Promise<QuotaRead> {
  if (process.env.SAFE_TX_SERVICE_URL) {
    return noQuota('SAFE_TX_SERVICE_URL is set; the quota is of the hosted API');
  }
  try {
    if (!apiKey()) {
      return noQuota(`SAFE_API_KEY is not set, and the config ${configPath()} has no API key`);
    }
    return quotaOf(await call(chain, 'GET', ABOUT, undefined, signal));
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    // Refused on this machine, before any request: a vault that gives no key, or a bad setting.
    const local = error.code === 'usage' || error.code === 'refused';
    return noQuota(error.message, local ? error.code : null);
  }
}

const FROM_API = ' (from the API)';
const DELEGATED = ': an account with an EIP-7702 delegation, its key can act alone';

function chainLine(c: Extract<ChainState, { status: 'deployed' }>): string {
  const parts = [`${c.chain}: ${quote(c.version)} ${c.flavour}`,
    `threshold ${c.threshold}/${c.owners.length}`, `nonce ${c.nonce}`];
  if (c.guard !== null) parts.push(`guard ${c.guard}`);
  if (c.modules.length > 0) parts.push(`modules: ${c.modules.length}${c.moreModules ? '+' : ''}`);
  return parts.join(', ') + (c.source === 'api' ? FROM_API : '');
}

export function quotaLine(read: QuotaRead): string {
  if (read.quota === null) return `Quota: unknown: ${read.quotaError}`;
  const { limit, remaining, resetInSeconds } = read.quota;
  const reset = resetInSeconds === null ? '' : `, resets in ${resetInSeconds} s`;
  return `Quota: ${remaining} of ${limit} requests left${reset}.`;
}

const listed = (label: string, slugs: string[], note = '') =>
  (slugs.length > 0 ? [`${label} ${slugs.join(', ')}${note}`] : []);

/** Runs the command. Exit 5 only when every chain fails. */
async function status(values: Values, { signal }: Pick<Context, 'signal'>): Promise<Result> {
  const safe = addressOption(values, 'safe');
  const slugs = typeof values.chains === 'string' ? parseChainSlugs(values.chains) : undefined;
  // A caller with a signal waits for a limited time: a chain that is late is an error of its own.
  const chains = await lookup(safe, slugs,
    { signal, lookupDeadlineMs: signal === undefined ? undefined : SHORT_LOOKUP_MS });
  const errors = chains.flatMap((c) => (c.status === 'error' ? [`${c.chain}: ${c.error}`] : []));
  if (errors.length === chains.length) {
    throw new CliError('network_error', ['no chain answered:', ...errors]);
  }
  const deployed = chains.filter((c) => c.status === 'deployed');
  const slugsOf = (state: ChainState['status']) =>
    chains.filter((c) => c.status === state).map((c) => c.chain);
  const deployedOn = slugsOf('deployed');
  const first = deployedOn.at(0);
  // Without a chain of the Safe there is no quota, and a chain that failed can still have it.
  const none = errors.length === 0 ? 'the Safe is on none of the checked chains' :
    `no chain is known to have the Safe, and ${errors.length} failed to answer`;
  const read = first === undefined ? noQuota(none)
    : await readQuota(first, signal && AbortSignal.any([signal, AbortSignal.timeout(QUOTA_MS)]));
  const failed = errors.length > 0 ? ` (${errors.length} failed)` : '';
  return {
    data: { safe, chains, deployedOn, quota: read.quota, quotaError: read.quotaError },
    text: [`Safe ${safe}: deployed on ${deployed.length} of ${chains.length} chains${failed}.`,
      ...deployed.map(chainLine), ...listed('Absent:', slugsOf('absent')),
      ...listed('Not a Safe on', slugsOf('delegated'), DELEGATED),
      ...errors.map((line) => `Error on ${line}`), quotaLine(read)],
  };
}

export const STATUS: Command = {
  name: 'status', writes: false, agent: true,
  summary: 'Show the chains where a Safe is deployed, its state on each, and the API quota.',
  options: {
    safe: { type: 'string', required: true, description: 'The Safe address.' },
    chains: { type: 'string', description: 'The chain slugs to check, separated by commas ' +
      '(default: every chain).' },
  },
  run: status,
};
