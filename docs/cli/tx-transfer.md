# safe tx transfer

## What it does

`safe tx transfer` builds native or ERC-20 transfer transactions (single transfer or CSV/JSON batch
payout), reads token `decimals()` and `symbol()` onchain, checks the Safe's balances before
building, packs multi-call payouts via `MultiSendCallOnly`, and optionally writes a Transaction
Builder JSON file (`--out`). Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx transfer [options]

Build a native or ERC-20 transfer (or CSV/JSON batch payout) with onchain decimals and balance checks. Read only.

Options:
  --chain <value>       The chain slug, for example sep. (required)
  --safe <value>        The address of the Safe. (required)
  --to <value>          Recipient address (in place of --batch).
  --amount <value>      Human decimal amount, for example 12.5 (with --to).
  --token <value>       Optional ERC-20 token address (omit for native coin).
  --batch <value>       CSV or JSON payout file (in place of --to and --amount).
  --out <value>         Write a Transaction Builder JSON file to this new path (never overwrites).
  --skip-balance-check  Skip checking the Safe balance against transfer totals.
  --rpc-url <value>     The JSON-RPC URL (default: the public RPC in the Safe Config Service).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
