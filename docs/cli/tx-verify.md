# safe tx verify

## What it does

`safe tx verify` independently recomputes the EIP-712 `domainHash`, `messageHash`, and `safeTxHash`
of a queued Safe transaction from its fields (given either a Safe{Wallet} URL via `--url` or
`--chain`, `--safe`, and `--hash`), verifies the hash and any `--expect-*` constraints, and prints
a hardware-wallet screen verification checklist. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx verify [options]

Independently compute domainHash, messageHash, and safeTxHash for hardware-wallet signing verification. Read only.

Options:
  --url <value>           Safe{Wallet} transaction URL (provides chain, safe, and safeTxHash).
  --chain <value>         The chain slug, for example sep (in place of --url).
  --safe <value>          The address of the Safe (in place of --url).
  --hash <value>          The 32-byte safeTxHash to verify (in place of --url).
  --expect-to <value>     Refuse unless the transaction target matches this address.
  --expect-value <value>  Refuse unless the transaction value (wei) matches this number.
  --expect-data <value>   Refuse unless the transaction calldata matches this hex.
  --expect-nonce <value>  Refuse unless the transaction nonce matches this number.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
