// C0 controls except \t and \n, DEL, C1 controls, line/paragraph separators, and all
// Unicode Format characters (Cf — includes U+00AD, bidi controls, U+206A-U+206F, and
// invisible Tag characters U+E0001 / U+E0020-U+E007F).
const UNSAFE =
  // eslint-disable-next-line no-control-regex -- it matches the control characters to escape them
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\p{Cf}]/gu;

const hex4 = (n: number) => `\\u${n.toString(16).padStart(4, '0')}`;

/** Escapes unsafe control and format characters; JSON mode emits valid UTF-16 \uHHHH escapes. */
export function escapeUnsafe(text: string, json: boolean): string {
  return text.replace(UNSAFE, (c) => {
    const cp = c.codePointAt(0) ?? 0;
    if (cp > 0xffff) {
      return json ? `${hex4(c.charCodeAt(0))}${hex4(c.charCodeAt(1))}`
        : `\\u{${cp.toString(16)}}`;
    }
    if (cp < 0x100 && !json) return `\\x${cp.toString(16).padStart(2, '0')}`;
    return hex4(cp);
  });
}

/** Text on one line: escapeUnsafe for text, then each \n and \t as the two characters. */
export function escapeLine(text: string): string {
  return escapeUnsafe(text, false).replace(/[\n\t]/g, (c) => (c === '\n' ? '\\n' : '\\t'));
}
