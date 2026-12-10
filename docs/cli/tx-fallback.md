# safe tx fallback

## What it does

`safe tx fallback` builds a `setFallbackHandler` transaction to set or remove the Safe's fallback
handler. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx fallback [options]

Build a Safe transaction to set or remove the fallback handler. Read only.

Options:
  --chain <value>    The chain slug, for example sep. (required)
  --safe <value>     The Safe address (1.3.0 or later). (required)
  --rpc-url <value>  The JSON-RPC URL (default: the public RPC in the Safe Config Service).
  --set <value>      Set the fallback handler to this address.
  --remove           Remove the fallback handler (sets zero address).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
