import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeFunctionData, getAddress, keccak256, parseAbi, stringToBytes, zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import { CHAINS } from '../src/chains.ts';
import type { Io } from '../src/cli.ts';
import { viemRpcs } from '../src/lookup.ts';
import { safeTxHash } from '../src/proposal.ts';
import {
  AS_DELEGATE, DELEGATE, DELEGATES, MULTISIG, OWNER, SAFE, TO, routes, rpcRoute, runCli, seen,
  serviceEnv, stubFetch,
} from './stub.ts';
import type { Chain, Reply, Route, Seen } from './stub.ts';

const [SEP, GNO, BASESEP] = [11155111, 100, 84532];
const HOSTED = { ...AS_DELEGATE, SAFE_TX_SERVICE_URL: '', SAFE_QUEUE_SERVICE_URL: '',
  SAFE_API_KEY: 'test-key' };
const ARGS = ['tx', 'propose', '--safe', SAFE, '--to', TO, '--note', 'rent'];
const BOTH = [...ARGS, '--chains', 'sep,gno'];
const SEND = ['--yes', '--json'];
const NOTHING = 'Nothing was signed or sent.';

/** The Safe on each chain where it is deployed, and the queue and the executed transactions
 * (newest first) of the Safe on each chain. */
type State = { chains: Record<number, Chain>; queues: Record<number, object[]>;
  executed: Record<number, object[]> };

/** The Safe on sep (nonce 5) and gno (nonce 9), with no queue and no executed transaction. */
const fresh = (): State => ({ chains: { [SEP]: { nonce: 5 }, [GNO]: { nonce: 9 } },
  queues: {}, executed: {} });

const hashOf = (chainId: number, nonce: number) => safeTxHash({ to: getAddress(TO), value: 0n,
  data: '0x', operation: 0, nonce: BigInt(nonce) }, SAFE, chainId, '1.4.1');
const link = (shortName: string, hash: string) => 'https://app.safe.global/transactions/tx?' +
  `safe=${shortName}:${SAFE}&id=multisig_${SAFE}_${hash}`;
const digest = (pairs: [number, Hex][]) => keccak256(stringToBytes(JSON.stringify(pairs)));
const row = (chain: string, chainId: number, nonce: number, outcome: string) => ({ chain, chainId,
  nonce, safeTxHash: hashOf(chainId, nonce), simulation: { status: 'success', estimate: '3365' },
  delegate: 'registered', safeChanges: [], risks: [], outcome,
  link: link(chain, hashOf(chainId, nonce)) });
const proposals = () => seen.filter((s) => s.method === 'POST' && s.url === MULTISIG);
const proposed = () => proposals().map((s) => JSON.parse(s.body) as
  { chainId: number; nonce: number; signatures: Hex[]; to: Address; data: Hex | null });
const sentTo = () => proposed().map((b) => [b.chainId, b.nonce]);

/** The Queue Service: the queue that queues() holds for the chain of the request. */
function queueRouteOf(queues: () => Record<number, object[]>) {
  return (request: Seen): Reply => {
    const query = new URLSearchParams(request.url.split('?')[1]);
    const items = queues()[Number(query.get('safes')?.split(':')[1])] ?? [];
    const results = query.get('nonceOrder') === 'desc' ? items.toReversed() : items;
    return { status: 200, body: { count: items.length, next: null, results } };
  };
}

/** The Safe as the Transaction Service shows it: api in place of the chain state. */
function safeBody(c: Chain) {
  const api: NonNullable<Chain['api']> = c.api ?? {};
  return { nonce: String(api.nonce ?? c.nonce), threshold: api.threshold ?? c.threshold ?? 1,
    owners: api.owners ?? c.owners ?? [OWNER.address], version: '1.4.1',
    modules: api.modules ?? [], guard: zeroAddress, fallbackHandler: zeroAddress };
}

const safeInfo = (chains: () => Record<number, Chain>, id: number): Route => () => {
  const c = chains()[id];
  if (c === undefined) return { status: 404, body: { detail: 'Not found.' } };
  return { status: 200, body: safeBody(c) };
};

/** The services and the RPCs of the state, with a delegate registered for every chain. */
function stubChains(state: () => State): void {
  routes.set(`GET ${DELEGATES}`, { status: 200, body: { results: [{ safe: SAFE,
    delegate: DELEGATE, delegator: OWNER.address, chainId: null, label: 'test' }] } });
  routes.set(`GET ${MULTISIG}/queue`, queueRouteOf(() => state().queues));
  routes.set('POST *', rpcRoute(() => state().chains));
  for (const [slug, id] of Object.entries(CHAINS)) {
    routes.set(`GET /tx-service/${slug}/api/v1/about/ethereum-rpc/`,
      { status: 200, body: { chain_id: id } });
    routes.set(`GET /tx-service/${slug}/api/v1/safes/${SAFE}/`,
      safeInfo(() => state().chains, id));
    routes.set(`GET /tx-service/${slug}/api/v1/safes/${SAFE}/multisig-transactions/`,
      () => ({ status: 200, body: { next: null, results: state().executed[id] ?? [] } }));
  }
}

async function cli(args: string[], env: Record<string, string> = HOSTED) {
  const r = await runCli(args, env);
  assert.match(r.stdout, /^[^\n]+\n$/, r.stderr);
  return { ...r, out: JSON.parse(r.stdout) };
}

/** Runs fn in this process, with the stub as the hosted API and the Safe Config Service. */
async function inProcess<T>(t: TestContext, fn: () => Promise<T>): Promise<T> {
  t.mock.method(process.stderr, 'write', () => true);
  const fetched = stubFetch();
  Object.assign(process.env, HOSTED);
  try {
    return await fn();
  } finally {
    fetched.mock.restore();
    for (const name of Object.keys(HOSTED)) delete process.env[name];
  }
}

const fill = (x: string) => getAddress(`0x${x.repeat(20)}`);
const [A, B, C, D] = [OWNER.address, fill('b2'), fill('c3'), fill('d4')];
const SAFE_ABI = parseAbi(['function swapOwner(address, address, address)',
  'function addOwnerWithThreshold(address, uint256)', 'function changeThreshold(uint256)']);
const OWNERS = ['tx', 'propose', '--safe', SAFE, '--note', 'rent', '--allow-safe-changes'];
const thresholdData = encodeFunctionData({ abi: SAFE_ABI, functionName: 'changeThreshold',
  args: [2n] });
const TRANSFER = encodeFunctionData({ abi: parseAbi(['function transfer(address, uint256)']),
  functionName: 'transfer', args: [D, 1n] });

const QUIET: Io = { isTTY: false, out: () => undefined, err: () => undefined,
  confirm: () => Promise.resolve(false) };

/** fn, with the default RPC of viem of chainId sent to /viem/<chainId> of the stub. */
async function viaViem<T>(chainId: number, fn: () => Promise<T>): Promise<T> {
  const url = viemRpcs().get(chainId)?.url;
  const to = `${serviceEnv().SAFE_TX_SERVICE_URL}/viem/${chainId}`;
  const stubbed = globalThis.fetch;
  globalThis.fetch = ((input: string, init?: RequestInit) =>
    stubbed(input === url ? to : input, init)) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = stubbed;
  }
}

export {
  A, ARGS, B, BASESEP, BOTH, C, D, GNO, HOSTED, NOTHING, OWNERS, QUIET, SAFE_ABI, SEND, SEP,
  TRANSFER, cli, digest, fresh, hashOf, inProcess, link, proposals, proposed, queueRouteOf, row,
  sentTo, stubChains, thresholdData, viaViem,
};
