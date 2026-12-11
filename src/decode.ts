import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, formatUnits, parseAbi,
  parseAbiParameter, toFunctionSelector, zeroAddress } from 'viem';
import type { AbiParameter, Address, Hex } from 'viem';
import { BATCH_CONTRACTS } from './deployments.ts';
import { CliError, EXIT } from './errors.ts';
import { adminRisks, decodeBatch, risks, safeChanges } from './guard.ts';
import type { BatchCall, Trusted, Tx } from './guard.ts';
import { call, failure } from './http.ts';
import type { Method, Reply } from './http.ts';
import { trustedOf } from './propose.ts';
import type { SafeInfo } from './propose.ts';
import { cut, fieldText, isObject, quote } from './rpc.ts';

type Param = { name: string; type: string; value: unknown };
type Token = { symbol: string; decimals: number };
/** units: in token units, else null and why. */
type Amount = { raw: string; units: string | null; why: string | null };
/** A call of execTransaction or approveHash to an address. isSafe: the service shows a Safe
 * there; call: the call that the Safe makes, raw when it is not followed; stopped: why it is not
 * followed. */
export type Nested = { safe: Address; isSafe: boolean; method: 'execTransaction' | 'approveHash';
  hash: Hex | null; call: Node | null; stopped: string | null };
/** One call. error: null when decoded or without a selector, UNKNOWN for a decoder 404, else
 * why it is not decoded; checked: the decoder answer, encoded again, is its data (the method, the
 * types and the values, not the parameter names); parameters: for a checked call, the values that
 * the CLI reads from the data; paramNames: where the parameter names come from.
 * calls: the exact local split of a batch that runs as the Safe; batchError: why it is not split;
 * batchMismatch: the decoder split it otherwise. */
export type Node = { to: Address; value: string; operation: number; data: Hex;
  method: string | null; accuracy: string | null; checked: boolean;
  paramNames: 'local ABI' | typeof DECODER_NAMES | null; parameters: Param[];
  error: string | null; calls: Node[] | null; batchError: string | null; batchMismatch: boolean;
  nested: Nested | null; amount: Amount | null };
/** The names and the tokens of a tree, by address. */
export type Shown = { names: Record<string, string>; tokens: Record<string, Token> };
/** failed: the calls not fully decoded; unchecked: the decoder answers that do not encode, so
 * they are not checked; mismatch: a batch that the decoder split otherwise; calls: the batch calls
 * in the tree; safeChanges and risks: of the inner batches and nested Safes, by their path. */
export type Found = Shown & { failed: number; unchecked: number; mismatch: boolean;
  calls: number; safeChanges: string[]; risks: string[] };
type SafeRead = Trusted[] | null | string;
/** The reads of one run: the requests left, why they stopped, each address read once. */
export type Run = { left: number; stop: string | null; names: Map<string, Promise<string | null>>;
  tokens: Map<string, Promise<Token | string>>; safes: Map<string, Promise<SafeRead>> };
/** The reads on one chain for a Safe and the contracts it trusts; deadline: why a read after
 * signal aborted is not made. */
export type Reader = { chain: string; chainId: number; signal: AbortSignal; run: Run;
  deadline: string; safe: Address; trusted: readonly Trusted[] };
/** A 2xx body, null for a 404, or why the read was not made or failed. */
type Got = { body: unknown } | null | string;
/** The Safe that a call runs as, and the contracts that this Safe trusts. */
type As = { safe: Address; trusted: readonly Trusted[] };
/** as: the Safe that the call runs as, or null; batches: the batches around it in that Safe;
 * path: where the call is in the tree. */
type Work = { node: Node; depth: number; as: As | null; batches: number; path: string };
type Answer = { method: string; accuracy: string; parameters: Param[]; batch: unknown };
type SafeCall = { method: 'execTransaction'; tx: BatchCall } | { method: 'approveHash'; hash: Hex };
type Line = { node: Node; pad: string; head: string };
type Shape = { type: string; components?: readonly Shape[] };

const DECODE_REQUESTS_MAX = 200;
const NESTED_DEPTH_MAX = 3;
const BATCH_DEPTH_MAX = 3;
const TREE_CALLS_MAX = 2000;
const ABI_DEPTH_MAX = 8;
const ABI_NODES_MAX = 10_000;
const LIMIT = `not read: DECODE_REQUESTS_MAX = ${DECODE_REQUESTS_MAX} requests were made`;
const UNKNOWN = 'unknown method';
export const MISMATCH = 'the decoder splits a batch otherwise; the exact local split is shown';
const NO_TOKEN = 'no known ERC-20 token';
const NOT_ERC20 = 'not an ERC-20 token';
const UNCHECKED = ', not checked against the data: the CLI cannot encode its types or values';
const DECODER_NAMES = 'decoder, not checked';
const DECODER = '/decoder/api/v1/data-decoder';
const INVALID = 'the decoder gave no valid answer';
const HEX_SHOWN_CHARS = 66;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/;
const TYPE_RE = /^[A-Za-z0-9_$()[\],]{1,200}$/;
const PLAIN_RE = /^(0x[0-9a-fA-F]*|-?[0-9]{1,78}|true|false)$/;
const DECIMALS_RE = /^[0-9]{1,2}$/;
const BOOL_RE = /^(true|True|false|False)$/;
const EXEC_ARGS = 'address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes';
const SAFE_ABI = parseAbi([`function execTransaction(${EXEC_ARGS})`,
  'function approveHash(bytes32)']);
const TOKEN_ABI = parseAbi(['function transfer(address, uint256)',
  'function transferFrom(address, address, uint256)', 'function approve(address, uint256)',
  'function increaseAllowance(address, uint256)']);
/** The parameter names of the Safe, MultiSend and token functions that the CLI knows. */
const NAMES: Record<string, string> = {
  [`execTransaction(${EXEC_ARGS})`]: 'to value data operation safeTxGas baseGas gasPrice ' +
    'gasToken refundReceiver signatures',
  'approveHash(bytes32)': 'hashToApprove', 'multiSend(bytes)': 'transactions',
  'addOwnerWithThreshold(address,uint256)': 'owner _threshold',
  'removeOwner(address,address,uint256)': 'prevOwner owner _threshold',
  'swapOwner(address,address,address)': 'prevOwner oldOwner newOwner',
  'changeThreshold(uint256)': '_threshold', 'enableModule(address)': 'module',
  'disableModule(address,address)': 'prevModule module', 'setGuard(address)': 'guard',
  'setModuleGuard(address)': 'moduleGuard', 'setFallbackHandler(address)': 'handler',
  'transfer(address,uint256)': 'to value', 'transferFrom(address,address,uint256)': 'from to value',
  'approve(address,uint256)': 'spender value',
  'increaseAllowance(address,uint256)': 'spender addedValue' };
const LOCAL_ABI = new Map<string, { method: string; names: string[] }>(Object.entries(NAMES)
  .map(([signature, names]) => [toFunctionSelector(signature),
    { method: signature.slice(0, signature.indexOf('(')), names: names.split(' ') }]));
/** The decoder values that viem does not take as they are: a bool as text, an address with
 * another checksum. */
const SCALARS: [RegExp, (value: unknown) => unknown][] = [
  [/^address$/, (v) => String(v).toLowerCase()],
  [/^bool$/, (v) => {
    if (!BOOL_RE.test(String(v))) throw new Error('not a bool');
    return String(v).toLowerCase() === 'true';
  }]];

export const newRun = (): Run => ({ left: DECODE_REQUESTS_MAX, stop: null, names: new Map(),
  tokens: new Map(), safes: new Map() });
export const newFound = (): Found => ({ names: {}, tokens: {}, failed: 0, unchecked: 0,
  mismatch: false, calls: 0, safeChanges: [], risks: [] });
const keyOf = (r: Reader, address: Address) => `${r.chainId}:${address.toLowerCase()}`;
const bodyOf = (got: Got): Record<string, unknown> =>
  (got !== null && typeof got === 'object' && isObject(got.body) ? got.body : {});
const nodeOf = (c: BatchCall): Node => ({ to: c.to, value: c.value.toString(),
  operation: c.operation, data: c.data, method: null, accuracy: null, checked: false,
  paramNames: null, parameters: [], error: null, calls: null, batchError: null,
  batchMismatch: false, nested: null, amount: null });
const joinPath = (path: string, part: string) => (path === '' ? part : `${path} > ${part}`);
const asTx = (c: { to: Address; value: bigint | string; data: Hex; operation: number }): Tx =>
  ({ to: c.to, value: BigInt(c.value), data: c.data, operation: c.operation === 0 ? 0 : 1 });

function once<T>(map: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const hit = map.get(key) ?? read();
  map.set(key, hit);
  return hit;
}

function gotOf(r: Reader, reply: Reply): Got {
  if (reply.status === 404) return null;
  const error = failure(reply);
  if (error === null) return { body: reply.body };
  if (error.exit === EXIT.rate_limited) r.run.stop = `not read: ${error.lines[0] ?? ''}`;
  return error.message;
}

/** One read of the decoding; a final rate limit stops the reads of the run. */
async function fetchBody(r: Reader, method: Method, path: string, body?: unknown): Promise<Got> {
  if (r.run.stop !== null) return r.run.stop;
  if (r.signal.aborted) return r.deadline;
  if (r.run.left === 0) return LIMIT;
  r.run.left -= 1;
  try {
    return gotOf(r, await call(r.chain, method, path, body, r.signal));
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- aborts in the await
    return r.signal.aborted ? r.deadline : error.message;
  }
}

function answerOf(body: unknown): Answer | string {
  const b = isObject(body) ? body : {};
  const list: unknown[] = Array.isArray(b.parameters) ? b.parameters : [];
  const parameters = list.flatMap((p): Param[] => (isObject(p) && typeof p.name === 'string' &&
    typeof p.type === 'string' ? [{ name: p.name, type: p.type, value: p.value ?? null }] : []));
  const { method, accuracy } = b;
  if (typeof method !== 'string' || typeof accuracy !== 'string' ||
    parameters.length !== list.length) return INVALID;
  const first = list[0];
  return { method, accuracy, parameters, batch: isObject(first) ? first.valueDecoded : undefined };
}

function listOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('not a list');
  return value;
}

/** The decoder value as viem encodes it for this type; throws when it does not fit. The value
 * comes from the service, so both depth and visited node count are bounded. */
function valueFor(
  p: Shape, value: unknown, depth: number, budget: { left: number },
): unknown {
  if (depth > ABI_DEPTH_MAX) throw new Error(`deeper than ABI_DEPTH_MAX = ${ABI_DEPTH_MAX}`);
  if (budget.left <= 0) throw new Error(`more than ABI_NODES_MAX = ${ABI_NODES_MAX} ABI nodes`);
  budget.left -= 1;
  if (p.type.endsWith(']')) {
    const item = { ...p, type: p.type.slice(0, p.type.lastIndexOf('[')) };
    return listOf(value).map((v) => valueFor(item, v, depth + 1, budget));
  }
  if (p.components !== undefined) {
    const list = listOf(value);
    if (list.length !== p.components.length) throw new Error('a tuple of another size');
    return p.components.map((c, i) => valueFor(c, list[i], depth + 1, budget));
  }
  const scalar = SCALARS.find(([re]) => re.test(p.type));
  return scalar === undefined ? value : scalar[1](value);
}

function paramsOf(a: Answer): readonly AbiParameter[] | null {
  try {
    return a.parameters.map((p) => parseAbiParameter(p.type));
  } catch {
    return null; // a type that viem cannot read, such as a tuple without its components
  }
}

function selectorOf(name: string, inputs: readonly AbiParameter[]): string | null {
  try {
    return toFunctionSelector({ type: 'function', name, inputs, outputs: [],
      stateMutability: 'nonpayable' });
  } catch {
    return null; // a method name that gives no signature: it matches no selector
  }
}

function argsOf(params: readonly AbiParameter[], a: Answer): string | null {
  try {
    const budget = { left: ABI_NODES_MAX };
    const values = params.map((p, i) => valueFor(p, a.parameters[i]?.value, 0, budget));
    return encodeAbiParameters(params, values).toLowerCase();
  } catch {
    return null; // a value that does not fit its type: it cannot be compared with the data
  }
}

/** The values of the data, read with the checked types, when the answer encodes to the data; a
 * string when it encodes to other data; null when it does not encode. Integers become text. */
function readBack(params: readonly AbiParameter[], a: Answer,
  tail: Hex): unknown[] | string | null {
  const args = argsOf(params, a);
  if (args === null) return null;
  if (args !== tail) return 'its parameter values are not those of the data';
  const text = JSON.stringify(decodeAbiParameters(params, tail), (_key, v: unknown) =>
    (typeof v === 'bigint' || typeof v === 'number' ? String(v) : v));
  return JSON.parse(text) as unknown[];
}

/** The values of the data when the answer, encoded again, is the data; false when it does not
 * encode, so it is not checked; a string: why it does not describe the data. A call of a function
 * that the CLI knows must encode. */
function checkOf(data: Hex, a: Answer): unknown[] | false | string {
  if (!IDENT_RE.test(a.method)) return `${quote(a.method)} is not a method name`;
  const selector = data.slice(0, 10).toLowerCase();
  const params = paramsOf(a);
  if (params !== null && selectorOf(a.method, params) !== selector) {
    const signature = `${a.method}(${a.parameters.map((p) => p.type).join(',')})`;
    return `the selector of ${quote(signature)} is not ${selector}`;
  }
  const read = params === null ? null : readBack(params, a, `0x${data.slice(10).toLowerCase()}`);
  if (read === null) {
    return LOCAL_ABI.has(selector) ? 'its types or values do not encode' : false;
  }
  return read;
}

function fail(node: Node, why: string, found: Found): undefined {
  node.error = why;
  found.failed += why === UNKNOWN ? 0 : 1;
  return undefined;
}

/** Fills in an answer that describes the data. A checked call shows the values that the CLI reads
 * from the data, never the text of the decoder. A function that the CLI knows gets the method and
 * parameter names of its local ABI; the names of any other function come from the decoder. */
function accept(node: Node, a: Answer, values: readonly unknown[] | false): void {
  const local = LOCAL_ABI.get(node.data.slice(0, 10).toLowerCase());
  const parameters = a.parameters.map((p, i) => ({
    name: local === undefined ? p.name : local.names[i] ?? '', type: p.type,
    value: values === false ? p.value : values[i] }));
  Object.assign(node, { method: local?.method ?? a.method, accuracy: a.accuracy,
    checked: values !== false, parameters,
    paramNames: local === undefined ? DECODER_NAMES : 'local ABI' });
}

/** Fills in the answer of the decoder when it matches the data; returns its split of a batch. */
async function decodeNode(r: Reader, node: Node, found: Found): Promise<unknown> {
  if (node.data.length < 10) return undefined;
  const to = node.to === zeroAddress ? {} : { to: node.to };
  const got = await fetchBody(r, 'POST', DECODER, { data: node.data, ...to, chainId: r.chainId });
  const answer = got === null ? UNKNOWN : typeof got === 'string' ? got : answerOf(got.body);
  if (typeof answer === 'string') {
    fail(node, answer, found);
    return undefined;
  }
  const read = checkOf(node.data, answer);
  if (typeof read === 'string') {
    fail(node, `the decoder answer does not match the data: ${read}`, found);
    return undefined;
  }
  if (read === false) found.unchecked += 1;
  accept(node, answer, read);
  return answer.batch;
}

/** The decoder split the batch otherwise: other calls, or another order. */
function differs(claimed: unknown, calls: BatchCall[]): boolean {
  if (!Array.isArray(claimed) || claimed.length !== calls.length) return true;
  return calls.some((c, i) => {
    const d: unknown = claimed[i];
    return !isObject(d) || Number(d.operation) !== c.operation ||
      String(d.to).toLowerCase() !== c.to.toLowerCase() || String(d.value) !== c.value.toString() ||
      fieldText(d.data, '0x').toLowerCase() !== c.data.toLowerCase();
  });
}

function batchOf(w: Work, found: Found): { calls: BatchCall[] } | { error: string } {
  if (w.batches >= BATCH_DEPTH_MAX) {
    return { error: `it is deeper than BATCH_DEPTH_MAX = ${BATCH_DEPTH_MAX}` };
  }
  const batch = decodeBatch(w.node.data);
  if ('error' in batch) return { error: `the batch does not decode exactly: ${batch.error}` };
  if (found.calls + batch.calls.length <= TREE_CALLS_MAX) return batch;
  return { error: `the row would show more than TREE_CALLS_MAX = ${TREE_CALLS_MAX} calls` };
}

/** The structural warnings of a call that runs as a Safe inside the tree, named by its path. */
function check(found: Found, path: string, tx: Tx, as: As): void {
  const at = (text: string) => `${path}: ${text}`;
  found.safeChanges.push(...safeChanges(tx, as.safe, as.trusted).map(at));
  found.risks.push(...risks(tx).map(at), ...adminRisks(tx).map(at));
}

/** The exact local split of a batch that runs as the Safe through an official batch contract; the
 * calls of a MultiSend (not MultiSendCallOnly) run as the Safe too. An inner batch gets the
 * structural warnings of its calls. */
function split(w: Work, as: As, claimed: unknown, found: Found): Work[] {
  const { node } = w;
  const contract = node.operation === 1 ? BATCH_CONTRACTS.get(node.to.toLowerCase()) : undefined;
  if (contract === undefined) return [];
  if (w.batches > 0) check(found, w.path, asTx(node), as);
  const batch = batchOf(w, found);
  if ('error' in batch) {
    node.batchError = `its calls are not shown: ${batch.error}`;
    found.failed += 1;
    return [];
  }
  found.calls += batch.calls.length;
  node.calls = batch.calls.map(nodeOf);
  node.batchMismatch = node.method !== null && differs(claimed, batch.calls);
  found.mismatch ||= node.batchMismatch;
  const inner = contract.name === 'MultiSend' ? as : null;
  return node.calls.map((c, i) => ({ node: c, depth: w.depth, as: inner,
    batches: w.batches + 1, path: joinPath(w.path, `call ${i + 1} of the batch`) }));
}

function safeCall(data: Hex): SafeCall | null {
  try {
    const d = decodeFunctionData({ abi: SAFE_ABI, data });
    if (d.functionName === 'approveHash') return { method: 'approveHash', hash: d.args[0] };
    const [to, value, inner, operation] = d.args;
    return { method: 'execTransaction', tx: { to, value, data: inner, operation } };
  } catch {
    return null; // neither execTransaction nor approveHash in an encoding that viem reads
  }
}

function rawAmount(data: Hex): bigint | null {
  try {
    const { args } = decodeFunctionData({ abi: TOKEN_ABI, data });
    const last = args[args.length - 1];
    return typeof last === 'bigint' ? last : null;
  } catch {
    return null; // not one of the token calls of TOKEN_ABI
  }
}

function nameAt(r: Reader, address: Address): Promise<string | null> {
  return once(r.run.names, keyOf(r, address), async () => {
    const b = bodyOf(await fetchBody(r, 'GET', `/api/v1/contracts/${address}/`));
    const name = [b.displayName, b.name].find((n) => typeof n === 'string' && n !== '');
    return typeof name === 'string' ? name : null;
  });
}

/** The token, or why its amount has no units (NOT_ERC20: the amount is not shown). */
function tokenAt(r: Reader, address: Address): Promise<Token | string> {
  return once(r.run.tokens, keyOf(r, address), async () => {
    const got = await fetchBody(r, 'GET', `/api/v1/tokens/${address}/`);
    if (typeof got === 'string') return `the token read failed: ${got}`;
    const { type, symbol, decimals } = bodyOf(got);
    if (typeof type === 'string' && type !== 'ERC20') return NOT_ERC20;
    const valid = type === 'ERC20' && typeof symbol === 'string' &&
      typeof decimals === 'number' && DECIMALS_RE.test(String(decimals));
    return valid ? { symbol, decimals } : NO_TOKEN;
  });
}

/** The contracts that the Safe at the address trusts; null: the service knows no Safe there; a
 * string: why it was not read. */
function safeAt(r: Reader, address: Address): Promise<SafeRead> {
  return once(r.run.safes, keyOf(r, address), async () => {
    const got = await fetchBody(r, 'GET', `/api/v1/safes/${address}/`);
    return got === null || typeof got === 'string' ? got : trustedIn(bodyOf(got));
  });
}

function trustedIn(info: Record<string, unknown>): Trusted[] | string {
  try {
    return trustedOf(info as SafeInfo);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return error.message;
  }
}

async function amountOf(r: Reader, node: Node, found: Found): Promise<Amount | null> {
  const raw = node.operation === 0 ? rawAmount(node.data) : null;
  if (raw === null) return null;
  const token = await tokenAt(r, node.to);
  if (token === NOT_ERC20) return null;
  if (typeof token === 'string') return { raw: raw.toString(), units: null, why: token };
  found.tokens[node.to] = token;
  return { raw: raw.toString(), units: formatUnits(raw, token.decimals), why: null };
}

function stopOf(read: SafeRead, deep: boolean): string | null {
  if (read === null) return 'not followed: the service knows no Safe at this address';
  if (typeof read === 'string') return `not followed: no check that it is a Safe: ${read}`;
  return deep ? `not followed: it is deeper than NESTED_DEPTH_MAX = ${NESTED_DEPTH_MAX}` : null;
}

/** The call that a nested Safe makes, with its structural warnings; raw when not followed. */
function callOf(as: As, c: BatchCall, stopped: string | null, found: Found, path: string): Node {
  check(found, path, asTx(c), as);
  return { ...nodeOf(c), error: stopped === null ? null : 'its Safe is not followed' };
}

const safeLabel = (n: Pick<Nested, 'safe' | 'isSafe' | 'method'>) =>
  (n.isSafe ? `nested Safe ${n.safe}` : `${n.method} to ${n.safe}`);

function nestedHead(h: Pick<Nested, 'safe' | 'isSafe' | 'stopped'>, as: As, c: SafeCall,
  found: Found, path: string): Nested {
  if (c.method === 'approveHash') return { ...h, method: c.method, hash: c.hash, call: null };
  return { ...h, method: c.method, hash: null, call: callOf(as, c.tx, h.stopped, found, path) };
}

/** A call of a Safe to a nested Safe: the call that the nested Safe makes is decoded too, with the
 * contracts that the nested Safe trusts. An address that the service does not show as a Safe is
 * not named one. */
async function nestedOf(r: Reader, w: Work, found: Found): Promise<Work | null> {
  const c = w.node.operation === 0 ? safeCall(w.node.data) : null;
  if (c === null) return null;
  const safe = w.node.to;
  const read = await safeAt(r, safe);
  const stopped = stopOf(read, c.method === 'execTransaction' && w.depth >= NESTED_DEPTH_MAX);
  if (stopped !== null) found.failed += 1;
  const as = { safe, trusted: Array.isArray(read) ? read : [] };
  const head = { safe, isSafe: Array.isArray(read), stopped };
  const path = joinPath(w.path, safeLabel({ ...head, method: c.method }));
  const nested = nestedHead(head, as, c, found, path);
  w.node.nested = nested;
  if (nested.call === null || stopped !== null) return null;
  return { node: nested.call, depth: w.depth + 1, as, batches: 0, path };
}

async function expand(r: Reader, w: Work, found: Found): Promise<Work[]> {
  const { node } = w;
  const claimed = await decodeNode(r, node, found);
  const name = node.to === zeroAddress ? null : await nameAt(r, node.to);
  if (name !== null) found.names[node.to] = name;
  node.amount = await amountOf(r, node, found);
  const nested = await nestedOf(r, w, found);
  const calls = w.as === null ? [] : split(w, w.as, claimed, found);
  return nested === null ? calls : [...calls, nested];
}

/** The call tree of a transaction of the Safe: each call decoded, its batch split, its nested
 * Safes followed. A loop over a work list: the tree comes from service data. */
export async function decodeTx(r: Reader, tx: BatchCall, found: Found): Promise<Node> {
  const root = nodeOf(tx);
  const work: Work[] = [{ node: root, depth: 0, as: { safe: r.safe, trusted: r.trusted },
    batches: 0, path: '' }];
  for (const w of work) work.push(...await expand(r, w, found));
  return root;
}

/** Untrusted text: bare when it has the form of a name, else quoted. */
const label = (text: string) => (IDENT_RE.test(text) ? text : quote(text));

export function nameText(shown: Shown, address: Address): string {
  const name = shown.names[address];
  return name === undefined ? '' : ` (named by the service: ${quote(name)})`;
}

function valueText(value: unknown): string {
  if (typeof value !== 'string') return cut(JSON.stringify(value));
  if (!PLAIN_RE.test(value)) return quote(value);
  const long = value.startsWith('0x') && value.length > HEX_SHOWN_CHARS;
  return long ? `${value.slice(0, HEX_SHOWN_CHARS)}... (${value.length - 2} hex digits)` : value;
}

function methodLines(node: Node, at: string): string[] {
  const bytes = (node.data.length - 2) / 2;
  if (bytes === 0) return [`${at}no data`];
  if (node.error === UNKNOWN) {
    return [`${at}${UNKNOWN}: selector ${node.data.slice(0, 10)}, ${bytes} bytes`];
  }
  if (node.method === null) {
    return [`${at}not decoded: ${node.error ?? 'no selector'}`, `${at}data: ${node.data}`];
  }
  return [`${at}${label(node.method)} (${label(node.accuracy ?? '')})${
    node.checked ? '' : UNCHECKED}`, ...node.parameters.map((p) => `${at}  ${label(p.name)} (${
    TYPE_RE.test(p.type) ? p.type : quote(p.type)}): ${valueText(p.value)}`)];
}

function amountText(token: Address, a: Amount, shown: Shown): string {
  const t = shown.tokens[token];
  if (a.units === null || t === undefined) return `amount: ${a.raw} (raw: ${a.why ?? NO_TOKEN})`;
  return `amount: ${a.units} ${quote(t.symbol)} (raw ${a.raw}, ${t.decimals} decimals)`;
}

function nestedText(n: Nested): string {
  const what = n.method === 'approveHash' ? `approves the hash ${String(n.hash)}` :
    'makes the call below';
  return `${safeLabel(n)}: ${n.stopped ?? what}`;
}

function nodeLines({ node, pad, head }: Line, shown: Shown): string[] {
  const at = `${pad}  `;
  const lines = [`${pad}${head}`, ...methodLines(node, at)];
  if (node.amount !== null) lines.push(`${at}${amountText(node.to, node.amount, shown)}`);
  if (node.batchError !== null) {
    lines.push(`${at}WARNING ${node.batchError}`, `${at}data: ${node.data}`);
  }
  if (node.batchMismatch) lines.push(`${at}WARNING ${MISMATCH}`);
  if (node.nested !== null) lines.push(`${at}${nestedText(node.nested)}`);
  return lines;
}

const callHead = (what: string, node: Node, shown: Shown) => `${what}: to ${node.to}${
  nameText(shown, node.to)}, value ${node.value} wei, operation ${node.operation}${
  node.operation === 1 ? ' (delegatecall)' : ''}`;

function childrenOf({ node, pad }: Line, shown: Shown): Line[] {
  const calls = (node.calls ?? []).map((c, i) => ({ node: c, pad: `${pad}  `,
    head: callHead(`call ${i + 1} of the batch`, c, shown) }));
  const nested = node.nested?.call;
  if (nested === null || nested === undefined) return calls;
  return [...calls, { node: nested, pad: `${pad}    `, head: callHead('call', nested, shown) }];
}

/** The tree as text lines; each untrusted text is quoted, or bare when it has a plain form. One
 * line says how many checked calls take their parameter names from the decoder. */
export function treeLines(root: Node, shown: Shown): string[] {
  const lines: string[] = [];
  let named = 0;
  const stack: Line[] = [{ node: root, pad: '', head: 'Decoded:' }];
  for (let line = stack.pop(); line !== undefined; line = stack.pop()) {
    named += line.node.checked && line.node.paramNames === DECODER_NAMES ? 1 : 0;
    lines.push(...nodeLines(line, shown));
    stack.push(...childrenOf(line, shown).toReversed());
  }
  if (named > 0) {
    lines.push(`Parameter names: ${named} checked call(s) take them from the decoder service; ` +
      'the CLI checks the method, the types and the values against the data, not the names.');
  }
  return lines;
}
