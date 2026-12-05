# safe tx build

## What it does

`safe tx build` reads a Transaction Builder JSON file and builds one Safe transaction. One call
stays a call. Several calls become a delegatecall to the MultiSendCallOnly that matches the
version of the Safe, which the CLI reads from the chain. The command signs and sends nothing, and
it refuses a file for another chain. Use it to check a file before
`safe tx propose --from-file`.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx build [options]

Build one Safe transaction from a Transaction Builder JSON file; several calls become a MultiSendCallOnly batch.

Options:
  --chain <value>      The chain slug, for example sep. (required)
  --safe <value>       The Safe address. (required)
  --from-file <value>  The Transaction Builder JSON file; - reads stdin. (required)
  --rpc-url <value>    The JSON-RPC URL to find MultiSendCallOnly (default: the public RPC of the chain in the Safe Config Service).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

The files are in [examples](../../examples/). Run the commands from the root of a checkout.

### A batch of two calls

```sh
safe tx build --chain sep --safe "$SAFE" --from-file examples/approve-and-deposit/sep.json
```

```text
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b on sep (11155111), 2 call(s):
1. to 0xf8Fb3713D459D7C1018BD0A49D19b4C44290EBE5, value 0 wei: approve(spender: 0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951, value: 10000000000000000000)
2. to 0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951, value 0 wei: supply(asset: 0xf8Fb3713D459D7C1018BD0A49D19b4C44290EBE5, amount: 10000000000000000000, onBehalfOf: 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b, referralCode: 0)
Safe transaction: to 0x9641d764fc13c8B624c04430C7356C1C7C8102e2 (MultiSendCallOnly 1.4.1, evm flavour), value 0 wei, operation 1 (delegatecall)
Data: 0x8d80ff0a…
```

### One call

```sh
safe tx build --chain sep --safe "$SAFE" --from-file examples/contract-upgrade/sep.json
```

```text
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b on sep (11155111), 1 call(s):
1. to 0x1111111111111111111111111111111111111111, value 0 wei: upgradeAndCall(proxy: 0x2222222222222222222222222222222222222222, implementation: 0x3333333333333333333333333333333333333333, data: 0x)
Safe transaction: to 0x1111111111111111111111111111111111111111, value 0 wei, operation 0 (call)
Data: 0x9623609d…
```

### A file for another chain

The file has the chain ID 11155111, so the CLI refuses it for `basesep` (exit code 2).

```sh
safe tx build --chain basesep --safe "$SAFE" --from-file examples/approve-and-deposit/sep.json
```

```text
safe: the file is for chain 11155111, not basesep (84532). Nothing was built.
```
