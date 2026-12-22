import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodeAbiParameters } from 'viem';
import type { Hex } from 'viem';
import { endpoint } from '../src/rpc.ts';
import type { RpcEndpoint } from '../src/rpc.ts';
import {
  callSafe, checkChainId, connect, findDeployment, isDelegatedAccount, latestBlock, supportedVersion,
  versionParts,
} from '../src/safe-read.ts';

type Call = { method: string; params: unknown[] };
const SAFE = '0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
const DELEGATED: Hex = '0xef010029fcb43b46531bca003ddc8fcb67ffe91900c762';
const AT = { safe: SAFE, chain: 'sep' } as const;
const SEP = { chain: 'sep', chainId: 11155111 };

let calls: Call[] = [];
let answer: (call: Call) => object = () => ({ result: '0x' });
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
  req.on('end', () => {
    const call = JSON.parse(body) as Call;
    calls.push(call);
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...answer(call) }));
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const EP = endpoint(`http://127.0.0.1:${(server.address() as AddressInfo).port}`) as RpcEndpoint;
after(() => { server.close(); });

const safeWith = (code: Hex, version: string) => (call: Call) => ({ result:
  call.method === 'eth_getCode' ? code : encodeAbiParameters([{ type: 'string' }], [version]) });

test('supportedVersion reads the code and VERSION() at the given block', async () => {
  [calls, answer] = [[], safeWith('0x60', '1.4.1')];
  assert.equal(await supportedVersion(EP, AT, 'floor', { tag: '0x10' }), '1.4.1');
  assert.deepEqual(calls.map((c) => [c.method, c.params[1]]),
    [['eth_getCode', '0x10'], ['eth_call', '0x10']]);
});

test('supportedVersion refuses an EIP-7702 account before it reads VERSION()', async () => {
  assert.equal(isDelegatedAccount(DELEGATED.toUpperCase().replace('0X', '0x') as Hex), true);
  assert.equal(isDelegatedAccount('0x60'), false);
  [calls, answer] = [[], safeWith(DELEGATED, '1.4.1')];
  await assert.rejects(supportedVersion(EP, AT, 'floor'), { code: 'refused',
    message: `${SAFE} on sep is an account with an EIP-7702 delegation, not a Safe proxy: ` +
      'its key can act alone' });
  assert.deepEqual(calls.map((c) => c.method), ['eth_getCode']);
});

test('supportedVersion refuses no contract and a version below 1.3.0', async () => {
  answer = safeWith('0x', '1.4.1');
  await assert.rejects(supportedVersion(EP, AT, 'floor'), { code: 'refused',
    message: `no contract at ${SAFE} on sep` });
  answer = safeWith('0x60', '1.2.0');
  await assert.rejects(supportedVersion(EP, AT, 'the floor'), { code: 'refused',
    message: `${SAFE} on sep has Safe version "1.2.0": the floor` });
  assert.deepEqual([versionParts('1.3.0'), versionParts('1.3.0+L2'), versionParts('')],
    [[1, 3], null, null]);
});

test('callSafe refuses a revert and an EVM error, and keeps other errors', async () => {
  const call = { name: 'getOwners()', data: '0xa0e67e2b' } as const;
  for (const code of [3, -32003]) {
    answer = () => ({ error: { code, message: code === 3 ? 'reverted' : 'InvalidFEOpcode' } });
    await assert.rejects(callSafe(EP, AT, call), { code: 'refused' }, String(code));
  }
  answer = () => ({ error: { code: -32603, message: 'internal error' } });
  await assert.rejects(callSafe(EP, AT, call), { code: 'rejected' });
});

test('latestBlock gives the number and the tag to read at that block', async () => {
  answer = () => ({ result: '0x00aB' });
  assert.deepEqual(await latestBlock(EP), { block: 171n, tag: '0xab' });
  for (const result of ['0x', 'latest', null]) {
    answer = () => ({ result });
    await assert.rejects(latestBlock(EP), { code: 'server_error',
      message: `${EP.host} eth_blockNumber: not hex` });
  }
});

test('connect and checkChainId refuse the RPC of another chain', async () => {
  answer = () => ({ result: '0xaa36a7' });
  assert.equal(await connect(EP, SEP, 'http://unused.example'), EP);
  answer = () => ({ result: '0x2105' });
  await assert.rejects(checkChainId(EP, SEP), { code: 'refused',
    message: `the RPC ${EP.host} serves chain 8453, not sep (11155111)` });
  answer = () => ({ result: 'nope' });
  await assert.rejects(checkChainId(EP, SEP), { code: 'server_error' });
});

test('findDeployment gives the first address with code, and names what is missing', async () => {
  const [first, second] = [`0x${'11'.repeat(20)}`, `0x${'22'.repeat(20)}`] as const;
  const asked: [string, number][] = [];
  const both = (flavour: string, chainId: number) => {
    asked.push([flavour, chainId]);
    return [first, second];
  };
  const withCode = (address: string | null) => ({ method, params }: Call) => ({ result:
    method === 'eth_getStorageAt' ? `0x${'0'.repeat(64)}` : params[0] === address ? '0x60' : '0x' });
  answer = withCode(second);
  assert.deepEqual(await findDeployment(EP, AT, 'Tool', both), { address: second, flavour: 'evm' });
  assert.deepEqual(asked, [['evm', 11155111]]);
  answer = withCode(null);
  await assert.rejects(findDeployment(EP, AT, 'Tool', both), { code: 'refused',
    message: `no Tool of the evm flavour on sep: no code at ${first}, ${second}` });
  await assert.rejects(findDeployment(EP, AT, 'Tool', () => []), { code: 'refused',
    message: 'no Tool of the evm flavour on sep: none deployed on chain 11155111' });
});
