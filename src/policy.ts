import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getAddress, isAddress, maxUint256 } from 'viem';
import type { Address, Hex } from 'viem';
import { encodeCall, parseBatch, readSource, toSafeTx } from './build.ts';
import { chainIdOf } from './chains.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { configPath } from './config.ts';
import { BATCH_CONTRACTS, MULTISEND_CALL_ONLY } from './deployments.ts';
import { CliError } from './errors.ts';
import { adminRisks, decodeBatch, risks, safeChanges } from './guard.ts';
import type { Trusted, Tx } from './guard.ts';
import { given } from './propose.ts';
import { isObject } from './rpc.ts';
import { address, isHex, WEI_RE } from './simulate.ts';
import { parseYaml } from './yaml.ts';

export type Policy = {
  path: string;
  allowedChains?: string[];
  allowedTargets?: Address[];
  blockedTargets?: Address[];
  blockedSelectors?: Hex[];
  maxNativeValueWei?: bigint;
  allowDelegatecall?: boolean;
  allowSafeChanges?: boolean;
  allowUnlimitedApprovals?: boolean;
  allowAdminCalls?: boolean;
  requireApprovalToken?: boolean;
};

export type PolicyContext = {
  chain: string;
  safe: Address;
  tx: Tx;
  trusted?: readonly Trusted[];
};

const POLICY_BYTES_MAX = 256 * 1024;
const SELECTOR_RE = /^0x[0-9a-fA-F]{8}$/;
const ALLOWED_KEYS = new Set([
  'allowedChains', 'allowedTargets', 'blockedTargets', 'blockedSelectors',
  'maxNativeValueWei', 'allowDelegatecall', 'allowSafeChanges',
  'allowUnlimitedApprovals', 'allowAdminCalls', 'requireApprovalToken',
]);
const DEFAULT_MULTISEND = MULTISEND_CALL_ONLY.evm.get('1.4.1')?.[0] ?? null;

const OPTIONS = {
  policy: { type: 'string', required: true, description: 'Path to the local policy YAML file.' },
  chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
  safe: { type: 'string', required: true, description: 'The address of the Safe.' },
  to: { type: 'string', description: 'The target address (in place of --from-file).' },
  value: { type: 'string', description: 'The value in whole wei (default 0).' },
  data: { type: 'string', description: 'The calldata as 0x-prefixed hex (default 0x).' },
  delegatecall: { type: 'boolean', description: 'Check as operation 1 (delegatecall).' },
  'from-file': { type: 'string',
    description: 'In place of --to: a Transaction Builder JSON file; - reads stdin.' },
} satisfies Record<string, Option>;

const badPolicy = (path: string, why: string) => new CliError('usage', `policy ${path}: ${why}`);

function strList(raw: unknown, path: string, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) {
    throw badPolicy(path, `${field} must be a list of strings`);
  }
  return raw;
}

function addrList(raw: unknown, path: string, field: string): Address[] | undefined {
  const list = strList(raw, path, field);
  if (list === undefined) return undefined;
  return list.map((item) => {
    if (!isAddress(item, { strict: false })) {
      throw badPolicy(path, `${field} contains invalid address "${item}"`);
    }
    return getAddress(item);
  });
}

function selectorList(raw: unknown, path: string): Hex[] | undefined {
  const list = strList(raw, path, 'blockedSelectors');
  if (list === undefined) return undefined;
  return list.map((item) => {
    if (!SELECTOR_RE.test(item)) {
      throw badPolicy(path, `blockedSelectors contains invalid 4-byte selector "${item}"`);
    }
    return item.toLowerCase() as Hex;
  });
}

function optBool(raw: unknown, path: string, field: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') throw badPolicy(path, `${field} must be true or false`);
  return raw;
}

function optWei(raw: unknown, path: string): bigint | undefined {
  if (raw === undefined) return undefined;
  const text = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
  if (!WEI_RE.test(text) || BigInt(text) > maxUint256) {
    throw badPolicy(path, 'maxNativeValueWei must be a whole number of wei');
  }
  return BigInt(text);
}

/** Reads and validates a local policy YAML file. */
export function loadPolicy(path: string): Policy {
  let text: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw badPolicy(path, 'not a regular file');
    if (stat.size > POLICY_BYTES_MAX) {
      throw badPolicy(path, `exceeds POLICY_BYTES_MAX = ${POLICY_BYTES_MAX} bytes`);
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw badPolicy(path, error instanceof Error ? error.message : String(error));
  }
  const doc = parseYaml(text);
  if (!isObject(doc)) throw badPolicy(path, 'top-level YAML must be a map');
  const unknown = Object.keys(doc).filter((k) => !ALLOWED_KEYS.has(k));
  if (unknown.length > 0) throw badPolicy(path, `unknown policy field(s): ${unknown.join(', ')}`);
  return {
    path,
    allowedChains: strList(doc.allowedChains, path, 'allowedChains'),
    allowedTargets: addrList(doc.allowedTargets, path, 'allowedTargets'),
    blockedTargets: addrList(doc.blockedTargets, path, 'blockedTargets'),
    blockedSelectors: selectorList(doc.blockedSelectors, path),
    maxNativeValueWei: optWei(doc.maxNativeValueWei, path),
    allowDelegatecall: optBool(doc.allowDelegatecall, path, 'allowDelegatecall'),
    allowSafeChanges: optBool(doc.allowSafeChanges, path, 'allowSafeChanges'),
    allowUnlimitedApprovals: optBool(doc.allowUnlimitedApprovals, path, 'allowUnlimitedApprovals'),
    allowAdminCalls: optBool(doc.allowAdminCalls, path, 'allowAdminCalls'),
    requireApprovalToken: optBool(doc.requireApprovalToken, path, 'requireApprovalToken'),
  };
}

/** Loads the active policy: --policy flag, else SAFE_POLICY_FILE, else default policy.yaml. */
export function activePolicy(flagPath: string | undefined): Policy | null {
  if (flagPath !== undefined) return loadPolicy(flagPath);
  const envPath = process.env.SAFE_POLICY_FILE;
  if (envPath !== undefined && envPath !== '') return loadPolicy(envPath);
  const def = join(dirname(configPath()), 'policy.yaml');
  return existsSync(def) ? loadPolicy(def) : null;
}

type FlatCall = { label: string; to: Address; value: bigint; data: Hex; operation: number };

function flattenCalls(tx: Tx): { calls: FlatCall[]; isOfficialBatch: boolean } {
  if (tx.operation === 1 && BATCH_CONTRACTS.has(tx.to.toLowerCase())) {
    const decoded = decodeBatch(tx.data);
    if (!('error' in decoded)) {
      return {
        isOfficialBatch: true,
        calls: decoded.calls.map((c, i) => ({ label: `call ${i + 1}`, to: c.to,
          value: c.value, data: c.data, operation: c.operation })),
      };
    }
  }
  return {
    isOfficialBatch: false,
    calls: [{ label: 'transaction', to: tx.to, value: tx.value,
      data: tx.data, operation: tx.operation }],
  };
}

function checkTargetRules(policy: Policy, c: FlatCall): string[] {
  const out: string[] = [];
  const lower = c.to.toLowerCase();
  if (policy.allowedTargets !== undefined &&
    !policy.allowedTargets.some((a) => a.toLowerCase() === lower)) {
    out.push(`${c.label}: target ${c.to} is not in allowedTargets`);
  }
  if (policy.blockedTargets?.some((a) => a.toLowerCase() === lower) === true) {
    out.push(`${c.label}: target ${c.to} is in blockedTargets`);
  }
  return out;
}

function checkCallRules(policy: Policy, c: FlatCall): string[] {
  const out = checkTargetRules(policy, c);
  const sel = c.data.length >= 10 ? c.data.slice(0, 10).toLowerCase() : null;
  if (sel !== null && policy.blockedSelectors?.some((s) => s === sel) === true) {
    out.push(`${c.label}: selector ${sel} is in blockedSelectors`);
  }
  if (policy.allowDelegatecall === false && c.operation === 1) {
    out.push(`${c.label}: delegatecall to ${c.to} is forbidden by allowDelegatecall: false`);
  }
  return out;
}

function checkRiskFlags(policy: Policy, ctx: PolicyContext): string[] {
  const out: string[] = [];
  if (policy.allowSafeChanges === false) {
    const changes = safeChanges(ctx.tx, ctx.safe, ctx.trusted ?? []);
    if (changes.length > 0) out.push(`Safe change forbidden: ${changes.join('; ')}`);
  }
  if (policy.allowUnlimitedApprovals === false) {
    const found = risks(ctx.tx);
    if (found.length > 0) out.push(`unlimited approval forbidden: ${found.join('; ')}`);
  }
  if (policy.allowAdminCalls === false) {
    const found = adminRisks(ctx.tx);
    if (found.length > 0) out.push(`admin/upgrade call forbidden: ${found.join('; ')}`);
  }
  return out;
}

function checkTopRules(policy: Policy, ctx: PolicyContext, isOfficialBatch: boolean,
  totalWei: bigint): string[] {
  const out: string[] = [];
  if (policy.allowedChains !== undefined && !policy.allowedChains.includes(ctx.chain)) {
    out.push(`chain "${ctx.chain}" is not in allowedChains (${policy.allowedChains.join(', ')})`);
  }
  if (!isOfficialBatch && policy.allowDelegatecall === false && ctx.tx.operation === 1) {
    out.push(`delegatecall to ${ctx.tx.to} is forbidden by allowDelegatecall: false`);
  }
  if (policy.maxNativeValueWei !== undefined && totalWei > policy.maxNativeValueWei) {
    out.push(`total native value ${totalWei} wei exceeds maxNativeValueWei ` +
      `${policy.maxNativeValueWei} wei`);
  }
  return out;
}

/** Evaluates a local policy against a Safe transaction; returns violation messages (empty = OK). */
export function evaluatePolicy(policy: Policy, ctx: PolicyContext): string[] {
  const { calls, isOfficialBatch } = flattenCalls(ctx.tx);
  const totalWei = calls.reduce((sum, c) => sum + c.value, 0n);
  const violations = [
    ...checkTopRules(policy, ctx, isOfficialBatch, totalWei),
    ...calls.flatMap((c) => checkCallRules(policy, c)),
    ...checkRiskFlags(policy, ctx),
  ];
  return [...new Set(violations)];
}

async function txFromFileForCheck(file: string, values: Values, chain: string): Promise<Tx> {
  const conflict = ['to', 'value', 'data', 'delegatecall'].find((k) => values[k] !== undefined);
  if (conflict !== undefined) {
    throw new CliError('usage', `--${conflict} does not combine with --from-file`);
  }
  const batch = parseBatch(await readSource(file));
  const cid = chainIdOf(chain);
  if (batch.chainId !== String(cid)) {
    throw new CliError('refused', `file is for chain ${batch.chainId}, not ${chain} (${cid})`);
  }
  const calls = batch.transactions.map(encodeCall);
  return toSafeTx(calls, calls.length === 1 ? null : DEFAULT_MULTISEND);
}

function parseRawWei(raw: string): bigint {
  if (WEI_RE.test(raw) && BigInt(raw) <= maxUint256) return BigInt(raw);
  throw new CliError('usage', '--value must be a whole number of wei');
}

async function txForCheck(values: Values, chain: string): Promise<Tx> {
  const file = given(values, 'from-file');
  if (file !== undefined) return txFromFileForCheck(file, values, chain);
  if (values.to === undefined) throw new CliError('usage', 'give --to or --from-file');
  const rawData = given(values, 'data') ?? '0x';
  if (!isHex(rawData)) throw new CliError('usage', '--data must be 0x-prefixed hex');
  return { to: address(values, 'to'), value: parseRawWei(given(values, 'value') ?? '0'),
    data: rawData, operation: values.delegatecall === true ? 1 : 0 };
}

async function policyCheck(values: Values): Promise<Result> {
  const policyPath = given(values, 'policy') ?? '';
  const policy = loadPolicy(policyPath);
  const chain = given(values, 'chain') ?? '';
  const safe = address(values, 'safe');
  const tx = await txForCheck(values, chain);
  const violations = evaluatePolicy(policy, { chain, safe, tx });
  const data = { policy: policyPath, chain, safe, allowed: violations.length === 0, violations };
  if (violations.length > 0) {
    throw new CliError('refused', [`POLICY VIOLATION (${policyPath}):`,
      ...violations.map((v) => `  - ${v}`)], { data });
  }
  return { data, text: [`OK: transaction satisfies policy ${policyPath} on ${chain}.`] };
}

export const POLICY_CHECK: Command = {
  name: 'policy check', writes: false, options: OPTIONS, run: policyCheck,
  summary: 'Check a Safe transaction or Transaction Builder file against a local policy YAML ' +
    'file. Read only.',
};
