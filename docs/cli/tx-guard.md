# safe tx guard

## What it does

`safe tx guard` builds a `setGuard` (or `setModuleGuard` with `--module-guard` on Safe 1.5.0+)
transaction to set or remove the Safe's guard. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx guard [options]

Build a Safe transaction to set or remove the transaction or module guard. Read only.

Options:
  --chain <value>    The chain slug, for example sep. (required)
  --safe <value>     The Safe address (1.3.0 or later). (required)
  --rpc-url <value>  The JSON-RPC URL (default: the public RPC in the Safe Config Service).
  --set <value>      Set the guard to this address.
  --remove           Remove the current guard (sets zero address).
  --module-guard     Target the Safe 1.5.0 module guard instead of the transaction guard.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
