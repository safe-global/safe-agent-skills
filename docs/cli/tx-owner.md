# safe tx owner

## What it does

`safe tx owner` builds the Safe transaction that adds, removes or replaces an owner, or changes
the threshold. It reads the owners from the chain and finds the `prevOwner` argument itself. It
signs and sends nothing, and it refuses a change that leaves the Safe with no owner or with a
threshold above the owner count. To propose the change, give the same change to
`safe tx propose` (`--add-owner`, `--remove-owner`, `--swap-owner` or `--threshold`) with
`--allow-safe-changes`.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx owner [options]

Build a Safe transaction that changes the owners or the threshold, from the state of the Safe on the chain.

Options:
  --chain <value>      The chain slug, for example sep. (required)
  --safe <value>       The Safe address (1.3.0 or later). (required)
  --swap <value>       Replace an owner: <old owner>:<new owner>.
  --add <value>        Add an owner; it becomes the first in the list.
  --remove <value>     Remove an owner.
  --threshold <value>  The new threshold, alone or with --add or --remove (default: keep it, lowered to the owner count after a removal).
  --rpc-url <value>    The JSON-RPC URL (default: the public RPC of the chain in the Safe Config Service).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

`NEW_OWNER=0x…` is the address of the new owner.

### Add an owner and raise the threshold

```sh
safe tx owner --chain sep --safe "$SAFE" --add "$NEW_OWNER" --threshold 2
```

```text
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b 1.4.1 on sep (11155111) at block 12274580, RPC sepolia.gateway.tenderly.co
Change: addOwnerWithThreshold(owner 0x000000000000000000000000000000000000bEEF, _threshold 2)
Owners before (1): 0x627cB68899c701dfbC626383A5483fd1A801D7fF
Owners after (2): 0x000000000000000000000000000000000000bEEF, 0x627cB68899c701dfbC626383A5483fd1A801D7fF
Threshold: 1 -> 2
Safe transaction: to 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b, value 0 wei, operation 0 (call)
Data: 0x0d582f13000000000000000000000000000000000000000000000000000000000000beef0000000000000000000000000000000000000000000000000000000000000002
```

### Replace an owner

```sh
safe tx owner --chain sep --safe "$SAFE" --swap "$OWNER:$NEW_OWNER"
```

```text
…
Change: swapOwner(prevOwner 0x0000000000000000000000000000000000000001, oldOwner 0x627cB68899c701dfbC626383A5483fd1A801D7fF, newOwner 0x000000000000000000000000000000000000bEEF)
Owners before (1): 0x627cB68899c701dfbC626383A5483fd1A801D7fF
Owners after (1): 0x000000000000000000000000000000000000bEEF
Threshold: 1 -> 1
prevOwner: 0x0000000000000000000000000000000000000001 (the sentinel: 0x627cB68899c701dfbC626383A5483fd1A801D7fF is the first owner)
…
```

### Remove the last owner

The CLI refuses (exit code 2).

```sh
safe tx owner --chain sep --safe "$SAFE" --remove "$OWNER"
```

```text
safe: 0x627cB68899c701dfbC626383A5483fd1A801D7fF is the last owner: a Safe needs at least one owner
```
