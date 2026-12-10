# safe label set

## What it does

`safe label set` saves a local trusted label for an address in `$XDG_CONFIG_HOME/safe-cli/labels.json`.
Local labels are displayed as `[local: <name>]` in `safe status` and `safe queue`, clearly separated
from untrusted service metadata.

## Help

<!-- generated: do not edit -->

```text
usage: safe label set [options]

Save a local trusted label for an address (separate from untrusted API metadata).

Options:
  --address <value>  The address to label. (required)
  --name <value>     The local label (1 to 80 ASCII chars). (required)

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
