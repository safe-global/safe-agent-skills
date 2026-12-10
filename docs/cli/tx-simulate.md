# safe tx simulate

## What it does

`safe tx simulate` runs a Safe transaction on the current state of the chain, with no signature.
It prints whether the transaction would succeed or revert, the revert reason, and the gas of the
inner call. It reads only. The exit code is 0 also for a revert: read the `Result` line, or
`data.success` with `--json`. `safe tx propose` runs the same simulation before it signs.

## In safe tx propose

- A simulation that reverts always refuses, on `--chain` and on `--chains`, also with
  `--dry-run` (exit code 2). The refusal names the pending proposals at lower nonces. It says to
  batch dependent calls with `--from-file`, or to propose after they execute.
- A simulation that cannot run (the RPC is down, or the simulation is past its deadline) gives a
  WARNING and does not refuse.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx simulate [options]

Simulate a Safe transaction on the current chain state; no signature needed.

Options:
  --chain <value>    The chain slug, for example sep. (required)
  --safe <value>     The Safe address (1.3.0 or later). (required)
  --to <value>       The target of the transaction. (required)
  --value <value>    The value in wei, a whole number (default 0).
  --data <value>     The calldata as hex (default 0x).
  --delegatecall     Run the transaction as a delegatecall.
  --check-guard      Also call guard.checkTransaction(...) if a transaction guard is installed.
  --pinpoint-batch   When a MultiSend batch reverts, simulate each inner call to locate it.
  --rpc-url <value>  The JSON-RPC URL (default: the public RPC of the chain in the Safe Config Service).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

### A call that would succeed

The calldata is `approve(pool, 10 LINK)` from
[approve-and-deposit](../../examples/approve-and-deposit/).

```sh
safe tx simulate --chain sep --safe "$SAFE" --to 0xf8Fb3713D459D7C1018BD0A49D19b4C44290EBE5 \
  --data 0x095ea7b30000000000000000000000006ae43d3271ff6888e7fc43fd7321a503ff7389510000000000000000000000000000000000000000000000008ac7230489e80000
```

```text
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b 1.4.1 on sep (11155111), RPC sepolia.gateway.tenderly.co
Result: would succeed
Estimate: 18002 gas for the inner call only, without the signature checks and the execTransaction overhead.
Guards do not run in a simulation.
```

### A call that would revert

The `supply` call of the same batch reverts, because the Safe holds no LINK.

```sh
safe tx simulate --chain sep --safe "$SAFE" --to 0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951 \
  --data "$SUPPLY"
```

```text
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b 1.4.1 on sep (11155111), RPC sepolia.gateway.tenderly.co
Result: would revert: "ERC20: transfer amount exceeds balance"
…
```

### A target with no code

The address of the [contract-upgrade](../../examples/contract-upgrade/) placeholder has no code.
A call with data to it succeeds and does nothing, so the CLI warns. A call with no data and no
`--delegatecall` gets no warning.

```sh
safe tx simulate --chain sep --safe "$SAFE" --to 0x1111111111111111111111111111111111111111 \
  --data "$UPGRADE"
```

```text
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b 1.4.1 on sep (11155111), RPC sepolia.gateway.tenderly.co
Result: would succeed
WARNING the target 0x1111111111111111111111111111111111111111 has no code on sep: the call does nothing.
…
```

`SUPPLY` and `UPGRADE` hold the `data` of a call that `safe tx build --json` prints, for example
`safe tx build … --json | jq -r '.data.calls[1].data'` for the second call of a file.
