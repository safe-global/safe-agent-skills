import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
export { addressArg, isEntry, isObject, loadKey } from '../src/lib.ts';

const SAFE_API = fileURLToPath(new URL('./safe-api.sh', import.meta.url));

/** status is the final HTTP status received, or null when none arrived (no request or no reply). */
export type ApiResult = { exit: number; status: number | null; body: unknown };

const MIN_GAP_MS = 200;
let lastRunEnd = 0;

/**
 * Calls scripts/safe-api.sh; its status lines go to stderr, the parsed body comes back.
 * Runs are serial and start at least 200 ms after the previous one ends (5 requests/s).
 */
export function api(chain: string, method: string, path: string, body?: unknown): ApiResult {
  const args = [SAFE_API, chain, method, path, ...(body === undefined ? [] : ['-'])];
  const input = body === undefined ? '' : JSON.stringify(body);
  const stdio: ['pipe', 'pipe', 'inherit', 'pipe'] = ['pipe', 'pipe', 'inherit', 'pipe'];
  const env = { ...process.env, SAFE_API_STATUS_FD: '3' };
  const wait = lastRunEnd + MIN_GAP_MS - Date.now();
  if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  const r = spawnSync('bash', args, { input, encoding: 'utf8', stdio, env });
  lastRunEnd = Date.now();
  if (r.error) throw r.error;
  const code = /^[1-5]\d\d$/.exec((r.output[3] ?? '').trim())?.[0];
  const status = code === undefined ? null : Number(code);
  try {
    return { exit: r.status ?? 5, status, body: r.stdout ? JSON.parse(r.stdout) : null };
  } catch {
    return { exit: r.status ?? 5, status, body: r.stdout };
  }
}

export function chainIdOf(chain: string): number {
  const r = api(chain, 'GET', '/api/v1/about/ethereum-rpc/');
  const id = (r.body as { chain_id?: unknown } | null)?.chain_id;
  if (r.exit !== 0 || typeof id !== 'number') process.exit(r.exit || 5);
  return id;
}
