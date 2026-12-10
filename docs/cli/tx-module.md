# safe tx module

## What it does

`safe tx module` builds an `enableModule` or `disableModule` Safe transaction from live onchain
state, automatically resolving `prevModule` in the module linked list. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx module [options]

Build a Safe transaction to enable or disable a module from onchain state. Read only.

Options:
  --chain <value>    The chain slug, for example sep. (required)
  --safe <value>     The Safe address (1.3.0 or later). (required)
  --rpc-url <value>  The JSON-RPC URL (default: the public RPC in the Safe Config Service).
  --enable <value>   Enable this module address.
  --disable <value>  Disable this module address (finds prevModule).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
