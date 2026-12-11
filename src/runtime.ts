import { dirname } from 'node:path';
import { configPath } from './config.ts';
import type { CliError } from './errors.ts';

/** Discriminated domain result for typed error handling across core operations. */
export type DomainResult<T, E = CliError> = { ok: true; value: T } | { ok: false; error: E };

export const ok = <T>(value: T): DomainResult<T, never> => ({ ok: true, value });
export const err = <E>(error: E): DomainResult<never, E> => ({ ok: false, error });

/** Unwraps a DomainResult or throws its CliError at the CLI/MCP boundary. */
export function unwrapResult<T>(res: DomainResult<T>): T {
  if (res.ok) return res.value;
  throw res.error;
}

/** Explicit I/O & clock dependencies for deterministic testing and concurrent MCP execution. */
export type Ports = {
  clock: () => number;
  env: Record<string, string | undefined>;
  configDir: string;
  fetch: typeof globalThis.fetch;
};

/** Production runtime ports backed by system clock, process.env, XDG config dir, and fetch. */
export function defaultPorts(): Ports {
  return {
    clock: () => Date.now(),
    env: process.env,
    configDir: dirname(configPath()),
    fetch: globalThis.fetch,
  };
}
