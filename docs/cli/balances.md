# safe balances

## What it does

`safe balances` reads the native coin and ERC-20 token balances of a Safe from the Safe Transaction
Service, formats token amounts using their decimals, and quotes untrusted token names and symbols.
Without `--safe`, it uses the default Safe of `safe init`. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe balances [options]

Show native and ERC-20 token balances of a Safe on one or more chains. Read only.

Options:
  --safe <value>    The address of the Safe. (required)
  --chain <value>   The chain slug, for example sep. Or use --chains.
  --chains <value>  The chain slugs separated by commas, or all.
  --trusted         Show only tokens that the service trusts.
  --include-spam    Include tokens that the service marks as spam.
  --limit <value>   Maximum balances to read per chain (1 to 200, default 100).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
