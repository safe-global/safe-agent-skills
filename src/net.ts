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
