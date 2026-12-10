# safe history

## What it does

`safe history` reads executed multisig transactions, module transactions, and incoming transfers of
a Safe from the Safe Transaction Service. Without `--safe`, it uses the default Safe of
`safe init`. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe history [options]

Show executed transactions of a Safe (multisig, module and incoming transfers). Read only.

Options:
  --safe <value>    The address of the Safe. (required)
  --chain <value>   The chain slug, for example sep. (required)
  --limit <value>   Maximum transactions to fetch (1 to 100, default 20).
  --offset <value>  Number of transactions to skip (default 0).
  --type <value>    Filter by type: multisig, module or incoming.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
