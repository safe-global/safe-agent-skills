# safe proposer remove

## What it does

`safe proposer remove` removes the registration of a proposer for a Safe: the one for this chain,
or with `--all-chains` the one for every chain. The proposer key signs its own removal, so no owner
signs it; `--delegator` names the owner that registered it. After the removal, the CLI reads the
registrations of this proposer for this Safe again, and warns about each one that remains. A
registration for every Safe is not read back, so check with `safe proposer list`. It writes: in a
terminal it shows a summary and asks, and with `--json` or without a terminal it needs `--yes`.

## Help

<!-- generated: do not edit -->

```text
usage: safe proposer remove [options]

Remove a proposer of a Safe; the proposer key signs its own removal.
This command writes. A run with --json or without a terminal needs --yes.

Options:
  --chain <value>      The chain slug, for example sep. (required)
  --safe <value>       The address of the Safe. (required)
  --key-file <value>   A file with the proposer key, mode 0600 (default SAFE_DELEGATE_PRIVATE_KEY).
  --all-chains         Every chain: chainId 0 in the typed data and the request. --chain still names the service.
  --delegator <value>  The owner that registered it. (required)

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

### Remove a proposer

This run removed the proposer of the [quickstart](../quickstart.md). It ran without a terminal,
so it has `--yes`.

```sh
safe proposer remove --chain sep --safe "$SAFE" --key-file ./proposer.key \
  --delegator "$OWNER" --yes
```

```text
safe: summary
  Proposer: 0x8D0551EBa51689E12f9B8a5CC765A2D588dEE6B5
  Safe: 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b
  Chain: sep (11155111)
  Owner: 0x627cB68899c701dfbC626383A5483fd1A801D7fF
Removed: 0x8D0551EBa51689E12f9B8a5CC765A2D588dEE6B5 may no longer propose to 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b on sep.
```

### Without a terminal and without --yes

The CLI refuses and sends nothing (exit code 2).

```sh
safe proposer remove --chain sep --safe "$SAFE" --key-file ./proposer.key --delegator "$OWNER"
```

```text
safe: proposer remove writes. A run with --json or without a terminal needs --yes.
```
