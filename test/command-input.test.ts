import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressOption, option, requiredOption, rpcOption } from '../src/command-input.ts';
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
