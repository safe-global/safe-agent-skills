import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFunctionData, erc20Abi, getAddress, parseAbi } from 'viem';
import type { Address, Hex } from 'viem';
import { encodeCall, parseBatch } from '../src/build.ts';
import { CHAINS } from '../src/chains.ts';
import { END, START, helpPart } from '../scripts/docs.ts';

type Expected = { to: Address; value: bigint; data: Hex };

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'docs.ts');
const DOC = join(ROOT, 'docs', 'cli-reference.md');
const EXAMPLES = join(ROOT, 'examples');
const TMP = mkdtempSync(join(tmpdir(), 'docs-'));
const RUN_TIMEOUT_MS = 60_000;
const FILE_ROW_RE = /^\| `([^`]+\.json)` \| `([a-z0-9-]+)` \(([0-9]+)\) \|/gm;
const ADDRESS_RE = /0x[0-9a-fA-F]{40}/g;
const NAMED_VALUE_RE = /^(?:0x[0-9a-fA-F]{40}|[0-9]{2,})$/;
const CODE_BLOCK_RE = /```[\s\S]*?```/g;

const SAFE = '0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const LINK = '0xf8Fb3713D459D7C1018BD0A49D19b4C44290EBE5';
const POOL = '0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951';
const TEN_LINK = 10n * 10n ** 18n;
const approve = (token: Address, spender: Address, amount: bigint): Expected => ({ to: token,
  value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve',
    args: [spender, amount] }) });
const SUPPLY_ABI = parseAbi([
  'function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)',
]);
const UPGRADE_ABI = parseAbi([
  'function upgradeAndCall(address proxy, address implementation, bytes data) payable',
]);
const PROXY_ADMIN = '0x1111111111111111111111111111111111111111';
const PROXY = '0x2222222222222222222222222222222222222222';
const IMPLEMENTATION = '0x3333333333333333333333333333333333333333';
const EXPECTED: Record<string, Expected[]> = {
  'approve-and-deposit/sep.json': [approve(LINK, POOL, TEN_LINK), { to: POOL, value: 0n,
    data: encodeFunctionData({ abi: SUPPLY_ABI, functionName: 'supply',
      args: [LINK, TEN_LINK, SAFE, 0] }) }],
  'contract-upgrade/sep.json': [{ to: PROXY_ADMIN, value: 0n,
    data: encodeFunctionData({ abi: UPGRADE_ABI, functionName: 'upgradeAndCall',
      args: [PROXY, IMPLEMENTATION, '0x'] }) }],
  'same-change-on-chains/sep.json':
    [approve('0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', PERMIT2, 0n)],
  'same-change-on-chains/basesep.json':
    [approve('0x036CbD53842c5426634e7929541eC2318f3dCF7e', PERMIT2, 0n)],
};

after(() => {
  rmSync(TMP, { recursive: true, force: true });
});

function docs(...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args],
    { encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
}

function copyDoc(name: string): string {
  const file = join(TMP, `${name}.md`);
  cpSync(DOC, file);
  return file;
}

const EXAMPLE_FILES = readdirSync(EXAMPLES, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.json')).sort();

function namedValues(text: string): string[] {
  const { transactions } = JSON.parse(text) as { transactions:
    { to: string; contractInputsValues: Record<string, string> | null }[] };
  return transactions.flatMap((t) => [t.to, ...Object.values(t.contractInputsValues ?? {})])
    .filter((value) => NAMED_VALUE_RE.test(value));
}

function fileRows(dir: string): [string, { slug: string; chainId: string }][] {
  const text = readFileSync(join(EXAMPLES, dir, 'README.md'), 'utf8');
  return [...text.matchAll(FILE_ROW_RE)].map(([, file = '', slug = '', chainId = '']) =>
    [`${dir}/${file}`, { slug, chainId }]);
}

test('the committed cli-reference.md matches the CLI', () => {
  const run = docs('--check');
  assert.equal(run.status, 0, run.stderr);
});

test('one changed character fails the check and writes nothing; a write restores it', () => {
  const file = copyDoc('changed');
  const text = readFileSync(file, 'utf8');
  const at = text.indexOf('usage: safe tx propose', text.indexOf(START));
  assert.ok(at > 0);
  const changed = `${text.slice(0, at)}U${text.slice(at + 1)}`;
  writeFileSync(file, changed);
  const run = docs('--check', '--file', file);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^docs: cli-reference\.md: differs from the CLI$/m);
  assert.equal(readFileSync(file, 'utf8'), changed);
  const write = docs('--file', file);
  assert.equal(write.status, 0, write.stderr);
  assert.equal(readFileSync(file, 'utf8'), text);
});

test('a missing file fails the check; a write creates it with its generated part', () => {
  const file = join(TMP, 'missing.md');
  const run = docs('--check', '--file', file);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^docs: cli-reference\.md: missing$/m);
  assert.equal(existsSync(file), false);
  const write = docs('--file', file);
  assert.equal(write.status, 0, write.stderr);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes(START) && text.includes(END));
  assert.equal(docs('--check', '--file', file).status, 0);
});

test('a broken marker line fails the check', () => {
  const file = copyDoc('marker');
  writeFileSync(file, readFileSync(file, 'utf8').replace(END, '<!-- end of generated part-->'));
  const run = docs('--check', '--file', file);
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes(
    `docs: cli-reference.md: no "${START}" line before a "${END}" line\n`), run.stderr);
});

test('CRLF line ends pass the check', () => {
  const file = copyDoc('crlf');
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\n', '\r\n'));
  const run = docs('--check', '--file', file);
  assert.equal(run.status, 0, run.stderr);
});

test('a --help text that holds a marker line throws', () => {
  for (const marker of [START, END]) {
    assert.throws(() => helpPart(`usage: safe x\n${marker}\n`), /holds/);
  }
});

test('each example file encodes to the calls of an independent encoding', () => {
  assert.deepEqual(EXAMPLE_FILES, Object.keys(EXPECTED).sort());
  for (const [file, calls] of Object.entries(EXPECTED)) {
    const batch = parseBatch(readFileSync(join(EXAMPLES, file), 'utf8'));
    const got = batch.transactions.map(encodeCall)
      .map(({ to, value, data }) => ({ to, value, data }));
    assert.deepEqual(got, calls.map((c) => ({ ...c, to: getAddress(c.to) })), file);
  }
});

test('each example file is for the chain that its README names', () => {
  const named = new Map(readdirSync(EXAMPLES).flatMap(fileRows));
  assert.deepEqual([...named.keys()].sort(), EXAMPLE_FILES);
  for (const [file, { slug, chainId }] of named) {
    assert.equal(String(CHAINS[slug]), chainId, `${file}: ${slug}`);
    assert.equal(parseBatch(readFileSync(join(EXAMPLES, file), 'utf8')).chainId, chainId, file);
  }
});

test('the addresses and amounts of each example file and of its README agree', () => {
  for (const dir of readdirSync(EXAMPLES)) {
    const readme = readFileSync(join(EXAMPLES, dir, 'README.md'), 'utf8');
    const prose = readme.replace(CODE_BLOCK_RE, '');
    const files = EXAMPLE_FILES.filter((file) => file.startsWith(`${dir}/`))
      .map((file) => readFileSync(join(EXAMPLES, file), 'utf8'));
    for (const value of files.flatMap(namedValues)) {
      assert.ok(prose.includes(value), `${dir}: ${value} of a file is not in the README text`);
    }
    const tables = readme.split('\n').filter((line) => line.startsWith('|')).join('\n');
    for (const address of tables.match(ADDRESS_RE) ?? []) {
      assert.ok(files.some((file) => file.includes(address)), `${dir}: ${address} is in no file`);
    }
  }
});
