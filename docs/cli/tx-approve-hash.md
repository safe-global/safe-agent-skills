# safe tx approve-hash

## What it does

`safe tx approve-hash` builds an `approveHash(bytes32)` transaction for a parent owner Safe to
approve a queued transaction of a child Safe. It verifies that the parent Safe is an owner of the
child Safe and previews the child transaction when present in the Queue Service. Read only.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx approve-hash [options]

Build an approveHash(bytes32) call for a parent owner Safe to approve a child Safe transaction. Read only.

Options:
  --chain <value>       The chain slug, for example sep. (required)
  --safe <value>        The child Safe address whose safeTxHash is being approved. (required)
  --owner-safe <value>  The parent Safe address (an owner of --safe) that will call approveHash. (required)
  --hash <value>        The 32-byte safeTxHash of the child Safe transaction. (required)

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
