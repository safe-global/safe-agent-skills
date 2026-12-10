import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { encodeFunctionData, parseAbi, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import type { Command, Option, Result, Values } from './cli.ts';
import { CliError } from './errors.ts';
import { readChainSetups, writeNew } from './export.ts';
import type { ChainSetup } from './export.ts';
import { given } from './propose.ts';
import { loadSpec } from './setup-verify.ts';
import type { SpecSetup } from './setup-verify.ts';
import { address, VERSION_RE } from './simulate.ts';

type SyncCall = {
  method: string;
  description: string;
  to: Address;
  value: '0';
  data: Hex;
};

type ChainSyncPlan = {
  chain: string;
  chainId: number;
  inSync: boolean;
  calls: SyncCall[];
  warnings: string[];
  file: string | null;
};

type TargetMap = {
  safe: Address;
  source: string;
  slugs: string[];
  targets: Map<string, SpecSetup>;
  fromChain: string | null;
};

const SENTINEL: Address = '0x0000000000000000000000000000000000000001';
const SAFE_CONFIG_ABI = parseAbi([
  'function addOwnerWithThreshold(address owner, uint256 _threshold)',
  'function removeOwner(address prevOwner, address owner, uint256 _threshold)',
  'function changeThreshold(uint256 _threshold)',
  'function enableModule(address module)',
  'function disableModule(address prevModule, address module)',
  'function setGuard(address guard)',
  'function setModuleGuard(address moduleGuard)',
  'function setFallbackHandler(address handler)',
]);

const OPTIONS = {
  spec: { type: 'string',
    description: 'Path to the target setup YAML (from safe export setup). Or --from-chain.' },
  safe: { type: 'string', description: 'The Safe address (required with --from-chain).' },
  'from-chain': { type: 'string',
    description: 'Reference chain slug whose live setup is the target (in place of --spec).' },
  chains: { type: 'string',
    description: 'Target chain slugs to reconcile, comma-separated (default: chains in --spec).' },
  'out-dir': { type: 'string',
    description: 'Directory for one Transaction Builder JSON per drifted chain (<chain>.json).' },
} satisfies Record<string, Option>;

const sameAddr = (a: Address | null | undefined, b: Address | null | undefined) =>
  (a ?? null)?.toLowerCase() === (b ?? null)?.toLowerCase();

function isFrom150(version: string): boolean {
  const m = VERSION_RE.exec(version);
  return m !== null && (Number(m[1]) > 1 || (Number(m[1]) === 1 && Number(m[2]) >= 5));
}

function planOwners(safe: Address, liveOwners: readonly Address[], liveThreshold: number,
  targetOwners: readonly Address[], targetThreshold: number): SyncCall[] {
  const calls: SyncCall[] = [];
  const sim = [...liveOwners];
  let threshold = liveThreshold;
  const targetSet = new Set(targetOwners.map((a) => a.toLowerCase()));
  const simSet = new Set(sim.map((a) => a.toLowerCase()));
  for (const owner of targetOwners) {
    if (simSet.has(owner.toLowerCase())) continue;
    const data = encodeFunctionData({ abi: SAFE_CONFIG_ABI, functionName: 'addOwnerWithThreshold',
      args: [owner, BigInt(threshold)] });
    calls.push({ method: 'addOwnerWithThreshold',
      description: `add owner ${owner} (threshold ${threshold})`, to: safe, value: '0', data });
    sim.unshift(owner);
    simSet.add(owner.toLowerCase());
  }
  for (const owner of [...sim]) {
    if (targetSet.has(owner.toLowerCase())) continue;
    const idx = sim.indexOf(owner);
    const prev = idx === 0 ? SENTINEL : (sim[idx - 1] ?? SENTINEL);
    const nextThreshold = Math.min(threshold, sim.length - 1);
    const data = encodeFunctionData({ abi: SAFE_CONFIG_ABI, functionName: 'removeOwner',
      args: [prev, owner, BigInt(nextThreshold)] });
    calls.push({ method: 'removeOwner',
      description: `remove owner ${owner} (prev ${prev}, threshold ${nextThreshold})`,
      to: safe, value: '0', data });
    sim.splice(idx, 1);
    threshold = nextThreshold;
  }
  if (threshold !== targetThreshold) {
    const data = encodeFunctionData({ abi: SAFE_CONFIG_ABI, functionName: 'changeThreshold',
      args: [BigInt(targetThreshold)] });
    calls.push({ method: 'changeThreshold',
      description: `change threshold ${threshold} -> ${targetThreshold}`,
      to: safe, value: '0', data });
  }
  return calls;
}

function planModules(safe: Address, liveModules: readonly Address[],
  targetModules: readonly Address[]): SyncCall[] {
  const calls: SyncCall[] = [];
  const sim = [...liveModules];
  const targetSet = new Set(targetModules.map((a) => a.toLowerCase()));
  const simSet = new Set(sim.map((a) => a.toLowerCase()));
  for (const mod of targetModules) {
    if (simSet.has(mod.toLowerCase())) continue;
    const data = encodeFunctionData({ abi: SAFE_CONFIG_ABI, functionName: 'enableModule',
      args: [mod] });
    calls.push({ method: 'enableModule', description: `enable module ${mod}`,
      to: safe, value: '0', data });
    sim.unshift(mod);
    simSet.add(mod.toLowerCase());
  }
  for (const mod of [...sim]) {
    if (targetSet.has(mod.toLowerCase())) continue;
    const idx = sim.indexOf(mod);
    const prev = idx === 0 ? SENTINEL : (sim[idx - 1] ?? SENTINEL);
    const data = encodeFunctionData({ abi: SAFE_CONFIG_ABI, functionName: 'disableModule',
      args: [prev, mod] });
    calls.push({ method: 'disableModule', description: `disable module ${mod} (prev ${prev})`,
      to: safe, value: '0', data });
    sim.splice(idx, 1);
  }
  return calls;
}

function slotCall(safe: Address, method: 'setGuard' | 'setModuleGuard' | 'setFallbackHandler',
  label: string, current: Address | null | undefined, target: Address | null): SyncCall | null {
  if (sameAddr(current, target)) return null;
  const next = target ?? zeroAddress;
  const data = encodeFunctionData({ abi: SAFE_CONFIG_ABI, functionName: method, args: [next] });
  return { method, description: `set ${label} ${current ?? 'none'} -> ${target ?? 'none'}`,
    to: safe, value: '0', data };
}

function planSlots(safe: Address, live: ChainSetup, target: SpecSetup): SyncCall[] {
  const modGuard = isFrom150(live.setup.version) && target.moduleGuard !== undefined
    ? slotCall(safe, 'setModuleGuard', 'module guard', live.setup.moduleGuard, target.moduleGuard)
    : null;
  return [
    slotCall(safe, 'setGuard', 'guard', live.setup.guard, target.guard),
    modGuard,
    slotCall(safe, 'setFallbackHandler', 'fallback handler',
      live.setup.fallbackHandler, target.fallbackHandler),
  ].filter((c): c is SyncCall => c !== null);
}

/** Computes the exact Safe self-calls and warnings needed to reconcile one live chain to target. */
export function planReconcile(safe: Address, live: ChainSetup, target: SpecSetup): ChainSyncPlan {
  const targetOwners = Object.keys(target.owners) as Address[];
  const liveOwners = live.orderedOwners ?? (Object.keys(live.setup.owners) as Address[]);
  const liveModules = live.orderedModules ?? live.setup.modules;
  const calls = [
    ...planOwners(safe, liveOwners, live.setup.threshold, targetOwners, target.threshold),
    ...planModules(safe, liveModules, target.modules),
    ...planSlots(safe, live, target),
  ];
  const warnings: string[] = [];
  if (live.setup.version !== target.version) {
    warnings.push(`version differs (${live.setup.version} vs ${target.version}): not auto-synced`);
  }
  if (!sameAddr(live.setup.singleton, target.singleton)) {
    warnings.push(`singleton differs (${live.setup.singleton} vs ${target.singleton}): ` +
      'not auto-synced');
  }
  return { chain: live.chain, chainId: live.chainId,
    inSync: calls.length === 0 && warnings.length === 0, calls, warnings, file: null };
}

function parseSlugs(raw: string): string[] {
  const slugs = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
  if (slugs.length === 0) throw new CliError('usage', '--chains must name at least one chain slug');
  return slugs.toSorted();
}

function resolveOutDir(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const dir = resolve(raw);
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true) return dir;
  throw new CliError('usage', `--out-dir: ${dir} is not an existing directory`);
}

function resolveSpecSource(specPath: string, rawChains: string | undefined): TargetMap {
  const spec = loadSpec(specPath);
  const slugs = rawChains === undefined ? Object.keys(spec.chains).toSorted()
    : parseSlugs(rawChains);
  const missing = slugs.filter((s) => !Object.hasOwn(spec.chains, s));
  if (missing.length > 0) {
    throw new CliError('usage', `chain(s) not present in --spec: ${missing.join(', ')}`);
  }
  const targets = new Map<string, SpecSetup>();
  for (const s of slugs) {
    const entry = spec.chains[s];
    if (entry !== undefined) targets.set(s, entry);
  }
  return { safe: spec.safe, source: specPath, slugs, targets, fromChain: null };
}

function resolveSource(values: Values): TargetMap {
  const specPath = given(values, 'spec');
  const fromChain = given(values, 'from-chain');
  if ((specPath === undefined) === (fromChain === undefined)) {
    throw new CliError('usage', 'give either --spec <file> or --from-chain <slug>');
  }
  if (specPath !== undefined) return resolveSpecSource(specPath, given(values, 'chains'));
  if (values.safe === undefined) throw new CliError('usage', '--from-chain requires --safe');
  const rawChains = given(values, 'chains');
  if (rawChains === undefined) throw new CliError('usage', '--from-chain requires --chains');
  return { safe: address(values, 'safe'), source: `chain ${String(fromChain)}`,
    slugs: parseSlugs(rawChains), targets: new Map(), fromChain: String(fromChain) };
}

function toSpec(c: ChainSetup): SpecSetup {
  return { ...c.setup, nested: {} };
}

function builderJson(safe: Address, plan: ChainSyncPlan, source: string): string {
  const doc = {
    version: '1.0',
    chainId: String(plan.chainId),
    meta: { name: `Sync Safe setup to ${source}`, createdFromSafeAddress: safe },
    transactions: plan.calls.map((c) => ({ to: c.to, value: c.value, data: c.data })),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function planLines(p: ChainSyncPlan): string[] {
  const status = p.inSync ? 'in sync' : `${p.calls.length} call(s)`;
  return [
    `Chain: ${p.chain} (${p.chainId}) — ${status}`,
    ...p.calls.map((c, i) => `  ${i + 1}. ${c.method}: ${c.description}`),
    ...p.warnings.map((w) => `  WARNING ${w}`),
    ...(p.file === null ? [] : [`  Wrote: ${p.file}`]),
  ];
}

function buildPlans(src: TargetMap, byChain: Map<string, ChainSetup>, ref: ChainSetup | null,
  outDir: string | null): { plans: ChainSyncPlan[]; files: string[] } {
  const plans: ChainSyncPlan[] = [];
  const files: string[] = [];
  for (const slug of src.slugs) {
    if (slug === src.fromChain) continue;
    const live = byChain.get(slug);
    const target = ref !== null ? toSpec(ref) : src.targets.get(slug);
    if (live === undefined || target === undefined) continue;
    const plan = planReconcile(src.safe, live, target);
    if (outDir !== null && plan.calls.length > 0) {
      const path = join(outDir, `${slug}.json`);
      writeNew(path, builderJson(src.safe, plan, src.source));
      plan.file = path;
      files.push(path);
    }
    plans.push(plan);
  }
  return { plans, files };
}

function proposeHint(safe: Address, plans: ChainSyncPlan[], files: string[]): string[] {
  if (files.length === 0) return [];
  const chains = plans.filter((p) => p.file !== null).map((p) => p.chain).join(',');
  return ['', `To propose, review and run: safe tx propose --safe ${safe} --chains ${chains} ` +
    `${files.map((f) => `--from-file ${f}`).join(' ')} --allow-safe-changes ` +
    '--note "Sync Safe setup" --dry-run'];
}

async function setupSync(values: Values): Promise<Result> {
  const src = resolveSource(values);
  const outDir = resolveOutDir(given(values, 'out-dir'));
  const readSlugs = src.fromChain === null ? src.slugs
    : [...new Set([src.fromChain, ...src.slugs])];
  const { chains: liveList, absent } = await readChainSetups(src.safe, readSlugs);
  const byChain = new Map(liveList.map((c) => [c.chain, c]));
  const ref = src.fromChain === null ? null : (byChain.get(src.fromChain) ?? null);
  if (src.fromChain !== null && ref === null) {
    throw new CliError('refused',
      `Safe ${src.safe} is not deployed on reference chain ${src.fromChain}`);
  }
  const { plans, files } = buildPlans(src, byChain, ref, outDir);
  const warnings = absent.filter((s) => src.slugs.includes(s))
    .map((s) => `${s}: Safe is not deployed on this chain`);
  const drifted = plans.filter((p) => p.calls.length > 0).length;
  return {
    data: { safe: src.safe, source: src.source, chains: plans, warnings, files },
    text: [
      `Safe ${src.safe}: ${drifted} of ${plans.length} chain(s) need reconciliation ` +
        `(target: ${src.source}).`,
      ...plans.flatMap((p) => ['', ...planLines(p)]),
      ...warnings.map((w) => `WARNING ${w}`),
      ...proposeHint(src.safe, plans, files),
    ],
  };
}

export const SETUP_SYNC: Command = {
  name: 'setup sync', writes: false, options: OPTIONS, run: setupSync,
  summary: 'Plan Safe transactions (and optional Transaction Builder JSON) to reconcile drifted ' +
    'chains to a target setup. Read only.',
};
