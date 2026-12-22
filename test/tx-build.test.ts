import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { concat, encodeAbiParameters, encodeFunctionData, encodePacked, erc20Abi, parseAbi, size,
  zeroAddress } from 'viem';
import type { Abi } from 'viem';
import {
  build, buildOn, encodeCall, findMultiSend, multiSendData, parseBatch, readSource, summary,
  toSafeTx,
} from '../src/build.ts';
import type { Call } from '../src/build.ts';
import { COMMANDS, main } from '../src/cli.ts';
import { CliError, EXIT } from '../src/errors.ts';
import { decodeStrictUtf8 } from '../src/fs-safe.ts';
import { endpoint } from '../src/rpc.ts';
import './home.ts';

type Tx = Record<string, unknown>;
type Out = { data?: { multiSend: string | null; safeTx: { data: string } };
  error?: { code: string; message: string } };

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const DIR = mkdtempSync(join(tmpdir(), 'tx-build-'));
const FILE = join(DIR, 'batch.json');
const SAFE = '0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const BAD_CHECKSUM = '0x000000000000000000000000000000000000DeaD';
// MultiSendCallOnly: 1.4.1 canonical, 1.3.0 canonical, 1.3.0 eip155, 1.4.1 and 1.3.0 zksync,
// 1.5.0 canonical.
const MULTISENDS = ['0x9641d764fc13c8B624c04430C7356C1C7C8102e2',
  '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D', '0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B',
  '0x0408EF011960d02349d50286D20531229BCef773', '0xf220D3b4DFb23C4ade8C88E526C1353AbAcbC38F',
  '0xA83c336B20401Af773B6219BA5027174338D1836'] as const;
// Singletons: Safe 1.4.1, GnosisSafe 1.3.0 canonical; GnosisSafe 1.3.0, SafeL2 1.4.1 zksync;
// Safe 1.5.0 canonical.
const [S141, S130, Z130, Z141L2, S150] = ['0x41675C099F32341bf84BFc5382aF534df5C7461a',
  '0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552', '0xB00ce5CCcdEf57e539ddcEd01DF43a13855d9910',
  '0x610fcA2e0279Fa1F8C00c8c2F71dF522AD469380', '0xFf51A5898e281Db6DfC7855790607438dF2ca44b',
] as const;
const p = (type: string, components?: unknown[], name = 'a') =>
  ({ internalType: type, name, type, components });
const APPROVE = { name: 'approve', payable: false,
  inputs: [p('address', undefined, 'spender'), p('uint256', undefined, 'value')] };
// The shapes that the Transaction Builder exports: unused fields are null.
const APPROVE_TX = { to: USDC, value: '0', data: null, contractMethod: APPROVE,
  contractInputsValues: { spender: DEAD.toLowerCase(), value: '1000000' } };
const DEAD_TX = { to: DEAD, value: '1', data: '0x', contractMethod: null,
  contractInputsValues: null };
const APPROVE_DATA = encodeFunctionData({ abi: erc20Abi, functionName: 'approve',
  args: [DEAD, 1000000n] });
const APPROVE_ARGS = [{ name: 'spender', type: 'address', value: DEAD },
  { name: 'value', type: 'uint256', value: '1000000' }];
const MAX = 2n ** 256n - 1n;
const T0 = 'transactions[0]';
const A = `${T0}.contractInputsValues."a"`;
const ZERO_RULE = 'the zero address; use the Safe address to call the Safe itself';
const INT_RULE = 'not an integer, decimal or 0x hex';

const word = (n: bigint) => n.toString(16).padStart(64, '0');
const batch = (transactions: unknown, over: Tx = {}) => JSON.stringify({ version: '1.0',
  chainId: '11155111', createdAt: 1733312000000, meta: { name: 'Transactions Batch',
    txBuilderVersion: '1.18.0', createdFromSafeAddress: SAFE, createdFromOwnerAddress: '' },
  transactions, ...over });
const TUPLE = p('tuple', [p('address', undefined, 'who'), p('uint256', undefined, 'amount')]);

/** The call of f(inputs) with the contractInputsValues. */
function f(inputs: unknown[], values: Tx): Call {
  const [tx] = parseBatch(batch([{ to: DEAD, value: '0', contractMethod: { name: 'f',
    payable: false, inputs }, contractInputsValues: values }])).transactions;
  assert.ok(tx);
  return encodeCall(tx);
}

/** code: the contracts with code besides the Safe, whose own code is safeCode. */
let world: { chainId: string; safeCode: string; code: string[]; config: unknown;
  singleton: string; version: string };
let hits: { path: string; method?: string; params?: unknown[] }[] = [];

function rpcResult(rpc: { method?: string; params?: unknown[] }): string {
  const answers: Record<string, string> = { eth_chainId: world.chainId,
    eth_getStorageAt: `0x${world.singleton.slice(2).padStart(64, '0')}`,
    eth_call: encodeAbiParameters([{ type: 'string' }], [world.version]) };
  const address = String(rpc.params?.[0]);
  const code = address === SAFE ? world.safeCode : world.code.includes(address) ? '0x60' : '0x';
  return answers[rpc.method ?? ''] ?? code;
}

/** The addresses whose code was read, in order. */
const codeReads = () => hits.filter((h) => h.method === 'eth_getCode').map((h) => h.params?.[0]);

async function handle(req: IncomingMessage, res: ServerResponse) {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  const rpc: { method?: string; params?: unknown[] } = text ? JSON.parse(text) : {};
  const path = req.url ?? '';
  hits.push({ path, ...rpc });
  const result = rpcResult(rpc);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(path.startsWith('/api/') ? world.config
    : { jsonrpc: '2.0', id: 1, result }));
}

const server = createServer((req, res) => { void handle(req, res); }).listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const host = new URL(origin).host;
const ARGV = ['--chain', 'sep', '--safe', SAFE, '--rpc-url', `${origin}/rpc`];
const QUIET = { isTTY: false, out: () => {}, err: () => {},
  confirm: () => Promise.resolve(false) };

after(() => { server.closeAllConnections(); server.close(); });
after(() => { rmSync(DIR, { recursive: true, force: true }); });
beforeEach(() => {
  world = { chainId: '0xaa36a7', safeCode: '0x60', code: [...MULTISENDS], config: {}, singleton: S141,
    version: '1.4.1' };
  hits = [];
  process.env.SAFE_AGENT_SKILL_TEST = '1';
});

async function run(file: string, flags: string[] = []) {
  writeFileSync(FILE, file);
  const io = { stdout: '', stderr: '', isTTY: false, confirm: () => Promise.resolve(false),
    out: (text: string) => { io.stdout += text; }, err: (text: string) => { io.stderr += text; } };
  const code = await main(['tx', 'build', ...ARGV, '--from-file', FILE, ...flags], COMMANDS, io);
  return { code, stdout: io.stdout, stderr: io.stderr };
}

async function json(file: string) {
  const r = await run(file, ['--json']);
  return { ...r, ...(JSON.parse(r.stdout) as Out) };
}

async function refused(file: string, message: string) {
  const r = await json(file);
  assert.deepEqual([r.code, r.error], [EXIT.refused, { code: 'refused', message }]);
}

test('each ABI type: the value is converted and encoded as viem encodes it', () => {
  const nested = p('tuple[]', [p('uint256[]', undefined, 'ids'),
    p('tuple[]', [p('bool', undefined, 'on'), p('bytes4', undefined, 'sel')], 'inner')]);
  const cases: [string, unknown, string, unknown][] = [
    ['address', p('address'), DEAD.toLowerCase(), DEAD],
    ['address', p('address'), `0x${DEAD.slice(2).toUpperCase()}`, DEAD],
    ['uint256', p('uint256'), MAX.toString(), MAX],
    ['uint256', p('uint256'), `0x${'F'.repeat(64)}`, MAX],
    ['uint256', p('uint256'), ' "42" ', 42n], ['uint8', p('uint8'), '255', 255n],
    ['int8', p('int8'), '-128', -128n], ['int8', p('int8'), '-0x80', -128n],
    ['int8', p('int8'), '127', 127n], ['int256', p('int256'), `${-(2n ** 255n)}`, -(2n ** 255n)],
    ['bool', p('bool'), 'True', true], ['bool', p('bool'), ' 0 ', false],
    ['bytes', p('bytes'), '0x', '0x'], ['bytes', p('bytes'), '0xdeadBEEF', '0xdeadBEEF'],
    ['bytes32', p('bytes32'), `0x${'ab'.repeat(32)}`, `0x${'ab'.repeat(32)}`],
    ['string', p('string'), ' a, "b" ', ' a, "b" '],
    ['address[]', p('address[]'), `[${DEAD.toLowerCase()}, "${USDC}"]`, [DEAD, USDC]],
    ['uint256[2]', p('uint256[2]'), '[1, "0x2"]', [1n, 2n]],
    ['uint256[]', p('uint256[]'), '[6426191757410075707, 9007199254740993]',
      [6426191757410075707n, 9007199254740993n]],
    ['(address who, uint256 amount)', TUPLE, `["${DEAD}", 9007199254740993]`,
      [DEAD, 9007199254740993n]],
    ['uint8[][]', p('uint8[][]'), '[[1, 2], [], [3]]', [[1n, 2n], [], [3n]]],
    ['bool[]', p('bool[]'), "[true, 'False', 1]", [true, false, true]],
    ['string[]', p('string[]'), '["a", "b,c"]', ['a', 'b,c']],
    ['string[2][]', p('string[2][]'), '[["a", ""]]', [['a', '']]],
    ['(address who, uint256 amount)', TUPLE, `{"amount": "5", "who": "${DEAD}"}`, [DEAD, 5n]],
    ['(address who, uint256 amount)', TUPLE, `["${DEAD}", 5]`, [DEAD, 5n]],
    ['(uint256[] ids, (bool on, bytes4 sel)[] inner)[]', nested, '[{"ids": ["1", 2], "inner": ' +
      '[[true, "0x12345678"], {"on": false, "sel": "0x00000000"}]}]',
    [[[1n, 2n], [[true, '0x12345678'], [false, '0x00000000']]]]]];
  for (const [signature, param, text, expected] of cases) {
    const call = f([param], { a: text });
    assert.deepEqual(call.args?.[0]?.value, expected, `${signature} ${text}`);
    const abi: Abi = parseAbi([`function f(${signature})`]);
    assert.equal(call.data, encodeFunctionData({ abi, functionName: 'f', args: [expected] })
      .toLowerCase(), `${signature} ${text}`);
  }
});

test('a value that does not fit its type is a usage error that names it', () => {
  const cases: [unknown, string | undefined, string][] = [
    ...['INVALID', DEAD.slice(2), undefined].map((v): [unknown, string | undefined, string] =>
      [p('address'), v, ' (address): not an address (0x and 40 hex digits)']),
    [p('address'), BAD_CHECKSUM, ' (address): the address checksum is not valid'],
    [p('uint8'), '256', ' (uint8): 256 is not in 0 to 255'],
    [p('uint256'), `${MAX + 1n}`, ` (uint256): ${MAX + 1n} is not in 0 to ${MAX}`],
    [p('uint256'), '-1', ` (uint256): -1 is not in 0 to ${MAX}`],
    [p('int8'), '-129', ' (int8): -129 is not in -128 to 127'],
    [p('int8'), '0x80', ' (int8): 128 is not in -128 to 127'],
    ...['ff', '0x', '1.5', '1e3', '', '- 1'].map((v): [unknown, string, string] =>
      [p('uint256'), v, ` (uint256): ${INT_RULE}`]),
    [p('bool'), 'yes', ' (bool): not true or false'],
    [p('bytes'), '0x123', ' (bytes): not 0x and an even number of hex digits'],
    [p('bytes32'), `0x${'ab'.repeat(31)}`, ' (bytes32): 31 bytes, not 32'],
    [p('bytes4'), '0x1234567890', ' (bytes4): 5 bytes, not 4'],
    [p('uint256[2]'), '[1]', ' (uint256[2]): 1 items, not 2'],
    [p('uint256[]'), '1, 2', ' (uint256[]): not an array'],
    ...['[1,,2]', '[1,]'].map((v): [unknown, string, string] =>
      [p('uint256[]'), v, `[1] (uint256): ${INT_RULE}`]),
    [p('uint8[]'), '[1, 300]', '[1] (uint8): 300 is not in 0 to 255'],
    [TUPLE, '{"who":', ' (tuple): not valid JSON'],
    [TUPLE, `{"who": "${DEAD}"}`, ' (tuple): no value for component amount'],
    [TUPLE, `["${DEAD}"]`, ' (tuple): not a JSON array of 2 values or an object'],
    ...['1e3', '1.0'].map((n): [unknown, string, string] =>
      [TUPLE, `["${DEAD}", ${n}]`, `[1] (uint256): ${INT_RULE}`]),
    [p('tuple', [p('bool')]), '["false"]', '[0] (bool): in JSON, write true or false'],
    [p('string[]'), '["a", 1]', '[1] (string): not a string'],
    [p('string[]'), '[a]', ' (string[]): not valid JSON']];
  for (const [param, text, message] of cases) {
    const values = text === undefined ? {} : { a: text };
    assert.throws(() => f([param], values), { code: 'usage', message: A + message });
  }
});

test('the Transaction Builder forms: no data, receive, unnamed inputs, missing values', () => {
  const receive = { name: 'receive', payable: true, inputs: [] };
  const [transfer, upper, recv] = parseBatch(batch([{ ...DEAD_TX, data: null },
    { ...DEAD_TX, data: '0xDEADBEEF' }, { ...DEAD_TX, data: '', contractMethod: receive }]))
    .transactions.map(encodeCall);
  assert.deepEqual(transfer, { to: DEAD, value: 1n, data: '0x', method: null, args: null });
  assert.deepEqual([upper?.data, recv?.data], ['0xdeadbeef', '0x']);
  const abi = parseAbi(['function f()', 'function f(uint8, string, string)']);
  assert.equal(f([], {}).data, encodeFunctionData({ abi, functionName: 'f', args: [] }));
  assert.equal(f([p('uint8', undefined, ''), p('string', undefined, ''), p('string')],
    { 0: '7', a: 'x', 1: 'second' }).data, encodeFunctionData({ abi, functionName: 'f',
    args: [7, 'second', 'x'] }));
  assert.equal(f([p('string')], {}).data, encodeFunctionData({
    abi: parseAbi(['function f(string)']), functionName: 'f', args: [''] }));
});

test('a contractInputsValues key that fits no input is a usage error, not an empty string', () => {
  const noInput = (key: string) => `${T0}.contractInputsValues."${key}": f has no input with ` +
    'this name, nor an unnamed input with this index';
  const [named, unnamed] = [p('string', undefined, 'memo'), p('string', undefined, '')];
  const cases: [unknown[], string][] = [[[named], 'meno'], [[named], 'Memo'], [[named], '0'],
    [[named, unnamed], '0'], [[unnamed], '1'], [[unnamed], ''], [[], 'memo']];
  for (const [inputs, key] of cases) {
    assert.throws(() => f(inputs, { [key]: 'x' }), { code: 'usage', message: noInput(key) });
  }
  assert.deepEqual(f([named, unnamed], { memo: 'x', 1: 'y' }).args?.map((a) => a.value), ['x', 'y']);
});

test('a malformed file is a usage error that names the transaction and the field', () => {
  const tx = (over: Tx) => batch([{ ...APPROVE_TX, ...over }]);
  const method = (over: Tx) => tx({ contractMethod: { ...APPROVE, ...over } });
  const input = (param: unknown) => method({ inputs: [param] });
  const [M, V] = [`${T0}.contractMethod`, `${T0}.contractInputsValues`];
  let deep: unknown = p('bool');
  for (let i = 0; i < 17; i++) deep = p('tuple', [deep]);
  const cases: [string, string][] = [['nope', 'the file is not a JSON object'],
    ['[]', 'the file is not a JSON object'],
    ...[11155111, '0x1', '', '011155111', null].map((chainId): [string, string] =>
      [batch([APPROVE_TX], { chainId }), 'chainId: not a chain ID as a string of digits']),
    ...[[], Array(101).fill(DEAD_TX), { 0: DEAD_TX }, null].map((t): [string, string] =>
      [batch(t), 'transactions: not an array of 1 to MAX_CALLS = 100 items']),
    [batch(['x']), `${T0}: not an object`],
    [tx({ to: DEAD.slice(2) }), `${T0}.to: not an address (0x and 40 hex digits)`],
    [tx({ to: BAD_CHECKSUM }), `${T0}.to: the address checksum is not valid`],
    [tx({ to: zeroAddress }), `${T0}.to: ${ZERO_RULE}`],
    [batch([DEAD_TX, { ...DEAD_TX, to: zeroAddress }]), `transactions[1].to: ${ZERO_RULE}`],
    ...[1, '-1', '1.5', '', `${MAX + 1n}`].map((value): [string, string] => [tx({ value }),
      `${T0}.value: not a whole number of wei from 0 to 2^256 - 1, as a string`]),
    [tx({ data: '0x1', contractMethod: null }),
      `${T0}.data: not 0x and an even number of hex digits`],
    [tx({ data: '0x' }), `${T0}: both data and contractMethod; give one`],
    [method({ name: 'approve(address,uint256)' }), `${M}.name: not a name`],
    [method({ payable: 'false' }), `${M}.payable: not true or false`],
    [method({ inputs: null }), `${M}.inputs: not an array`],
    ...['uint', 'int', 'uint7', 'uint264', 'bytes0', 'bytes33', 'fixed128x18', 'function',
      'address[0]', 'Uint256', 'tuple(uint256)'].map((type): [string, string] =>
      [input({ name: 'a', type }), `${M}.inputs[0].type: not a supported ABI type: address, ` +
        'bool, string, bytes, bytes1 to bytes32, uint8 to uint256 and int8 to int256 in steps ' +
        'of 8, tuple, and arrays of them']),
    [input({ name: 'a', type: 'tuple[]' }), `${M}.inputs[0].components: not a non-empty array`],
    ...[7, 'a\nb'].map((name): [string, string] =>
      [input({ name, type: 'bool' }), `${M}.inputs[0].name: not a name`]),
    [input(p('tuple', [p('bool', undefined, 'x\ny')])),
      `${M}.inputs[0].components[0].name: not a name`],
    [input(p(`uint8${'[]'.repeat(17)}`)), `${M}.inputs[0]: arrays and tuples nested deeper ` +
      'than MAX_NESTING = 16'],
    [input(deep), `${M}.inputs[0]${'.components[0]'.repeat(17)}: arrays and tuples nested ` +
      'deeper than MAX_NESTING = 16'],
    [tx({ contractInputsValues: { value: 1 } }), `${V}."value": not a string`],
    [tx({ contractInputsValues: { 'a\nb': 1 } }), `${V}."a\\nb": not a string`],
    [tx({ contractInputsValues: 'x' }), `${T0}.contractInputsValues: not an object`]];
  for (const [text, message] of cases) {
    assert.throws(() => parseBatch(text), { code: 'usage', message }, message);
  }
  assert.deepEqual(f([p(`uint8${'[]'.repeat(16)}`)], { a: '[]' }).args?.[0]?.value, []);
});

test('MultiSend packing: operation 0, to, value, data size, data; one call stays a call', () => {
  const calls = parseBatch(batch([APPROVE_TX, DEAD_TX])).transactions.map(encodeCall);
  const packed = concat(calls.map((c) => encodePacked(['uint8', 'address', 'uint256', 'uint256',
    'bytes'], [0, c.to, c.value, BigInt(size(c.data)), c.data])));
  const data = multiSendData(calls);
  assert.equal(data, encodeFunctionData({ abi: parseAbi(['function multiSend(bytes)']),
    functionName: 'multiSend', args: [packed] }).toLowerCase());
  // 85 + 68 bytes, then 85 bytes, padded to 256: written out from the MultiSend layout.
  assert.equal(data, `0x8d80ff0a${word(0x20n)}${word(238n)}00${USDC.slice(2).toLowerCase()}${
    word(0n)}${word(68n)}${APPROVE_DATA.slice(2)}00${DEAD.slice(2).toLowerCase()}${word(1n)}${
    word(0n)}${'0'.repeat(36)}`);
  assert.deepEqual(toSafeTx(calls.slice(0, 1), null),
    { to: USDC, value: 0n, data: APPROVE_DATA, operation: 0 });
  assert.deepEqual(toSafeTx(calls, USDC), { to: USDC, value: 0n, data, operation: 1 });
  assert.throws(() => toSafeTx(calls, null), /several calls need a MultiSendCallOnly address/);
});

test('one call: the call itself, with no RPC request', async () => {
  const r = await json(batch([APPROVE_TX]));
  assert.deepEqual([r.code, r.stderr, hits], [0, '', []]);
  assert.deepEqual(r.data, { chain: 'sep', chainId: 11155111, safe: SAFE,
    calls: [{ to: USDC, value: '0', data: APPROVE_DATA, method: 'approve', args: APPROVE_ARGS }],
    multiSend: null,
    safeTx: { to: USDC, value: '0', data: APPROVE_DATA, operation: 0 } });
});

test('two calls: the text, and a delegatecall to the MultiSendCallOnly found', async () => {
  const r = await run(batch([APPROVE_TX, DEAD_TX]));
  const calls = parseBatch(batch([APPROVE_TX, DEAD_TX])).transactions.map(encodeCall);
  assert.deepEqual([r.code, r.stderr, r.stdout.split('\n')], [0, '', [
    `Safe ${SAFE} on sep (11155111), 2 call(s):`,
    `1. to ${USDC}, value 0 wei: approve(spender: ${DEAD}, value: 1000000)`,
    `2. to ${DEAD}, value 1 wei: data 0x`,
    `Safe transaction: to ${MULTISENDS[0]} (MultiSendCallOnly 1.4.1, evm flavour), value 0 wei, ` +
    'operation 1 (delegatecall)', `Data: ${multiSendData(calls)}`, '']]);
  assert.deepEqual(hits.map((h) => [h.path, h.method, h.params]), [['/rpc', 'eth_chainId', []],
    ['/rpc', 'eth_getCode', [SAFE, 'latest']],
    ['/rpc', 'eth_call', [{ to: SAFE, data: '0xffa1ad74' }, 'latest']],
    ['/rpc', 'eth_getStorageAt', [SAFE, '0x0', 'latest']],
    ['/rpc', 'eth_getCode', [MULTISENDS[0], 'latest']]]);
});

test('MultiSendCallOnly: by the flavour of the singleton and the Safe version', async () => {
  const [M141, M130, M130E, M141Z, M130Z, M150] = MULTISENDS;
  const all = [...MULTISENDS];
  const ep = endpoint(`${origin}/rpc`);
  assert.ok(ep !== null);
  const cases: [string, string, string, string, string[], string, string, string[]][] = [
    ['sep', '0xaa36a7', S141, '1.4.1', all, M141, '1.4.1, evm', [M141]],
    ['sep', '0xaa36a7', S130, '1.3.0', all, M130, '1.3.0, evm', [M130]],
    ['sep', '0xaa36a7', S130, '1.3.0', [M130E], M130E, '1.3.0, evm', [M130, M130E]],
    ['zksync', '0x144', Z130, '1.3.0', all, M130Z, '1.3.0, zksync', [M130Z]],
    ['zksync', '0x144', Z141L2, '1.4.1', all, M141Z, '1.4.1, zksync', [M141Z]],
    ['sep', '0xaa36a7', S150, '1.5.0', all, M150, '1.5.0, evm', [M150]]];
  for (const [chain, hexId, singleton, version, code, msco, label, asked] of cases) {
    [world, hits] = [{ ...world, chainId: hexId, singleton, version, code }, []];
    const got = await findMultiSend(ep, chain, SAFE);
    assert.deepEqual([got.address, `${got.version}, ${got.flavour}`], [msco, label]);
    assert.deepEqual(codeReads(), [SAFE, ...asked]);
  }
  world = { ...world, chainId: '0xaa36a7', singleton: S130, version: '1.3.0', code: [] };
  await refused(batch([DEAD_TX, DEAD_TX]), 'no MultiSendCallOnly for a Safe "1.3.0" of the evm ' +
    `flavour on sep: no code at ${M130}, ${M130E}`);
  // zkSync singleton on Sepolia refused even if bytecode exists at M141Z
  [world, hits] = [{ ...world, singleton: Z141L2, version: '1.4.1', code: [M141, M141Z] }, []];
  await refused(batch([DEAD_TX, DEAD_TX]), 'no MultiSendCallOnly for a Safe "1.4.1" of the ' +
    'zksync flavour on sep: none deployed on chain 11155111');
  assert.deepEqual(codeReads(), [SAFE]);
  world = { ...world, singleton: Z130, version: '1.5.0', code: all };
  await refused(batch([DEAD_TX, DEAD_TX]), 'no MultiSendCallOnly for a Safe "1.5.0" of the ' +
    'zksync flavour on sep: none deployed on chain 11155111');
  [world.chainId, hits] = ['0x1', []];
  await refused(batch([DEAD_TX, DEAD_TX]), `the RPC ${host} serves chain 1, not sep (11155111)`);
  assert.equal(hits.length, 1);
});

test('several calls: refused for an address that is no Safe contract', async () => {
  const file = batch([DEAD_TX, DEAD_TX]);
  world.safeCode = '0x';
  await refused(file, `no contract at ${SAFE} on sep`);
  // EIP-7702: the account runs the code of a Safe singleton, but its own key can still sign.
  world.safeCode = `0xef0100${S141.slice(2).toLowerCase()}`;
  await refused(file, `${SAFE} on sep is an account with an EIP-7702 delegation, not a Safe ` +
    'proxy: its key can act alone');
  assert.deepEqual(codeReads(), [SAFE, SAFE]);
});

test('without --rpc-url, several calls use the public RPC of the Safe Config Service', async () => {
  world.config = { publicRpcUri: { authentication: 'NO_AUTHENTICATION', value: `${origin}/pub` } };
  writeFileSync(FILE, batch([DEAD_TX, DEAD_TX]));
  const r = await build({ chain: 'sep', safe: SAFE, 'from-file': FILE }, { io: QUIET }, origin);
  assert.equal((r.data as Out['data'])?.multiSend, MULTISENDS[0]);
  assert.deepEqual(hits.map((h) => h.path),
    ['/api/v1/chains/11155111/', ...Array<string>(5).fill('/pub')]);
});

test('the chain ID of the file must be the chain of --chain', async () => {
  await refused(batch([APPROVE_TX], { chainId: '1' }), 'the file is for chain 1, not sep ' +
    '(11155111). Nothing was built.');
  await refused(batch([APPROVE_TX, DEAD_TX], { chainId: '100' }), 'the file is for chain 100, ' +
    'not sep (11155111). Nothing was built.');
  assert.deepEqual(hits, []);
});

test('meta.createdFromSafeAddress: a warning on stderr when it is not --safe', async () => {
  const warning = (shown: string) => 'safe: warning: meta.createdFromSafeAddress is ' +
    `${shown}, not --safe ${SAFE}\n`;
  const cases: [unknown, string][] = [[SAFE.toLowerCase(), ''], ['', ''], [undefined, ''],
    [DEAD, warning(DEAD)], ['\u001b[31mevil', warning('not an address')], [7, warning('not ' +
    'an address')]];
  for (const [created, stderr] of cases) {
    const r = await json(batch([APPROVE_TX], { meta: { createdFromSafeAddress: created } }));
    assert.deepEqual([r.code, r.stderr], [0, stderr]);
  }
  assert.equal((await json(batch([APPROVE_TX], { meta: null }))).stderr, '');
});

test('text output: a file key or a file path with a newline stays on one line', async () => {
  const key = await run(batch([{ ...APPROVE_TX, contractInputsValues: { 'a\nb': 1 } }]));
  assert.deepEqual(key, { code: 2, stdout: '',
    stderr: `safe: ${T0}.contractInputsValues."a\\nb": not a string\n` });
  const io = { stderr: '', isTTY: false, confirm: () => Promise.resolve(false), out: () => {},
    err: (text: string) => { io.stderr += text; } };
  const missing = join(DIR, 'x\nResult.json');
  const code = await main(['tx', 'build', ...ARGV, '--from-file', missing], COMMANDS, io);
  const shown = missing.replaceAll('\n', '\\n');
  assert.deepEqual([code, io.stderr],
    [2, `safe: --from-file: ENOENT: no such file or directory, open '${shown}'\n`]);
});

test('the file: at most 1 MiB, UTF-8, and a read error is a usage error', async () => {
  const text = batch([APPROVE_TX]);
  assert.equal((await run(text.padEnd(1024 * 1024))).code, 0);
  const big = await json(`${text.padEnd(1024 * 1024)} `);
  assert.deepEqual(big.error, { code: 'usage', message: '--from-file: over MAX_FILE_BYTES = ' +
    '1048576' });
  const values = { chain: 'sep', safe: SAFE, 'from-file': FILE };
  const bytes = Buffer.from(text);
  bytes[bytes.indexOf('Transactions')] = 0xff;
  writeFileSync(FILE, bytes);
  await assert.rejects(build(values, { io: QUIET }), { code: 'usage', message: '--from-file: not valid UTF-8' });
  const missing = join(DIR, 'missing.json');
  await assert.rejects(build({ ...values, 'from-file': missing }, { io: QUIET }), {
    code: 'usage', message: `--from-file: ENOENT: no such file or directory, open '${missing}'` });
});

test('--from-file refuses a FIFO at once', () => {
  const fifo = join(DIR, 'fifo');
  execFileSync('mkfifo', [fifo]);
  // In a child: an open that waits for a writer would also keep this process alive.
  const child = spawnSync(process.execPath, [CLI, 'tx', 'build', ...ARGV, '--from-file', fifo],
    { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
  assert.deepEqual([child.status, child.stderr], [2, `safe: --from-file: ${fifo} is not a ` +
    'regular file; --from-file - reads a pipe on stdin\n']);
});

test('--from-file - reads UTF-8 from a pipe of at most 1 MiB, never from a terminal', async () => {
  const pipe = (...chunks: Uint8Array[]) => Readable.from(chunks);
  const sign = Buffer.from('€');
  assert.equal(await readSource('-', pipe(sign.subarray(0, 1), sign.subarray(1))), '€');
  const cases: [Readable & { isTTY?: boolean }, string][] = [
    [Object.assign(pipe(sign), { isTTY: true }), '- reads a pipe, not a terminal'],
    [pipe(sign.subarray(0, 1)), 'not valid UTF-8'],
    [pipe(Buffer.alloc(1024 * 1024), sign), 'over MAX_FILE_BYTES = 1048576']];
  for (const [stdin, why] of cases) {
    await assert.rejects(readSource('-', stdin), { code: 'usage', message: `--from-file: ${why}` });
  }
});

test('node src/cli.ts tx build --json prints one JSON line, from a file or stdin', async () => {
  writeFileSync(FILE, batch([APPROVE_TX, DEAD_TX]));
  const calls = parseBatch(batch([APPROVE_TX, DEAD_TX])).transactions.map(encodeCall);
  const expected = `${JSON.stringify({ ok: true, data: { chain: 'sep', chainId: 11155111,
    safe: SAFE, calls: [
      { to: USDC, value: '0', data: APPROVE_DATA, method: 'approve', args: APPROVE_ARGS },
      { to: DEAD, value: '1', data: '0x', method: null, args: null }], multiSend: MULTISENDS[0],
    safeTx: { to: MULTISENDS[0], value: '0', data: multiSendData(calls), operation: 1 } } })}\n`;
  for (const from of [FILE, '-']) {
    const child = spawn(process.execPath, [CLI, 'tx', 'build', ...ARGV, '--from-file', from,
      '--json'], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(from === '-' ? batch([APPROVE_TX, DEAD_TX]) : '');
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += String(chunk)));
    assert.deepEqual(await once(child, 'close'), [0, null]);
    assert.equal(stdout, expected);
  }
});

test('toSafeTx and multiSendData throw plain errors; readSource, findMultiSend, buildOn, and summary work',
  async () => {
    const sampleCall: Call = { to: DEAD, value: 0n, data: '0x', method: null, args: null };
    // Command input cannot reach these, so they are bugs: main() reports a plain Error as internal.
    const isBug = (message: RegExp) => (err: unknown) =>
      err instanceof Error && !(err instanceof CliError) && message.test(err.message);
    assert.throws(() => toSafeTx([], null), isBug(/at least one call/));
    assert.throws(() => toSafeTx([sampleCall, sampleCall], null), isBug(/MultiSendCallOnly/));
    assert.throws(() => multiSendData([sampleCall, { ...sampleCall, to: zeroAddress }]),
      isBug(/^calls\[1\]\.to is the zero address/));

    writeFileSync(FILE, batch([APPROVE_TX]));
    assert.equal(await readSource(FILE), batch([APPROVE_TX]));
    await assert.rejects(
      () => readSource(join(DIR, 'does-not-exist.json')),
      (err: unknown) => err instanceof CliError && err.code === 'usage',
    );

    const ep = endpoint(`${origin}/rpc`);
    assert.ok(ep !== null);
    const msco = await findMultiSend(ep, 'sep', SAFE);
    assert.equal(msco.address, MULTISENDS[0]);

    const built = await buildOn(
      parseBatch(batch([APPROVE_TX])),
      { chain: 'sep', chainId: 11155111, safe: SAFE, find: () => Promise.resolve(msco) },
      QUIET,
    );
    assert.equal(built.safeTx.operation, 0);
    const res = summary(built);
    assert.ok(res.text.some((line) => line.includes('operation 0 (call)')));
  });

test('decodeStrictUtf8 gives null for bytes that are not UTF-8', () => {
  assert.equal(decodeStrictUtf8(Buffer.from('\ufeffhé 🚀')), 'hé 🚀');
  assert.equal(decodeStrictUtf8(new Uint8Array()), '');
  for (const bad of [[0xff], [0xc3], [0xed, 0xa0, 0x80], [0xc0, 0x80]]) {
    assert.equal(decodeStrictUtf8(new Uint8Array(bad)), null, String(bad));
  }
});

test('--batch takes the JSON itself, with the limit of a file, and not together with a file', async () => {
  const text = batch([DEAD_TX]);
  const values = { chain: 'sep', safe: SAFE, batch: text };
  writeFileSync(FILE, text);
  const fromFile = await build({ chain: 'sep', safe: SAFE, 'from-file': FILE }, { io: QUIET });
  assert.deepEqual(await build(values, { io: QUIET }), fromFile);
  const one = { code: 'usage', message: 'give one of --from-file and --batch' };
  await assert.rejects(build({ ...values, 'from-file': FILE }, { io: QUIET }), one);
  await assert.rejects(build({ chain: 'sep', safe: SAFE }, { io: QUIET }), one);
  await assert.rejects(build({ ...values, batch: 'é'.repeat(524289) }, { io: QUIET }),
    { code: 'usage', message: '--batch: over MAX_FILE_BYTES = 1048576' });
});
