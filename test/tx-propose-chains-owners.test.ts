import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, encodePacked, getAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { MULTISEND_ABI } from '../src/build.ts';
import { BATCH_CONTRACTS } from '../src/deployments.ts';
import { CliError } from '../src/errors.ts';
import { viemRpcs } from '../src/lookup.ts';
import { ownerItems } from '../src/owner-propose.ts';
import { safeTxHash } from '../src/proposal.ts';
import {
  DELEGATE, MULTISIG, SAFE, TO, clearSeen, routes, runCli, seen, serviceEnv,
} from './stub.ts';
import {
  A, B, BASESEP, C, D, GNO, HOSTED, NOTHING, OWNERS, QUIET, SAFE_ABI, SEND, SEP, TRANSFER, cli,
  digest, fresh, inProcess, proposals, proposed, sentTo, stubChains, thresholdData, viaViem,
} from './tx-propose-chains-helpers.ts';

let { chains, queues, executed } = fresh();

/** The Safe on sep (nonce 5) and gno (nonce 9), with a delegate registered for every chain. */
function reset(): void {
  ({ chains, queues, executed } = fresh());
  stubChains(() => ({ chains, queues, executed }));
}
beforeEach(reset);

const SENTINEL: Address = '0x0000000000000000000000000000000000000001';
const TWO = [...OWNERS, '--chains', 'sep,gno'];
const THREE = [...OWNERS, '--chains', 'sep,gno,basesep'];
const swapData = (prev: Address) =>
  encodeFunctionData({ abi: SAFE_ABI, functionName: 'swapOwner', args: [prev, B, D] });
const posted = () => proposed().map((b) => [b.chainId, b.nonce, b.to, b.data]);

test('a swap on 3 chains: each proposal has the prevOwner and the nonce of its chain', async () => {
  chains = { [SEP]: { nonce: 5, owners: [A, B, C] },
    [GNO]: { nonce: 9, owners: [B, C, A], api: { owners: [A, B, C] } },
    [BASESEP]: { nonce: 2, owners: [A, C, B] } };
  const swap = [...THREE, '--swap-owner', `${B}:${D}`];
  const dry = await cli([...swap, '--dry-run', '--json']);
  const hash = (id: number, nonce: number, prev: Address) => safeTxHash({ to: SAFE, value: 0n,
    data: swapData(prev), operation: 0, nonce: BigInt(nonce) }, SAFE, id, '1.4.1');
  const owner = (id: number, nonce: number, prevOwner: Address) => ({ method: 'swapOwner',
    block: String(id), safeNonce: String(nonce), prevOwner, ownersBefore: chains[id]?.owners,
    thresholdBefore: 1, thresholdAfter: 1,
    ownersAfter: chains[id]?.owners?.map((x) => (x === B ? D : x)) });
  const want: [string, number, number, Address][] =
    [['sep', SEP, 5, A], ['gno', GNO, 9, SENTINEL], ['basesep', BASESEP, 2, C]];
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(dry.out.data.rows.map((r: { chain: string; nonce: number; safeTxHash: Hex;
    owner: unknown }) => [r.chain, r.nonce, r.safeTxHash, r.owner]), want.map(([chain, id, n, p]) =>
    [chain, n, hash(id, n, p), owner(id, n, p)]));
  assert.equal(dry.out.data.planDigest, digest([[GNO, hash(GNO, 9, SENTINEL)],
    [BASESEP, hash(BASESEP, 2, C)], [SEP, hash(SEP, 5, A)]]));
  assert.deepEqual(proposals(), []);
  assert.doesNotMatch(dry.stderr, /WARNING the owners/);
  const sent = await cli([...swap, '--expect-plan', dry.out.data.planDigest, ...SEND]);
  assert.equal(sent.code, 0, sent.stderr);
  assert.deepEqual(posted(), want.map(([, id, n, p]) => [id, n, SAFE, swapData(p)]));
});

test('a chain that already has the change is unchanged; the others are proposed', async () => {
  chains = { [SEP]: { nonce: 5, owners: [A, B] }, [GNO]: { nonce: 9, owners: [A, D] },
    [BASESEP]: { nonce: 2, owners: [B, A] } };
  const swap = await cli([...THREE, '--swap-owner', `${B}:${D}`, ...SEND]);
  assert.deepEqual([swap.code, sentTo()], [0, [[SEP, 5], [BASESEP, 2]]], swap.stderr);
  assert.deepEqual(swap.out.data.rows[1], { chain: 'gno', chainId: GNO, nonce: null,
    safeTxHash: null, simulation: null, delegate: null, safeChanges: [], risks: [],
    outcome: 'unchanged', link: null, owner: { method: null, block: String(GNO), safeNonce: '9',
      prevOwner: null, ownersBefore: [A, D], ownersAfter: [A, D], thresholdBefore: 1,
      thresholdAfter: 1 } });
  chains = { [SEP]: { nonce: 5, owners: [A, B, C], threshold: 1 },
    [GNO]: { nonce: 9, owners: [A, B, C], threshold: 2 },
    [BASESEP]: { nonce: 2, owners: [A, B, C], threshold: 3 } };
  clearSeen();
  const t = await cli([...THREE, '--threshold', '2', ...SEND]);
  assert.deepEqual([t.code, posted(), t.out.data.rows.map((r: { outcome: string }) => r.outcome)],
    [0, [[SEP, 5, SAFE, thresholdData], [BASESEP, 2, SAFE, thresholdData]],
      ['sent', 'unchanged', 'sent']], t.stderr);
  assert.deepEqual(t.out.data.rows.map((r: { owner: { thresholdBefore: number;
    thresholdAfter: number } }) => [r.owner.thresholdBefore, r.owner.thresholdAfter]),
  [[1, 2], [2, 2], [3, 2]]);
  const warning = t.stderr.indexOf('safe: WARNING the owners or the threshold differ between ' +
    'the chains');
  assert.ok(warning >= 0 && warning < t.stderr.indexOf('safe: owners of sep at block'), t.stderr);
  for (const id of [SEP, GNO, BASESEP]) {
    const chain = chains[id];
    assert.ok(chain, `no stub chain ${id}`);
    chains[id] = { ...chain, threshold: 2 };
  }
  const none = await cli([...THREE, '--threshold', '2', '--dry-run', '--json']);
  const outcomes = none.out.data.rows.map((r: { outcome: string }) => r.outcome);
  assert.deepEqual([none.code, none.out.data.next, outcomes],
    [0, undefined, ['unchanged', 'unchanged', 'unchanged']], none.stderr);
  assert.ok(none.stderr.includes('safe: nothing to propose; nothing was signed or sent.\n'));
  assert.doesNotMatch(none.stderr + none.stdout, /to send/);
});

type Refusal = [string[], () => unknown, string];

/** The options that an owner change refuses: a conflict with a call, no change or a bad one. */
function optionRefusals(add: string[]): Refusal[] {
  const mix = (other: string[], owner: string[]) => [...TWO, ...other, ...owner];
  const conflict = (flag: string, owner: string) => `--${flag} does not combine with --${owner}`;
  return [
    [mix(['--to', TO], ['--add-owner', D]), () => 0, conflict('to', 'add-owner')],
    [mix(['--value', '1'], ['--threshold', '2']), () => 0, conflict('value', 'threshold')],
    [mix(['--data', '0x'], ['--swap-owner', `${B}:${D}`]), () => 0, conflict('data',
      'swap-owner')],
    [mix(['--delegatecall'], ['--remove-owner', B]), () => 0, conflict('delegatecall',
      'remove-owner')],
    [TWO, () => 0, 'give --to, --from-file, or one of --swap-owner, --add-owner, ' +
      '--remove-owner and --threshold'],
    [[...add, '--remove-owner', B], () => 0, 'give only one of --swap-owner, --add-owner and ' +
      '--remove-owner'],
    [[...TWO, '--swap-owner', B], () => 0, '--swap-owner must be <old owner>:<new owner>'],
    [[...TWO, '--add-owner', 'zz--remove!'], () => 0, '--add-owner is not an address with a ' +
      'valid checksum: zz--remove!'],
    [[...TWO, '--swap-owner', `${B}:${D}`, '--threshold', '1'], () => 0, '--threshold ' +
      'combines with --add-owner or --remove-owner, not with --swap-owner'],
  ];
}

/** A change that makes the proposer key an owner, refused with the chains where it would. */
function proposerRefusals(add: string[], each: string): Refusal[] {
  const proposer = (chain: string) => `the change makes the proposer key ${DELEGATE} an owner ` +
    `of the Safe on ${chain}; use another address`;
  return [
    [[...TWO, '--add-owner', DELEGATE], () => 0, `${each}sep: ${proposer('sep')}; gno: ` +
      `${proposer('gno')}. ${NOTHING}`],
    [[...TWO, '--swap-owner', `${A}:${DELEGATE}`], () => 0, `${each}sep: ${proposer('sep')}; ` +
      `gno: ${proposer('gno')}. ${NOTHING}`],
    [[...OWNERS, '--chain', 'sep', '--add-owner', DELEGATE], () => 0, proposer('sep')],
    [add, () => (chains = { [SEP]: { nonce: 5, owners: [A] }, [GNO]: { nonce: 9,
      owners: [A, D, DELEGATE] } }), `${each}gno: ${proposer('gno')}. ${NOTHING}`],
  ];
}

test('an owner change refuses before any signature: options, owners, reads, guard, queue',
  async () => {
    const [H, H2] = [`0x${'ab'.repeat(32)}`, `0x${'ef'.repeat(32)}`];
    const queued = (nonce: number, to: string, data: Hex, operation: number | null = 0,
      hash = H) => ({ safeTxHash: hash, nonce: String(nonce), to, value: '0', data, operation });
    const pending = (id: number, ...rows: object[]) => (queues[id] = rows);
    const inner = encodeFunctionData({ abi: SAFE_ABI, functionName: 'addOwnerWithThreshold',
      args: [D, 1n] });
    const packed = encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'],
      [0, SAFE, 0n, 68n, inner]);
    const batch = encodeFunctionData({ abi: MULTISEND_ABI, functionName: 'multiSend',
      args: [packed] });
    const [multiSend = ''] = BATCH_CONTRACTS.keys();
    const module = getAddress(`0x${'e5'.repeat(20)}`);
    const first = (n: number, hash = H) => `a pending proposal at nonce ${n} (hash ${hash}) can ` +
      'change the owners or the threshold first: execute or reject it, then run again';
    const each = 'the owner change cannot be proposed on each chain: ';
    const disagree = 'the RPC and the Transaction Service disagree on ';
    const stubHost = new URL(serviceEnv().SAFE_TX_SERVICE_URL).host;
    const viemGno = viemRpcs().get(GNO) ?? { host: '', url: '' };
    const add = [...TWO, '--add-owner', D];
    const swap = [...TWO, '--swap-owner', `${B}:${D}`];
    const cases: Refusal[] = [
      ...optionRefusals(add),
      [swap, () => (chains = { [SEP]: { nonce: 5, owners: [A, B] }, [GNO]: { nonce: 9,
        owners: [A, C] } }), `${each}gno: ${B} is not an owner of ${SAFE}. ${NOTHING} To leave ` +
        'a chain out, name the other chains with --chains.'],
      [swap, () => (chains = { [SEP]: { nonce: 5, owners: [A, B] }, [GNO]: { nonce: 9,
        owners: [A, B, D] } }), `${each}gno: the new owner ${D} is already an owner. `],
      [[...add, '--threshold', '2'], () => (chains = { [SEP]: { nonce: 5, owners: [A, B] },
        [GNO]: { nonce: 9, owners: [A, D] } }), `${each}gno: the new owner ${D} is already an ` +
        'owner. '],
      [[...TWO, '--remove-owner', B, '--threshold', '2'], () => (chains = { [SEP]: { nonce: 5,
        owners: [A, B, C] }, [GNO]: { nonce: 9, owners: [A, C] } }), `${each}gno: ${B} is not an ` +
        `owner of ${SAFE}. `],
      [[...TWO, '--threshold', '1'], () => (chains[GNO] = { nonce: 9, down: true }),
        `${each}gno: the owners could not be read: ${stubHost} eth_chainId -> HTTP 500: not a ` +
        `JSON-RPC answer. Check the RPC URL.; ${viemGno.host} eth_chainId -> network error: a ` +
        `real request: ${viemGno.url}. ${NOTHING} To leave a chain out, name the other chains ` +
        'with --chains.'],
      [swap, () => (chains = { [SEP]: { nonce: 5, owners: [A, C] }, [GNO]: { nonce: 9,
        down: true } }), `${each}sep: ${B} is not an owner of ${SAFE}; gno: the owners could not ` +
        'be read: '],
      [add.filter((arg) => arg !== '--allow-safe-changes'), () => 0, 'this transaction can ' +
        'change the Safe: sep: calls the Safe'],
      [add, () => pending(SEP, queued(5, SAFE, thresholdData)), `sep: ${first(5)}\n${NOTHING}`],
      [add, () => pending(SEP, queued(5, TO, TRANSFER), queued(6, SAFE, thresholdData, 0, H2)),
        `sep: ${first(6, H2)}\n${NOTHING}`],
      [add, () => pending(SEP, queued(5, TO, '0x12345678', 2)), `sep: ${first(5)}\n${NOTHING}`],
      [add, () => pending(SEP, queued(5, TO, '0x12345678', null)), `sep: ${first(5)}\n${NOTHING}`],
      [add, () => pending(SEP, queued(5, SAFE, thresholdData), queued(6, SAFE, inner, 0, H2)),
        `sep: ${first(5)}\n${NOTHING}`],
      [add, () => {
        chains[SEP] = { nonce: 5, api: { modules: [module] } };
        pending(SEP, queued(5, module, '0x12345678'), queued(6, SAFE, inner, 0, H2));
      }, `sep: ${first(5)}\n${NOTHING}`],
      [add, () => pending(GNO, queued(9, multiSend, batch, 1)), `gno: ${first(9)}\n${NOTHING}`],
      [[...OWNERS, '--chain', 'sep', '--threshold', '2'], () => {
        chains[SEP] = { nonce: 5, owners: [A, B] };
        pending(SEP, queued(5, SAFE, thresholdData));
      }, first(5)],
      [add, () => routes.set(`GET ${MULTISIG}/queue`, { status: 200, body: { next: 'more',
        results: [] } }), 'sep: the queue holds more than QUEUE_ROWS_MAX = 100 proposals'],
      [add, () => (chains[SEP] = { nonce: 5, owners: [A, B], api: { nonce: 6, threshold: 2 } }),
        `sep: ${disagree}sep: nonce 5 at block ${SEP}, 6 in the service; threshold 1 at block ` +
        `${SEP}, 2 in the service; run again in a minute\n${NOTHING}`],
      [add, () => (chains[GNO] = { nonce: 9, api: { owners: [A, B] } }),
        `gno: ${disagree}gno: owners `],
      [[...OWNERS, '--chain', 'sep', '--threshold', '2'], () => (chains[SEP] = { nonce: 5,
        owners: [A, B], api: { nonce: 6 } }), `${disagree}sep: nonce 5 at block ${SEP}, 6 in the ` +
        'service; run again in a minute'],
      [[...TWO, '--threshold', '2'], () => (chains = { [SEP]: { nonce: 5, owners: [A, B],
        threshold: 2, api: { threshold: 1 } }, [GNO]: { nonce: 9, owners: [A, B] } }),
      `sep: ${disagree}sep: threshold 2 at block ${SEP}, 1 in the service; run again in a ` +
        `minute\n${NOTHING}`],
      [add, () => (chains[SEP] = { nonce: 6, api: { nonce: 5 } }), `sep: ${disagree}sep: ` +
        `nonce 6 at block ${SEP}, 5 in the service; run again in a minute\n${NOTHING}`],
      [[...add, '--dry-run'], () => {
        chains[SEP] = { nonce: 5, owners: [A, B], threshold: 1, api: { nonce: 6, threshold: 2 } };
        pending(SEP, queued(6, SAFE, inner));
      }, `sep: ${disagree}sep: nonce 5 at block ${SEP}, 6 in the service; threshold 1 at block ` +
        `${SEP}, 2 in the service; run again in a minute\n${NOTHING}`],
      ...proposerRefusals(add, each),
    ];
    for (const [args, setup, start] of cases) {
      reset();
      setup();
      clearSeen();
      const r = await cli([...args, ...SEND]);
      assert.deepEqual([r.code, r.out.error.code], [2, start.startsWith('-') ||
        start.startsWith('give') ? 'usage' : 'refused'], start);
      assert.ok(r.out.error.message.startsWith(start), r.out.error.message);
      assert.ok(!r.out.error.message.includes('--rpc-url'), r.out.error.message);
      assert.ok(!seen.some((s) => s.body.includes('signatures')), start);
      assert.deepEqual(proposals(), [], start);
    }
  });

test('a pending transfer below does not refuse; the text asks to check a kept threshold',
  async () => {
    queues[SEP] = [{ safeTxHash: `0x${'cd'.repeat(32)}`, nonce: '5', to: TO, value: '0',
      data: TRANSFER, operation: 0 }];
    const r = await runCli([...TWO, '--add-owner', D, '--yes'], HOSTED);
    const lines = r.stdout.split('\n');
    assert.deepEqual([r.code, sentTo()], [0, [[SEP, 6], [GNO, 9]]], r.stderr);
    assert.match(lines[0] ?? '', /^sep: sent, nonce 6, safeTxHash 0x[0-9a-f]{64}, simulation /);
    assert.ok(lines[0]?.includes(' gas, block 11155111, threshold 1 -> 1, https:'), lines[0]);
    const note = 'Check the threshold before you execute on sep, gno: addOwnerWithThreshold ' +
      'and removeOwner set it again to its value at the block of the plan, and undo a change ' +
      'of the threshold executed before them.';
    assert.equal(lines[2], note);
    const one = await cli([...OWNERS, '--chain', 'sep', '--add-owner', D, '--dry-run', '--json']);
    const data = encodeFunctionData({ abi: SAFE_ABI, functionName: 'addOwnerWithThreshold',
      args: [D, 1n] });
    assert.deepEqual([one.code, one.out.data.safeTxHash, one.out.data.summary.slice(0, 2)], [0,
      safeTxHash({ to: SAFE, value: 0n, data, operation: 0, nonce: 6n }, SAFE, SEP, '1.4.1'),
      [`Owners of ${SAFE} on sep at block ${SEP}`, `Change: addOwnerWithThreshold(owner ${D}, ` +
        '_threshold 1)']], one.stderr);
    assert.ok(one.out.data.summary.includes(note.replace('sep, gno', 'sep')), one.stderr);
    queues[SEP] = [{ safeTxHash: `0x${'cd'.repeat(32)}`, nonce: '5', to: SAFE, value: '0',
      data: thresholdData, operation: 0 }];
    const same = await cli([...OWNERS, '--chain', 'sep', '--nonce', '5', '--add-owner', D,
      '--dry-run', '--json']);
    assert.deepEqual([same.code, same.out.data?.mode], [0, 'dry-run'], same.stderr);
    chains = { [SEP]: { nonce: 5, owners: [A, B], threshold: 2 },
      [GNO]: { nonce: 9, owners: [B, A], threshold: 2 },
      [BASESEP]: { nonce: 2, owners: [A, B, C], threshold: 2 } };
    queues = {};
    const kept = await runCli([...THREE, '--remove-owner', B, '--dry-run'], HOSTED);
    assert.match(kept.stdout, /^Check the threshold before you execute on basesep: /m,
      kept.stderr);
  });

test('owner reads past their deadline refuse the run and name the chain', { timeout: 15_000 },
  async (t) => {
    chains[GNO] = { nonce: 9, hang: true };
    const where = [{ chain: 'sep', chainId: SEP, shortName: 'sep' },
      { chain: 'gno', chainId: GNO, shortName: 'gno' }];
    const viem = viemRpcs().get(GNO);
    const failure = await inProcess(t, () => ownerItems(QUIET, where, { safe: SAFE,
      change: { threshold: 1 }, proposer: DELEGATE }, 501).catch((error: unknown) => error));
    assert.ok(failure instanceof CliError, String(failure));
    assert.equal(failure.message, 'the owner change cannot be proposed on each chain: gno: the ' +
      `owners could not be read: ${new URL(serviceEnv().SAFE_TX_SERVICE_URL).host}: half of ` +
      `OWNER_READ_DEADLINE_MS = 501 ms passed; ${String(viem?.host)} eth_chainId -> network ` +
      `error: a real request: ${String(viem?.url)}. Nothing was signed or sent. To leave a ` +
      'chain out, name the other chains with --chains.');
  });

test('the owner reads try the default RPC of viem after the public RPC fails', async (t) => {
  chains[GNO] = { nonce: 9, down: true };
  const where = [{ chain: 'gno', chainId: GNO, shortName: 'gno' }];
  const items = await inProcess(t, () => viaViem(GNO, () =>
    ownerItems(QUIET, where, { safe: SAFE, change: { add: D }, proposer: DELEGATE })));
  const data = encodeFunctionData({ abi: SAFE_ABI, functionName: 'addOwnerWithThreshold',
    args: [D, 1n] });
  assert.deepEqual(items.map((i) => [i.chain, i.tx?.data, i.owner?.block, i.owner?.safeNonce]),
    [['gno', data, String(GNO), '9']]);
  assert.deepEqual(seen.filter((s) => s.body.includes('"eth_chainId"')).map((s) => s.url),
    [`/rpc/${GNO}`, `/viem/${GNO}`]);
});
