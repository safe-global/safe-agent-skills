import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describe, safeFetch } from '../src/net.ts';

test('describe names the cause of a failed fetch by its message, errors, code or name', () => {
  const failed = (cause: unknown) => describe(new TypeError('fetch failed', { cause }));
  const coded = Object.assign(new Error(''), { code: 'ECONNREFUSED' });
  assert.equal(failed(new Error('other side closed')), 'fetch failed: other side closed');
  assert.equal(failed(new AggregateError([new Error('a'), coded], '')),
    'fetch failed: a; ECONNREFUSED');
  assert.equal(failed(coded), 'fetch failed: ECONNREFUSED');
  assert.equal(failed(new RangeError('')), 'fetch failed: RangeError');
  assert.equal(failed(undefined), 'fetch failed');
  assert.equal(describe('stopped'), 'stopped');
});

test('safeFetch never follows a redirect, also when the caller asks for it', async (t) => {
  const paths: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(302, { location: '/next' }).end();
  }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const init = { redirect: 'follow', signal: AbortSignal.timeout(5000) };
  const reply = await safeFetch(`http://127.0.0.1:${port}/first`, init as never);
  assert.deepEqual([reply.status, paths], [302, ['/first']]);
});
