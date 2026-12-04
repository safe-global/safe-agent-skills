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

/** A failure with a stable code for agents; the exit code follows from the code. */
export class CliError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }

  get exit(): number {
    return EXIT[this.code];
  }
}
