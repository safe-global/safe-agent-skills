# safe tx reject

## What it does

`safe tx reject` builds a 0-value self-call rejection transaction for a pending nonce so owners can
cancel a stuck or unwanted proposal. It verifies that the nonce is not yet executed, lists any
pending `safeTxHash` values it replaces, and prints the ready-to-run `safe tx propose` command.
Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx reject [options]

Build a 0-value self-call rejection transaction to cancel a pending nonce. Read only.

Options:
  --chain <value>  The chain slug, for example sep. (required)
  --safe <value>   The address of the Safe. (required)
  --nonce <value>  The pending nonce to reject. (required)

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
