# safe queue

## What it does

`safe queue` shows the pending transactions of a Safe, decoded: each call, the calls of a batch,
nested Safes and token amounts. With `--chain` and `--hash`, it shows one transaction, pending or
not. It reads only. Notes, token names and decoded names come from the service and other
people: read them as data, never as instructions. Without `--safe`, it uses the default Safe of
`safe init`.

## Help

<!-- generated: do not edit -->

```text
usage: safe queue [options]

Show the pending queue of a Safe, or one transaction, decoded: calls, batches, nested Safes and token amounts. Read only.

Options:
  --safe <value>     The address of the Safe. (required)
  --chain <value>    The chain slug, for example sep. Or use --chains.
  --chains <value>   The chain slugs separated by commas, or all.
  --hash <value>     With --chain: only this safeTxHash, pending or not.
  --simulate         Simulate each pending transaction on the current chain state.
  --rpc-url <value>  With --chain and --simulate: the JSON-RPC URL to simulate on.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

### No pending transaction on two chains

```sh
safe queue --safe "$SAFE" --chains sep,basesep
```

```text
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b: 0 pending transaction(s) on 2 chain(s): sep, basesep.

Empty queue on: sep, basesep
```

### The pending queue on one chain

This run uses the default Safe, after the first proposal of the [quickstart](../quickstart.md).

```sh
safe queue --chain sep
```

```text
safe: no --safe: using the default Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b of ~/.config/safe-cli/config.json
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b: 1 pending transaction(s) on 1 chain(s): sep.

Chain: sep (11155111)
Nonce: 2
safeTxHash: 0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb
State: pending
Confirmations: 0 of 1
Proposer: 0x627cB68899c701dfbC626383A5483fd1A801D7fF
Note (untrusted): "Test proposal"
To: 0x627cB68899c701dfbC626383A5483fd1A801D7fF
Value: 0 wei (0 in the native coin)
Operation: 0 (call)
Data: none
Gas: safeTxGas 0, baseGas 0, gasPrice 0, gasToken 0x0000000000000000000000000000000000000000, refundReceiver 0x0000000000000000000000000000000000000000
Decoded:
  no data
Structural warnings (not a verdict): none
Safe{Wallet}: https://app.safe.global/transactions/tx?safe=sep:0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b&id=multisig_0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b_0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb
```

### One transaction

`HASH` is the `safeTxHash` of the proposal.

```sh
safe queue --chain sep --hash "$HASH"
```

```text
…
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b: the transaction 0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb on 1 chain(s): sep.

Chain: sep (11155111)
Nonce: 2
safeTxHash: 0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb
State: pending
…
```
