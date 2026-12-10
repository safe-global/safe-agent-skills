<!-- generated: do not edit -->

```text
usage: safe proposer setup [options]

Open a one-shot localhost browser wizard to create a vault-backed proposer key (Keychain or 1Password) and register it via an owner wallet EIP-712 signature.
This command writes. A run with --json or without a terminal needs --yes.

Options:
  --chain <value>  The chain slug, for example sep. (required)
  --safe <value>   The Safe address (default: saved Safe from safe init).
  --all-chains     Every chain: chainId 0 in the typed data and the request. --chain still names the service.
  --no-open        Print the local setup URL without opening the browser automatically.
  --label <value>  Default label of at most 50 characters (default safe-cli).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
