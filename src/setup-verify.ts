import { readFileSync, statSync } from 'node:fs';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { readChainSetups } from './export.ts';
import type { ChainSetup, Setup } from './export.ts';
import { given } from './propose.ts';
import { isObject } from './rpc.ts';
import { parseYaml } from './yaml.ts';

export type SpecSetup = {
  version: string;
  singleton: Address;
  threshold: number;
  owners: Record<string, string>;
  modules: Address[];
  guard: Address | null;
  moduleGuard?: Address | null;
  fallbackHandler: Address | null;
  nested: Record<string, SpecSetup>;
};

export type SetupSpec = { safe: Address; chains: Record<string, SpecSetup> };
export type Drift = { chain: string; nested?: Address; field: string;
  expected: unknown; actual: unknown };

const SPEC_BYTES_MAX = 1024 * 1024;
const NESTED_DEPTH_MAX = 4;
const COMPARE_FIELDS = ['version', 'singleton', 'threshold', 'owners', 'modules',
  'guard', 'moduleGuard', 'fallbackHandler'] as const;

const OPTIONS = {
  spec: { type: 'string', required: true,
    description: 'Path to the baseline setup YAML file (from safe export setup).' },
  chains: { type: 'string',
    description: 'Subset of chain slugs to verify, comma-separated (default: chains in --spec).' },
} satisfies Record<string, Option>;

const byAddress = (a: string, b: string) => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : Number(x > y);
};
const badSpec = (where: string, why: string) => new CliError('usage', `--spec ${where}: ${why}`);

function reqAddr(value: unknown, where: string): Address {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) {
    throw badSpec(where, 'not a valid address');
  }
  return getAddress(value);
}

function optAddr(value: unknown, where: string): Address | null {
  if (value === null || value === undefined) return null;
  return reqAddr(value, where);
}

function parseOwners(raw: unknown, where: string): Record<string, string> {
  if (!isObject(raw)) throw badSpec(where, 'expected a map of owner addresses');
  const entries = Object.entries(raw).map(([k, v]): [string, string] => {
    const addr = reqAddr(k, `${where}.${k}`);
    if (typeof v !== 'string') throw badSpec(`${where}.${k}`, 'owner kind must be a string');
    return [addr, v];
  }).toSorted(([a], [b]) => byAddress(a, b));
  return Object.fromEntries(entries);
}

function parseModules(raw: unknown, where: string): Address[] {
  if (!Array.isArray(raw)) throw badSpec(where, 'expected a list of module addresses');
  return raw.map((item, i) => reqAddr(item, `${where}[${i}]`)).toSorted(byAddress);
}

function parseNested(raw: unknown, where: string, depth: number): Record<string, SpecSetup> {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) throw badSpec(where, 'expected a map of nested Safes');
  if (depth > NESTED_DEPTH_MAX) throw badSpec(where, 'nested Safes too deep');
  const entries = Object.entries(raw).map(([k, v]): [string, SpecSetup] =>
    [reqAddr(k, `${where}.${k}`), parseSpecSetup(v, `${where}.${k}`, depth + 1)])
    .toSorted(([a], [b]) => byAddress(a, b));
  return Object.fromEntries(entries);
}

function parseSpecSetup(raw: unknown, where: string, depth: number): SpecSetup {
  if (!isObject(raw)) throw badSpec(where, 'expected an object');
  if (typeof raw.version !== 'string' || raw.version === '') {
    throw badSpec(`${where}.version`, 'expected a non-empty string');
  }
  if (typeof raw.threshold !== 'number' || !Number.isInteger(raw.threshold) || raw.threshold < 1) {
    throw badSpec(`${where}.threshold`, 'expected a positive integer');
  }
  const hasModGuard = Object.hasOwn(raw, 'moduleGuard');
  return {
    version: raw.version,
    singleton: reqAddr(raw.singleton, `${where}.singleton`),
    threshold: raw.threshold,
    owners: parseOwners(raw.owners, `${where}.owners`),
    modules: parseModules(raw.modules, `${where}.modules`),
    guard: optAddr(raw.guard, `${where}.guard`),
    ...(hasModGuard ? { moduleGuard: optAddr(raw.moduleGuard, `${where}.moduleGuard`) } : {}),
    fallbackHandler: optAddr(raw.fallbackHandler, `${where}.fallbackHandler`),
    nested: parseNested(raw.nested, `${where}.nested`, depth),
  };
}

function readSpecText(path: string): string {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw badSpec(path, 'not a regular file');
    if (stat.size > SPEC_BYTES_MAX) {
      throw badSpec(path, `exceeds SPEC_BYTES_MAX = ${SPEC_BYTES_MAX} bytes`);
    }
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw badSpec(path, error instanceof Error ? error.message : String(error));
  }
}

/** Reads and validates a setup YAML file emitted by `safe export setup`. */
export function loadSpec(path: string): SetupSpec {
  const doc = parseYaml(readSpecText(path));
  if (!isObject(doc)) throw badSpec(path, 'top-level YAML must be a map');
  const safe = reqAddr(doc.safe, 'safe');
  if (!isObject(doc.chains) || Object.keys(doc.chains).length === 0) {
    throw badSpec('chains', 'expected a non-empty map of chains');
  }
  const chains = Object.fromEntries(Object.entries(doc.chains)
    .map(([slug, entry]) => [slug, parseSpecSetup(entry, `chains.${slug}`, 0)]));
  return { safe, chains };
}

function normField(setup: Setup | SpecSetup, field: typeof COMPARE_FIELDS[number]): unknown {
  return setup[field] ?? null;
}

function diffSetups(chain: string, expected: SpecSetup, actual: Setup,
  nested?: Address): Drift[] {
  const drifts: Drift[] = [];
  for (const field of COMPARE_FIELDS) {
    const expVal = normField(expected, field);
    const actVal = normField(actual, field);
    if (JSON.stringify(expVal) !== JSON.stringify(actVal)) {
      drifts.push({ chain, ...(nested === undefined ? {} : { nested }),
        field, expected: expVal, actual: actVal });
    }
  }
  return drifts;
}

function diffNested(chain: string, expected: Record<string, SpecSetup>,
  actual: Record<string, Setup>): Drift[] {
  const allKeys = [...Object.keys(expected), ...Object.keys(actual)];
  const keys = [...new Set(allKeys)].toSorted(byAddress);
  const drifts: Drift[] = [];
  for (const addr of keys) {
    const exp = expected[addr];
    const act = actual[addr];
    if (exp === undefined) {
      drifts.push({ chain, nested: addr as Address, field: 'nested',
        expected: 'absent', actual: 'present' });
    } else if (act === undefined) {
      drifts.push({ chain, nested: addr as Address, field: 'nested',
        expected: 'present', actual: 'absent' });
    } else {
      drifts.push(...diffSetups(chain, exp, act, addr as Address));
    }
  }
  return drifts;
}

/** Compares one chain's expected spec setup against its live onchain setup. */
export function compareChain(chain: string, expected: SpecSetup,
  live: ChainSetup | undefined): Drift[] {
  if (live === undefined) {
    return [{ chain, field: 'deployment', expected: 'deployed', actual: 'absent' }];
  }
  return [
    ...diffSetups(chain, expected, live.setup),
    ...diffNested(chain, expected.nested, live.nested),
  ];
}

function targetSlugs(spec: SetupSpec, rawChains: string | undefined): string[] {
  if (rawChains === undefined) return Object.keys(spec.chains).toSorted();
  const slugs = [...new Set(rawChains.split(',').map((s) => s.trim()).filter(Boolean))];
  if (slugs.length === 0) throw new CliError('usage', '--chains must name at least one chain slug');
  const unknown = slugs.filter((s) => !Object.hasOwn(spec.chains, s));
  if (unknown.length > 0) {
    throw new CliError('usage', `chain(s) not present in --spec: ${unknown.join(', ')}`);
  }
  return slugs.toSorted();
}

function driftLine(d: Drift): string {
  const scope = d.nested === undefined ? d.chain : `${d.chain} (nested ${d.nested})`;
  return `  - ${scope} ${d.field}: expected ${JSON.stringify(d.expected)}, ` +
    `actual ${JSON.stringify(d.actual)}`;
}

async function setupVerify(values: Values): Promise<Result> {
  const specPath = given(values, 'spec') ?? '';
  const spec = loadSpec(specPath);
  const slugs = targetSlugs(spec, given(values, 'chains'));
  const { chains: liveChains } = await readChainSetups(spec.safe, slugs);
  const byChain = new Map(liveChains.map((c) => [c.chain, c]));
  const drifts = slugs.flatMap((slug) => {
    const expected = spec.chains[slug];
    return expected === undefined ? [] : compareChain(slug, expected, byChain.get(slug));
  });
  const data = { safe: spec.safe, spec: specPath, inSync: drifts.length === 0,
    chains: slugs, drifts };
  if (drifts.length > 0) {
    const lines = [
      `DRIFT: ${drifts.length} difference(s) for Safe ${spec.safe} against ${specPath}:`,
      ...drifts.map(driftLine),
    ];
    throw new CliError('refused', lines, { data });
  }
  return {
    data,
    text: [`OK: Safe ${spec.safe} matches ${specPath} on ${slugs.length} chain(s): ` +
      `${slugs.join(', ')}.`],
  };
}

export const SETUP_VERIFY: Command = {
  name: 'setup verify', writes: false, options: OPTIONS, run: setupVerify,
  summary: 'Verify live onchain Safe setup against a baseline setup YAML file. Read only.',
};
