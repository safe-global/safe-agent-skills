# safe proposer list

## What it does

`safe proposer list` lists the proposers of a Safe: those for this chain, those for every chain,
and those that an owner registered for every Safe. A row counts only while its delegator is an
owner of the Safe; the list marks the other rows inactive. It reads only. `--delegate` keeps the
rows of one proposer. When a limit cuts the read (more than 20 owners, more than 5 pages in one
query, or a page with a `next` but no rows), the last line is "Not every registration was
checked.", never "No proposers", and `--json` has `complete: false`.

## Help

<!-- generated: do not edit -->

```text
usage: safe proposer list [options]

List the proposers of a Safe on this chain and on every chain, also those for every Safe.

Options:
  --chain <value>     The chain slug, for example sep. (required)
  --safe <value>      The address of the Safe. (required)
  --delegate <value>  Only the registrations of this proposer.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

### No proposer

```sh
safe proposer list --chain sep --safe "$SAFE"
```

```text
No proposers of 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b on sep or on every chain.
```

### One proposer

This run comes after step 3 of the [quickstart](../quickstart.md).

```sh
safe proposer list --chain sep --safe "$SAFE"
```

```text
0x8D0551EBa51689E12f9B8a5CC765A2D588dEE6B5 by 0x627cB68899c701dfbC626383A5483fd1A801D7fF on chain 11155111, label "safe-cli"
```

### The rows of one proposer

`PROPOSER` is the address of the proposer.

```sh
safe proposer list --chain sep --safe "$SAFE" --delegate "$PROPOSER"
```

```text
0x8D0551EBa51689E12f9B8a5CC765A2D588dEE6B5 by 0x627cB68899c701dfbC626383A5483fd1A801D7fF on chain 11155111, label "safe-cli"
```
