import { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  concat, decodeFunctionData, encodeFunctionData, encodePacked, getAddress, isHex, maxUint256,
  parseAbi, size, zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';
import type { Node } from '../src/decode.ts';
import { decodeBatch } from '../src/guard.ts';
import { NO_REFUND, safeTxHash } from '../src/proposal.ts';
import type { Refund } from '../src/proposal.ts';
import type { Row } from '../src/queue.ts';
import { MULTISIG, OWNER, SAFE, routes, runCli } from './stub.ts';
import type { Reply, Seen } from './stub.ts';

type Call = { to: Address; value?: bigint; data?: Hex; operation?: 0 | 1 };
type Out = { rows: Row[]; emptyOn: string[]; absent: string[] };
const [SEP, GNO] = [11155111, 100];
const HOSTED = { SAFE_TX_SERVICE_URL: '', SAFE_QUEUE_SERVICE_URL: '', SAFE_API_KEY: 'test-key' };
const ARGS = ['queue', '--safe', SAFE, '--chain', 'sep'];
const TS = '/tx-service/sep/api/v1';
const DECODER = '/decoder/api/v1/data-decoder';
const fill = (byte: string) => getAddress(`0x${byte.repeat(20)}`);
const [TOKEN, ALICE, SPENDER, OWNER2, MODULE] = [fill('70'), fill('a1'), fill('5e'), fill('0e'),
  fill('3d')];
const NESTED = [fill('e1'), fill('e2'), fill('e3'), fill('e4')] as const;
const MULTISEND = getAddress('0x9641d764fc13c8B624c04430C7356C1C7C8102e2');
const MS141 = getAddress('0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526');
const ABI = parseAbi(['function transfer(address to, uint256 value)',
  'function approve(address spender, uint256 value)', 'function multiSend(bytes transactions)',
  'function addOwnerWithThreshold(address owner, uint256 _threshold)',
  'function approveHash(bytes32 hashToApprove)',
  'function transferFrom(address from, address to, uint256 value)',
  'function swapOwner(address prevOwner, address oldOwner, address newOwner)']);
const INFO = { address: SAFE, nonce: '5', threshold: 2, owners: [OWNER.address, fill('b0')],
  version: '1.4.1', modules: [], guard: zeroAddress, fallbackHandler: zeroAddress,
  masterCopy: zeroAddress };
const FAILED = 'HTTP 500 after 1 attempt(s). Server error.';

const transfer = (to: Address, amount: bigint) =>
  encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [to, amount] });
const approve = (amount: bigint) =>
  encodeFunctionData({ abi: ABI, functionName: 'approve', args: [SPENDER, amount] });
const multiSend = (calls: Call[]) => encodeFunctionData({ abi: ABI,
  functionName: 'multiSend', args: [concat(calls.map((c) => encodePacked(
    ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
    [c.operation ?? 0, c.to, c.value ?? 0n, BigInt(size(c.data ?? '0x')), c.data ?? '0x'])))] });
const BATCH: Call[] = [{ to: ALICE, value: 1n }, { to: TOKEN, data: approve(maxUint256) },
  { to: SAFE, data: encodeFunctionData({ abi: ABI, functionName: 'addOwnerWithThreshold',
    args: [OWNER2, 1n] }) }];
const claimed = (calls: readonly { to: Address; value?: bigint; data?: Hex;
  operation?: number }[]) => calls.map((c) => ({ operation: c.operation ?? 0, to: c.to,
  value: String(c.value ?? 0n), data: c.data ?? null }));

let answers = new Map<string, Reply>();
let queues: Record<number, object[]> = {};

function decoded(data: Hex, method: string, parameters: object[] = []) {
  answers.set(data, { status: 200, body: { method, accuracy: 'FULL_MATCH', parameters } });
}

/** The decoder: the answer that a test set, else the call of ABI with the values of the data. */
function decoder(r: Seen): Reply {
  const data: unknown = JSON.parse(r.body).data;
  if (typeof data !== 'string' || !isHex(data)) return { status: 400, body: {} };
  const set = answers.get(data);
  if (set !== undefined) return set;
  try {
    const { functionName, args } = decodeFunctionData({ abi: ABI, data });
    const inputs = ABI.find((f) => f.name === functionName)?.inputs ?? [];
    const batch = functionName === 'multiSend' ? decodeBatch(data) : { error: '' };
    const parameters = inputs.map((p, i) => ({ name: p.name, type: p.type, value: String(args[i]),
      ...('calls' in batch ? { valueDecoded: claimed(batch.calls) } : {}) }));
    return { status: 200, body: { method: functionName, accuracy: 'FULL_MATCH', parameters } };
  } catch {
    return { status: 404, body: { detail: 'Cannot find function selector to decode data' } };
  }
}

/** A transaction of the Queue Service, whose safeTxHash is the hash of its fields. */
function queued(c: Call & { nonce: number }, extra: object = {}, refund: Refund = NO_REFUND) {
  const tx = { to: c.to, value: c.value ?? 0n, data: c.data ?? '0x', operation: c.operation ?? 0,
    nonce: BigInt(c.nonce) } as const;
  return { safe: SAFE, chainId: String(SEP), nonce: String(c.nonce), to: tx.to,
    value: String(tx.value), data: c.data ?? null, operation: tx.operation,
    safeTxGas: String(refund.safeTxGas), baseGas: String(refund.baseGas),
    gasPrice: String(refund.gasPrice), refundReceiver: refund.refundReceiver,
    gasToken: refund.gasToken === zeroAddress ? null : refund.gasToken,
    safeTxHash: safeTxHash(tx, SAFE, SEP, '1.4.1', refund), proposer: OWNER.address,
    notes: 'rent', txHash: null, created: `2026-12-01T00:00:${c.nonce}0Z`,
    confirmations: [{ owner: OWNER.address }], ...extra };
}

beforeEach(() => {
  answers = new Map();
  queues = {};
  for (const slug of ['sep', 'gno']) {
    routes.set(`GET /tx-service/${slug}/api/v1/safes/${SAFE}/`, { status: 200, body: INFO });
  }
  routes.set(`GET ${TS}/about/ethereum-rpc/`, { status: 200, body: { chain_id: SEP } });
  routes.set(`GET ${MULTISIG}/queue`, (r) => {
    const results = queues[Number(r.url.split(':')[1]?.split('&')[0])] ?? [];
    return { status: 200, body: { count: results.length, next: null, results } };
  });
  routes.set(`POST ${DECODER}`, decoder);
  routes.set(`GET ${TS}/tokens/${TOKEN}/`, { status: 200,
    body: { type: 'ERC20', name: 'USD Coin', symbol: 'USDC', decimals: 6 } });
  routes.set(`GET ${TS}/contracts/${MULTISEND}/`, { status: 200,
    body: { name: 'MultiSendCallOnly', displayName: 'Safe: MultiSendCallOnly 1.4.1' } });
  for (const safe of NESTED) {
    routes.set(`GET ${TS}/safes/${safe}/`, { status: 200, body: { ...INFO, address: safe } });
  }
});

async function cli(args: string[] = ARGS) {
  const [text, json] = [await runCli(args, HOSTED), await runCli([...args, '--json'], HOSTED)];
  assert.equal(text.code, 0, text.stderr);
  return { lines: text.stdout.split('\n'), data: JSON.parse(json.stdout).data as Out };
}

const has = (lines: string[], wanted: string[]) => {
  for (const line of wanted) assert.ok(lines.includes(line), line);
};

function rowAt(out: Out, i: number): Row {
  const row = out.rows[i];
  assert.ok(row, `no row ${i}`);
  return row;
}

function decodedAt(out: Out, i: number): Node {
  const node = rowAt(out, i).decoded;
  assert.ok(node, `row ${i} is not decoded`);
  return node;
}

export {
  ABI, ALICE, ARGS, BATCH, DECODER, FAILED, GNO, HOSTED, INFO, MODULE, MS141, MULTISEND, NESTED,
  OWNER2, SEP, SPENDER, TOKEN, TS, answers, approve, claimed, cli, decoded, decodedAt, fill, has,
  multiSend, queued, queues, rowAt, transfer,
};
export type { Call, Out };
