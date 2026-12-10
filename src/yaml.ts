import { CliError } from './errors.ts';

type Line = { num: number; indent: number; text: string };
type Cursor = { lines: Line[]; at: number };

const YAML_BYTES_MAX = 1024 * 1024;
const YAML_LINES_MAX = 20_000;
const YAML_DEPTH_MAX = 16;
const INT_RE = /^-?(?:0|[1-9][0-9]*)$/;
const FLOAT_RE = /^-?(?:0|[1-9][0-9]*)\.[0-9]+$/;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;
const HEX8_RE = /^[0-9a-fA-F]{8}$/;

const fail = (line: number, why: string) => new CliError('usage', `YAML line ${line}: ${why}`);

function tokenize(text: string): Line[] {
  if (Buffer.byteLength(text, 'utf8') > YAML_BYTES_MAX) {
    throw new CliError('usage', `YAML exceeds YAML_BYTES_MAX = ${YAML_BYTES_MAX} bytes`);
  }
  const rawLines = text.replaceAll('\r\n', '\n').split('\n');
  if (rawLines.length > YAML_LINES_MAX) {
    throw new CliError('usage', `YAML exceeds YAML_LINES_MAX = ${YAML_LINES_MAX} lines`);
  }
  const out: Line[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? '';
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (raw.slice(0, indent).includes('\t')) throw fail(i + 1, 'tabs are not allowed for indent');
    out.push({ num: i + 1, indent, text: trimmed });
  }
  return out;
}

function decodeHexEscape(raw: string, i: number, digits: number, line: number): [string, number] {
  const hex = raw.slice(i + 2, i + 2 + digits);
  const re = digits === 4 ? HEX4_RE : HEX8_RE;
  if (!re.test(hex)) throw fail(line, `invalid unicode escape \\${raw[i + 1] ?? ''}${hex}`);
  const code = Number.parseInt(hex, 16);
  if (code > 0x10ffff) throw fail(line, `unicode code point out of range: 0x${hex}`);
  return [String.fromCodePoint(code), i + 2 + digits];
}

const SIMPLE_ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', t: '\t', r: '\r' };

function decodeEscape(raw: string, i: number, line: number): [string, number] {
  const ch = raw[i + 1];
  if (ch === undefined) throw fail(line, 'unterminated escape sequence');
  if (ch === 'u') return decodeHexEscape(raw, i, 4, line);
  if (ch === 'U') return decodeHexEscape(raw, i, 8, line);
  const mapped = SIMPLE_ESCAPES[ch];
  if (mapped === undefined) throw fail(line, `unsupported escape \\${ch}`);
  return [mapped, i + 2];
}

function parseDoubleQuoted(raw: string, line: number): string {
  let out = '';
  for (let i = 1; i < raw.length - 1;) {
    const ch = raw[i] ?? '';
    if (ch === '\\') {
      const [decoded, next] = decodeEscape(raw, i, line);
      out += decoded;
      i = next;
      continue;
    }
    if (ch === '"') throw fail(line, 'unexpected quote inside double-quoted string');
    out += ch;
    i += 1;
  }
  return out;
}

function stripInlineComment(raw: string): string {
  const idx = raw.indexOf(' #');
  return idx === -1 ? raw.trimEnd() : raw.slice(0, idx).trimEnd();
}

function parseScalar(raw: string, line: number): unknown {
  if (raw.startsWith('"')) {
    const end = findClosingQuote(raw, '"', line);
    const rest = raw.slice(end + 1).trim();
    if (rest !== '' && !rest.startsWith('#')) throw fail(line, 'unexpected text after string');
    return parseDoubleQuoted(raw.slice(0, end + 1), line);
  }
  if (raw.startsWith("'")) {
    const end = findClosingSingle(raw, line);
    const rest = raw.slice(end + 1).trim();
    if (rest !== '' && !rest.startsWith('#')) throw fail(line, 'unexpected text after string');
    return raw.slice(1, end).replaceAll("''", "'");
  }
  return parsePlain(stripInlineComment(raw));
}

const PLAIN_LITERALS: Record<string, unknown> = {
  null: null, '~': null, true: true, false: false,
};

function parsePlain(clean: string): unknown {
  if (Object.hasOwn(PLAIN_LITERALS, clean)) return PLAIN_LITERALS[clean];
  if (clean === '[]') return [];
  if (clean === '{}') return {};
  if (INT_RE.test(clean) || FLOAT_RE.test(clean)) return Number(clean);
  return clean;
}

function findClosingQuote(raw: string, quoteChar: string, line: number): number {
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] === '\\') { i += 1; continue; }
    if (raw[i] === quoteChar) return i;
  }
  throw fail(line, 'unterminated double-quoted string');
}

function findClosingSingle(raw: string, line: number): number {
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] !== "'") continue;
    if (raw[i + 1] === "'") { i += 1; continue; }
    return i;
  }
  throw fail(line, 'unterminated single-quoted string');
}

function colonIndex(text: string, line: number): number {
  if (text.startsWith('"')) return findClosingQuote(text, '"', line) + 1;
  if (text.startsWith("'")) return findClosingSingle(text, line) + 1;
  return text.indexOf(':');
}

function splitEntry(text: string, line: number): { key: string; rest: string } {
  const colon = colonIndex(text, line);
  if (colon <= 0 || text[colon] !== ':') throw fail(line, 'expected "key: value" mapping entry');
  const after = text[colon + 1];
  if (after !== undefined && after !== ' ') throw fail(line, 'expected space or newline after ":"');
  const rawKey = text.slice(0, colon);
  const key = rawKey.startsWith('"') || rawKey.startsWith("'")
    ? String(parseScalar(rawKey, line)) : rawKey.trim();
  return { key, rest: text.slice(colon + 1).trim() };
}

function isSeqLine(text: string): boolean {
  return text === '-' || text.startsWith('- ');
}

function seqItem(cur: Cursor, item: string, indent: number, line: number, depth: number): unknown {
  if (item !== '') return parseScalar(item, line);
  const next = cur.lines[cur.at];
  if (next === undefined || next.indent <= indent) return null;
  return parseBlock(cur, next.indent, depth + 1);
}

function parseSeq(cur: Cursor, indent: number, depth: number): unknown[] {
  const list: unknown[] = [];
  while (cur.at < cur.lines.length) {
    const line = cur.lines[cur.at];
    if (line === undefined || line.indent < indent) break;
    if (line.indent > indent) throw fail(line.num, 'unexpected indentation in sequence');
    if (!isSeqLine(line.text)) break;
    cur.at += 1;
    list.push(seqItem(cur, line.text.slice(1).trim(), indent, line.num, depth));
  }
  return list;
}

function parseMapValue(cur: Cursor, indent: number, rest: string,
  lineNum: number, depth: number): unknown {
  if (rest !== '' && !rest.startsWith('#')) return parseScalar(rest, lineNum);
  const next = cur.lines[cur.at];
  if (next === undefined || next.indent <= indent) return null;
  return parseBlock(cur, next.indent, depth + 1);
}

function parseMap(cur: Cursor, indent: number, depth: number): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  while (cur.at < cur.lines.length) {
    const line = cur.lines[cur.at];
    if (line === undefined || line.indent < indent) break;
    if (line.indent > indent) throw fail(line.num, 'unexpected indentation in mapping');
    if (isSeqLine(line.text)) throw fail(line.num, 'unexpected sequence item in mapping');
    const { key, rest } = splitEntry(line.text, line.num);
    if (Object.hasOwn(map, key)) throw fail(line.num, `duplicate key "${key}"`);
    cur.at += 1;
    map[key] = parseMapValue(cur, indent, rest, line.num, depth);
  }
  return map;
}

function parseBlock(cur: Cursor, indent: number, depth: number): unknown {
  if (depth > YAML_DEPTH_MAX) {
    throw new CliError('usage', `YAML nesting exceeds YAML_DEPTH_MAX = ${YAML_DEPTH_MAX}`);
  }
  const line = cur.lines[cur.at];
  if (line === undefined) return null;
  if (isSeqLine(line.text)) return parseSeq(cur, indent, depth);
  return parseMap(cur, indent, depth);
}

/** Parses a strict YAML subset (maps, sequences, scalars, comments) as emitted by export setup. */
export function parseYaml(text: string): unknown {
  const lines = tokenize(text);
  if (lines.length === 0) return null;
  const cur: Cursor = { lines, at: 0 };
  const value = parseBlock(cur, lines[0]?.indent ?? 0, 0);
  if (cur.at < lines.length) {
    const extra = lines[cur.at];
    throw fail(extra?.num ?? 1, 'unexpected trailing content');
  }
  return value;
}
