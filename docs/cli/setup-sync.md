# safe setup sync

## What it does

`safe setup sync` compares live onchain setups against a target YAML spec (`--spec`) or reference
chain (`--from-chain`), computes the exact ordered Safe self-calls needed to reconcile owners,
threshold, modules, guard, module guard, and fallback handler on drifted chains, and optionally
writes one Transaction Builder JSON file per drifted chain (`--out-dir`) for review and proposal
with `safe tx propose --allow-safe-changes --dry-run`. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe setup sync [options]

Plan Safe transactions (and optional Transaction Builder JSON) to reconcile drifted chains to a target setup. Read only.

Options:
  --spec <value>        Path to the target setup YAML (from safe export setup). Or --from-chain.
  --safe <value>        The Safe address (required with --from-chain).
  --from-chain <value>  Reference chain slug whose live setup is the target (in place of --spec).
  --chains <value>      Target chain slugs to reconcile, comma-separated (default: chains in --spec).
  --out-dir <value>     Directory for one Transaction Builder JSON per drifted chain (<chain>.json).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
