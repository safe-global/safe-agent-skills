import { getAddress, isAddress } from 'viem';
import { verifyAndStoreApiKey } from './auth-web.ts';
import { configForInit, saveConfig } from './config.ts';
import { readFleetJson } from './mcp-ui.ts';
import type { McpRunner } from './mcp-ui.ts';
import { isObject } from './rpc.ts';

export const ONBOARD_ACTION_NAME = 'safe_onboard_action';

export const ONBOARD_ACTION_SCHEMA = {
  type: 'object' as const,
  properties: {
    action: {
      type: 'string',
      enum: ['save_auth', 'import_clipboard', 'save_safe', 'new_proposer'],
      description: 'Onboarding action triggered by the human inside the MCP App UI.',
    },
    apiKey: { type: 'string', description: 'Safe API key for save_auth.' },
    storage: { type: 'string', description: 'Storage backend: keychain, onepassword, or config.' },
    target: { type: 'string', description: 'Keychain account name or 1Password Vault/Title.' },
    safe: { type: 'string', description: 'Safe address (0x...).' },
    chain: { type: 'string', description: 'Chain slug (e.g. base, eth, sep).' },
    name: { type: 'string', description: 'Optional profile name for save_safe.' },
  },
  required: ['action'],
  additionalProperties: false as const,
};

type OnboardOutcome = {
  isError: boolean;
  text: string;
  structuredContent: Record<string, unknown>;
};

const CHAIN_RE = /^[a-z0-9_-]{1,24}$/;
const PROFILE_RE = /^[A-Za-z0-9_-]{1,32}$/;

const strOpt = (raw: Record<string, unknown>, key: string) =>
  (typeof raw[key] === 'string' ? raw[key].trim() : '');

function fail(message: string): OnboardOutcome {
  const body = { ok: false, error: message };
  return { isError: true, text: JSON.stringify(body), structuredContent: body };
}

function succeed(body: Record<string, unknown>): OnboardOutcome {
  return { isError: false, text: JSON.stringify(body), structuredContent: body };
}

function parseJsonObj(raw: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(raw);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

async function fleetObj(runner: McpRunner): Promise<Record<string, unknown>> {
  return parseJsonObj(await readFleetJson(runner)) ?? {};
}

async function handleSaveAuth(
  rawArgs: Record<string, unknown>, runner: McpRunner,
): Promise<OnboardOutcome> {
  const res = await verifyAndStoreApiKey(rawArgs);
  if (!res.ok) return fail(res.error);
  return succeed({ ok: true, message: res.message, ...res.result, fleet: await fleetObj(runner) });
}

async function handleClipboard(runner: McpRunner): Promise<OnboardOutcome> {
  const run = await runner(['init', '--from-clipboard', '--json']);
  const parsed = parseJsonObj(run.stdout);
  if (run.code !== 0) {
    const errObj = parsed && isObject(parsed.error) ? parsed.error : null;
    const msg = typeof errObj?.message === 'string'
      ? errObj.message : (run.stderr.trim() || 'clipboard import failed');
    return fail(msg);
  }
  return succeed({ ok: true, ...(parsed ?? {}), fleet: await fleetObj(runner) });
}

async function handleSaveSafe(
  rawArgs: Record<string, unknown>, runner: McpRunner,
): Promise<OnboardOutcome> {
  const rawSafe = strOpt(rawArgs, 'safe');
  if (!isAddress(rawSafe, { strict: false })) return fail('enter a valid 0x Safe address');
  const safe = getAddress(rawSafe);
  const existing = configForInit().config;
  saveConfig({ ...existing, safe });
  const label = strOpt(rawArgs, 'name') || strOpt(rawArgs, 'chain') || 'default';
  if (PROFILE_RE.test(label)) {
    await runner(['profile', 'add', '--name', label, '--safe', safe, '--yes', '--json']);
    await runner(['profile', 'use', '--name', label, '--yes', '--json']);
  }
  return succeed({ ok: true, safe, profile: label, fleet: await fleetObj(runner) });
}

type ProposerReq = {
  storage: 'keychain' | 'onepassword';
  target: string;
  chain: string;
  safe: string;
};

function parseProposerArgs(rawArgs: Record<string, unknown>): ProposerReq | string {
  const storage = strOpt(rawArgs, 'storage');
  if (storage !== 'keychain' && storage !== 'onepassword') {
    return 'storage must be keychain or onepassword';
  }
  const target = strOpt(rawArgs, 'target');
  const chain = strOpt(rawArgs, 'chain');
  const rawSafe = strOpt(rawArgs, 'safe');
  if (target === '') return 'enter a vault target name';
  if (!CHAIN_RE.test(chain) || !isAddress(rawSafe, { strict: false })) {
    return 'valid chain and Safe address are required';
  }
  return { storage, target, chain, safe: getAddress(rawSafe) };
}

function readRunnerError(parsed: Record<string, unknown> | null, stderr: string, fallback: string) {
  const errObj = parsed && isObject(parsed.error) ? parsed.error : null;
  return typeof errObj?.message === 'string' ? errObj.message : (stderr.trim() || fallback);
}

function readDelegateAddr(parsed: Record<string, unknown> | null): string {
  const data = parsed && isObject(parsed.data) ? parsed.data : null;
  if (typeof data?.address === 'string') return data.address;
  return typeof data?.delegate === 'string' ? data.delegate : '';
}

async function handleNewProposer(
  rawArgs: Record<string, unknown>, runner: McpRunner,
): Promise<OnboardOutcome> {
  const req = parseProposerArgs(rawArgs);
  if (typeof req === 'string') return fail(req);
  const flag = req.storage === 'keychain' ? '--keychain' : '--onepassword';
  const run = await runner(['proposer', 'new-key', flag, req.target, '--yes', '--json']);
  const parsed = parseJsonObj(run.stdout);
  const delegate = readDelegateAddr(parsed);
  if (run.code !== 0 || delegate === '') {
    return fail(readRunnerError(parsed, run.stderr, 'proposer key creation failed'));
  }
  const safeParam = encodeURIComponent(`${req.chain}:${req.safe}`);
  const walletSettingsUrl = `https://app.safe.global/settings/setup?safe=${safeParam}`;
  return succeed({ ok: true, delegate, ...req, walletSettingsUrl });
}

/** Dispatches human-triggered in-chat onboarding actions from the MCP App UI. */
export async function runOnboardAction(
  rawArgs: Record<string, unknown>, runner: McpRunner,
): Promise<OnboardOutcome> {
  const action = strOpt(rawArgs, 'action');
  if (action === 'save_auth') return handleSaveAuth(rawArgs, runner);
  if (action === 'import_clipboard') return handleClipboard(runner);
  if (action === 'save_safe') return handleSaveSafe(rawArgs, runner);
  if (action === 'new_proposer') return handleNewProposer(rawArgs, runner);
  return fail(`unknown onboarding action: "${action}"`);
}
