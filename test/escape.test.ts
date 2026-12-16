import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeLine, escapeUnsafe } from '../src/escape.ts';

test('escapeUnsafe escapes all Unicode Cf format chars including U+00AD, U+206A-206F, and Tags',
  () => {
    const cases: [number, string, string][] = [
      [0x0000, '\\x00', '\\u0000'],
      [0x001b, '\\x1b', '\\u001b'],
      [0x0085, '\\x85', '\\u0085'],
      [0x00ad, '\\xad', '\\u00ad'],
      [0x2028, '\\u2028', '\\u2028'],
      [0x2029, '\\u2029', '\\u2029'],
      [0x206a, '\\u206a', '\\u206a'],
      [0x206f, '\\u206f', '\\u206f'],
      [0xe0001, '\\u{e0001}', '\\udb40\\udc01'],
      [0xe0020, '\\u{e0020}', '\\udb40\\udc20'],
      [0xe007f, '\\u{e007f}', '\\udb40\\udc7f'],
    ];
    for (const [cp, textEsc, jsonEsc] of cases) {
      const ch = String.fromCodePoint(cp);
      const label = `U+${cp.toString(16).padStart(4, '0')}`;
      assert.equal(escapeUnsafe(`a${ch}b`, false), `a${textEsc}b`, label);
      const escapedJson = escapeUnsafe(JSON.stringify(`a${ch}b`), true);
      assert.equal(escapedJson, `"a${jsonEsc}b"`, label);
      assert.equal(JSON.parse(escapedJson), `a${ch}b`, label);
    }
    assert.equal(escapeUnsafe('a\tb\nc\u2070', false), 'a\tb\nc\u2070');
    assert.equal(escapeLine('a\tb\nc\u{e0020}'), 'a\\tb\\nc\\u{e0020}');
  });
