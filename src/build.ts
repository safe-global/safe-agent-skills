import { encodeFunctionData, getAddress, isAddress, maxUint256, size, zeroAddress } from 'viem';
import type { Abi, Address, Hex } from 'viem';
import { chainIdOf } from './chains.ts';
import type { Command, Context, Io, Result, Values } from './cli.ts';
import { WEI_RE, addressOption, option, requiredOption, rpcOption } from './command-input.ts';
import { multiSendCallOnlyFor } from './deployments.ts';
import type { Flavour } from './deployments.ts';
import { CliError } from './errors.ts';
import { NOT_UTF8, decodeStrictUtf8, readRegularFileSync } from './fs-safe.ts';
import { encodeBatch } from './guard.ts';
import { ADDRESS_FORM_RE, isHex, isObject, parseJson, quote } from './lib.ts';
import { CONFIG_URL } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';
import { connect, findDeployment, supportedVersion } from './safe-read.ts';

type Param = { name: string; type: string; components?: Param[] };
type Method = { name: string; inputs: Param[]; payable: boolean };
type Body = { data: Hex } | { method: Method; values: Map<string, string> };
type BatchTx = { index: number; to: Address; value: bigint } & Body;
type Batch = { chainId: string; createdFromSafe: unknown; transactions: BatchTx[] };
type Arg = { name: string; type: string; value: unknown };
export type Call = { to: Address; value: bigint; data: Hex; method: string | null;
  args: Arg[] | null };
type SafeTx = { to: Address; value: bigint; data: Hex; operation: 0 | 1 };
/** path: the place of a value in the file, for messages; json: the value comes from JSON. */
type At = { path: string; json: boolean };

const MAX_CALLS = 100;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_NESTING = 16;
const FROM_1_3_0 = 'MultiSendCallOnly exists from Safe 1.3.0';
const OPERATIONS = ['call', 'delegatecall'] as const;
// The Transaction Builder sends no calldata for these two.
const NO_CALLDATA = new Set(['receive', 'fallback']);
const BOOLS = new Map([['true', true], ['1', true], ['false', false], ['0', false]]);
const CHAIN_ID_RE = /^[1-9][0-9]{0,19}$/;
const NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const ARG_NAME_RE = /^(?:[A-Za-z_$][A-Za-z0-9_$]*)?$/;
const INT_BITS = Array.from({ length: 32 }, (_, i) => 8 * (i + 1)).join('|');
const TYPE_RE = new RegExp('^(?:address|bool|string|tuple|bytes(?:[1-9]|[12][0-9]|3[0-2])?|' +
  `u?int(?:${INT_BITS}))(?:\\[(?:[1-9][0-9]{0,5})?\\])*$`);
const TYPE_RULE = 'not a supported ABI type: address, bool, string, bytes, bytes1 to bytes32, ' +
  'uint8 to uint256 and int8 to int256 in steps of 8, tuple, and arrays of them';
const ARRAY_RE = /^(.+)\[([0-9]*)\]$/;
const DIMS_RE = /\[.*$/;
const INT_RE = /^-?(?:0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/;
const QUOTES_RE = /["']/g;

const usage = (message: string) => new CliError('usage', message);
const refused = (message: string) => new CliError('refused', message);
/** The Transaction Builder reads a missing, null or empty field as absent. */
const present = (value: unknown) => value !== undefined && value !== null && value !== '';
const lowerHex = (hex: Hex) => hex.toLowerCase() as Hex;

/** Any case; a mixed-case address needs a valid checksum. Returns the checksummed address. */
function toAddress(value: unknown, path: string): Address {
  if (typeof value !== 'string' || !ADDRESS_FORM_RE.test(value)) {
    throw usage(`${path}: not an address (0x and 40 hex digits)`);
  }
  const digits = value.slice(2);
  const oneCase = digits === digits.toLowerCase() || digits === digits.toUpperCase();
  if (!oneCase && !isAddress(value)) throw usage(`${path}: the address checksum is not valid`);
  return getAddress(value);
}

function checkType(value: unknown, where: string, depth: number) {
  if (typeof value !== 'string' || !TYPE_RE.test(value)) throw usage(`${where}.type: ${TYPE_RULE}`);
  const nesting = depth + value.split('[').length - 1;
  if (nesting > MAX_NESTING) {
    throw usage(`${where}: arrays and tuples nested deeper than MAX_NESTING = ${MAX_NESTING}`);
  }
  return { type: value, nesting };
}

function parseParam(raw: unknown, where: string, depth: number): Param {
  if (!isObject(raw)) throw usage(`${where}: not an object`);
  const { name = '', components } = raw;
  if (typeof name !== 'string' || !ARG_NAME_RE.test(name)) throw usage(`${where}.name: not a name`);
  const { type, nesting } = checkType(raw.type, where, depth);
  if (!type.startsWith('tuple')) return { name, type };
  if (!Array.isArray(components) || components.length === 0) {
    throw usage(`${where}.components: not a non-empty array`);
  }
  return { name, type, components: components.map((c: unknown, k) =>
    parseParam(c, `${where}.components[${k}]`, nesting + 1)) };
}

function parseMethod(raw: unknown, where: string): Method {
  if (!isObject(raw)) throw usage(`${where}: not an object`);
  const { name, inputs, payable } = raw;
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw usage(`${where}.name: not a name`);
  if (typeof payable !== 'boolean') throw usage(`${where}.payable: not true or false`);
  if (!Array.isArray(inputs)) throw usage(`${where}.inputs: not an array`);
  return { name, payable,
    inputs: inputs.map((p: unknown, j) => parseParam(p, `${where}.inputs[${j}]`, 0)) };
}

function parseValues(raw: unknown, where: string): Map<string, string> {
  if (raw === undefined || raw === null) return new Map();
  if (!isObject(raw)) throw usage(`${where}: not an object`);
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') throw usage(`${where}.${quote(key)}: not a string`);
    values.set(key, value);
  }
  return values;
}

/** The key of an input in contractInputsValues: its name, or its index without one. */
const inputKey = (input: Param, index: number) => input.name || String(index);

/** A typo in a key would leave its input without a value, and a string without one encodes as
 * the empty string. */
function checkKeys(values: Map<string, string>, { name, inputs }: Method, where: string): void {
  const known = new Set(inputs.map(inputKey));
  for (const key of values.keys()) {
    if (known.has(key)) continue;
    throw usage(`${where}.${quote(key)}: ${name} has no input with this name, nor an unnamed ` +
      'input with this index');
  }
}

function parseBody(raw: Record<string, unknown>, at: string): Body {
  const [hasData, hasMethod] = [present(raw.data), present(raw.contractMethod)];
  if (hasData && hasMethod) throw usage(`${at}: both data and contractMethod; give one`);
  if (hasData) {
    if (!isHex(raw.data)) throw usage(`${at}.data: not 0x and an even number of hex digits`);
    return { data: raw.data };
  }
  if (!hasMethod) return { data: '0x' };
  const method = parseMethod(raw.contractMethod, `${at}.contractMethod`);
  const where = `${at}.contractInputsValues`;
  const values = parseValues(raw.contractInputsValues, where);
  checkKeys(values, method, where);
  return { method, values };
}

function parseTx(raw: unknown, index: number): BatchTx {
  const at = `transactions[${index}]`;
  if (!isObject(raw)) throw usage(`${at}: not an object`);
  const to = toAddress(raw.to, `${at}.to`);
  if (to === zeroAddress) {
    throw usage(`${at}.to: the zero address; use the Safe address to call the Safe itself`);
  }
  const value = typeof raw.value === 'string' && WEI_RE.test(raw.value) ? BigInt(raw.value) : -1n;
  if (value < 0n || value > maxUint256) {
    throw usage(`${at}.value: not a whole number of wei from 0 to 2^256 - 1, as a string`);
  }
  return { index, to, value, ...parseBody(raw, at) };
}

/**
 * Validates a Transaction Builder batch file. Unknown fields are ignored.
 *
 * Throws:
 *   CliError 'usage' that names the index and the field of the first malformed part.
 */
export function parseBatch(text: string): Batch {
  const file = parseJson(text);
  if (!isObject(file)) throw usage('the file is not a JSON object');
  const { chainId, transactions, meta } = file;
  if (typeof chainId !== 'string' || !CHAIN_ID_RE.test(chainId)) {
    throw usage('chainId: not a chain ID as a string of digits');
  }
  if (!Array.isArray(transactions) || transactions.length < 1 || transactions.length > MAX_CALLS) {
    throw usage(`transactions: not an array of 1 to MAX_CALLS = ${MAX_CALLS} items`);
  }
  return { chainId, createdFromSafe: isObject(meta) ? meta.createdFromSafeAddress : undefined,
    transactions: transactions.map(parseTx) };
}

function integer(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  const text = typeof value === 'string' ? value.replace(QUOTES_RE, '').trim() : '';
  if (!INT_RE.test(text)) return null;
  return text.startsWith('-') ? -BigInt(text.slice(1)) : BigInt(text);
}

function toInt(value: unknown, type: string, at: At): bigint {
  const n = integer(value);
  if (n === null) throw usage(`${at.path} (${type}): not an integer, decimal or 0x hex`);
  const signed = !type.startsWith('u');
  const bits = BigInt(type.replace(/^u?int/, '')) - (signed ? 1n : 0n);
  const [min, max] = [signed ? -(2n ** bits) : 0n, 2n ** bits - 1n];
  if (n < min || n > max) throw usage(`${at.path} (${type}): ${n} is not in ${min} to ${max}`);
  return n;
}

function toBool(value: unknown, at: At): boolean {
  if (typeof value === 'boolean') return value;
  const text = typeof value === 'string' && !at.json ? value.trim().toLowerCase() : '';
  const bool = BOOLS.get(text);
  if (bool !== undefined) return bool;
  throw usage(`${at.path} (bool): ${at.json ? 'in JSON, write true or false'
    : 'not true or false'}`);
}

function toBytes(value: unknown, type: string, at: At): Hex {
  if (!isHex(value)) throw usage(`${at.path} (${type}): not 0x and an even number of hex digits`);
  const want = type === 'bytes' ? null : Number(type.slice('bytes'.length));
  if (want !== null && size(value) !== want) {
    throw usage(`${at.path} (${type}): ${size(value)} bytes, not ${want}`);
  }
  return value;
}

function leaf(type: string, value: unknown, at: At): unknown {
  if (/^u?int/.test(type)) return toInt(value, type, at);
  if (type.startsWith('bytes')) return toBytes(value, type, at);
  if (type === 'address') return toAddress(value, `${at.path} (address)`);
  if (type === 'bool') return toBool(value, at);
  if (typeof value !== 'string') throw usage(`${at.path} (string): not a string`);
  return value;
}

/** The items of a Transaction Builder list "[a, b, [c]]": split at the outer commas, unquoted. */
function splitList(text: string): string[] {
  const inner = text.slice(1, -1);
  if (inner.trim() === '') return [];
  const items: string[] = [];
  let [depth, start] = [0, 0];
  for (let i = 0; i < inner.length; i++) {
    const c = inner.charAt(i);
    if (c === '[') depth++;
    else if (c === ']') depth--;
    else if (c === ',' && depth === 0) {
      items.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  items.push(inner.slice(start));
  return items.map((item) => item.replace(QUOTES_RE, '').trim());
}

function listItems(value: unknown, at: At): unknown[] | null {
  if (at.json) return Array.isArray(value) ? value : null;
  const text = typeof value === 'string' ? value.trim() : '';
  return text.startsWith('[') && text.endsWith(']') ? splitList(text) : null;
}

function convertArray(element: Param, length: string, value: unknown, at: At): unknown[] {
  const type = `${element.type}[${length}]`;
  const items = listItems(value, at);
  if (items === null) throw usage(`${at.path} (${type}): not an array`);
  if (length !== '' && items.length !== Number(length)) {
    throw usage(`${at.path} (${type}): ${items.length} items, not ${length}`);
  }
  return items.map((item, k) => convert(element, item, { ...at, path: `${at.path}[${k}]` }));
}

function convertTuple(components: Param[], value: unknown, at: At): unknown[] {
  if (Array.isArray(value) && value.length === components.length) {
    return components.map((c, k) => convert(c, value[k], { ...at, path: `${at.path}[${k}]` }));
  }
  if (!isObject(value)) {
    throw usage(`${at.path} (tuple): not a JSON array of ${components.length} values or an object`);
  }
  return components.map((c, k) => {
    if (c.name === '' || !Object.hasOwn(value, c.name)) {
      throw usage(`${at.path} (tuple): no value for component ${c.name || k}`);
    }
    return convert(c, value[c.name], { ...at, path: `${at.path}.${c.name}` });
  });
}

function convert(param: Param, value: unknown, at: At): unknown {
  const array = ARRAY_RE.exec(param.type);
  if (array !== null) {
    return convertArray({ ...param, type: array[1] ?? '' }, array[2] ?? '', value, at);
  }
  if (param.type === 'tuple') return convertTuple(param.components ?? [], value, at);
  return leaf(param.type, value, at);
}

/** JSON.parse that keeps each number written as an integer exact, as a bigint. */
function parseExact(text: string): unknown {
  try {
    return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) =>
      (typeof value === 'number' && INT_RE.test(context?.source ?? '')
        ? BigInt(context?.source ?? '') : value));
  } catch {
    return undefined; // Not JSON: the caller names the value.
  }
}

/** Tuples and string arrays are JSON, as in the Transaction Builder; other values are text. */
function argValue(param: Param, text: string, path: string): unknown {
  const base = param.type.replace(DIMS_RE, '');
  const json = base === 'tuple' || (base === 'string' && param.type !== 'string');
  if (!json) return convert(param, text, { path, json });
  const parsed = parseExact(text);
  if (parsed === undefined) throw usage(`${path} (${param.type}): not valid JSON`);
  return convert(param, parsed, { path, json });
}

/**
 * The call of one transaction: its data as given, or encoded from contractMethod and the
 * contractInputsValues. A string with no value is the empty string, as in the Transaction
 * Builder.
 *
 * Throws:
 *   CliError 'usage' that names the transaction and the input of a value that does not fit.
 */
export function encodeCall(tx: BatchTx): Call {
  const { to, value } = tx;
  if ('data' in tx) return { to, value, data: lowerHex(tx.data), method: null, args: null };
  const { name, inputs, payable } = tx.method;
  const args = inputs.map((p, j) => {
    const key = inputKey(p, j);
    const path = `transactions[${tx.index}].contractInputsValues.${quote(key)}`;
    return { name: p.name, type: p.type, value: argValue(p, tx.values.get(key) ?? '', path) };
  });
  const abi: Abi = [{ type: 'function', name, inputs, outputs: [],
    stateMutability: payable ? 'payable' : 'nonpayable' }];
  const data = NO_CALLDATA.has(name) ? '0x'
    : encodeFunctionData({ abi, functionName: name, args: args.map((a) => a.value) });
  return { to, value, data: lowerHex(data), method: name, args };
}

/** multiSend(bytes) of the calls, each with operation 0. MultiSend 1.5.0 sends a call to the zero
 * address to the Safe itself: parseBatch refuses one, so here it is a bug of the caller. */
export function multiSendData(calls: Call[]): Hex {
  for (const [i, c] of calls.entries()) {
    if (c.to === zeroAddress) {
      throw new Error(`calls[${i}].to is the zero address, which parseBatch refuses`);
    }
  }
  return encodeBatch(calls.map(({ to, value, data }) => ({ operation: 0, to, value, data })));
}

/** One call as it is; several as a delegatecall to multiSend (MultiSendCallOnly). */
export function toSafeTx(calls: Call[], multiSend: Address | null): SafeTx {
  const [first, ...rest] = calls;
  if (first === undefined) throw new Error('toSafeTx needs at least one call');
  if (rest.length === 0) {
    return { to: first.to, value: first.value, data: first.data, operation: 0 };
  }
  if (multiSend === null) throw new Error('several calls need a MultiSendCallOnly address');
  return { to: multiSend, value: 0n, data: multiSendData(calls), operation: 1 };
}

type StdinSource = AsyncIterable<Uint8Array> & { isTTY?: boolean };
const TOO_LARGE = `over MAX_FILE_BYTES = ${MAX_FILE_BYTES}`;

/** The text of a regular file. A FIFO is refused, as its open can wait forever for a writer. */
function readPath(path: string): string {
  const read = readRegularFileSync(path,
    { maxBytes: MAX_FILE_BYTES, noFollow: false, strictUtf8: true });
  if (read.ok) return read.value.text;
  const { error } = read;
  if ('message' in error) throw usage(error.message);
  if (error.kind === 'too_large') throw usage(TOO_LARGE);
  throw usage(`${path} is not a regular file; --from-file - reads a pipe on stdin`);
}

async function readStdin(stdin: StdinSource): Promise<string> {
  if (stdin.isTTY === true) throw usage('- reads a pipe, not a terminal');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    bytes += chunk.byteLength;
    if (bytes > MAX_FILE_BYTES) throw usage(TOO_LARGE);
    chunks.push(chunk);
  }
  const text = decodeStrictUtf8(Buffer.concat(chunks));
  if (text === null) throw usage(NOT_UTF8);
  return text;
}

/** The text of the file, or of stdin for '-'; stdin is a parameter for tests only. */
export async function readSource(path: string,
  stdin: StdinSource = process.stdin): Promise<string> {
  try {
    return path === '-' ? await readStdin(stdin) : readPath(path);
  } catch (error) {
    throw usage(`--from-file: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function warnSafe(created: unknown, safe: Address, io: Io): void {
  if (!present(created)) return;
  const shown = typeof created === 'string' && ADDRESS_FORM_RE.test(created) ? created : null;
  if (shown?.toLowerCase() === safe.toLowerCase()) return;
  io.err(`safe: warning: meta.createdFromSafeAddress is ${shown ?? 'not an address'}, ` +
    `not --safe ${safe}\n`);
}

type Msco = { address: Address; version: string; flavour: Flavour };
/** A batch file for one Safe on one chain: its calls, the MultiSendCallOnly of several calls,
 * and the Safe transaction. */
type Built = { chain: string; chainId: number; safe: Address; calls: Call[];
  msco: Msco | null; safeTx: SafeTx };
/** find: the MultiSendCallOnly of the Safe on the chain, asked only for several calls. */
type On = { chain: string; chainId: number; safe: Address; find: () => Promise<Msco> };

/** The MultiSendCallOnly of the Safe's VERSION() and singleton flavour, on the chain of ep, which
 * connect() checked. signal: as for rpc(). */
export async function findMultiSend(ep: RpcEndpoint, chain: string, safe: Address,
  signal?: AbortSignal): Promise<Msco> {
  const version = await supportedVersion(ep, { safe, chain }, FROM_1_3_0, { signal });
  const found = await findDeployment(ep, { safe, chain },
    `MultiSendCallOnly for a Safe ${quote(version)}`,
    (flavour, chainId) => multiSendCallOnlyFor(flavour, version, chainId), signal);
  return { ...found, version };
}

function callText(call: Call): string {
  if (call.args === null) return `data ${call.data}`;
  const args = call.args.map(({ name, type, value }) => {
    const shown = typeof value === 'object' || type === 'string'
      ? JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- a decoded ABI scalar
      : String(value);
    return name ? `${name}: ${shown}` : shown;
  });
  return `${String(call.method)}(${args.join(', ')})`;
}

/**
 * The calls of a batch file for a Safe on a chain, and its Safe transaction: several calls go
 * through the MultiSendCallOnly that on.find() gives.
 *
 * Throws:
 *   CliError 'refused' when the file is for another chain; what on.find() throws.
 */
export async function buildOn(batch: Batch, on: On, io: Io): Promise<Built> {
  const { chain, chainId, safe } = on;
  if (batch.chainId !== String(chainId)) {
    throw refused(`the file is for chain ${batch.chainId}, not ${chain} (${chainId}). ` +
      'Nothing was built.');
  }
  warnSafe(batch.createdFromSafe, safe, io);
  const calls = batch.transactions.map(encodeCall);
  const msco = calls.length === 1 ? null : await on.find();
  return { chain, chainId, safe, calls, msco, safeTx: toSafeTx(calls, msco?.address ?? null) };
}

/** The batch: --batch itself, or the text of --from-file. */
async function batchText(values: Values): Promise<string> {
  const [path, inline] = [option(values, 'from-file'), option(values, 'batch')];
  if (path !== undefined && inline === undefined) return readSource(path);
  if (path !== undefined || inline === undefined) throw usage('give one of --from-file and --batch');
  if (Buffer.byteLength(inline) > MAX_FILE_BYTES) throw usage(`--batch: ${TOO_LARGE}`);
  return inline;
}

/** Runs the command; configUrl is a parameter for tests only. */
export async function build(values: Values, { io, signal }: Pick<Context, 'io' | 'signal'>,
  configUrl = CONFIG_URL): Promise<Result> {
  const chain = requiredOption(values, 'chain');
  const chainId = chainIdOf(chain);
  const safe = addressOption(values, 'safe');
  const ep = rpcOption(values);
  const batch = parseBatch(await batchText(values));
  const find = async () =>
    findMultiSend(await connect(ep, { chain, chainId }, configUrl, signal), chain, safe, signal);
  return summary(await buildOn(batch, { chain, chainId, safe, find }, io));
}

/** The text of tx build: the calls, the MultiSendCallOnly and the Safe transaction. */
export function summary({ chain, chainId, safe, calls, msco, safeTx }: Built): Result {
  const via = msco === null ? ''
    : ` (MultiSendCallOnly ${msco.version}, ${msco.flavour} flavour)`;
  return {
    data: { chain, chainId, safe, calls, multiSend: msco?.address ?? null, safeTx },
    text: [`Safe ${safe} on ${chain} (${chainId}), ${calls.length} call(s):`,
      ...calls.map((c, i) => `${i + 1}. to ${c.to}, value ${c.value} wei: ${callText(c)}`),
      `Safe transaction: to ${safeTx.to}${via}, value ${safeTx.value} wei, ` +
      `operation ${safeTx.operation} (${OPERATIONS[safeTx.operation]})`,
      `Data: ${safeTx.data}`],
  };
}

export const BUILD: Command = {
  name: 'tx build', writes: false, agent: true,
  summary: 'Build one Safe transaction from Transaction Builder JSON; several calls ' +
    'become a MultiSendCallOnly batch.',
  options: {
    chain: { type: 'string', required: true, description: 'The chain slug, for example sep.' },
    safe: { type: 'string', required: true, description: 'The Safe address.' },
    'from-file': { type: 'string', userOnly: true,
      description: 'The Transaction Builder JSON file; - reads a pipe on stdin.' },
    batch: { type: 'string', description: 'The Transaction Builder JSON itself: {"chainId": ' +
      '"<id>", "transactions": [{"to": "<address>", "value": "<wei>", "data": "<hex>"}]}. ' +
      'Instead of data, contractMethod {name, inputs: [{name, type}], payable} with ' +
      'contractInputsValues {<input name>: "<value>"} encodes a call.' },
    'rpc-url': { type: 'string', userOnly: true, description: 'The JSON-RPC URL to find MultiSendCallOnly ' +
      '(default: the public RPC of the chain in the Safe Config Service).' },
  },
  run: (values, ctx) => build(values, ctx),
};
