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

/** Public fallback RPC URLs by chain ID (replaces importing all of viem/chains). */
export const FALLBACK_RPCS: Readonly<Record<number, string>> = {
  1: 'https://ethereum.reth.rs/rpc',
  10: 'https://mainnet.optimism.io',
  50: 'https://rpc.xdcrpc.com',
  56: 'https://56.rpc.thirdweb.com',
  100: 'https://rpc.gnosischain.com',
  130: 'https://mainnet.unichain.org/',
  137: 'https://polygon.drpc.org',
  143: 'https://rpc.monad.xyz',
  146: 'https://rpc.soniclabs.com',
  196: 'https://xlayerrpc.okx.com',
  204: 'https://opbnb-mainnet-rpc.bnbchain.org',
  324: 'https://mainnet.era.zksync.io',
  480: 'https://worldchain-mainnet.g.alchemy.com/public',
  988: 'https://rpc.stable.xyz',
  1001: 'https://public-en-kairos.node.kaia.io',
  3338: 'https://quicknode1.peaq.xyz',
  4217: 'https://rpc.tempo.xyz',
  4326: 'https://mainnet.megaeth.com/rpc',
  4663: 'https://rpc.mainnet.chain.robinhood.com',
  5000: 'https://rpc.mantle.xyz',
  5003: 'https://rpc.sepolia.mantle.xyz',
  5042: 'https://rpc.mainnet.arc.io',
  8217: 'https://public-en.node.kaia.io',
  9745: 'https://rpc.plasma.to',
  10143: 'https://testnet-rpc.monad.xyz',
  10200: 'https://rpc.chiadochain.net',
  16661: 'https://evmrpc.0g.ai',
  25363: 'https://rpc.fluent.xyz',
  42161: 'https://arb1.arbitrum.io/rpc',
  42220: 'https://forno.celo.org',
  42431: 'https://rpc.moderato.tempo.xyz',
  43111: 'https://rpc.hemi.network/rpc',
  43114: 'https://api.avax.network/ext/bc/C/rpc',
  46630: 'https://rpc.testnet.chain.robinhood.com',
  57073: 'https://rpc-gel.inkonchain.com',
  59144: 'https://rpc.linea.build',
  80069: 'https://bepolia.rpc.berachain.com',
  80094: 'https://rpc.berachain.com',
  102030: 'https://mainnet3.creditcoin.network',
  534352: 'https://rpc.scroll.io',
  747474: 'https://rpc.katana.network',
  5042002: 'https://rpc.testnet.arc.io',
  11142220: 'https://forno.celo-sepolia.celo-testnet.org',
  11155111: 'https://11155111.rpc.thirdweb.com',
  1313161554: 'https://mainnet.aurora.dev',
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
