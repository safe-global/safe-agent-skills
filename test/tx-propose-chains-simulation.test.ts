import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { proposeOnChains } from '../src/chains-propose.ts';
import type { Io } from '../src/cli.ts';
import type { Tx } from '../src/guard.ts';
import { viemRpcs } from '../src/lookup.ts';
import { DELEGATE_KEY, SAFE, TO, clearSeen, serviceEnv } from './stub.ts';
import type { Chain } from './stub.ts';
import {
  ARGS, BOTH, GNO, QUIET, SEND, SEP, cli, fresh, inProcess, sentTo, stubChains, viaViem,
} from './tx-propose-chains-helpers.ts';

let { chains, queues, executed } = fresh();

/** The Safe on sep (nonce 5) and gno (nonce 9), with a delegate registered for every chain. */
function reset(): void {
  ({ chains, queues, executed } = fresh());
  stubChains(() => ({ chains, queues, executed }));
}
beforeEach(reset);

test('a named chain whose lookup failed gets its plan from the service', async () => {
  chains[GNO] = { nonce: 9, down: true };
  const r = await cli([...BOTH, ...SEND]);
  assert.deepEqual([r.code, sentTo(), r.out.data.rows[1].simulation.status],
    [0, [[SEP, 5], [GNO, 9]], 'not run']);
  assert.match(r.stderr, /\nsafe: WARNING gno: the simulation did not run: /);
});

const lower = (value: unknown) => String(value).toLowerCase();
const callData = ([call]: unknown[]) =>
  (typeof call === 'object' && call !== null && 'data' in call ? String(call.data) : '');
/** Each RPC call of the simulation of a call to TO, in its order. */
const SIMULATION_CALLS: Record<string, NonNullable<Chain['hangCall']>> = {
  eth_chainId: (method) => method === 'eth_chainId',
  'eth_getCode of the Safe': (method, [address]) =>
    method === 'eth_getCode' && lower(address) === lower(SAFE),
  'VERSION()': (method, params) => method === 'eth_call' &&
    callData(params).startsWith('0xffa1ad74'),
  eth_getStorageAt: (method) => method === 'eth_getStorageAt',
  'eth_getCode of the accessor': (method, [address]) =>
    method === 'eth_getCode' && ![SAFE, TO].map(lower).includes(lower(address)),
  'eth_getCode of the target': (method, [address]) =>
    method === 'eth_getCode' && lower(address) === lower(TO),
  simulateAndRevert: (method, params) => method === 'eth_call' &&
    callData(params).startsWith('0xb4faba09'),
};

test('a simulation past SIMULATION_DEADLINE_MS is not run, with a warning, on --chains and ' +
  '--chain, whichever of its RPC calls hangs; the run is sent', { timeout: 60_000 }, async (t) => {
  const tx: Tx = { to: getAddress(TO), value: 0n, data: '0x', operation: 0 };
  let err = '';
  const io: Io = { ...QUIET, err: (text) => void (err += text) };
  const run = () => inProcess(t, () => viaViem(SEP, () => proposeOnChains(
    [{ chain: 'sep', chainId: SEP, shortName: 'sep', tx }],
    { safe: SAFE, note: 'rent', absent: [], simulationDeadlineMs: 501, dryRun: false,
      delegate: privateKeyToAccount(DELEGATE_KEY), allowSafeChanges: false },
    { io, json: true, yes: true })));
  const [stub, viem] = [new URL(serviceEnv().SAFE_TX_SERVICE_URL).host, viemRpcs().get(SEP)];
  const limit = 'SIMULATION_DEADLINE_MS = 501 ms passed';
  const cases: [string, Chain][] = [['the public RPC', { nonce: 5, hang: true }],
    ...Object.entries(SIMULATION_CALLS).map(([name, hangCall]): [string, Chain] =>
      [name, { nonce: 5, hangCall }])];
  for (const [name, chain] of cases) {
    chains[SEP] = chain;
    err = '';
    clearSeen();
    const start = performance.now();
    await run();
    assert.ok(performance.now() - start < 3000, `${name}: the simulation waited past its deadline`);
    assert.deepEqual(sentTo(), [[SEP, 5]], name);
    const warnings = err.split('\n').filter((line) => line.includes('WARNING'));
    assert.deepEqual(warnings, chain.hangCall === undefined ? [] : ['safe: WARNING sep: the ' +
      `simulation did not run: ${stub}: half of ${limit}; ${String(viem?.host)}: ${limit}`],
    name);
  }
  chains[SEP] = { nonce: 5, hang: true };
  clearSeen();
  const one = await cli([...ARGS, '--chain', 'sep', ...SEND]);
  const why = `${stub}: half of SIMULATION_DEADLINE_MS = 20000 ms passed; ` +
    `${String(viem?.host)} eth_chainId -> network error: a real request: ${String(viem?.url)}`;
  assert.deepEqual([one.code, one.out.data.mode, one.out.data.summary.at(-1), sentTo()],
    [0, 'sent', `Simulation: not run: ${why}`, [[SEP, 5]]], one.stderr);
  assert.ok(one.stderr.includes(`\nsafe: WARNING sep: the simulation did not run: ${why}\n`),
    one.stderr);
});
