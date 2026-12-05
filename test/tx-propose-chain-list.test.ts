import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHAIN_ID, DIR, SAFE, TO, clearSeen, routes, seen } from './stub.ts';
import { SEND, cli } from './tx-propose-helpers.ts';

const listReads = () => seen.filter((s) => s.url.startsWith('/config/api/v1/chains/?')).length;

test('--chain reads the chain list once, also with --from-file; a list that fails or hangs ' +
  'leaves the simulation not run and refuses nothing', { timeout: 60_000 }, async () => {
  const file = join(DIR, 'two-calls.json');
  writeFileSync(file, JSON.stringify({ chainId: String(CHAIN_ID), transactions: [
    { to: TO, value: '0', data: '0x' }, { to: TO, value: '1', data: '0x' }] }));
  const batch = await cli(['tx', 'propose', '--chain', 'local', '--safe', SAFE, '--from-file',
    file, '--note', 'rent', '--dry-run', '--json']);
  assert.deepEqual([batch.code, batch.out.data.request.body.operation,
    batch.out.data.summary.at(-1), listReads()], [0, 1, 'Simulation: success, 3365 gas', 1],
  batch.stderr);
  for (const list of [{ status: 500, body: {} }, { status: 200, hang: true }]) {
    routes.set('GET /config/api/v1/chains/', list);
    clearSeen();
    const r = await cli(SEND);
    assert.deepEqual([r.code, r.out.data.mode, r.out.data.link, listReads()],
      [0, 'sent', null, 1], r.stderr);
    assert.match(r.out.data.summary.at(-1),
      /^Simulation: not run: no public RPC: no chain list from the Safe Config Service/);
    assert.match(r.stderr, /\nsafe: WARNING local: the simulation did not run: /);
  }
});
