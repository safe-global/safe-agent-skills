/**
 * Request options for safeFetch: redirect is omitted (always forced to 'manual') and signal is
 * required so every outbound HTTP call is bounded by an explicit timeout or caller AbortSignal.
 */
type SafeFetchInit = Omit<RequestInit, 'redirect' | 'signal'> & {
  signal: AbortSignal;
};

/**
 * Single owner for outbound fetch() calls in src/: unconditionally sets redirect: 'manual'
 * (preventing credential-leaking or SSRF redirects) and requires an explicit AbortSignal.
 */
export function safeFetch(url: string, init: SafeFetchInit): Promise<Response> {
  return fetch(url, { ...init, redirect: 'manual' });
}
