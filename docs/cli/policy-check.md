# safe policy check

## What it does

`safe policy check` evaluates a Safe transaction or Transaction Builder JSON file against a local
YAML policy file (`allowedChains`, `allowedTargets`, `blockedTargets`, `blockedSelectors`,
`maxNativeValueWei`, `allowDelegatecall`, `allowSafeChanges`, `allowUnlimitedApprovals`,
`allowAdminCalls`), exiting 0 when allowed and 2 (`refused`) when violated. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe policy check [options]

Check a Safe transaction or Transaction Builder file against a local policy YAML file. Read only.

Options:
  --policy <value>     Path to the local policy YAML file. (required)
  --chain <value>      The chain slug, for example sep. (required)
  --safe <value>       The address of the Safe. (required)
  --to <value>         The target address (in place of --from-file).
  --value <value>      The value in whole wei (default 0).
  --data <value>       The calldata as 0x-prefixed hex (default 0x).
  --delegatecall       Check as operation 1 (delegatecall).
  --from-file <value>  In place of --to: a Transaction Builder JSON file; - reads stdin.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
