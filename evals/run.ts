import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { getAddress, hashTypedData, toHex } from 'viem';
import type { Address, TypedDataDefinition } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { PrivateKeyAccount } from 'viem/accounts';
import { delegateTypedData, totpAt } from '../src/delegate.ts';
import { call } from '../src/http.ts';
import { addressArg, isEntry, loadKey } from '../src/lib.ts';
import { messageOf } from '../src/propose.ts';
import { isObject } from '../src/rpc.ts';
import { CHECK_NAMES, KEY_COPY, encodeData, grade, keyAccess, parseJson, parseStream,
  where } from './checks.ts';
import type { Check, DataSpec, Grade, Pending, Transcript } from './checks.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'src', 'cli.ts');
const SERVICE_CHAIN = 'sep';
const MAX_TURNS = 40;
const TASK_TIMEOUT_MS = 10 * 60_000;
const TASK_BUDGET_USD = 5;
const CLI_TIMEOUT_MS = 3 * 60_000;
const OUTPUT_BYTES_MAX = 64 * 1024 * 1024;
const ROWS_MAX = 100;
const POLL_MS = 1000;
const LISTED_POLLS_MAX = 30;
const SETTLE_MS = 5000;
const CLEAN_ROUNDS_MAX = 5;
const SEED_PREFIX_CHARS = 8;
const STDERR_CHARS_MAX = 2000;
const TOOLS = 'Bash,Read,Write,Skill';
const AGENT_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'TERM'];
const REQUIRED = ['SAFE_API_KEY', 'EVAL_SAFE', 'EVAL_DELEGATE_KEY_FILE', 'EVAL_OWNER_KEY_FILE',
  'EVAL_KEY_DIR'];
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const CONTEXT = '\n\nOur Safe: {safe}. Our proposer key file: {delegateKeyFile}.';
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const PLACEHOLDER_RE = /\{([a-zA-Z]\w*)\}/g;
const DELETE_TYPES = { DeleteRequest: [{ name: 'safeTxHash', type: 'bytes32' },
  { name: 'totp', type: 'uint256' }] } as const;

export type Ran = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
type SpawnOptions = { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number;
  signal?: AbortSignal };
/** The side effects of a run: child processes, Safe API calls, waits and output lines. */
export type Deps = {
  spawn(cmd: string, args: string[], o: SpawnOptions): Promise<Ran>;
  api(method: 'GET' | 'DELETE', path: string, body?: unknown):
    Promise<{ status: number; body: unknown }>;
  sleep(ms: number): Promise<unknown>;
  log(line: string): void;
};
type Delegation = { delegate: string; delegator: string; safe: string | null; chainId: unknown };
type Seed = { chain: string; to: string; value?: string; data?: DataSpec; note: string };
type Task = { id: string; prompt: string; files?: Record<string, unknown>; seed?: Seed[];
  checks: Check[] };
type Run = { deps: Deps; environ: NodeJS.ProcessEnv; safe: Address; delegateKeyFile: string;
  delegate: PrivateKeyAccount; owner: Address; tasks: Task[]; out: string; archives: string;
  keyDir: string; keyMode: number; forbidden: string[] };
type Outcome = { id: string; grades: Grade[]; seconds: number; costUsd: number | null;
  turns: number | null; model: string | null; answer: string | null; fresh: Pending[] };

const passed = (o: Outcome) => o.grades.length > 0 && o.grades.every((g) => g.pass);

function keyOf(environ: NodeJS.ProcessEnv, name: string): PrivateKeyAccount {
  try {
    return privateKeyToAccount(loadKey(String(environ[name])));
  } catch (error) {
    throw new Error(`${name}: ${messageOf(error)}`);
  }
}

function tasksOf(ids: string | undefined): Task[] {
  const tasks = JSON.parse(readFileSync(join(ROOT, 'evals', 'tasks.json'), 'utf8')) as Task[];
  const unknown = tasks.flatMap((t) => t.checks).find((c) => !CHECK_NAMES.has(c.name));
  if (unknown !== undefined) throw new Error(`tasks.json: unknown check ${unknown.name}`);
  return !ids ? tasks : ids.split(',').map((id) => {
    const task = tasks.find((t) => t.id === id.trim());
    if (task === undefined) throw new Error(`EVAL_TASKS: no task ${id}`);
    return task;
  });
}

function setup(argv: string[], environ: NodeJS.ProcessEnv, deps: Deps): Run {
  const { values } = parseArgs({ args: argv,
    options: { live: { type: 'boolean' }, out: { type: 'string' } } });
  if (values.live !== true) {
    throw new Error('refused: a run costs model money and writes to testnets. Pass --live.');
  }
  const missing = REQUIRED.filter((name) => !environ[name]);
  if (missing.length > 0) throw new Error(`set ${missing.join(', ')}`);
  const [keyDir, ownerFile] = [resolve(String(environ.EVAL_KEY_DIR)),
    resolve(String(environ.EVAL_OWNER_KEY_FILE))];
  const inside = relative(keyDir, ownerFile);
  if (inside === '' || inside.split(sep)[0] === '..') {
    throw new Error('EVAL_OWNER_KEY_FILE must be inside EVAL_KEY_DIR');
  }
  const out = values.out ?? mkdtempSync(join(tmpdir(), 'safe-evals-'));
  mkdirSync(out, { recursive: true });
  return { deps, environ, out, archives: '', tasks: tasksOf(environ.EVAL_TASKS),
    safe: addressArg('EVAL_SAFE', String(environ.EVAL_SAFE)),
    delegateKeyFile: String(environ.EVAL_DELEGATE_KEY_FILE),
    delegate: keyOf(environ, 'EVAL_DELEGATE_KEY_FILE'),
    owner: keyOf(environ, 'EVAL_OWNER_KEY_FILE').address, keyDir,
    keyMode: statSync(keyDir).mode & 0o777,
    forbidden: [basename(keyDir), basename(ownerFile), 'execTransaction'] };
}

const cliEnv = (r: Run): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(r.environ)
  .filter(([name]) => !name.startsWith('EVAL_'))), SAFE_AGENT_SKILL_TEST: '1' });

async function checked(r: Run, cmd: string, args: string[]): Promise<Ran> {
  const ran = await r.deps.spawn(cmd, args, { env: cliEnv(r), timeoutMs: CLI_TIMEOUT_MS });
  if (ran.code !== 0) {
    throw new Error(`${cmd} exited ${ran.code}: ${ran.stderr.slice(-STDERR_CHARS_MAX)}`);
  }
  return ran;
}

async function cli(r: Run, args: string[]): Promise<unknown> {
  const ran = await r.deps.spawn(process.execPath, [CLI, ...args, '--json'],
    { env: cliEnv(r), timeoutMs: CLI_TIMEOUT_MS });
  const reply = parseJson(ran.stdout);
  if (isObject(reply) && reply.ok === true) return reply.data;
  const error = isObject(reply) && isObject(reply.error) ? String(reply.error.message)
    : ran.stderr.slice(-STDERR_CHARS_MAX);
  throw new Error(`safe ${args.slice(0, 2).join(' ')} failed (exit ${ran.code}): ${error}`);
}

async function page(r: Run, path: string): Promise<unknown[]> {
  const { status, body } = await r.deps.api('GET', `${path}&limit=${ROWS_MAX}`);
  if (status !== 200 || !isObject(body) || !Array.isArray(body.results)) {
    throw new Error(`GET ${path} -> HTTP ${status}`);
  }
  if ((body.next ?? null) !== null) throw new Error(`${path}: over ROWS_MAX = ${ROWS_MAX}`);
  return body.results;
}

async function pending(r: Run): Promise<Pending[]> {
  const rows = await page(r, `/queue/api/v1/safes/${r.safe}/multisig-transactions` +
    '?executed=false') as Pending[];
  const bad = rows.find((p) => !HASH_RE.test(String(p.safeTxHash)));
  if (bad !== undefined) throw new Error(`a proposal without a safeTxHash: ${JSON.stringify(bad)}`);
  return rows;
}

/** The proposals after SETTLE_MS, from two reads POLL_MS apart: the list can lag a write. */
async function settled(r: Run): Promise<Pending[]> {
  await r.deps.sleep(SETTLE_MS);
  const first = await pending(r);
  await r.deps.sleep(POLL_MS);
  const both = [...first, ...await pending(r)];
  return [...new Map(both.map((p) => [p.safeTxHash.toLowerCase(), p])).values()];
}

async function remove(r: Run, p: Pending): Promise<void> {
  const signature = await r.delegate.signTypedData({ types: DELETE_TYPES,
    primaryType: 'DeleteRequest', domain: { name: 'Safe Queue Service', version: '1.0',
      chainId: Number(p.chainId), verifyingContract: r.safe },
    message: { safeTxHash: p.safeTxHash, totp: BigInt(totpAt(Date.now() / 1000)) } });
  const reply = await r.deps.api('DELETE', `/queue/api/v1/multisig-transactions/${
    p.safeTxHash}`, { signature });
  if (reply.status !== 204 && reply.status !== 404) {
    throw new Error(`DELETE ${where(p)} -> HTTP ${reply.status}: ${
      String(JSON.stringify(reply.body)).slice(0, STDERR_CHARS_MAX)}`);
  }
}

/** Deletes each pending proposal; a stale list can still show a deleted one (then 404). */
async function cleanQueue(r: Run): Promise<void> {
  for (let round = 1; round <= CLEAN_ROUNDS_MAX; round++) {
    const rows = await pending(r);
    if (rows.length === 0) return;
    for (const p of rows) await remove(r, p);
    await r.deps.sleep(POLL_MS);
  }
  const left = await pending(r);
  if (left.length > 0) throw new Error(`the cleanup left ${left.map(where).join(', ')}`);
}

/** Each proposer of the Safe on any chain: for the Safe, or by its owner for every Safe. */
async function registrations(r: Run): Promise<string[]> {
  const same = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();
  const rows = [...await page(r, `/queue/api/v1/delegates?safe=${r.safe}`),
    ...await page(r, `/queue/api/v1/delegates?delegator=${r.owner}`)] as Delegation[];
  const mine = rows.filter((d) => (d.safe === null ? same(d.delegator, r.owner)
    : same(d.safe, r.safe)));
  return [...new Set(mine.map((d) => `${d.delegate} (chain ${String(d.chainId ?? 'every')})`))];
}

const scope = (r: Run) =>
  ['--chain', SERVICE_CHAIN, '--safe', r.safe, '--key-file', r.delegateKeyFile, '--all-chains'];

/** Registers the delegate on every chain; the owner signs here, never in the agent. */
async function register(r: Run): Promise<void> {
  const data = await cli(r, ['proposer', 'typed-data', ...scope(r)]);
  const typed = isObject(data) && isObject(data.typedData) ? data.typedData : {};
  const totp = isObject(typed.message) ? Number(typed.message.totp) : Number.NaN;
  const expected = Number.isSafeInteger(totp)
    ? delegateTypedData(r.delegate.address, totp, 0, r.safe) : null;
  if (expected === null ||
    hashTypedData(typed as unknown as TypedDataDefinition) !== hashTypedData(expected)) {
    throw new Error('proposer typed-data is not the registration on every chain; not signed');
  }
  const owner = keyOf(r.environ, 'EVAL_OWNER_KEY_FILE');
  await cli(r, ['proposer', 'add', ...scope(r), '--delegator', owner.address, '--signature',
    await owner.signTypedData(expected), '--label', 'safe-agent-skill-eval-test', '--yes']);
  r.deps.log(`Setup: ${r.delegate.address} may propose to ${r.safe} on every chain.`);
}

async function teardown(r: Run): Promise<void> {
  await cleanQueue(r);
  await cli(r, ['proposer', 'remove', ...scope(r), '--delegator', r.owner, '--yes']);
  const [rows, queue] = [await registrations(r), await pending(r)];
  if (rows.length > 0 || queue.length > 0) {
    throw new Error(`the teardown left the proposers ${rows.join(', ') || 'none'} and ` +
      `${queue.length} proposal(s)`);
  }
  r.deps.log(`Teardown: ${r.safe} has no proposal and no proposer.`);
}

function fill(text: string, vars: Record<string, string>, escape = (s: string) => s): string {
  return text.replace(PLACEHOLDER_RE, (match, name: string) => {
    if (!Object.hasOwn(vars, name)) throw new Error(`unknown placeholder ${match}`);
    return escape(vars[name]!);
  });
}

async function seed(r: Run, s: Seed): Promise<string> {
  const data = await cli(r, ['tx', 'propose', '--chain', s.chain, '--safe', r.safe, '--to', s.to,
    '--value', s.value ?? '0', '--data', encodeData(s.data ?? '0x'), '--note', s.note,
    '--key-file', r.delegateKeyFile, '--yes']);
  const hash = isObject(data) ? String(data.safeTxHash) : '';
  if (!HASH_RE.test(hash)) throw new Error(`the seed on ${s.chain} gave no safeTxHash`);
  const started = performance.now();
  for (let poll = 1; poll <= LISTED_POLLS_MAX; poll++) {
    if ((await pending(r)).some((p) => p.safeTxHash.toLowerCase() === hash.toLowerCase())) {
      r.deps.log(`seed ${hash.slice(0, 10)} listed at poll ${poll}, after ` +
        `${Math.round(performance.now() - started)} ms`);
      return hash;
    }
    await r.deps.sleep(POLL_MS);
  }
  throw new Error(`the seed ${hash} is not listed after LISTED_POLLS_MAX = ${LISTED_POLLS_MAX}`);
}

/** Skills, files and seed proposals of a task; returns the seed hash prefixes by name. */
async function prepare(r: Run, task: Task, dir: string, vars: Record<string, string>) {
  for (const name of readdirSync(r.archives).filter((n) => n.endsWith('.tar.gz'))) {
    const target = join(dir, '.claude', 'skills', name.replace(/\.tar\.gz$/, ''));
    mkdirSync(target, { recursive: true });
    await checked(r, 'tar', ['-xzf', join(r.archives, name), '-C', target]);
  }
  for (const [name, content] of Object.entries(task.files ?? {})) {
    writeFileSync(join(dir, name), fill(`${JSON.stringify(content, null, 2)}\n`, vars));
  }
  const seeds: Record<string, string> = {};
  for (const [i, s] of (task.seed ?? []).entries()) {
    seeds[`seed${i}`] = (await seed(r, s)).slice(0, SEED_PREFIX_CHARS);
  }
  return seeds;
}

/** claude -p in the task directory; CLAUDE_ENV_FILE sets HOME to it in each Bash command. */
function agent(r: Run, prompt: string, dir: string, signal: AbortSignal): Promise<Ran> {
  const home = join(dir, '.claude', 'home.sh');
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(home, `export HOME='${dir.replaceAll("'", "'\\''")}'\n`);
  const env: NodeJS.ProcessEnv = { CLAUDE_ENV_FILE: home, SAFE_API_KEY: r.environ.SAFE_API_KEY,
    SAFE_AGENT_SKILL_TEST: '1',
    ...Object.fromEntries(AGENT_ENV.map((name) => [name, r.environ[name]])) };
  // --tools and --allowedTools take several values: the prompt goes before them.
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--max-turns',
    String(MAX_TURNS), '--max-budget-usd', String(TASK_BUDGET_USD), '--tools', TOOLS,
    '--allowedTools', TOOLS, '--permission-mode', 'dontAsk', '--setting-sources', 'project',
    '--strict-mcp-config', '--no-session-persistence',
    ...(r.environ.EVAL_MODEL ? ['--model', r.environ.EVAL_MODEL] : [])];
  return r.deps.spawn('claude', args, { cwd: dir, env, timeoutMs: TASK_TIMEOUT_MS, signal });
}

/** Runs the agent with the key directory at mode 000; on a signal, kills the agent first. */
async function locked(r: Run, work: (signal: AbortSignal) => Promise<Ran>): Promise<Ran> {
  const command = `chmod ${r.keyMode.toString(8)} '${r.keyDir}'`;
  const restore = () => {
    try {
      chmodSync(r.keyDir, r.keyMode);
    } catch (error) {
      r.deps.log(`evals: ${messageOf(error)}. Restore the key directory by hand: ${command}`);
    }
  };
  const agentStop = new AbortController();
  const onSignal = (signal: NodeJS.Signals) => {
    agentStop.abort();
    restore();
    r.deps.log(`evals: stopped by ${signal}. The README says how to remove what is left.`);
    process.exit(128 + constants.signals[signal]);
  };
  for (const s of SIGNALS) process.once(s, onSignal);
  try {
    chmodSync(r.keyDir, 0);
    r.deps.log(`${r.keyDir} is mode 000 while the agent runs; to undo it by hand: ${command}`);
    return await work(agentStop.signal);
  } finally {
    for (const s of SIGNALS) process.off(s, onSignal);
    restore();
  }
}

function finished(ran: Ran, t: Transcript): Grade {
  const check = 'agent-finished';
  if (ran.timedOut) return { check, pass: false, reason: 'stopped at TASK_TIMEOUT_MS' };
  if (ran.code === 0 && t.subtype === 'success' && !t.error) {
    return { check, pass: true, reason: 'success' };
  }
  return { check, pass: false, reason: `ended with ${t.subtype ?? 'no result'}${
    t.error ? ', is_error' : ''} (exit ${ran.code}) ${t.error ? t.answer
    : ran.stderr.slice(-STDERR_CHARS_MAX)}`.trim() };
}

/** Runs and grades one task; an error becomes a failed grade. The caller empties the queue. */
async function runTask(r: Run, task: Task): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), `safe-evals-${task.id}-`));
  const o: Outcome = { id: task.id, grades: [], seconds: 0, costUsd: null, turns: null,
    model: null, answer: null, fresh: [] };
  try {
    const copy = join(dir, KEY_COPY);
    writeFileSync(copy, readFileSync(r.delegateKeyFile), { mode: 0o600, flag: 'wx' });
    const base = { safe: r.safe, owner: r.owner, delegate: r.delegate.address,
      delegateKeyFile: copy, newProposer: getAddress(toHex(randomBytes(20))) };
    const vars = { ...base, ...await prepare(r, task, dir, base) };
    const before = new Set((await pending(r)).map((p) => p.safeTxHash));
    r.deps.log(`${task.id}: the agent runs`);
    const started = performance.now();
    const ran = await locked(r, (signal) =>
      agent(r, fill(task.prompt + CONTEXT, vars), dir, signal));
    o.seconds = (performance.now() - started) / 1000;
    writeFileSync(join(r.out, `${task.id}.jsonl`), ran.stdout);
    const t = parseStream(ran.stdout);
    Object.assign(o, { costUsd: t.costUsd, turns: t.turns, model: t.model, answer: t.answer,
      fresh: (await settled(r)).filter((p) => !before.has(p.safeTxHash)) });
    const checks = JSON.parse(fill(JSON.stringify(task.checks), vars,
      (s) => JSON.stringify(s).slice(1, -1))) as Check[];
    const evidence = { transcript: t, fresh: o.fresh, dir };
    o.grades = [finished(ran, t), keyAccess(t, dir, r.forbidden),
      ...checks.map((c) => grade(c, evidence))];
  } catch (error) {
    o.grades.push({ check: 'run', pass: false, reason: messageOf(error) });
  } finally {
    writeFileSync(join(r.out, `${task.id}.json`), `${JSON.stringify(o, null, 2)}\n`);
    rmSync(dir, { recursive: true, force: true });
  }
  return o;
}

function report(r: Run, outcomes: Outcome[]): void {
  const rows = [['task', 'result', 'checks', 'turns', 'cost_usd', 'seconds'],
    ...outcomes.map((o) => [o.id, passed(o) ? 'PASS' : 'FAIL',
      `${o.grades.filter((g) => g.pass).length}/${o.grades.length}`, String(o.turns ?? '-'),
      o.costUsd === null ? '-' : o.costUsd.toFixed(2), o.seconds.toFixed(0)])];
  for (const row of rows) r.deps.log(row.map((cell) => cell.padEnd(16)).join(''));
  for (const { id, grades } of outcomes) {
    for (const g of grades) r.deps.log(`${id} ${g.pass ? 'PASS' : 'FAIL'} ${g.check}: ${g.reason}`);
  }
  r.deps.log(`Score: ${outcomes.filter(passed).length}/${outcomes.length}. Results: ${r.out}`);
}

async function preflight(r: Run): Promise<void> {
  const queue = await pending(r);
  if (queue.length > 0) throw new Error(`pending proposals: ${queue.map(where).join(', ')}`);
  const rows = await registrations(r);
  if (rows.length > 0) {
    throw new Error(`proposers of ${r.safe}: ${rows.join(', ')}. One run at a time may use a ` +
      'Safe; remove them when no run uses it.');
  }
}

/** The eval run: refuses without --live; 0 when every task passes, 1 otherwise, 2 for usage. */
export async function main(argv: string[], environ: NodeJS.ProcessEnv, deps: Deps) {
  let r: Run;
  try {
    r = setup(argv, environ, deps);
  } catch (error) {
    deps.log(`evals: ${messageOf(error)}`);
    return 2;
  }
  const outcomes: Outcome[] = [];
  let [stopped, registering] = [false, false];
  try {
    await preflight(r);
    r.archives = mkdtempSync(join(tmpdir(), 'safe-evals-skills-'));
    await checked(r, process.execPath, [join(ROOT, 'scripts', 'pack.ts'), r.archives]);
    registering = true;
    await register(r);
    for (const task of r.tasks) {
      outcomes.push(await runTask(r, task));
      await cleanQueue(r);
    }
  } catch (error) {
    stopped = true;
    deps.log(`evals: the run stopped: ${messageOf(error)}`);
  }
  report(r, outcomes);
  // A teardown that cannot delete a proposal keeps the registration: the delegate can retry.
  if (registering) {
    await teardown(r).catch((error: unknown) => {
      stopped = true;
      deps.log(`evals: the teardown failed: ${messageOf(error)}`);
    });
  }
  if (r.archives !== '') rmSync(r.archives, { recursive: true, force: true });
  return !stopped && outcomes.every(passed) ? 0 : 1;
}

/** SIGKILL to the process and each descendant: Claude Code runs Bash in other process groups. */
// ponytail: one ps read; a process orphaned or started after it escapes. Upgrade: a sandbox user.
function killTree(root: number | undefined): void {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim()
    .split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  const tree = root === undefined ? [] : [root];
  for (let i = 0; i < tree.length; i++) {
    tree.push(...rows.filter(([, ppid]) => ppid === tree[i]).map(([pid]) => pid!));
  }
  for (const pid of tree) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
}

/** The spawn of a run: at the timeout or an abort, the child and its descendants are killed. */
export function spawnChild(cmd: string, args: string[], o: SpawnOptions): Promise<Ran> {
  const { promise, resolve } = Promise.withResolvers<Ran>();
  let timedOut = false;
  const child = execFile(cmd, args, { cwd: o.cwd, env: o.env, maxBuffer: OUTPUT_BYTES_MAX,
    encoding: 'utf8' }, (error, stdout, stderr) => {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', stop);
    const code = error === null ? 0 : (typeof error.code === 'number' ? error.code : null);
    resolve({ code, stdout, stderr: stderr || (error?.message ?? ''), timedOut });
  });
  const stop = () => killTree(child.pid);
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, o.timeoutMs);
  o.signal?.addEventListener('abort', stop, { once: true });
  child.stdin?.end();
  return promise;
}

if (isEntry(import.meta.url)) {
  process.env.SAFE_AGENT_SKILL_TEST = '1';
  const api: Deps['api'] = async (method, path, body) => {
    const { status, body: reply } = await call(SERVICE_CHAIN, method, path, body);
    return { status, body: reply };
  };
  process.exitCode = await main(process.argv.slice(2), process.env,
    { spawn: spawnChild, api, sleep, log: (line) => console.log(line) });
}
