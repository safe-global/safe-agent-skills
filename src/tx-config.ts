import { encodeFunctionData, parseAbi, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { chainIdOf } from './chains.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { slotAddress } from './deployments.ts';
import { CliError } from './errors.ts';
import { GUARD_SLOT, readModules, SENTINEL } from './lookup.ts';
import type { Reader } from './lookup.ts';
import { given } from './propose.ts';
import { CONFIG_URL, quote, rpc } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';
import { address, codeAt, connect, rpcOption, VERSION_CALL, VERSION_RE, versionOf }
  from './simulate.ts';

const MODULE_GUARD_SLOT: Hex = '0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947';
const FALLBACK_SLOT: Hex = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';
const MODULES_MAX = 100;

const CONFIG_ABI = parseAbi([
  'function enableModule(address module)',
  'function disableModule(address prevModule, address module)',
  'function setGuard(address guard)',
  'function setModuleGuard(address moduleGuard)',
  'function setFallbackHandler(address handler)',
]);

const BASE_OPTS = {
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  safe: { type: 'string', required: true, description: 'The Safe address (1.3.0 or later).' },
  'rpc-url': { type: 'string',
    description: 'The JSON-RPC URL (default: the public RPC in the Safe Config Service).' },
} satisfies Record<string, Option>;

const usage = (msg: string) => new CliError('usage', msg);
const refused = (msg: string) => new CliError('refused', msg);

function isAtLeast(version: string, minor: number): boolean {
  const m = VERSION_RE.exec(version);
  return m !== null && (Number(m[1]) > 1 || (Number(m[1]) === 1 && Number(m[2]) >= minor));
}

async function connectSafe(values: Values): Promise<{
  chain: string; chainId: number; safe: Address; ep: RpcEndpoint; version: string;
}> {
  const chain = given(values, 'chain') ?? '';
  const chainId = chainIdOf(chain);
  const safe = address(values, 'safe');
  const ep = await connect({ chain, chainId, ep: rpcOption(values) }, CONFIG_URL);
  const code = await codeAt(ep, safe);
  if (code === '0x') throw refused(`no contract at ${safe} on ${chain}`);
  const ver = versionOf(await rpc(ep, 'eth_call', [{ to: safe, data: VERSION_CALL }, 'latest']));
  if (ver === null || !isAtLeast(ver, 3)) {
    throw refused(`${safe} on ${chain} has ${ver === null ? 'no readable VERSION()'
      : `Safe version ${quote(ver)}`}: Safe 1.3.0 or later is required`);
  }
  return { chain, chainId, safe, ep, version: ver };
}

async function readAllModules(ep: RpcEndpoint, safe: Address, version: string): Promise<Address[]> {
  const r: Reader = { ep, safe, tag: 'latest', sawCode: true, signal: AbortSignal.timeout(60_000) };
  const modules: Address[] = [];
  for (let start = SENTINEL; ;) {
    const [page, next] = await readModules(r, version, start);
    modules.push(...page);
    if (modules.length > MODULES_MAX) {
      throw refused(`${safe} has more than MODULES_MAX = ${MODULES_MAX} modules`);
    }
    const last = page.at(-1);
    if (next === SENTINEL || next === zeroAddress || last === undefined) return modules;
    start = last;
  }
}

function checkModuleTarget(safe: Address, module: Address): void {
  const bad = module === zeroAddress || module === SENTINEL ||
    module.toLowerCase() === safe.toLowerCase();
  if (bad) throw refused(`${module} cannot be a Safe module`);
}

/** Pure planner for enableModule / disableModule given live onchain module list order. */
export function planModuleChange(safe: Address, liveModules: readonly Address[],
  action: { kind: 'enable' | 'disable'; module: Address }) {
  const { kind, module } = action;
  checkModuleTarget(safe, module);
  const idx = liveModules.findIndex((m) => m.toLowerCase() === module.toLowerCase());
  if (kind === 'enable') {
    if (idx >= 0) throw refused(`module ${module} is already enabled on ${safe}`);
    const data = encodeFunctionData({ abi: CONFIG_ABI, functionName: 'enableModule',
      args: [module] });
    return { method: 'enableModule', prevModule: null as Address | null, data };
  }
  if (idx < 0) throw refused(`module ${module} is not enabled on ${safe}`);
  const prevModule = idx === 0 ? SENTINEL : (liveModules[idx - 1] ?? SENTINEL);
  const data = encodeFunctionData({ abi: CONFIG_ABI, functionName: 'disableModule',
    args: [prevModule, module] });
  return { method: 'disableModule', prevModule, data };
}

function proposeHint(chain: string, safe: Address, data: Hex, note: string): string {
  return `safe tx propose --chain ${chain} --safe ${safe} --to ${safe} --data ${data} ` +
    `--allow-safe-changes --note ${quote(note)} --dry-run`;
}

async function txModule(values: Values): Promise<Result> {
  const enableRaw = given(values, 'enable');
  const disableRaw = given(values, 'disable');
  if ((enableRaw === undefined) === (disableRaw === undefined)) {
    throw usage('give either --enable <address> or --disable <address>');
  }
  const kind = enableRaw !== undefined ? 'enable' : 'disable';
  const mod = address(values, kind);
  const { chain, chainId, safe, ep, version } = await connectSafe(values);
  const live = await readAllModules(ep, safe, version);
  const plan = planModuleChange(safe, live, { kind, module: mod });
  const tx = { to: safe, value: 0n, data: plan.data, operation: 0 as const };
  const hint = proposeHint(chain, safe, plan.data, `${kind} module ${mod}`);
  const text = [
    `Safe ${safe} ${version} on ${chain} (${chainId}):`,
    `Change: ${plan.method}(${plan.prevModule === null ? mod : `${plan.prevModule}, ${mod}`})`,
    `Safe transaction: to ${safe}, value 0 wei, operation 0 (call)`,
    `Data: ${plan.data}`,
    `To propose: ${hint}`,
  ];
  return {
    data: { chain, chainId, safe, method: plan.method, module: mod,
      prevModule: plan.prevModule, tx },
    text,
  };
}

function parseSlotTarget(values: Values): { remove: boolean; next: Address } {
  const setRaw = given(values, 'set');
  const remove = values.remove === true;
  if ((setRaw !== undefined) === remove) throw usage('give either --set <address> or --remove');
  const next = remove ? zeroAddress : address(values, 'set');
  if (!remove && next === zeroAddress) {
    throw usage('use --remove instead of --set 0x0000000000000000000000000000000000000000');
  }
  return { remove, next };
}

const addrOrNone = (a: Address | null) => a ?? 'none';

async function runSlotCommand(values: Values, cfg: {
  slot: Hex; method: 'setGuard' | 'setModuleGuard' | 'setFallbackHandler';
  label: string; minMinor: number;
}): Promise<Result> {
  const { remove, next } = parseSlotTarget(values);
  const { chain, chainId, safe, ep, version } = await connectSafe(values);
  if (!isAtLeast(version, cfg.minMinor)) {
    throw refused(`${cfg.method} requires Safe 1.${cfg.minMinor}.0 or later (found ${version})`);
  }
  const rawCur = await slotAddress(ep, safe, cfg.slot);
  const current = rawCur === zeroAddress ? null : rawCur;
  if (rawCur.toLowerCase() === next.toLowerCase()) {
    throw refused(`${cfg.label} is already ${addrOrNone(current)} on ${safe}`);
  }
  const data = encodeFunctionData({ abi: CONFIG_ABI, functionName: cfg.method, args: [next] });
  const tx = { to: safe, value: 0n, data, operation: 0 as const };
  const nextShown = next === zeroAddress ? null : next;
  const note = remove ? `Remove ${cfg.label}` : `Set ${cfg.label} to ${next}`;
  return {
    data: { chain, chainId, safe, method: cfg.method, current, next: nextShown, tx },
    text: [
      `Safe ${safe} ${version} on ${chain} (${chainId}):`,
      `Change: ${cfg.method}(${next}) (${addrOrNone(current)} -> ${addrOrNone(nextShown)})`,
      `Safe transaction: to ${safe}, value 0 wei, operation 0 (call)`,
      `Data: ${data}`,
      `To propose: ${proposeHint(chain, safe, data, note)}`,
    ],
  };
}

const TX_MODULE: Command = {
  name: 'tx module', writes: false, run: txModule,
  summary: 'Build a Safe transaction to enable or disable a module from onchain state. Read only.',
  options: {
    ...BASE_OPTS,
    enable: { type: 'string', description: 'Enable this module address.' },
    disable: { type: 'string', description: 'Disable this module address (finds prevModule).' },
  },
};

const TX_GUARD: Command = {
  name: 'tx guard', writes: false,
  summary: 'Build a Safe transaction to set or remove the transaction or module guard. Read only.',
  options: {
    ...BASE_OPTS,
    set: { type: 'string', description: 'Set the guard to this address.' },
    remove: { type: 'boolean', description: 'Remove the current guard (sets zero address).' },
    'module-guard': { type: 'boolean',
      description: 'Target the Safe 1.5.0 module guard instead of the transaction guard.' },
  },
  run: (values) => runSlotCommand(values, values['module-guard'] === true
    ? { slot: MODULE_GUARD_SLOT, method: 'setModuleGuard', label: 'module guard', minMinor: 5 }
    : { slot: GUARD_SLOT, method: 'setGuard', label: 'guard', minMinor: 3 }),
};

const TX_FALLBACK: Command = {
  name: 'tx fallback', writes: false,
  summary: 'Build a Safe transaction to set or remove the fallback handler. Read only.',
  options: {
    ...BASE_OPTS,
    set: { type: 'string', description: 'Set the fallback handler to this address.' },
    remove: { type: 'boolean', description: 'Remove the fallback handler (sets zero address).' },
  },
  run: (values) => runSlotCommand(values, {
    slot: FALLBACK_SLOT, method: 'setFallbackHandler', label: 'fallback handler', minMinor: 3,
  }),
};

export const TX_CONFIG_COMMANDS: Command[] = [TX_MODULE, TX_GUARD, TX_FALLBACK];
