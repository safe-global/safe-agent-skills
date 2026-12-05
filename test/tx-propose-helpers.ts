import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import type { Hex } from 'viem';
import { COMMANDS, ask, main } from '../src/cli.ts';
import type { Io } from '../src/cli.ts';
import {
  AS_DELEGATE, CHAIN_ID, PENDING, SAFE, TO, posts, runCli, serviceEnv, stored, stubFetch,
} from './stub.ts';
import type { Seen } from './stub.ts';

const BASE = ['tx', 'propose', '--chain', 'local', '--safe', SAFE, '--to', TO, '--note', 'rent'];
const SEND = [...BASE, '--yes', '--json'];
const DRY_RUN = [...BASE, '--dry-run', '--json'];
const linkTo = (hash: string) =>
  `https://app.safe.global/transactions/tx?safe=local:${SAFE}&id=multisig_${SAFE}_${hash}`;
const AT_NONCE_5 = `GET ${PENDING}?chainId=${CHAIN_ID}&nonce=5&executed=false`;
const QUESTION = 'Propose this transaction? [y/N] ';
const NEEDS_FLAG = 'and --allow-safe-changes, which a change of the Safe needs';
const withTo = (args: string[], to: string) =>
  args.map((arg, i) => (args[i - 1] === '--to' ? to : arg));

function firstPost(): Seen {
  const [post] = posts();
  assert.ok(post, 'no POST');
  return post;
}

const postedHash = (): Hex => stored(firstPost().body).safeTxHash;

/** Runs the CLI with --json among the arguments and parses its one stdout line. */
async function cli(args: string[], env: Record<string, string> = AS_DELEGATE) {
  const r = await runCli(args, env);
  assert.match(r.stdout, /^[^\n]+\n$/, r.stderr);
  return { ...r, out: JSON.parse(r.stdout) };
}

/** Runs main() as in a terminal; answer is what the user types, [] for the end of the input. */
async function inTerminal(args: string[], answer: string[], isTTY = true) {
  const io = { stdout: '', stderr: '' };
  const screen = new PassThrough().on('data', (chunk: Buffer) => { io.stderr += String(chunk); });
  const terminal: Io = { isTTY, out: (text) => { io.stdout += text; },
    err: (text) => { io.stderr += text; },
    confirm: (question) => ask(question, Readable.from(answer), screen) };
  const env = { ...serviceEnv(), ...AS_DELEGATE };
  Object.assign(process.env, env);
  const statusLines = mock.method(process.stderr, 'write', () => true);
  const fetched = stubFetch();
  try {
    const code = await main(args, COMMANDS, terminal);
    return { code, ...io, asked: io.stderr.split(QUESTION).length - 1 };
  } finally {
    statusLines.mock.restore();
    fetched.mock.restore();
    for (const name of Object.keys(env)) delete process.env[name];
  }
}

export {
  AT_NONCE_5, BASE, DRY_RUN, NEEDS_FLAG, QUESTION, SEND, cli, firstPost, inTerminal, linkTo,
  postedHash, withTo,
};
