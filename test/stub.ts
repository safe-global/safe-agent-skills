import { after, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess, ExecFileException } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { encodeAbiParameters, getAddress, parseAbiParameters, toHex, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CHAINS } from '../src/chains.ts';
import { BATCH_CONTRACTS } from '../src/deployments.ts';
import { safeTxHash } from '../src/proposal.ts';
import { CONFIG_HOME } from './home.ts';

// The CLI runs from a copy whose path has a space and a non-ASCII letter.
const REPO = fileURLToPath(new URL('..', import.meta.url));
export const DIR = mkdtempSync(join(tmpdir(), 'scripts-'));
const ROOT = join(DIR, 'safe agent é');
mkdirSync(ROOT);
cpSync(join(REPO, 'src'), join(ROOT, 'src'), { recursive: true });
cpSync(join(REPO, 'scripts'), join(ROOT, 'scripts'), { recursive: true });
cpSync(join(REPO, 'package.json'), join(ROOT, 'package.json'));
symlinkSync(join(REPO, 'node_modules'), join(ROOT, 'node_modules'));
const BUNDLE = join(ROOT, 'dist', 'safe.mjs');

export const OWNER_KEY = generatePrivateKey();
export const OWNER = privateKeyToAccount(OWNER_KEY);
export const DELEGATE_KEY = generatePrivateKey();
export const DELEGATE = privateKeyToAccount(DELEGATE_KEY).address;
export const SAFE = getAddress(`0x${'5a'.repeat(20)}`);
export const CHAIN_ID = 31337;
export const MULTISIG = '/queue/api/v1/multisig-transactions';
export const PENDING = `/queue/api/v1/safes/${SAFE}/multisig-transactions`;
export const DELEGATES = '/queue/api/v1/delegates';
export const TO = `0x${'7'.repeat(40)}`;
export const AS_DELEGATE = { SAFE_DELEGATE_PRIVATE_KEY: DELEGATE_KEY };
export const AS_OWNER = { TEST_OWNER_KEY: OWNER_KEY };
const API = 'https://api.safe.global';
const CONFIG = 'https://safe-config.safe.global';
const OPEN_STDIN_MAX_MS = 20_000;
const BUILD_TIMEOUT_MS = 60_000;
const SINGLETON = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762';
const ACCESSOR = '0x3d4BA2E0884aa488718476ca2FB8Efc291A46199';
const RPC_PATH_RE = /^\/(rpc|viem)\/(\d+)$/;

/** cut: send the status line and headers, then drop the connection before the body; hang:
 * never answer, until the client gives up. */
export type Reply = { status: number; body?: unknown; headers?: Record<string, string>;
  cut?: boolean; hang?: boolean };
/** authorization: the Authorization header, '' without one. */
export type Seen = { method: string; url: string; body: string; userAgent: string;
  authorization: string };
/** A fixed reply, or one computed from the request (for example from what was POSTed). */
export type Route = Reply | ((request: Seen) => Reply);
/** outMs: the time from the start to the first output on stdout. */
export type Result = { code: number | null; stdout: string; stderr: string;
  outMs: number | null };

type Posted = { safe: Address; chainId: number; to: Address; value: string; data: Hex | null;
  operation: 0 | 1; nonce: number; signatures?: Hex[] };

/** The proposal as the service stores it: the POSTed fields, its safeTxHash and who proposed. */
export function stored(posted: string) {
  const parsed = JSON.parse(posted) as Posted;
  delete parsed.signatures;
  const p: Omit<Posted, 'signatures'> = parsed;
  const tx = { to: p.to, value: BigInt(p.value), data: p.data ?? '0x', operation: p.operation,
    nonce: BigInt(p.nonce) };
  return { ...p, safeTxHash: safeTxHash(tx, p.safe, p.chainId, '1.4.1'),
    chainId: String(p.chainId), nonce: String(p.nonce), proposer: OWNER.address,
    proposedVia: 'DELEGATE', proposedBy: DELEGATE, confirmations: [] };
}

/** A chain where the Safe is deployed; down: its public RPC fails; hang: its public RPC never
 * answers; hangViem: the default RPC of viem never answers; hangCall: on both RPCs, the calls it
 * selects never answer; revert: the simulation reverts; owners and threshold: of the Safe, by
 * default the owner and 1; version: of the Safe, by default 1.4.1; api: what the Transaction
 * Service says in place of the chain state. */
export type Chain = { nonce: number; revert?: boolean; down?: boolean; hang?: boolean;
  hangViem?: boolean; hangCall?: (method: string, params: unknown[]) => boolean;
  owners?: Address[]; threshold?: number; version?: string;
  api?: { nonce?: number; threshold?: number; owners?: Address[]; modules?: Address[] } };

const VIEWS: Record<string, (c: Chain) => Hex> = {
  '0xffa1ad74': (c) => encodeAbiParameters(parseAbiParameters('string'), [c.version ?? '1.4.1']),
  '0xa0e67e2b': (c) => encodeAbiParameters(parseAbiParameters('address[]'),
    [c.owners ?? [OWNER.address]]),
  '0xe75235b8': (c) => encodeAbiParameters(parseAbiParameters('uint256'),
    [BigInt(c.threshold ?? 1)]),
  '0xaffed0e0': (c) => encodeAbiParameters(parseAbiParameters('uint256'), [BigInt(c.nonce)]),
  '0xcc2f8452': () => encodeAbiParameters(parseAbiParameters('address[], address'),
    [[], '0x0000000000000000000000000000000000000001']),
};

const word = (n: bigint) => n.toString(16).padStart(64, '0');
const ok = (result: unknown): Reply => ({ status: 200, body: { jsonrpc: '2.0', id: 1, result } });
/** The revert data of simulateAndRevert: 3365 gas, and success or a revert without data. */
const simulated = (success: boolean) =>
  `0x${[1n, 0x80n, 0xd25n, success ? 1n : 0n, 0x60n, 0n].map(word).join('')}`;

function ethCall(c: Chain | undefined, call: unknown): Reply {
  const data = typeof call === 'object' && call !== null && 'data' in call ? String(call.data) : '';
  if (!data.startsWith('0xb4faba09')) return ok(VIEWS[data.slice(0, 10)]?.(c ?? { nonce: 0 }));
  return { status: 200, body: { jsonrpc: '2.0', id: 1,
    error: { code: 3, message: 'execution reverted', data: simulated(!c?.revert) } } };
}

const METHODS: Record<string, (c: Chain | undefined, id: number, params: unknown[]) => Reply> = {
  eth_chainId: (_c, id) => ok(toHex(id)),
  eth_blockNumber: (_c, id) => ok(toHex(id)),
  eth_getCode: (c, _id, [address]) => ok(c !== undefined && [SAFE, ACCESSOR,
    ...BATCH_CONTRACTS.keys()].some((a) => a.toLowerCase() === String(address).toLowerCase())
    ? '0x60' : '0x'),
  eth_getStorageAt: (_c, _id, [, slot]) =>
    ok(`0x${'0'.repeat(24)}${(slot === '0x0' ? SINGLETON : zeroAddress).slice(2)}`),
  eth_call: (c, _id, [call]) => ethCall(c, call),
};

function rpcState(kind: string | undefined, c: Chain | undefined): Reply | undefined {
  if (kind === 'rpc' && c?.down) return { status: 500, body: {} };
  if (kind === 'rpc' ? c?.hang : c?.hangViem) return { status: 200, hang: true };
  return undefined;
}

function rpcCall(c: Chain | undefined, id: number, body: string): Reply {
  const { method, params = [] } = JSON.parse(body) as { method: string; params?: unknown[] };
  if (c?.hangCall?.(method, params)) return { status: 200, hang: true };
  return METHODS[method]?.(c, id, params) ?? { status: 404, body: {} };
}

/** The JSON-RPC of /rpc/<chainId> (the public RPC) and /viem/<chainId> (the default RPC of viem,
 * which only a test sends here): the Safe exists on the chains that chainsOf gives only. */
export const rpcRoute = (chainsOf: () => Record<number, Chain>) => (request: Seen): Reply => {
  const [, kind, digits] = RPC_PATH_RE.exec(request.url) ?? [];
  const id = Number(digits);
  const c = chainsOf()[id];
  return rpcState(kind, c) ?? rpcCall(c, id, request.body);
};

function defaults(): Map<string, Route> {
  const row = { safe: SAFE, delegate: DELEGATE, delegator: OWNER.address,
    chainId: String(CHAIN_ID), label: 'test' };
  const none = { status: 200, body: { count: 0, results: [] } };
  // The chain list of the Safe Config Service: each slug is its shortName, its RPC is the stub.
  const config = Object.entries({ ...CHAINS, local: CHAIN_ID }).map(([slug, id]) =>
    ({ chainId: String(id), shortName: slug,
      publicRpcUri: { authentication: 'NO_AUTHENTICATION', value: `${base}/rpc/${id}` } }));
  return new Map<string, Route>(Object.entries({
    'GET /config/api/v1/chains/': { status: 200, body: { next: null, results: config } },
    ...Object.fromEntries(config.map((c) =>
      [`GET /config/api/v1/chains/${c.chainId}/`, { status: 200, body: c }])),
    'GET /api/v1/about/ethereum-rpc/': { status: 200, body: { chain_id: CHAIN_ID } },
    [`GET /api/v1/safes/${SAFE}/`]: { status: 200,
      body: { nonce: '5', threshold: 2, owners: [OWNER.address], version: '1.4.1', modules: [],
        guard: zeroAddress, fallbackHandler: zeroAddress } },
    [`GET ${MULTISIG}/queue`]: none,
    [`GET ${PENDING}`]: none,
    [`GET /api/v1/safes/${SAFE}/multisig-transactions/`]: none,
    [`POST /rpc/${CHAIN_ID}`]: rpcRoute(() => ({ [CHAIN_ID]: { nonce: 5 } })),
    [`GET ${DELEGATES}`]: { status: 200, body: { results: [row] } },
    [`POST ${MULTISIG}`]: (request: Seen) => ({ status: 201, body: stored(request.body) }),
    [`POST ${DELEGATES}`]: { status: 201 },
    [`DELETE ${DELEGATES}`]: { status: 204 },
  }));
}

let base = '';
/** Keys are "METHOD url", "METHOD path" (the url without its query) or "METHOD *". */
export const routes: Map<string, Route> = defaults();
/** Every request the stub received in this test, in order. */
export const seen: Seen[] = [];

function replyTo(request: Seen): Reply {
  const { method, url } = request;
  // routes is a Map: the request picks the key, and it must only reach a route that a test set.
  const keys = [`${method} ${url}`, `${method} ${String(url.split('?')[0])}`, `${method} *`];
  const route = keys.map((k) => routes.get(k)).find((r) => r !== undefined) ??
    { status: 404, body: {} };
  return typeof route === 'function' ? route(request) : route;
}

function respond(req: IncomingMessage, res: ServerResponse, reply: Reply): void {
  // Status 0: the connection drops after the request, with no response.
  if (reply.status === 0) return void req.socket.destroy();
  if (reply.hang) return;
  res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
  if (reply.cut) {
    // end(), not destroy(): destroy() can drop the headers still in the write buffer.
    res.flushHeaders();
    return void req.socket.end();
  }
  res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
}

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk: Buffer) => (body += String(chunk)));
  req.on('end', () => {
    const { method = '' } = req;
    // A service URL with a query (?token=…) puts that query before every path; drop it.
    const url = (req.url ?? '').replace(/\/?\?[^/?]*(?=\/)/, '');
    const request = { method, url, body, userAgent: req.headers['user-agent'] ?? '',
      authorization: req.headers.authorization ?? '' };
    seen.push(request);
    respond(req, res, replyTo(request));
  });
});

/** Forgets the requests seen so far, for a test that runs a script more than once. */
export const clearSeen = () => void seen.splice(0);

before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  rmSync(DIR, { recursive: true, force: true });
});
beforeEach(() => {
  routes.clear();
  for (const [key, route] of defaults()) routes.set(key, route);
  clearSeen();
});

/** The URLs of the stub as the self-hosted Transaction Service and Queue Service. */
export const serviceEnv = () =>
  ({ SAFE_TX_SERVICE_URL: base, SAFE_QUEUE_SERVICE_URL: `${base}/queue` });

/** A preload of the child: the hosted API and the Safe Config Service go to the stub, and a
 * request to any other host fails. */
const preload = () => `data:text/javascript,${encodeURIComponent(`const f = globalThis.fetch;
globalThis.fetch = async (url, init) => { const to = String(url).replace(${JSON.stringify(API)},
${JSON.stringify(base)}).replace(${JSON.stringify(CONFIG)}, ${JSON.stringify(`${base}/config`)});
if (!to.startsWith(${JSON.stringify(`${base}/`)})) throw new TypeError('a real request: ' + url);
return f(to, init); };`)}`;

/** The fetch of this process, sent to the stub as the preload of run() does; restore it. */
export function stubFetch() {
  const f = globalThis.fetch;
  return mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const to = url.replace(API, base).replace(CONFIG, `${base}/config`);
    if (!to.startsWith(`${base}/`)) throw new TypeError(`a real request: ${url}`);
    return f(to, init);
  });
}

function feed(child: ChildProcess, stdin: 'pipe' | 'open' | 'ignore', input: string) {
  if (stdin === 'open') setTimeout(() => child.kill(), OPEN_STDIN_MAX_MS).unref();
  if (stdin === 'open') child.stdin?.write(input);
  else child.stdin?.end(input);
}

async function collect(child: ChildProcess, started: number): Promise<Result> {
  let stdout = '';
  let stderr = '';
  let outMs: number | null = null;
  child.stdout?.once('data', () => (outMs = performance.now() - started));
  child.stdout?.on('data', (chunk: Buffer) => (stdout += String(chunk)));
  child.stderr?.on('data', (chunk: Buffer) => (stderr += String(chunk)));
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr, outMs };
}

/** Runs a file of the CLI with node; stdin 'pipe' is a pipe that gets input, then its end,
 * 'open' one left open (its child is killed after OPEN_STDIN_MAX_MS), 'ignore' /dev/null. */
export async function run(file: string, args: string[], env: Record<string, string> = {},
  stdin: 'pipe' | 'open' | 'ignore' = 'pipe', input = '') {
  const started = performance.now();
  const child = spawn(process.execPath, ['--import', preload(), file, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: DIR, XDG_CONFIG_HOME: CONFIG_HOME,
      ...serviceEnv(), ...env },
    stdio: [stdin === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  feed(child, stdin, input);
  const result = await collect(child, started);
  for (const key of [OWNER_KEY, DELEGATE_KEY]) {
    assert.ok(!(result.stdout + result.stderr).includes(key.slice(2)),
      'a private key appears in the output');
  }
  return result;
}

const execFileAsync = promisify(execFile);
let built: Promise<void> | undefined;

/** Builds dist/safe.mjs of the copy with the scripts/build.ts of the copy: a bundle starts in
 * about a fifth of the time of the source. A failed build fails each runCli of the process. */
async function build(): Promise<void> {
  const where = `the bundle build of the copy ${ROOT}`;
  try {
    await execFileAsync(process.execPath, [join(ROOT, 'scripts', 'build.ts')],
      { timeout: BUILD_TIMEOUT_MS, killSignal: 'SIGKILL', encoding: 'utf8' });
  } catch (error) {
    const { killed, code, signal, stderr } = error as ExecFileException & { stderr?: string };
    const limit = `BUILD_TIMEOUT_MS = ${BUILD_TIMEOUT_MS} ms`;
    throw new Error(killed === true ? `${where} passed ${limit}` : `${where} failed within ` +
      `${limit} (${String(code ?? signal)}): ${(stderr ?? '').trim()}`, { cause: error });
  }
}

/** The one build of the bundle of the process: the first call starts it. A test that times a
 * runCli awaits it first, so that its bound holds the CLI only. */
export function bundleReady(): Promise<void> {
  built ??= build();
  return built;
}

/** Runs the bundle of the copy, which the first call of the process builds; its stdin is a
 * pipe with input, not a terminal. */
export const runCli = async (args: string[], env: Record<string, string> = {}, input = '',
  stdin: 'pipe' | 'open' = 'pipe') => {
  await bundleReady();
  return run(BUNDLE, args, env, stdin, input);
};

/** The POSTs to the services: a JSON-RPC call is not one. */
export const posts = () => seen.filter((s) => s.method === 'POST' && !RPC_PATH_RE.test(s.url));
