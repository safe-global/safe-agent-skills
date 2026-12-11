import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import { CHAINS, chainIdOf as knownChainId } from './chains.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { call, failure } from './http.ts';
import { pool } from './lookup.ts';
import { chainIdOf, given } from './propose.ts';
import { isObject } from './rpc.ts';
import { address } from './simulate.ts';

type Target = { chain: string; chainId: number };
type ChainResult = { chain: string; chainId: number; safes: Address[] };
type ChainError = { chain: string; chainId: number; error: string };
type ReadOutcome = { ok: true; result: ChainResult } | { ok: false; error: ChainError };

const DEADLINE_MS = 120_000;
const SELF_HOSTED = '--chains needs the hosted Safe API: unset SAFE_TX_SERVICE_URL or use --chain.';

const OPTIONS = {
  owner: { type: 'string', required: true, description: 'The owner address.' },
  chain: { type: 'string', description: 'The chain slug, for example sep. Or use --chains.' },
  chains: { type: 'string', description: 'The chain slugs separated by commas, or all.' },
} satisfies Record<string, Option>;

const invalid = (what: string) => new CliError('server_error', `the service gave a bad ${what}`);

function parseSafes(body: unknown): Address[] {
  const raw = isObject(body) ? body.safes : null;
  if (!Array.isArray(raw)) throw invalid('owner safes list');
  return raw.map((item) => {
    if (typeof item !== 'string' || !isAddress(item, { strict: false })) {
      throw invalid('Safe address');
    }
    return getAddress(item);
  });
}

async function readOne(target: Target, owner: Address, signal: AbortSignal): Promise<ChainResult> {
  const reply = await call(target.chain, 'GET', `/api/v1/owners/${owner}/safes/`, undefined,
    signal);
  const error = failure(reply);
  if (error !== null) throw error;
  return { chain: target.chain, chainId: target.chainId, safes: parseSafes(reply.body) };
}

async function readMany(targets: Target[], owner: Address): Promise<ReadOutcome[]> {
  const signal = AbortSignal.timeout(DEADLINE_MS);
  return pool(targets, async (target): Promise<ReadOutcome> => {
    try {
      return { ok: true, result: await readOne(target, owner, signal) };
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      return { ok: false, error: { chain: target.chain, chainId: target.chainId,
        error: error.message } };
    }
  });
}

function multiTargets(raw: string): Target[] {
  if (process.env.SAFE_TX_SERVICE_URL) throw new CliError('usage', SELF_HOSTED);
  const slugs = raw === 'all' ? Object.keys(CHAINS)
    : [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
  if (slugs.length === 0) throw new CliError('usage', '--chains must name at least one chain slug');
  return slugs.map((chain) => ({ chain, chainId: knownChainId(chain) }));
}

function formatResults(owner: Address, chains: ChainResult[], errors: ChainError[]): Result {
  const totalSafes = chains.reduce((sum, c) => sum + c.safes.length, 0);
  const nonEmpty = chains.filter((c) => c.safes.length > 0);
  const empty = chains.filter((c) => c.safes.length === 0).map((c) => c.chain);
  const head = `Owner ${owner}: ${totalSafes} Safe(s) across ${chains.length} chain(s).`;
  const lines = [
    head,
    ...nonEmpty.flatMap((c) => [
      '',
      `Chain: ${c.chain} (${c.chainId}) — ${c.safes.length} Safe(s)`,
      ...c.safes.map((s) => `  ${s}`),
    ]),
    ...(empty.length > 0 ? ['', `No Safes on: ${empty.join(', ')}`] : []),
    ...errors.map((e) => `Error on ${e.chain}: ${e.error}`),
  ];
  return { data: { owner, chains, totalSafes, errors }, text: lines };
}

async function ownerSafes(values: Values): Promise<Result> {
  if ((values.chain === undefined) === (values.chains === undefined)) {
    throw new CliError('usage', 'give either --chain <slug> or --chains <slugs|all>');
  }
  const owner = address(values, 'owner');
  const chain = given(values, 'chain');
  if (chain !== undefined) {
    const target = { chain, chainId: await chainIdOf(chain) };
    const result = await readOne(target, owner, AbortSignal.timeout(DEADLINE_MS));
    return formatResults(owner, [result], []);
  }
  const targets = multiTargets(given(values, 'chains') ?? '');
  const outcomes = await readMany(targets, owner);
  const chains = outcomes.flatMap((o) => (o.ok ? [o.result] : []));
  const errors = outcomes.flatMap((o) => (o.ok ? [] : [o.error]));
  if (errors.length === targets.length) {
    throw new CliError('network_error',
      ['no chain answered:', ...errors.map((e) => `${e.chain}: ${e.error}`)]);
  }
  return formatResults(owner, chains, errors);
}

export const OWNER_SAFES: Command = {
  name: 'owner safes', writes: false, options: OPTIONS, run: ownerSafes,
  summary: 'List the Safes of an owner address on one or more chains. Read only.',
};
