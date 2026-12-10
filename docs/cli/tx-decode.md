# safe tx decode

## What it does

`safe tx decode` decodes raw calldata or a Transaction Builder JSON file using the Safe Decoder
Service and local ABI checks, splits MultiSend batches, follows nested Safes, and reports
structural warnings. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx decode [options]

Decode calldata or a Transaction Builder file and show structural warnings. Read only.

Options:
  --chain <value>      The chain slug, for example sep. (required)
  --to <value>         The target address. Or use --from-file.
  --value <value>      The value in whole wei (default 0).
  --data <value>       The calldata as 0x-prefixed hex (default 0x).
  --delegatecall       Decode as operation 1 (delegatecall).
  --from-file <value>  In place of --to: a Transaction Builder JSON file; - reads stdin.
  --safe <value>       Optional Safe address to check self-calls and trusted contracts against.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
