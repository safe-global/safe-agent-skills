// C0 controls but \t and \n, DEL, C1 controls, and the bidi and invisible format characters.
// A terminal acts on them, and JSON.stringify keeps all but C0 raw.
const UNSAFE =
  // eslint-disable-next-line no-control-regex -- it matches the control characters to escape them
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** Writes each unsafe character as \xHH (text, below U+0100) or \uHHHH (JSON, or above). */
export function escapeUnsafe(text: string, json: boolean): string {
  return text.replace(UNSAFE, (c) => {
    const code = c.charCodeAt(0);
    const [prefix, width] = code < 0x100 && !json ? ['\\x', 2] : ['\\u', 4];
    return `${prefix}${code.toString(16).padStart(width, '0')}`;
  });
}

/** Text on one line: escapeUnsafe for text, then each \n and \t as the two characters. */
export function escapeLine(text: string): string {
  return escapeUnsafe(text, false).replace(/[\n\t]/g, (c) => (c === '\n' ? '\\n' : '\\t'));
}
