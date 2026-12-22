/**
 * Request options for safeFetch: redirect is omitted (always forced to 'manual') and signal is
 * required so every outbound HTTP call is bounded by an explicit timeout or caller AbortSignal.
 */
type SafeFetchInit = Omit<RequestInit, 'redirect' | 'signal'> & {
  signal: AbortSignal;
};

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Single owner for outbound fetch() calls in src/: unconditionally sets redirect: 'manual'
 * (preventing credential-leaking or SSRF redirects) and requires an explicit AbortSignal.
 */
export function safeFetch(url: string, init: SafeFetchInit): Promise<Response> {
  return fetch(url, { ...init, redirect: 'manual' });
}

/** The body as text, or null when it has more than maxBytes (the rest is not read). */
export async function readText(
  body: Response['body'], maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<string | null> {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

const codeOrEmpty = (err: Error): string =>
  ('code' in err && err.code !== undefined && err.code !== '' ? String(err.code) : '');

/** A cause without a message: the messages of its errors (AggregateError), else its code. */
function causeText(cause: Error): string {
  if (cause.message) return cause.message;
  const errors: unknown[] = cause instanceof AggregateError ? cause.errors : [];
  const messages = errors
    .map((e) => (e instanceof Error ? (e.message || codeOrEmpty(e)) : String(e)))
    .filter((m) => m !== '');
  if (messages.length > 0) return messages.join('; ');
  return codeOrEmpty(cause) || cause.name;
}

/** The message of an error of fetch, with its cause: the message of fetch itself says little. */
export function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (!(error.cause instanceof Error)) return error.message;
  return `${error.message}: ${causeText(error.cause)}`;
}
