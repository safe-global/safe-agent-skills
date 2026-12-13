import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHAINS, FALLBACK_RPCS, parseChainSlugs } from '../src/chains.ts';

test('the chain table equals the README section "Chains", in its order', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const section = readme.split('\n## Chains\n')[1]?.split('\n## ')[0] ?? '';
  const listed = [...section.matchAll(/`([a-z0-9-]+)`\s+\((\d+)\)/g)]
    .map(([, slug, id]) => [slug, Number(id)]);
  assert.deepEqual(Object.entries(CHAINS), listed);
});

test('FALLBACK_RPCS entries are valid https URLs for known CHAINS IDs', () => {
  const knownIds = new Set(Object.values(CHAINS));
  for (const [idStr, url] of Object.entries(FALLBACK_RPCS)) {
    const id = Number(idStr);
    assert.ok(knownIds.has(id), `FALLBACK_RPCS chainId ${id} not in CHAINS`);
    assert.ok(url.startsWith('https://'), `FALLBACK_RPCS[${id}] must be https: ${url}`);
    assert.ok(URL.parse(url)?.host, `FALLBACK_RPCS[${id}] invalid URL: ${url}`);
  }
});

test('parseChainSlugs trims, deduplicates, expands all, and respects dropEmpty', () => {
  assert.deepEqual(parseChainSlugs(' eth , base, eth '), ['eth', 'base']);
  assert.deepEqual(parseChainSlugs(''), ['']);
  assert.deepEqual(parseChainSlugs('eth,, base, ', { dropEmpty: true }), ['eth', 'base']);
  assert.deepEqual(parseChainSlugs('all'), ['all']);
  assert.deepEqual(parseChainSlugs('all', { allowAll: true }), Object.keys(CHAINS));
});
