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

const LABELS_MAX = 500;
const LABELS_BYTES_MAX = 128 * 1024;
const LABEL_RE = /^[\x20-\x7e]{1,80}$/;

const labelsPath = () => join(dirname(configPath()), 'labels.json');

function validateLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!LABEL_RE.test(trimmed)) {
    throw new CliError('usage', '--name must be 1 to 80 printable ASCII characters');
  }
  return trimmed;
}

function readJsonFile(path: string): Record<string, unknown> {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > LABELS_BYTES_MAX) {
    throw new CliError('usage', `${path}: invalid or oversized labels file`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new CliError('usage', `${path}: not valid JSON`);
  }
  if (!isObject(parsed)) throw new CliError('usage', `${path}: expected a JSON object`);
  return parsed;
}

/** Reads the local trusted address book; returns {} if the file does not exist. */
export function loadLabels(): Record<string, string> {
  const path = labelsPath();
  if (!existsSync(path)) return {};
  const parsed = readJsonFile(path);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!isAddress(k, { strict: false }) || typeof v !== 'string' || !LABEL_RE.test(v)) {
      throw new CliError('usage', `${path}: invalid entry for "${k}"`);
    }
    out[getAddress(k)] = v;
  }
  return out;
}

function saveLabels(labels: Record<string, string>): string {
  const path = labelsPath();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.labels.json.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(labels, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw new CliError('usage', `cannot write ${path}: ${
      error instanceof Error ? error.message : String(error)}`);
  }
  return path;
}

/** Returns " [local: <name>]" when addr is in the local trusted address book, else "". */
export function labelTag(addr: Address): string {
  try {
    const name = loadLabels()[getAddress(addr)];
    return name === undefined ? '' : ` [local: ${name}]`;
  } catch {
    return '';
  }
}

function labelSet(values: Values): Promise<Result> {
  const addr = address(values, 'address');
  const name = validateLabel(given(values, 'name') ?? '');
  const labels = loadLabels();
  if (!Object.hasOwn(labels, addr) && Object.keys(labels).length >= LABELS_MAX) {
    throw new CliError('refused', `labels book reached LABELS_MAX = ${LABELS_MAX}`);
  }
  labels[addr] = name;
  const path = saveLabels(labels);
  return Promise.resolve({
    data: { path, address: addr, name },
    text: [`Saved local label: ${addr} -> ${name} (${path})`],
  });
}

function labelRemove(values: Values): Promise<Result> {
  const addr = address(values, 'address');
  const labels = loadLabels();
  if (!Object.hasOwn(labels, addr)) {
    throw new CliError('refused', `no local label saved for ${addr}`);
  }
  const rest = Object.fromEntries(Object.entries(labels).filter(([k]) => k !== addr));
  const path = saveLabels(rest);
  return Promise.resolve({
    data: { path, address: addr, removed: true },
    text: [`Removed local label for ${addr} (${path})`],
  });
}

function labelList(): Promise<Result> {
  const labels = loadLabels();
  const entries = Object.entries(labels).toSorted(([a], [b]) => a.localeCompare(b));
  const text = entries.length === 0 ? ['No local labels saved.']
    : [`${entries.length} local label(s):`, ...entries.map(([a, n]) => `  ${a}  ${n}`)];
  return Promise.resolve({ data: { path: labelsPath(), labels }, text });
}

const LABEL_SET: Command = {
  name: 'label set', writes: false, run: labelSet,
  summary: 'Save a local trusted label for an address (separate from untrusted API metadata).',
  options: {
    address: { type: 'string', required: true, description: 'The address to label.' },
    name: { type: 'string', required: true, description: 'The local label (1 to 80 ASCII chars).' },
  },
};

const LABEL_REMOVE: Command = {
  name: 'label remove', writes: false, run: labelRemove,
  summary: 'Remove a local label from the trusted address book.',
  options: {
    address: { type: 'string', required: true, description: 'The address to remove.' },
  },
};

const LABEL_LIST: Command = {
  name: 'label list', writes: false, run: labelList,
  summary: 'List all local trusted address labels.',
  options: {},
};

export const LABEL_COMMANDS: Command[] = [LABEL_SET, LABEL_REMOVE, LABEL_LIST];
