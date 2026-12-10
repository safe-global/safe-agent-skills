import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync }
  from 'node:fs';
import { dirname, join } from 'node:path';
import { getAddress, isAddress } from 'viem';
import type { Address } from 'viem';
import type { Command, Result, Values } from './cli.ts';
import { configPath } from './config.ts';
import { CliError } from './errors.ts';
import { given } from './propose.ts';
import { isObject } from './rpc.ts';
import { address } from './simulate.ts';

type ProfileEntry = { safe: Address; description?: string };
type ProfileStore = { active: string | null; profiles: Record<string, ProfileEntry> };

const PROFILES_MAX = 100;
const PROFILES_BYTES_MAX = 64 * 1024;
const NAME_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const DESC_RE = /^[\x20-\x7e]{1,120}$/;

const profilesPath = () => join(dirname(configPath()), 'profiles.json');

function checkName(raw: string): string {
  if (!NAME_RE.test(raw)) {
    throw new CliError('usage', '--name must be 1 to 40 letters, digits, hyphens, or underscores');
  }
  return raw;
}

function parseDescription(desc: unknown, name: string, path: string): string | undefined {
  if (desc === undefined) return undefined;
  if (typeof desc !== 'string' || !DESC_RE.test(desc)) {
    throw new CliError('usage', `${path}: invalid description for profile "${name}"`);
  }
  return desc;
}

function parseProfileEntry(name: string, raw: unknown, path: string): ProfileEntry {
  if (!NAME_RE.test(name) || !isObject(raw) || typeof raw.safe !== 'string' ||
    !isAddress(raw.safe, { strict: false })) {
    throw new CliError('usage', `${path}: invalid profile "${name}"`);
  }
  const desc = parseDescription(raw.description, name, path);
  return { safe: getAddress(raw.safe), ...(desc === undefined ? {} : { description: desc }) };
}

function readProfilesJson(path: string): Record<string, unknown> {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > PROFILES_BYTES_MAX) {
    throw new CliError('usage', `${path}: invalid or oversized profiles file`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new CliError('usage', `${path}: not valid JSON`);
  }
  if (!isObject(parsed) || !isObject(parsed.profiles)) {
    throw new CliError('usage', `${path}: expected { active, profiles }`);
  }
  return parsed;
}

function loadStore(): ProfileStore {
  const path = profilesPath();
  if (!existsSync(path)) return { active: null, profiles: {} };
  const parsed = readProfilesJson(path);
  const active = parsed.active ?? null;
  if (active !== null && typeof active !== 'string') {
    throw new CliError('usage', `${path}: active must be a string or null`);
  }
  const profiles: Record<string, ProfileEntry> = {};
  for (const [name, entry] of Object.entries(parsed.profiles as Record<string, unknown>)) {
    profiles[name] = parseProfileEntry(name, entry, path);
  }
  return { active, profiles };
}

function saveStore(store: ProfileStore): string {
  const path = profilesPath();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.profiles.json.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw new CliError('usage', `cannot write ${path}: ${
      error instanceof Error ? error.message : String(error)}`);
  }
  return path;
}

/** Active profile Safe from SAFE_PROFILE env or profiles.json, else null. */
export function activeProfileSafe(): { name: string; safe: Address } | null {
  const envName = process.env.SAFE_PROFILE;
  if (envName !== undefined && envName !== '') {
    const store = loadStore();
    const entry = store.profiles[envName];
    if (entry === undefined) {
      throw new CliError('usage', `SAFE_PROFILE="${envName}" is not a saved profile`);
    }
    return { name: envName, safe: entry.safe };
  }
  if (!existsSync(profilesPath())) return null;
  const store = loadStore();
  if (store.active === null) return null;
  const entry = store.profiles[store.active];
  return entry === undefined ? null : { name: store.active, safe: entry.safe };
}

function profileAdd(values: Values): Promise<Result> {
  const name = checkName(given(values, 'name') ?? '');
  const safe = address(values, 'safe');
  const desc = given(values, 'description');
  if (desc !== undefined && !DESC_RE.test(desc)) {
    throw new CliError('usage', '--description must be 1 to 120 printable ASCII characters');
  }
  const store = loadStore();
  if (!Object.hasOwn(store.profiles, name) && Object.keys(store.profiles).length >= PROFILES_MAX) {
    throw new CliError('refused', `profiles reached PROFILES_MAX = ${PROFILES_MAX}`);
  }
  store.profiles[name] = { safe, ...(desc === undefined ? {} : { description: desc }) };
  const path = saveStore(store);
  return Promise.resolve({
    data: { path, name, safe, description: desc ?? null },
    text: [`Saved profile "${name}" -> ${safe} (${path})`],
  });
}

function profileUse(values: Values): Promise<Result> {
  const nameRaw = given(values, 'name');
  const clear = values.clear === true;
  if ((nameRaw !== undefined) === clear) {
    throw new CliError('usage', 'give either --name <profile> or --clear');
  }
  const store = loadStore();
  if (clear) {
    store.active = null;
    const path = saveStore(store);
    return Promise.resolve({ data: { path, active: null }, text: ['Cleared active profile.'] });
  }
  const name = checkName(nameRaw ?? '');
  const entry = store.profiles[name];
  if (entry === undefined) throw new CliError('refused', `unknown profile "${name}"`);
  store.active = name;
  const path = saveStore(store);
  return Promise.resolve({
    data: { path, active: name, safe: entry.safe },
    text: [`Active profile set to "${name}" (${entry.safe}).`],
  });
}

function profileRemove(values: Values): Promise<Result> {
  const name = checkName(given(values, 'name') ?? '');
  const store = loadStore();
  if (!Object.hasOwn(store.profiles, name)) {
    throw new CliError('refused', `unknown profile "${name}"`);
  }
  const rest = Object.fromEntries(Object.entries(store.profiles).filter(([k]) => k !== name));
  store.profiles = rest;
  if (store.active === name) store.active = null;
  const path = saveStore(store);
  return Promise.resolve({
    data: { path, removed: name, active: store.active },
    text: [`Removed profile "${name}".`],
  });
}

function profileList(): Promise<Result> {
  const store = loadStore();
  const entries = Object.entries(store.profiles).toSorted(([a], [b]) => a.localeCompare(b));
  const text = entries.length === 0 ? ['No profiles saved.']
    : [`${entries.length} profile(s):`, ...entries.map(([name, p]) => {
      const mark = store.active === name ? '* ' : '  ';
      const desc = p.description === undefined ? '' : ` — ${p.description}`;
      return `${mark}${name}: ${p.safe}${desc}`;
    })];
  return Promise.resolve({ data: { path: profilesPath(), ...store }, text });
}

const PROFILE_ADD: Command = {
  name: 'profile add', writes: false, run: profileAdd,
  summary: 'Add or update a named Safe profile for read-only commands.',
  options: {
    name: { type: 'string', required: true, description: 'Profile name (letters, digits, _, -).' },
    safe: { type: 'string', required: true, description: 'The Safe address.' },
    description: { type: 'string', description: 'Optional description.' },
  },
};

const PROFILE_USE: Command = {
  name: 'profile use', writes: false, run: profileUse,
  summary: 'Set or clear the active Safe profile.',
  options: {
    name: { type: 'string', description: 'Activate this saved profile.' },
    clear: { type: 'boolean', description: 'Clear the active profile.' },
  },
};

const PROFILE_REMOVE: Command = {
  name: 'profile remove', writes: false, run: profileRemove,
  summary: 'Remove a saved Safe profile.',
  options: {
    name: { type: 'string', required: true, description: 'Profile name to remove.' },
  },
};

const PROFILE_LIST: Command = {
  name: 'profile list', writes: false, run: profileList,
  summary: 'List all saved Safe profiles and the active profile.',
  options: {},
};

export const PROFILE_COMMANDS: Command[] = [PROFILE_ADD, PROFILE_USE, PROFILE_REMOVE, PROFILE_LIST];
