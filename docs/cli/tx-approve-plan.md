<!-- generated: do not edit -->

```text
usage: safe tx approve-plan [options]

Human-confirmed interactive command that mints a single-use ApprovalToken for tx propose --approval-token.

Options:
  --chain <value>          The chain slug, for example sep. (required)
  --safe <value>           The Safe address. (required)
  --hash <value>           The 32-byte dry-run safeTxHash. (required)
  --nonce <value>          The planned Safe nonce. (required)
  --policy-digest <value>  Optional policy SHA-256 digest to bind.
  --ttl-seconds <value>    Token lifetime in seconds (default 300, max 3600).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
