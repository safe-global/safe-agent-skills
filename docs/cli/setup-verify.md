# safe setup verify

## What it does

`safe setup verify` compares the live onchain setup of a Safe against a baseline YAML file produced
by `safe export setup`. It exits 0 when every checked chain matches, and exits 2 (`refused`) with a
structured drift report when any owner, threshold, module, guard, module guard, fallback handler,
singleton, version, nested Safe, or deployment differs. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe setup verify [options]

Verify live onchain Safe setup against a baseline setup YAML file. Read only.

Options:
  --spec <value>    Path to the baseline setup YAML file (from safe export setup). (required)
  --chains <value>  Subset of chain slugs to verify, comma-separated (default: chains in --spec).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
