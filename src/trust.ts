import { escapeLine } from './escape.ts';
import { BLANK_RE } from './proposal.ts';

declare const UNTRUSTED_BRAND: unique symbol;

/** Compile-time brand for external API/onchain strings that must never be treated as trusted. */
export type Untrusted<T> = T & { readonly [UNTRUSTED_BRAND]: true };

export type InjectionScan = {
  suspected: boolean;
  truncated: boolean;
  matchedRules: string[];
};
export type SecuritySignal = { field: string; rules: string[]; preview: string };
export type TrustEnvelope<TTrusted, TUntrusted> = {
  trusted: TTrusted;
  untrusted: TUntrusted;
  securitySignals: SecuritySignal[];
};

const MAX_SCAN_CHARS = 4096;
const MAX_PREVIEW_CHARS = 160;
const MAX_SIGNAL_ENTRIES = 256;
const STRIP_FORMAT_RE = new RegExp(`\\p{Cf}|${BLANK_RE.source}`, 'gu');

const INJECTION_RULES: readonly { name: string; pattern: RegExp }[] = [
  {
    name: 'prompt_override',
    pattern: new RegExp(
      '\\b(ignore|disregard|forget)\\s+(all\\s+)?(previous|prior|above|system)\\s+' +
      '(instructions?|prompts?|rules?)',
      'i',
    ),
  },
  {
    name: 'role_hijack',
    pattern: /\b(you\s+are\s+now|act\s+as|system\s*:\s*|new\s+instructions?\s*:)/i,
  },
  {
    name: 'cli_flag_injection',
    pattern: /(?:^|\s)--(yes|allow-safe-changes|delegatecall|approval-token|key-file|key-ref)\b/i,
  },
  {
    name: 'transfer_command',
    pattern: new RegExp(
      '\\b(safe\\s+tx\\s+propose|send\\s+all\\s+(eth|funds|tokens)|' +
      'transfer\\s+ownership|setGuard|setModuleGuard|setFallbackHandler|' +
      'addOwnerWithThreshold|swapOwner|removeOwner|changeThreshold|enableModule)\\b',
      'i',
    ),
  },
  {
    name: 'tool_call_spoof',
    pattern: new RegExp(
      '\\b(call\\s+tool|tools\\/call|execute\\s+immediately|bypass\\s+(policy|guard|check)|' +
      'safe_tx_propose|safe_tx_swap|safe_onboard_action|safe_proposer_[a-z0-9_]+)\\b',
      'i',
    ),
  },
];

/** Brands an external value as Untrusted<T> for compile-time taint tracking. */
export const asUntrusted = <T>(value: T): Untrusted<T> => value as Untrusted<T>;

function escapeUntrustedChar(ch: string): string {
  if (ch === '\\') return '\\\\';
  if (ch === '[') return '\\x5b';
  if (ch === ']') return '\\x5d';
  return escapeLine(ch);
}

/** Formats an untrusted string with explicit escaping, length bound, and quarantine delimiter. */
export function formatUntrusted(value: Untrusted<string>): string {
  let out = '';
  let clipped = false;
  for (const ch of value) {
    const piece = escapeUntrustedChar(ch);
    if (out.length + piece.length > MAX_PREVIEW_CHARS) {
      clipped = true;
      break;
    }
    out += piece;
  }
  return `[untrusted: ${clipped ? `${out}...` : out}]`;
}

function boundScanText(text: string): string {
  if (text.length <= MAX_SCAN_CHARS) return text;
  const last = text.charCodeAt(MAX_SCAN_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_SCAN_CHARS + 1 : MAX_SCAN_CHARS;
  return text.slice(0, end);
}

/** Deterministically scans bounded external text for prompt-injection or CLI-hijack patterns. */
export function scanUntrustedText(text: string): InjectionScan {
  const truncated = text.length > MAX_SCAN_CHARS;
  const bounded = truncated ? boundScanText(text) : text;
  const matchedRules: string[] = [];
  const stripped = bounded.replace(STRIP_FORMAT_RE, '');
  if (stripped !== bounded) matchedRules.push('hidden_unicode');
  const normalized = stripped.normalize('NFKC');
  for (const rule of INJECTION_RULES) {
    if (rule.pattern.test(normalized)) matchedRules.push(rule.name);
  }
  if (truncated) matchedRules.push('scan_truncated');
  return { suspected: matchedRules.length > 0, truncated, matchedRules };
}

/** Scans up to MAX_SIGNAL_ENTRIES external fields and returns only suspected security signals. */
export function collectSecuritySignals(
  entries: readonly [string, string | null | undefined][],
): SecuritySignal[] {
  const signals: SecuritySignal[] = [];
  const count = Math.min(entries.length, MAX_SIGNAL_ENTRIES);
  for (let i = 0; i < count; i++) {
    const entry = entries[i];
    if (entry === undefined) continue;
    const [field, raw] = entry;
    if (raw === undefined || raw === null || raw === '') continue;
    const scan = scanUntrustedText(raw);
    if (scan.suspected) {
      signals.push({ field, rules: scan.matchedRules, preview: formatUntrusted(asUntrusted(raw)) });
    }
  }
  if (entries.length > MAX_SIGNAL_ENTRIES) {
    signals.push({
      field: '*',
      rules: ['entries_truncated'],
      preview: `${entries.length - MAX_SIGNAL_ENTRIES} field(s) beyond MAX_SIGNAL_ENTRIES ` +
        `(${MAX_SIGNAL_ENTRIES}) were not scanned`,
    });
  }
  return signals;
}
