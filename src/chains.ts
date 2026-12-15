import { CliError } from './errors.ts';

/** The chain slugs of the README section "Chains", with their chain IDs. */
export const CHAINS: Readonly<Record<string, number>> = {
  eth: 1, oeth: 10, xdc: 50, bnb: 56, gno: 100, unichain: 130, pol: 137, monad: 143, sonic: 146,
  okb: 196, opbnb: 204, zksync: 324, wc: 480, bot: 677, stable: 988, hyper: 999,
  kairos: 1001, pharos: 1672, peaq: 3338, tempo: 4217, mega: 4326, robinhood: 4663,
  mantle: 5000, 'mnt-sep': 5003, arc: 5042, kaia: 8217, base: 8453, plasma: 9745,
  'monad-testnet': 10143, chi: 10200, '0g': 16661, fluent: 25363, arb1: 42161, celo: 42220,
  'tempo-moderato': 42431, hemi: 43111, avax: 43114, 'robinhood-testnet': 46630, ink: 57073,
  linea: 59144, bep: 80069, berachain: 80094, basesep: 84532, ctc: 102030, scr: 534352,
  katana: 747474, 'arc-testnet': 5042002, 'celo-sep': 11142220, sep: 11155111,
  aurora: 1313161554,
};

/** The chain ID of a slug; throws CliError 'usage' for an unknown slug. */
export function chainIdOf(slug: string): number {
  const id = Object.hasOwn(CHAINS, slug) ? CHAINS[slug] : undefined;
  if (id === undefined) {
    throw new CliError('usage', `unknown chain slug: ${JSON.stringify(slug)}. Known slugs: ${
      Object.keys(CHAINS).join(', ')}.`);
  }
  return id;
}

/** Splits a comma-separated --chains value into unique trimmed slugs. */
export function parseChainSlugs(
  raw: string, opts: { allowAll?: boolean; dropEmpty?: boolean } = {},
): string[] {
  if (opts.allowAll === true && raw === 'all') return Object.keys(CHAINS);
  const parts = raw.split(',').map((slug) => slug.trim());
  return [...new Set(opts.dropEmpty === true ? parts.filter(Boolean) : parts)];
}
