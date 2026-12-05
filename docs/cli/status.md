# safe status

## What it does

`safe status` shows the chains where a Safe is deployed. For each chain, it shows the version,
the threshold and the nonce of the Safe. It also shows the API quota that is left. It reads only.
Without `--safe`, it uses the default Safe of `safe init`. Without `--chains`, it checks every
chain of the CLI: give `--chains` to send fewer requests.

## Help

<!-- generated: do not edit -->

```text
usage: safe status [options]

Show the chains where a Safe is deployed, its state on each, and the API quota.

Options:
  --safe <value>    The Safe address. (required)
  --chains <value>  The chain slugs to check, separated by commas (default: every chain).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

### Check a Safe on two chains

```sh
safe status --safe "$SAFE" --chains sep,basesep
```

```text
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b: deployed on 2 of 2 chains.
sep: "1.4.1" evm, threshold 1/1, nonce 2
basesep: "1.4.1" evm, threshold 1/1, nonce 0
Quota: 1924 of 5000 requests left, resets in 2340894 s.
```

### Use the default Safe of safe init

```sh
safe status --chains sep,basesep
```

```text
safe: no --safe: using the default Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b of ~/.config/safe-cli/config.json
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b: deployed on 2 of 2 chains.
sep: "1.4.1" evm, threshold 1/1, nonce 2
basesep: "1.4.1" evm, threshold 1/1, nonce 0
Quota: 1750 of 5000 requests left, resets in 2340407 s.
```

### An address with no Safe on the chain

```sh
safe status --safe "$OTHER_SAFE" --chains sep
```

```text
Safe 0x000000000000000000000000000000000000bEEF: deployed on 0 of 1 chains.
Absent: sep
Quota: unknown: the Safe is on no chain
```
