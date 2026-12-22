import type { Address } from 'viem';
import type { Values } from './cli.ts';
import { CliError } from './errors.ts';
import { addressArg } from './lib.ts';
import { endpoint } from './rpc.ts';
import type { RpcEndpoint } from './rpc.ts';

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
