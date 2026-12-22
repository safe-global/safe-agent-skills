import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressOption, option, readFirstLine, requiredOption, rpcOption } from '../src/command-input.ts';
import { CliError } from '../src/errors.ts';

const SAFE = '0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b';
const isUsage = (error: unknown) => error instanceof CliError && error.code === 'usage';

test('a missing required option is a bug of the command, not a usage error', () => {
  assert.equal(option({ json: true }, 'json'), undefined);
  assert.equal(requiredOption({ chain: 'sep' }, 'chain'), 'sep');
  for (const values of [{}, { chain: true }]) {
    assert.throws(() => requiredOption(values, 'chain'),
      (error: unknown) => !(error instanceof CliError));
  }
});

test('addressOption takes a strict checksum; rpcOption refuses credentials', () => {
  assert.equal(addressOption({ safe: SAFE.toLowerCase() }, 'safe'), SAFE);
  for (const safe of ['', '0x1234', SAFE.replace('F', 'f')]) {
    assert.throws(() => addressOption({ safe }, 'safe'), isUsage, safe);
  }
  assert.equal(rpcOption({}), null);
  assert.equal(rpcOption({ 'rpc-url': 'https://rpc.example/key' })?.host, 'rpc.example');
  for (const url of ['', 'ftp://rpc.example', 'https://user:pass@rpc.example']) {
    assert.throws(() => rpcOption({ 'rpc-url': url }), isUsage, url);
  }
});

test('readFirstLine stops at the first line, and refuses one that is too long', async () => {
  const read = (chunks: string[], maxBytes = 8) => {
    let taken = 0;
    const input = async function* () {
      for (const chunk of chunks) {
        taken += 1;
        yield Promise.resolve(Buffer.from(chunk));
      }
    };
    return readFirstLine(input(), maxBytes, 'too long').then((line) => ({ line, taken }));
  };
  assert.deepEqual(await read(['ab', 'c\r\nrest', 'never read']), { line: 'abc', taken: 2 });
  assert.deepEqual(await read(['12345678\n']), { line: '12345678', taken: 1 });
  assert.deepEqual(await read(['no end']), { line: 'no end', taken: 1 });
  assert.deepEqual(await read(['\n']), { line: '', taken: 1 });
  assert.deepEqual(await read([]), { line: null, taken: 0 });
  await assert.rejects(read(['12345678', '9\n']), { code: 'usage', message: 'too long' });
});
