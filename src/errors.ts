export const EXIT = {
  usage: 2,
  refused: 2,
  rate_limited: 3,
  quota_exhausted: 3,
  rejected: 4,
  server_error: 5,
  network_error: 5,
  internal: 5,
} as const;

export type ErrorCode = keyof typeof EXIT;

/**
 * A failure with a stable code for agents; the exit code follows from the code. A string
 * message is one line; an array gives the lines, and message joins them with \n.
 */
export class CliError extends Error {
  readonly code: ErrorCode;
  readonly lines: readonly string[];

  constructor(code: ErrorCode, message: string | readonly string[]) {
    const lines = typeof message === 'string' ? [message] : [...message];
    super(lines.join('\n'));
    this.code = code;
    this.lines = lines;
  }

  get exit(): number {
    return EXIT[this.code];
  }
}
