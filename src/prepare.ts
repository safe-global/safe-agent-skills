import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { encodeFunctionData, getAddress, isAddress, maxUint256 } from 'viem';
import type { Address, Hex } from 'viem';
import { policyDigestOf } from './approval.ts';
import { toSafeTx } from './build.ts';
import { chainIdOf } from './chains.ts';
import type { Command, Option, Result, Values } from './cli.ts';
import { MULTISEND_CALL_ONLY } from './deployments.ts';
import { CliError } from './errors.ts';
import { adminRisks, risks, safeChanges } from './guard.ts';
import type { Tx } from './guard.ts';
import { activePolicy, evaluatePolicy } from './policy.ts';
import { err, ok, unwrapResult } from './runtime.ts';
import type { DomainResult } from './runtime.ts';
import { isObject } from './rpc.ts';
import { isHex, WEI_RE } from './simulate.ts';
import { asUntrusted, collectSecuritySignals } from './trust.ts';
import type { SecuritySignal, Untrusted } from './trust.ts';
import { safeTxDigests } from './tx-verify.ts';
import { parseYaml } from './yaml.ts';

const MAX_CALLS = 50;
const SENTINEL = '0x0000000000000000000000000000000000000001' as Address;
const DEFAULT_MULTISEND = MULTISEND_CALL_ONLY.evm.get('1.4.1')?.[0] ?? null;

const ERC20_TRANSFER_ABI = [{
  name: 'transfer', type: 'function', stateMutability: 'nonpayable',
  inputs: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }],
  outputs: [{ name: '', type: 'bool' }],
}] as const;

const OWNER_ABI = [
  { name: 'addOwnerWithThreshold', type: 'function', stateMutability: 'nonpayable',
    inputs: [{ name: 'owner', type: 'address' }, { name: '_threshold', type: 'uint256' }],
    outputs: [] },
  { name: 'changeThreshold', type: 'function', stateMutability: 'nonpayable',
    inputs: [{ name: '_threshold', type: 'uint256' }], outputs: [] },
  { name: 'enableModule', type: 'function', stateMutability: 'nonpayable',
    inputs: [{ name: 'module', type: 'address' }], outputs: [] },
  { name: 'disableModule', type: 'function', stateMutability: 'nonpayable',
    inputs: [{ name: 'prevModule', type: 'address' }, { name: 'module', type: 'address' }],
    outputs: [] },
] as const;

type IntentCall =
  | { kind: 'raw'; to: Address; value: bigint; data: Hex; operation: 0 | 1 }
  | { kind: 'transfer'; to: Address; amountWei: bigint; token?: Address }
  | { kind: 'owner'; action: 'add' | 'threshold'; owner?: Address; threshold: bigint }
  | { kind: 'module'; action: 'enable' | 'disable'; module: Address; prevModule?: Address };

export type Intent = {
  chain: string;
  safe: Address;
  nonce: bigint;
  version: string;
  note: string;
  calls: IntentCall[];
};

const OPTIONS = {
  intent: { type: 'string', required: true,
    description: 'Path to a declarative JSON or YAML intent file, or - for stdin.' },
  policy: { type: 'string', description: 'Optional local policy YAML file to enforce.' },
  'rpc-url': { type: 'string', description: 'Optional JSON-RPC URL.' },
  'skip-simulation': { type: 'boolean', description: 'Build and hash without RPC simulation.' },
} satisfies Record<string, Option>;

const badIntent = (msg: string) => err(new CliError('usage', `invalid intent: ${msg}`));

function parseWeiStr(raw: unknown, field: string): DomainResult<bigint> {
  const s = raw === undefined ? '0' : (typeof raw === 'string' || typeof raw === 'number'
    ? String(raw) : '');
  if (!WEI_RE.test(s) || BigInt(s) > maxUint256) return badIntent(`${field} must be wei`);
  return ok(BigInt(s));
}

function parseAddrField(raw: unknown, field: string): DomainResult<Address> {
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) {
    return badIntent(`${field} must be a valid address`);
  }
  return ok(getAddress(raw));
}

function parseRawCall(raw: Record<string, unknown>): DomainResult<IntentCall> {
  const to = parseAddrField(raw.to, 'call.to');
  const value = parseWeiStr(raw.value, 'call.value');
  const data = raw.data === undefined ? '0x' : (typeof raw.data === 'string' ? raw.data : '');
  if (!to.ok) return to;
  if (!value.ok) return value;
  if (!isHex(data)) return badIntent('call.data must be 0x hex');
  return ok({ kind: 'raw', to: to.value, value: value.value, data,
    operation: raw.delegatecall === true ? 1 : 0 });
}

function parseTransferCall(raw: Record<string, unknown>): DomainResult<IntentCall> {
  const to = parseAddrField(raw.to, 'transfer.to');
  const amt = parseWeiStr(raw.amountWei, 'transfer.amountWei');
  if (!to.ok) return to;
  if (!amt.ok) return amt;
  if (raw.token === undefined) {
    return ok({ kind: 'transfer', to: to.value, amountWei: amt.value });
  }
  const tok = parseAddrField(raw.token, 'transfer.token');
  return tok.ok
    ? ok({ kind: 'transfer', to: to.value, amountWei: amt.value, token: tok.value }) : tok;
}

function parseOwnerCall(raw: Record<string, unknown>): DomainResult<IntentCall> {
  if (raw.action !== 'add' && raw.action !== 'threshold') {
    return badIntent('owner.action must be add or threshold');
  }
  const thresh = parseWeiStr(raw.threshold, 'owner.threshold');
  if (!thresh.ok) return thresh;
  if (raw.action === 'threshold') {
    return ok({ kind: 'owner', action: 'threshold', threshold: thresh.value });
  }
  const owner = parseAddrField(raw.owner, 'owner.owner');
  return owner.ok
    ? ok({ kind: 'owner', action: 'add', owner: owner.value, threshold: thresh.value }) : owner;
}

function parseModuleCall(raw: Record<string, unknown>): DomainResult<IntentCall> {
  if (raw.action !== 'enable' && raw.action !== 'disable') {
    return badIntent('module.action must be enable or disable');
  }
  const mod = parseAddrField(raw.module, 'module.module');
  if (!mod.ok) return mod;
  const prev = raw.prevModule === undefined
    ? ok(SENTINEL) : parseAddrField(raw.prevModule, 'module.prevModule');
  return prev.ok
    ? ok({ kind: 'module', action: raw.action, module: mod.value, prevModule: prev.value }) : prev;
}

function parseCall(raw: unknown): DomainResult<IntentCall> {
  if (!isObject(raw) || typeof raw.kind !== 'string') return badIntent('call missing kind');
  if (raw.kind === 'raw') return parseRawCall(raw);
  if (raw.kind === 'transfer') return parseTransferCall(raw);
  if (raw.kind === 'owner') return parseOwnerCall(raw);
  if (raw.kind === 'module') return parseModuleCall(raw);
  return badIntent(`unsupported call kind "${raw.kind}"`);
}

function parseDoc(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  return parseYaml(text);
}

function parseCallsList(rawCalls: unknown): DomainResult<IntentCall[]> {
  if (!Array.isArray(rawCalls) || rawCalls.length === 0 || rawCalls.length > MAX_CALLS) {
    return badIntent(`calls must contain 1 to ${MAX_CALLS} entries`);
  }
  const calls: IntentCall[] = [];
  for (const item of rawCalls) {
    const parsed = parseCall(item);
    if (!parsed.ok) return parsed;
    calls.push(parsed.value);
  }
  return ok(calls);
}

const optStr = (v: unknown, fallback: string) =>
  (typeof v === 'string' && v.trim() !== '' ? v.trim() : fallback);

const rawCallsOf = (doc: Record<string, unknown>) =>
  doc.calls ?? (typeof doc.kind === 'string' ? [doc] : undefined);

function parseIntentDoc(doc: Record<string, unknown>): DomainResult<Intent> {
  const chain = optStr(doc.chain, '');
  if (chain === '') return badIntent('missing chain');
  const safe = parseAddrField(doc.safe, 'safe');
  const nonce = parseWeiStr(doc.nonce ?? '0', 'nonce');
  const calls = parseCallsList(rawCallsOf(doc));
  if (!safe.ok) return safe;
  if (!nonce.ok) return nonce;
  if (!calls.ok) return calls;
  return ok({
    chain, safe: safe.value, nonce: nonce.value,
    version: optStr(doc.version, '1.4.1'),
    note: typeof doc.note === 'string' ? doc.note : '',
    calls: calls.value,
  });
}

/** Parses and validates a declarative JSON or YAML intent into a typed DomainResult. */
export function parseIntent(text: string): DomainResult<Intent> {
  let doc: unknown;
  try { doc = parseDoc(text); } catch (error) {
    return badIntent(error instanceof Error ? error.message : String(error));
  }
  return isObject(doc) ? parseIntentDoc(doc) : badIntent('top-level intent must be an object');
}

function encodeTransfer(c: Extract<IntentCall, { kind: 'transfer' }>): Tx {
  if (c.token === undefined) return { to: c.to, value: c.amountWei, data: '0x', operation: 0 };
  const data = encodeFunctionData({
    abi: ERC20_TRANSFER_ABI, functionName: 'transfer', args: [c.to, c.amountWei],
  });
  return { to: c.token, value: 0n, data, operation: 0 };
}

function encodeIntentCall(c: IntentCall, safe: Address): Tx {
  if (c.kind === 'raw') {
    return { to: c.to, value: c.value, data: c.data, operation: c.operation };
  }
  if (c.kind === 'transfer') return encodeTransfer(c);
  if (c.kind === 'owner') {
    const data = c.action === 'threshold'
      ? encodeFunctionData({ abi: OWNER_ABI, functionName: 'changeThreshold', args: [c.threshold] })
      : encodeFunctionData({
        abi: OWNER_ABI, functionName: 'addOwnerWithThreshold',
        args: [c.owner ?? SENTINEL, c.threshold],
      });
    return { to: safe, value: 0n, data, operation: 0 };
  }
  const data = c.action === 'enable'
    ? encodeFunctionData({ abi: OWNER_ABI, functionName: 'enableModule', args: [c.module] })
    : encodeFunctionData({
      abi: OWNER_ABI, functionName: 'disableModule',
      args: [c.prevModule ?? SENTINEL, c.module],
    });
  return { to: safe, value: 0n, data, operation: 0 };
}

export type PreparedPlan = {
  trusted: {
    chain: string;
    chainId: number;
    safe: Address;
    nonce: string;
    callCount: number;
    tx: { to: Address; value: string; data: Hex; operation: 0 | 1 };
    domainHash: Hex;
    messageHash: Hex;
    safeTxHash: Hex;
    policyDigest: string;
    planDigest: string;
    safeChanges: string[];
    risks: string[];
    approveCommand: string;
  };
  untrusted: { note: Untrusted<string> };
  securitySignals: SecuritySignal[];
};

/** Declarative pipeline: encodes calls, checks policy & risks, computes digests & planDigest. */
export function prepareIntentPlan(
  intent: Intent, policyPath?: string,
): DomainResult<PreparedPlan> {
  const chainId = chainIdOf(intent.chain);
  const encoded = intent.calls.map((c) => ({ ...encodeIntentCall(c, intent.safe),
    method: null, args: null }));
  const packed = toSafeTx(encoded, encoded.length === 1 ? null : DEFAULT_MULTISEND);
  const policy = activePolicy(policyPath);
  if (policy !== null) {
    const violations = evaluatePolicy(policy, {
      chain: intent.chain, safe: intent.safe, tx: packed, trusted: [],
    });
    if (violations.length > 0) {
      return err(new CliError('refused', [`Policy violation (${policy.path}):`,
        ...violations.map((v) => `  - ${v}`)], { data: { policy: policy.path, violations } }));
    }
  }
  const policyDigest = policyDigestOf(policy?.path);
  const digests = safeTxDigests(
    { ...packed, nonce: intent.nonce }, intent.safe, chainId, intent.version,
  );
  const planDigest = createHash('sha256')
    .update(`${chainId}:${intent.safe}:${intent.nonce}:${digests.safeTxHash}:${policyDigest}`)
    .digest('hex');
  const changes = safeChanges(packed, intent.safe, []);
  const foundRisks = [...risks(packed), ...adminRisks(packed)];
  const securitySignals = collectSecuritySignals([['intent.note', intent.note]]);
  const approveCommand = `safe tx approve-plan --chain ${intent.chain} --safe ${intent.safe} ` +
    `--hash ${digests.safeTxHash} --nonce ${intent.nonce}` +
    (policyDigest === 'none' ? '' : ` --policy-digest ${policyDigest}`);
  return ok({
    trusted: {
      chain: intent.chain, chainId, safe: intent.safe, nonce: String(intent.nonce),
      callCount: intent.calls.length,
      tx: { to: packed.to, value: String(packed.value), data: packed.data,
        operation: packed.operation },
      ...digests, policyDigest, planDigest, safeChanges: changes, risks: foundRisks,
      approveCommand,
    },
    untrusted: { note: asUntrusted(intent.note) },
    securitySignals,
  });
}

function readIntentSource(path: string): string {
  if (path === '-') return readFileSync(0, 'utf8');
  return readFileSync(path, 'utf8');
}

function prepare(values: Values): Promise<Result> {
  const source = readIntentSource(String(values.intent));
  const intent = unwrapResult(parseIntent(source));
  const policyPath = typeof values.policy === 'string' ? values.policy : undefined;
  const plan = unwrapResult(prepareIntentPlan(intent, policyPath));
  const t = plan.trusted;
  const text = [
    `Prepared Safe plan on ${t.chain} (${t.chainId}) for ${t.safe} (nonce ${t.nonce}, ` +
      `${t.callCount} call(s))`,
    `safeTxHash: ${t.safeTxHash}`,
    `domainHash: ${t.domainHash}`,
    `messageHash: ${t.messageHash}`,
    `planDigest: ${t.planDigest}`,
    `Approve: ${t.approveCommand}`,
  ];
  return Promise.resolve({ data: plan, text });
}

export const PREPARE: Command = {
  name: 'prepare', writes: false, options: OPTIONS, run: prepare,
  summary: 'Declarative JSON/YAML intent pipeline: build calls, pack MultiSend, check policy ' +
    'and risks, and output a ready-to-approve dry-run plan.',
};
