import type { Address } from 'viem';
import type { Values } from './cli.ts';
import { CliError } from './errors.ts';
import { addressArg } from './lib.ts';
import { endpoint } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';

/** The first line of a pipe, read without a wait for its end; null when it ends with no byte.
 * tooLong: the error of a line of more than maxBytes. */
export async function readFirstLine(input: AsyncIterable<Buffer>, maxBytes: number,
  tooLong: string): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const end = chunk.indexOf('\n');
    const part = end === -1 ? chunk : chunk.subarray(0, end);
    size += part.length;
    if (size > maxBytes) throw new CliError('usage', tooLong);
    chunks.push(part);
    if (end !== -1) break;
  }
  return chunks.length === 0 ? null : Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
}

/** A whole number of wei as digits; the caller checks the upper bound. */
export const WEI_RE = /^[0-9]{1,78}$/;

export function option(values: Values, name: string): string | undefined {
  const value = values[name];
  return typeof value === 'string' ? value : undefined;
}

/** An option that the option table of the command marks as required: main() refuses a command
 * line without it, so a missing value is a bug of the command and not of the user. */
export function requiredOption(values: Values, name: string): string {
  const value = option(values, name);
  if (value === undefined) throw new Error(`the required option --${name} has no value`);
  return value;
}

/** The address of a required option. */
export const addressOption = (values: Values, name: string): Address =>
  addressArg(name, requiredOption(values, name));

/** The endpoint of --rpc-url, or null without the option. */
export function rpcOption(values: Values): RpcEndpoint | null {
  const value = option(values, 'rpc-url');
  const ep = value === undefined ? null : endpoint(value);
  if (ep !== null || value === undefined) return ep;
  throw new CliError('usage',
    '--rpc-url must be an http(s):// URL with a host and no user name or password');
}
