import { beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync,
  writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodeAbiParameters, encodeAbiParameters, getAddress, parseAbiParameters, toHex,
  zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { CHAINS } from '../src/chains.ts';
import { COMMANDS, main } from '../src/cli.ts';
import { countRun } from '../src/export.ts';
import { APP, identity } from '../src/identity.ts';
import { VERSION } from '../src/version.ts';
import { DIR, SAFE, clearSeen, routes, runCli, seen, stubFetch } from './stub.ts';
import type { Reply, Seen } from './stub.ts';

/** A Safe of the stub chain; handler: its fallback handler. */
type Safe = { version: string; owners: Address[]; threshold: number; singleton?: Address;
  modules?: Address[]; guard?: Address; moduleGuard?: Address; handler?: Address };

const [SEP, GNO, BASESEP] = [11155111, 100, 84532];
const BLOCK = toHex(4660);
const SENTINEL = '0x0000000000000000000000000000000000000001';
const fill = (byte: string) => getAddress(`0x${byte.repeat(20)}`);
const [A, B, C, D, E, M1, N1, N2, N3, N4, K, L] = [fill('aa'), fill('bb'), fill('cc'),
  fill('dd'), fill('ee'), fill('e1'), fill('11'), fill('22'), fill('33'), fill('44'), fill('55'),
  fill('66')];
const SINGLETON = getAddress('0x29fcB43b46531BcA003ddC8FCB67FFE91900C762');
const HANDLER = getAddress('0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99');
const SAFE_141: Safe = { version: '1.4.1', owners: [B, A], threshold: 2, singleton: SINGLETON,
  handler: HANDLER };
const SLOTS: Record<string, 'singleton' | 'guard' | 'moduleGuard' | 'handler'> = {
  '0x0': 'singleton',
  '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8': 'guard',
  '0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947': 'moduleGuard',
  '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5': 'handler',
};
// Before Safe 1.4.0, next of getModulesPaginated() is the first module of the next page.
const OLD_PAGING_RE = /^1\.[1-3]\.\d+$/;
const RPC_ONLY = { SAFE_TX_SERVICE_URL: '', SAFE_QUEUE_SERVICE_URL: '' };
const HOSTED = { ...RPC_ONLY, SAFE_API_KEY: 'test-key' };
const UA = `safe-cli/${VERSION} (+https://github.com/safe-global/safe-agent-skills`;
const NOT_COUNTED = 'safe: SAFE_API_KEY is not set: this run reads RPCs only and is not counted.';

let world: Record<number, Record<string, Safe | 'contract'>> = {};
let apis: Partial<Record<number, { threshold: number; owners: Address[] }>> = {};
let down = new Set<number>();

const ok = (result: unknown): Reply => ({ status: 200, body: { jsonrpc: '2.0', id: 1, result } });
const REVERT: Reply = { status: 200, body: { jsonrpc: '2.0', id: 1,
  error: { code: 3, message: 'execution reverted', data: '0x' } } };
const encode = (types: string, values: readonly unknown[]) =>
  ok(encodeAbiParameters(parseAbiParameters(types), values));
const addresses = (count: number, from: number) => Array.from({ length: count }, (_, i) =>
  getAddress(`0x${(from + i).toString(16).padStart(40, '0')}`));
const one = (owner: Address): Safe => ({ ...SAFE_141, owners: [owner], threshold: 1 });
/** getModulesPaginated(start, size) of the Safe's list of modules. */
function page(s: Safe, data: Hex): Reply {
  const [start, size] = decodeAbiParameters(parseAbiParameters('address, uint256'),
    `0x${data.slice(10)}`);
  const list = s.modules ?? [];
  const from = start === SENTINEL ? 0 : list.indexOf(start) + 1;
  if (from === 0 && start !== SENTINEL) return REVERT;
  const items = list.slice(from, from + Number(size));
  const more = from + items.length < list.length;
  const next = !more ? SENTINEL : OLD_PAGING_RE.test(s.version) ? list[from + items.length] :
    items.at(-1);
  return encode('address[], address', [items, next]);
}

const VIEWS: Record<string, (s: Safe, data: Hex) => Reply> = {
  '0xffa1ad74': (s) => encode('string', [s.version]),
  '0xa0e67e2b': (s) => encode('address[]', [s.owners]),
  '0xe75235b8': (s) => encode('uint256', [BigInt(s.threshold)]),
  '0xaffed0e0': () => encode('uint256', [7n]),
  '0xcc2f8452': page,
};

function storage(account: Safe, at: unknown): Reply {
  const field = SLOTS[String(at)];
  const value = (field === undefined ? undefined : account[field]) ?? zeroAddress;
  return ok(`0x${value.slice(2).padStart(64, '0')}`);
}

function view(account: Safe, call: string | { to: string; data: Hex }): Reply {
  const data = typeof call === 'string' ? '0x' : call.data;
  return VIEWS[data.slice(0, 10)]?.(account, data) ?? REVERT;
}

function readAccount(id: number, method: string, params: unknown[]): Reply {
  const call = params[0] as string | { to: string; data: Hex };
  const account = world[id]?.[getAddress(typeof call === 'string' ? call : call.to)];
  if (method === 'eth_getCode') return ok(account === undefined ? '0x' : '0x60');
  if (account === undefined || account === 'contract') return REVERT;
  if (method === 'eth_getStorageAt') return storage(account, params[1]);
  return view(account, call);
}

/** The JSON-RPC of /rpc/<chainId>: each read after eth_blockNumber must name its block. */
function rpcRoute(request: Seen): Reply {
  const id = Number(/^\/rpc\/(\d+)$/.exec(request.url)?.[1]);
  if (down.has(id)) return { status: 500, body: {} };
  const { method, params = [] } = JSON.parse(request.body) as
    { method: string; params?: unknown[] };
  if (method === 'eth_chainId') return ok(toHex(id));
  if (method === 'eth_blockNumber') return ok(BLOCK);
  if (params.at(-1) !== BLOCK) return { status: 400, body: {} };
  return readAccount(id, method, params);
}

/** GET /api/v1/safes/<safe>/ of the hosted API: the chain state, or what apis gives. */
const apiRoute = (id: number) => (): Reply => {
  const s = world[id]?.[SAFE];
  if (s === undefined || s === 'contract') return { status: 404, body: { detail: 'Not found.' } };
  return { status: 200, body: { address: SAFE, nonce: '7', masterCopy: SINGLETON, modules: [],
    guard: zeroAddress, version: s.version, fallbackHandler: HANDLER,
    threshold: s.threshold, owners: s.owners, ...apis[id] } };
};

beforeEach(() => {
  [world, apis, down] = [{}, {}, new Set()];
  routes.set('POST *', rpcRoute);
  for (const [slug, id] of Object.entries(CHAINS)) {
    routes.set(`GET /tx-service/${slug}/api/v1/safes/${SAFE}/`, apiRoute(id));
  }
});

const exportSetup = (args: string[], env: Record<string, string> = RPC_ONLY) =>
  runCli(['export', 'setup', '--safe', SAFE, ...args], env);

async function json(args: string[], env?: Record<string, string>) {
  const r = await exportSetup([...args, '--json'], env);
  assert.match(r.stdout, /^[^\n]+\n$/, r.stderr);
  return { ...r, out: JSON.parse(r.stdout) };
}

const block = (slug: string, id: number) => `  ${slug}:
    chainId: ${id}
    version: "1.4.1"
    singleton: "${SINGLETON}"
    threshold: 2
    owners:
      "${A}": "no code"
      "${B}": "no code"
    modules: []
    guard: null
    fallbackHandler: "${HANDLER}"
    nested: {}
`;
const HEADER = '# Generated by safe export setup (safe-cli). Read-only: the onchain state of the ' +
  'Safe only.\n# Owner kinds: "safe", "contract", or "no code": no code at the block that was ' +
  'read, as for an EOA,\n# or for a Safe or another contract that is not deployed on that chain.';
const GOLDEN = `${HEADER}
safe: "${SAFE}"
read:
  - "basesep"
  - "bnb"
  - "eth"
  - "gno"
  - "sep"
chains:
${block('basesep', BASESEP)}${block('gno', GNO)}${block('sep', SEP)}differences: {}
absent:
  - "bnb"
  - "eth"
`;
const TWO = { [A]: 'no code', [B]: 'no code' } as const;
const SAME = { chainId: 0, version: '1.4.1', singleton: SINGLETON, threshold: 2, owners: TWO,
  modules: [], guard: null, fallbackHandler: HANDLER, nested: {} };
const STOP = { [SAFE]: { ...SAFE_141, modules: addresses(101, 0x100) } };

test('one setup on 3 chains, owners in another order: the same bytes on each run', async () => {
  world = { [SEP]: { [SAFE]: { ...SAFE_141, owners: [A, B] } }, [GNO]: { [SAFE]: SAFE_141 },
    [BASESEP]: { [SAFE]: SAFE_141 } };
  const args = ['--chains', 'sep,gno,eth,basesep,bnb'];
  const first = await exportSetup(args);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stdout, GOLDEN);
  assert.equal((await exportSetup(args)).stdout, GOLDEN);
  assert.deepEqual(first.stderr.split('\n').filter((line) => / block |counted/.test(line)), [
    'safe: basesep: block 4660, version "1.4.1", threshold 2/2',
    'safe: gno: block 4660, version "1.4.1", threshold 2/2',
    'safe: sep: block 4660, version "1.4.1", threshold 2/2', NOT_COUNTED]);
  const { out } = await json(args);
  assert.deepEqual(out, { ok: true, data: { safe: SAFE, differences: {}, absent: ['bnb', 'eth'],
    read: ['basesep', 'bnb', 'eth', 'gno', 'sep'],
    chains: { basesep: { ...SAME, chainId: BASESEP }, gno: { ...SAME, chainId: GNO },
      sep: { ...SAME, chainId: SEP } },
    blocks: { basesep: '4660', gno: '4660', sep: '4660' }, counted: false, file: null } });
});

test('every chain: a count line, no absent key; the names on stderr and in --json', async () => {
  const all = Object.entries(CHAINS);
  const count = (absent: number) => `\n# safe-cli ${VERSION} read its ${all.length} chains; the ` +
    `Safe has no code on ${absent} of them.\nsafe: "${SAFE}"\nread: "all"\n`;
  const noCode = (stderr: string) => stderr.split('\n').filter((l) => l.includes('no code on'));
  world = { [SEP]: { [SAFE]: SAFE_141 }, [GNO]: { [SAFE]: SAFE_141 } };
  const absent = all.map(([slug]) => slug).filter((slug) => slug !== 'gno' && slug !== 'sep')
    .toSorted();
  for (const args of [[], ['--chains', 'all']]) {
    const r = await exportSetup(args);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.startsWith(`${HEADER}${count(absent.length)}`), r.stdout);
    assert.ok(r.stdout.endsWith('\ndifferences: {}\n'), r.stdout);
    assert.deepEqual(noCode(r.stderr), [`safe: no code on ${absent.length} chains: ${
      absent.join(', ')}`]);
  }
  assert.deepEqual((await json([])).out.data.absent, absent);
  const named = await exportSetup(['--chains', 'sep,eth']);
  assert.ok(named.stdout.endsWith('\ndifferences: {}\nabsent:\n  - "eth"\n'), named.stdout);
  assert.deepEqual([named.stdout.includes(' read its '), noCode(named.stderr)], [false, []]);
  world = Object.fromEntries(all.filter(([slug]) => slug !== 'gno')
    .map(([, id]) => [id, { [SAFE]: SAFE_141 }]));
  const one = await exportSetup([]);
  assert.ok(one.stdout.startsWith(`${HEADER}${count(1)}`), one.stdout);
  assert.deepEqual(noCode(one.stderr), ['safe: no code on 1 chain: gno']);
  world = Object.fromEntries(all.map(([, id]) => [id, { [SAFE]: SAFE_141 }]));
  const none = await exportSetup([]);
  assert.ok(none.stdout.startsWith(`${HEADER}${count(0)}`), none.stdout);
  assert.deepEqual(noCode(none.stderr), []);
});

test('differences: threshold, an extra owner, a module, a guard, a module guard', async () => {
  world = { [SEP]: { [SAFE]: SAFE_141 },
    [GNO]: { [SAFE]: { ...SAFE_141, owners: [C, B, A], threshold: 1, modules: [M1], guard: D } },
    [BASESEP]: { [SAFE]: { ...SAFE_141, version: '1.5.0', moduleGuard: E } } };
  const { out } = await json(['--chains', 'sep,gno,basesep']);
  assert.deepEqual(out.data.differences, {
    version: { basesep: '1.5.0', gno: '1.4.1', sep: '1.4.1' },
    threshold: { basesep: 2, gno: 1, sep: 2 },
    owners: { basesep: TWO, gno: { ...TWO, [C]: 'no code' }, sep: TWO },
    modules: { basesep: [], gno: [M1], sep: [] },
    guard: { basesep: null, gno: D, sep: null },
    // Before Safe 1.5.0 no module guard runs: it compares as null.
    moduleGuard: { basesep: E, gno: null, sep: null } });
  assert.deepEqual(Object.keys(out.data.chains.basesep), ['chainId', 'version', 'singleton',
    'threshold', 'owners', 'modules', 'guard', 'moduleGuard', 'fallbackHandler', 'nested']);
  assert.ok(!('moduleGuard' in out.data.chains.sep));
  const yaml = (await exportSetup(['--chains', 'sep,gno,basesep'])).stdout;
  assert.ok(yaml.includes(`  owners:\n    basesep:\n      "${A}": "no code"\n      "${B}": ` +
    `"no code"\n    gno:\n      "${A}": "no code"\n      "${B}": "no code"\n      "${C}": ` +
    '"no code"\n'), yaml);
  assert.ok(yaml.includes(`  modules:\n    basesep: []\n    gno:\n      - "${M1}"\n`), yaml);
  world[BASESEP] = { [SAFE]: { ...SAFE_141, version: '1.5.0' } };
  const unset = await json(['--chains', 'sep,basesep']);
  assert.deepEqual(unset.out.data.differences, { version: { basesep: '1.5.0', sep: '1.4.1' } });
  assert.equal(unset.out.data.chains.basesep.moduleGuard, null);
});

test('modules: every page, sorted, also with the paging of 1.3.0; MODULES_MAX', async () => {
  const many = addresses(23, 0x100);
  world = { [SEP]: { [SAFE]: { ...SAFE_141, modules: many.toReversed() } },
    [GNO]: { [SAFE]: { ...SAFE_141, version: '1.3.0', modules: many } } };
  const { out } = await json(['--chains', 'sep,gno']);
  assert.deepEqual([out.data.chains.sep.modules, out.data.chains.gno.modules], [many, many]);
  // The same modules in another contract order are no difference.
  assert.deepEqual(out.data.differences, { version: { gno: '1.3.0', sep: '1.4.1' } });
  world[SEP] = { [SAFE]: { ...SAFE_141, modules: addresses(100, 0x100) } };
  assert.equal((await json(['--chains', 'sep'])).out.data.chains.sep.modules.length, 100);
  world[SEP] = STOP;
  const over = await exportSetup(['--chains', 'sep']);
  assert.deepEqual([over.code, over.stdout], [2, '']);
  assert.ok(over.stderr.includes(`safe: sep: ${SAFE} has more than MODULES_MAX = 100 modules`),
    over.stderr);
});

test('nested Safes: an owner Safe with an owner Safe, a cycle, a contract owner', async () => {
  // L answers getOwners() and getThreshold(), but its VERSION() is no Safe version.
  world[SEP] = { [SAFE]: { ...SAFE_141, owners: [K, N1, A, L] },
    [N1]: { version: '1.3.0', owners: [N2, B], threshold: 1, singleton: SINGLETON },
    [N2]: { version: '1.4.1', owners: [C, SAFE], threshold: 2, guard: D }, [K]: 'contract',
    [L]: { ...one(A), version: 'Module 1.0' } };
  const { out } = await json(['--chains', 'sep']);
  const sep = out.data.chains.sep;
  assert.deepEqual(sep.owners,
    { [A]: 'no code', [N1]: 'safe', [K]: 'contract', [L]: 'contract' });
  assert.deepEqual(sep.nested, {
    [N1]: { version: '1.3.0', singleton: SINGLETON, threshold: 1,
      owners: { [N2]: 'safe', [B]: 'no code' }, modules: [], guard: null,
      fallbackHandler: null },
    [N2]: { version: '1.4.1', singleton: zeroAddress, threshold: 2,
      owners: { [C]: 'no code', [SAFE]: 'safe' }, modules: [], guard: D,
      fallbackHandler: null } });
  const toK = seen.filter((s) => s.body.includes(K));
  assert.deepEqual(toK.map((s) => JSON.parse(s.body).method), ['eth_getCode', 'eth_call']);
  // A nested Safe that differs between chains.
  world = { [SEP]: { [SAFE]: one(N1), [N1]: one(B) },
    [GNO]: { [SAFE]: one(N1), [N1]: { ...one(B), guard: D } } };
  assert.deepEqual((await json(['--chains', 'sep,gno'])).out.data.differences,
    { nested: { [N1]: { guard: { gno: D, sep: null } } } });
});

test('nested Safes: sorted by address; depth, count and owner limits; unreadable', async () => {
  world[SEP] = { [SAFE]: one(N3), [N3]: one(N2), [N2]: one(N1), [N1]: one(A) };
  const chain = await json(['--chains', 'sep']);
  assert.deepEqual(Object.keys(chain.out.data.chains.sep.nested), [N1, N2, N3]);
  world[SEP] = { ...world[SEP], [N1]: one(N4), [N4]: SAFE_141 };
  const deep = await exportSetup(['--chains', 'sep']);
  assert.equal(deep.code, 2);
  assert.ok(deep.stderr.includes(`safe: sep: the nested Safe ${N4} is at depth 4: more than ` +
    'NESTED_DEPTH_MAX = 3'), deep.stderr);
  const owners = addresses(21, 0x1000);
  const wide = (list: Address[]) => ({ [SAFE]: { ...SAFE_141, owners: list, threshold: 1 },
    ...Object.fromEntries(list.map((o) => [o, SAFE_141])) });
  world[SEP] = wide(owners.slice(0, 20));
  const twenty = await json(['--chains', 'sep']);
  assert.equal(Object.keys(twenty.out.data.chains.sep.nested).length, 20);
  world[SEP] = wide(owners);
  const over = await exportSetup(['--chains', 'sep']);
  assert.ok(over.stderr.includes('safe: sep: more than NESTED_SAFES_MAX = 20 nested Safes'),
    over.stderr);
  world[SEP] = { [SAFE]: { ...SAFE_141, owners: addresses(100, 0x2000), threshold: 1 } };
  assert.equal((await exportSetup(['--chains', 'sep'])).code, 0);
  world[SEP] = { [SAFE]: { ...SAFE_141, owners: addresses(101, 0x2000), threshold: 1 } };
  const crowd = await exportSetup(['--chains', 'sep']);
  assert.ok(crowd.stderr.includes(`safe: sep: ${SAFE} has more than OWNERS_MAX = 100 owners`),
    crowd.stderr);
  // A Safe-like owner without a module getter (the stub has no getModules()): named, refused.
  world[SEP] = { [SAFE]: one(N1), [N1]: { ...one(A), version: '1.0.0' } };
  const unreadable = await exportSetup(['--chains', 'sep']);
  assert.equal(unreadable.code, 5);
  assert.match(unreadable.stderr, new RegExp(`^safe: sep: the nested Safe ${N1}: 127\\.0\\.0\\.1:` +
    '\\d+ getModules\\(\\): no readable answer$', 'm'));
});

test('an owner call that the RPC answers with an error of the node: refused, the owner named',
  async () => {
    // rpc() passes on an error with string data; only code 3 or "execution reverted" reverts.
    const fail = (code: number, message: string, data: string): Reply =>
      ({ status: 200, body: { jsonrpc: '2.0', id: 1, error: { code, message, data } } });
    const errors = { [K]: fail(-32000, 'Execution reverted', '0x'), [E]: fail(3, 'VM revert', '0x'),
      [N1]: fail(-32603, 'Internal error', 'missing trie node') };
    routes.set('POST *', (request) => Object.entries(errors).find(([to]) =>
      request.body.includes(`{"to":"${to}","data":"0xffa1ad74"}`))?.[1] ?? rpcRoute(request));
    world[SEP] = { [SAFE]: { ...SAFE_141, owners: [K, E] }, [K]: 'contract', [E]: 'contract' };
    const reverts = await json(['--chains', 'sep']);
    assert.deepEqual(reverts.out.data.chains.sep.owners, { [K]: 'contract', [E]: 'contract' });
    world[SEP] = { [SAFE]: one(N1), [N1]: SAFE_141 };
    const r = await exportSetup(['--chains', 'sep']);
    assert.deepEqual([r.code, r.stdout], [5, '']);
    assert.match(r.stderr, new RegExp(`^safe: sep: the owner ${N1}: 127\\.0\\.0\\.1:\\d+ ` +
      'VERSION\\(\\): JSON-RPC error -32603: "Internal error"$', 'm'));
  });

test('a failed chain: refused, the chain named; a refused run reads no hosted API', async () => {
  world = { [SEP]: { [SAFE]: SAFE_141 }, [GNO]: { [SAFE]: SAFE_141 } };
  down.add(GNO);
  for (const env of [RPC_ONLY, HOSTED]) {
    clearSeen();
    const failed = await exportSetup(['--chains', 'sep,gno'], env);
    assert.deepEqual([failed.code, failed.stdout], [5, '']);
    assert.ok(failed.stderr.startsWith('safe: an export needs the onchain state of each chain; ' +
      'no state for:\ngno: 127.0.0.1:'), failed.stderr);
    assert.deepEqual(seen.filter((s) => s.url.includes('/safes/')), []);
  }
});

test('a refusal on one chain stops the reads of the others: each request has "; export"',
  async () => {
    world = { [SEP]: STOP,
      [GNO]: { [SAFE]: { ...SAFE_141, owners: addresses(80, 0x3000), threshold: 1 } } };
    const r = await exportSetup(['--chains', 'sep,gno']);
    assert.equal(r.code, 2, r.stderr);
    const gno = seen.filter((s) => s.url === `/rpc/${GNO}`).length;
    assert.ok(gno < 80, `${gno} requests to gno: its 80 owners were probed`);
    assert.deepEqual([...new Set(seen.map((s) => s.userAgent))], [`${UA}; export)`]);
  });

test('--out: a new file of mode 0644; never over a file; nothing left on a failure', async () => {
  world[SEP] = { [SAFE]: SAFE_141 };
  const dir = mkdtempSync(join(DIR, 'out-'));
  const file = join(dir, 'safe.yaml');
  const umask = process.umask(0o077);
  const written: boolean[] = [];
  routes.set(`GET /tx-service/sep/api/v1/safes/${SAFE}/`, () =>
    (written.push(existsSync(file)), apiRoute(SEP)()));
  try {
    const r = await exportSetup(['--chains', 'sep', '--out', file], HOSTED);
    assert.deepEqual([r.code, r.stdout, written], [0, '', [true]], r.stderr);
    assert.ok(r.stderr.includes(`safe: wrote ${file}\n`), r.stderr);
  } finally {
    process.umask(umask);
  }
  assert.equal(statSync(file).mode & 0o777, 0o644);
  assert.equal(readFileSync(file, 'utf8'), (await exportSetup(['--chains', 'sep'])).stdout);
  clearSeen();
  const again = await exportSetup(['--chains', 'sep', '--out', file]);
  const under = await exportSetup(['--chains', 'sep', '--out', join(file, 'x.yaml')]);
  assert.deepEqual([again.code, under.code, seen.length], [2, 2, 0]);
  assert.ok(again.stderr.includes(`--out: ${file} exists; an export never replaces a file`));
  assert.ok(under.stderr.startsWith(`safe: --out: cannot use ${join(file, 'x.yaml')}: ENOTDIR`),
    under.stderr);
  const raced = join(dir, 'raced.yaml');
  routes.set('POST *', (request) => {
    if (!existsSync(raced)) writeFileSync(raced, 'theirs\n');
    return rpcRoute(request);
  });
  assert.equal((await exportSetup(['--chains', 'sep', '--out', raced])).code, 2);
  assert.equal(readFileSync(raced, 'utf8'), 'theirs\n');
  // The directory becomes read-only during the run: the write fails, and names the file.
  const locked = mkdtempSync(join(DIR, 'locked-'));
  routes.set('POST *', (request) => (chmodSync(locked, 0o555), rpcRoute(request)));
  clearSeen();
  const denied = await exportSetup(['--chains', 'sep', '--out', join(locked, 'safe.yaml')],
    HOSTED);
  chmodSync(locked, 0o755);
  assert.equal(denied.code, 2);
  assert.ok(denied.stderr.includes(`safe: --out: cannot write ${join(locked, 'safe.yaml')}: ` +
    'EACCES'), denied.stderr);
  assert.deepEqual([readdirSync(locked), seen.filter((s) => s.url.includes('/safes/'))], [[], []]);
  world[SEP] = STOP;
  assert.equal((await exportSetup(['--chains', 'sep', '--out', join(dir, 'no.yaml')])).code, 2);
  assert.deepEqual(readdirSync(dir).toSorted(), ['raced.yaml', 'safe.yaml']);
});

test('User-Agent: "; export" on each request of an export run only', async () => {
  world[SEP] = { [SAFE]: SAFE_141 };
  const run = await exportSetup([], HOSTED);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.stdout.includes('\nread: "all"\n'), run.stdout);
  assert.ok(seen.length > Object.keys(CHAINS).length * 3);
  assert.deepEqual([...new Set(seen.map((s) => s.userAgent))], [`${UA}; export)`]);
  assert.deepEqual(seen.filter((s) => s.method === 'GET' && s.url.includes('/safes/'))
    .map((s) => s.url), [`/tx-service/sep/api/v1/safes/${SAFE}/`]);
  clearSeen();
  await exportSetup(['--chains', 'sep'], { ...HOSTED, SAFE_AGENT_SKILL_TEST: '1' });
  assert.deepEqual([...new Set(seen.map((s) => s.userAgent))], [`${UA}; export; test)`]);
  clearSeen();
  assert.equal((await runCli(['status', '--safe', SAFE, '--chains', 'sep'], HOSTED)).code, 0);
  assert.deepEqual([...new Set(seen.map((s) => s.userAgent))], [`${UA})`]);
});

/** Runs fn in this process, with fetch mocked (by default to the stub) and the SAFE_* variables
 * of vars only. */
async function inProcess(vars: Record<string, string>, fn: () => Promise<void>,
  mockFetch = stubFetch) {
  const names = ['SAFE_API_KEY', 'SAFE_TX_SERVICE_URL', 'SAFE_QUEUE_SERVICE_URL',
    'SAFE_AGENT_SKILL_TEST'];
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  Object.assign(process.env, vars);
  const fetch = mockFetch();
  try {
    await fn();
  } finally {
    fetch.mock.restore();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('in one process: no export comment after the command; the YAML before the API read',
  async () => {
    const out: string[] = [];
    const io = { out: (text: string) => void out.push(text), err: () => {}, isTTY: false,
      confirm: () => Promise.resolve(false) };
    const args = ['export', 'setup', '--safe', SAFE, '--chains', 'sep'];
    await inProcess({}, async () => {
      world[SEP] = { [SAFE]: SAFE_141 };
      assert.equal(await main(args, COMMANDS, io), 0);
      assert.equal(identity(APP, false).userAgent, `${UA})`);
      world[SEP] = STOP;
      assert.equal(await main(args, COMMANDS, io), 2);
      assert.equal(identity(APP, false).userAgent, `${UA})`);
    });
    // The read of the hosted API counts the run: it comes after the last line of the YAML.
    const printed: number[] = [];
    routes.set(`GET /tx-service/sep/api/v1/safes/${SAFE}/`, () =>
      (printed.push(out.length), apiRoute(SEP)()));
    world[SEP] = { [SAFE]: SAFE_141 };
    out.length = 0;
    await inProcess({ SAFE_API_KEY: 'test-key' }, async () => {
      assert.equal(await main(args, COMMANDS, io), 0);
    });
    assert.deepEqual(printed, [out.length]);
    assert.equal(out.join(''), (await exportSetup(['--chains', 'sep'])).stdout);
  });

test('the hosted API: one deadline for all chains; a late chain gives a warning only',
  async () => {
    const delays: Record<string, number> = { basesep: 20, gno: 60_000, sep: 60_000 };
    const chains = Object.keys(delays).map((chain) =>
      ({ chain, chainId: 0, block: 4660n, setup: SAME, nested: {} }));
    const lines: string[] = [];
    const io = { out: () => {}, err: (text: string) => void lines.push(text), isTTY: false,
      confirm: () => Promise.resolve(false) };
    const late = () => mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      await sleep(delays[/\/tx-service\/([a-z]+)\//.exec(url)?.[1] ?? ''] ?? 0, undefined,
        { signal: init?.signal ?? undefined });
      return Response.json({ address: SAFE, nonce: '7', masterCopy: SINGLETON, modules: [],
        guard: zeroAddress, version: '1.4.1', fallbackHandler: HANDLER, threshold: 2,
        owners: [B, A] });
    });
    const start = performance.now();
    await inProcess({ SAFE_API_KEY: 'test-key' }, async () => {
      assert.equal(await countRun(io, SAFE, chains, 1000), true);
    }, late);
    const ms = performance.now() - start;
    assert.ok(ms < 2000, `${ms} ms: the late chains waited one after the other`);
    assert.deepEqual(lines, ['gno', 'sep'].map((chain) => `safe: WARNING ${chain}: no answer ` +
      'of the hosted API in API_DEADLINE_MS = 1000 ms; the output does not change.\n'));
  });

test('with SAFE_API_KEY: an API that differs is a warning; counted only on an answer',
  async () => {
    world = { [SEP]: { [SAFE]: SAFE_141 }, [GNO]: { [SAFE]: SAFE_141 } };
    apis[GNO] = { threshold: 1, owners: [A] };
    const counted = await json(['--chains', 'sep,gno'], HOSTED);
    const rpcOnly = await json(['--chains', 'sep,gno']);
    assert.deepEqual([counted.out.data.counted, rpcOnly.out.data.counted], [true, false]);
    assert.deepEqual({ ...counted.out.data, counted: false }, rpcOnly.out.data);
    assert.ok(counted.stderr.includes('safe: WARNING gno: the hosted API gives threshold 1 and ' +
      `owners ${A}; block 4660 gives threshold 2 and owners ${A}, ${B}. The API can lag; the ` +
      'file holds the onchain state.\n'), counted.stderr);
    assert.ok(!counted.stderr.includes('WARNING sep') && !counted.stderr.includes('not counted'));
    assert.equal(rpcOnly.stderr.split(NOT_COUNTED).length, 2, rpcOnly.stderr);
    for (const slug of ['sep', 'gno']) {
      routes.set(`GET /tx-service/${slug}/api/v1/safes/${SAFE}/`, { status: 401, body: {} });
    }
    const refused = await json(['--chains', 'sep,gno'], HOSTED);
    assert.equal(refused.out.data.counted, false);
    assert.ok(refused.stderr.includes('safe: the hosted API gave the state of the Safe on no ' +
      'chain: this run is not counted.\n'), refused.stderr);
    clearSeen();
    const selfHosted = await json(['--chains', 'sep'], { SAFE_API_KEY: 'test-key' });
    assert.equal(selfHosted.out.data.counted, false);
    assert.ok(selfHosted.stderr.includes('safe: SAFE_TX_SERVICE_URL is set: this run reads ' +
      'RPCs only and is not counted.'), selfHosted.stderr);
    assert.ok(!seen.some((s) => s.url.includes('/safes/')));
  });

test('a VERSION() with a newline, a quote and a bidi control: quoted and escaped', async () => {
  world[SEP] = { [SAFE]: { ...SAFE_141, version: '1.4.1\n"x\\\u202e' } };
  const r = await exportSetup(['--chains', 'sep']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes('\n    version: "1.4.1\\n\\"x\\\\\\u202e"\n'), r.stdout);
});
