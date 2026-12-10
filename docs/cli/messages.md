# safe messages

## What it does

`safe messages` reads EIP-1271 off-chain Safe messages from the Safe Transaction Service, counts
current-owner confirmations against the threshold, and independently recomputes and verifies each
`messageHash`. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe messages [options]

List or inspect EIP-1271 off-chain Safe messages and independently verify their messageHash. Read only.

Options:
  --safe <value>   The address of the Safe. (required)
  --chain <value>  The chain slug, for example sep. (required)
  --hash <value>   Show only this 32-byte messageHash.
  --limit <value>  Maximum messages to fetch (1 to 100, default 20).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
