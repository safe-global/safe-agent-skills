import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REVIEW_APP_URI, readMcpResource } from '../src/mcp-ui.ts';
import { SAFE_LABS_TOKENS_CSS, SAFE_LABS_WEB_CSS, SAFE_SYMBOL_SVG } from '../src/ui-theme.ts';

const FORBIDDEN_MINT_TEXT_RE = /(?:^|[;{]\s*)color\s*:\s*(?:var\(--accent\)|#7ffab7)/i;

test('Safe{Labs} theme tokens define light/dark palettes and forbid mint text', () => {
  for (const token of [
    '--bg:#ffffff', '--bg:#0a0a0a', '--surface:#e7fff2', '--surface:#262626',
    '--accent:#7ffab7', '--on-accent:#0a0a0a', '--radius-none:0px', 'Citerne', 'IBM Plex Mono',
  ]) {
    assert.ok(SAFE_LABS_TOKENS_CSS.includes(token), `missing token: ${token}`);
  }
  const combined = `${SAFE_LABS_TOKENS_CSS}\n${SAFE_LABS_WEB_CSS}`;
  assert.ok(!combined.includes('#12ff80'), 'must use Safe{Labs} mint, not #12ff80');
  assert.ok(!combined.includes('#0f172a'), 'must not retain legacy slate #0f172a');
  assert.doesNotMatch(combined, FORBIDDEN_MINT_TEXT_RE);
  assert.ok(SAFE_SYMBOL_SVG.includes('viewBox="1.166 13.662 48.17 46.676"'));
  assert.ok(SAFE_SYMBOL_SVG.includes('fill="currentColor"'));
});

test('MCP review app HTML uses Safe{Labs} design tokens and official Safe mark', async () => {
  const res = await readMcpResource(REVIEW_APP_URI, () => Promise.resolve({
    code: 0, stdout: '{}', stderr: '',
  }));
  assert.ok('contents' in res);
  const html = res.contents[0]?.text ?? '';
  assert.ok(html.includes('--accent:#7ffab7'));
  assert.ok(html.includes('--on-accent:#0a0a0a'));
  assert.ok(html.includes('1.166 13.662 48.17 46.676'));
  assert.ok(!html.includes('#12ff80'));
  assert.ok(!html.includes('#0f172a'));
  assert.ok(html.includes('renderSwap'));
  assert.ok(html.includes('CoW Explorer'));
  assert.doesNotMatch(html, FORBIDDEN_MINT_TEXT_RE);
});
