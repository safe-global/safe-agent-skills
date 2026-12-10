# safe tx propose

## What it does

`safe tx propose` signs a Safe transaction with a registered proposer key and sends it to the
Safe Queue Service. The owners then confirm and execute it in Safe{Wallet}. The transaction comes
from `--to` with `--value` and `--data`, from an owner change, or from Transaction Builder files.
Before it signs, it simulates the transaction (see below), and it refuses a change of the Safe
without `--allow-safe-changes`. Make a `--dry-run` first, then send with `--expect-hash` (one
chain) or `--expect-plan` (`--chains`).

## The simulation

- A simulation that reverts always refuses, on `--chain` and on `--chains`, also with
  `--dry-run` (exit code 2). The refusal names the pending proposals at lower nonces. It says to
  batch dependent calls with `--from-file`, or to propose after they execute.
- A simulation that cannot run (the RPC is down, or the simulation is past its deadline) gives a
  WARNING and does not refuse.

## Help

<!-- generated: do not edit -->

```text
usage: safe tx propose [options]

Propose a transaction as a registered delegate; owners confirm and execute it in Safe{Wallet}.
This command writes. A run with --json or without a terminal needs --yes.
With --dry-run it writes nothing and needs no --yes.

Options:
  --chain <value>           The chain slug, for example sep. Or use --chains.
  --chains <value>          The chain slugs separated by commas, or all: propose on each chain where the Safe is deployed, each with its own nonce.
  --safe <value>            The address of the Safe. (required)
  --to <value>              The address that the Safe calls. Or give an owner change, or --from-file.
  --value <value>           The value in whole wei (default 0).
  --data <value>            The calldata, 0x-prefixed hex (default 0x).
  --swap-owner <value>      In place of --to: replace an owner, <old owner>:<new owner>. Each chain gets the change built from its own owners.
  --add-owner <value>       In place of --to: add an owner.
  --remove-owner <value>    In place of --to: remove an owner.
  --threshold <value>       In place of --to: the new threshold, alone or with --add-owner or --remove-owner (default: keep it, lowered to the owner count after a removal).
  --from-file <value>       In place of --to: a Transaction Builder JSON file; - reads stdin. Several calls become a MultiSendCallOnly batch. With --chains, give one file for each chain: its chainId names the chain. (repeatable)
  --note <value>            The public one-line note: anyone who knows the Safe address can read it. (required)
  --nonce <value>           The nonce; a pending nonce proposes a replacement.
  --key-file <value>        A proposer key file (mode 0600 plaintext, or encrypted keystore JSON; default SAFE_DELEGATE_PRIVATE_KEY).
  --key-ref <value>         A 1Password secret reference (op://<vault>/<item>/<field>) via the op CLI.
  --key-keychain <value>    A macOS Keychain account name under service "safe-cli-proposer".
  --passphrase-stdin        Read the encrypted keystore passphrase from the first line of stdin.
  --delegatecall            Operation 1: the target runs with the Safe's storage and funds.
  --allow-safe-changes      Allow a transaction that can change the Safe: its owners, threshold, modules, guard or singleton. --yes does not cover it.
  --dry-run                 Show the proposal; sign and send nothing.
  --expect-hash <value>     Send only when this is the safeTxHash.
  --expect-plan <value>     With --chains: send only when this is the plan digest of the dry run.
  --policy <value>          Path to a local policy YAML file enforced before signing.
  --approval-token <value>  Single-use human ApprovalToken from safe tx approve-plan (required when policy sets requireApprovalToken: true).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

### A dry run, then the send

This is step 4 of the [quickstart](../quickstart.md). The send ran without a terminal, so it
has `--yes`.

```sh
safe tx propose --chain sep --safe "$SAFE" --to "$OWNER" --value 0 \
  --note "Test proposal" --key-file ./proposer.key --dry-run
```

```text
Chain: sep (11155111)
Safe: 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b
To: 0x627cB68899c701dfbC626383A5483fd1A801D7fF
Value: 0 wei (0 in the native coin)
Data: none
Operation: 0 (call)
Nonce: 2 (next free)
Note (public): Test proposal
safeTxHash: 0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb
Delegate: The delegate is registered for this Safe and chain.
Simulation: success, 3365 gas
Dry run only; nothing was signed or sent. To send, run again without --dry-run and with --expect-hash 0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb.
```

```sh
safe tx propose --chain sep --safe "$SAFE" --to "$OWNER" --value 0 \
  --note "Test proposal" --key-file ./proposer.key --expect-hash "$HASH" --yes
```

```text
…
Simulation: success, 3365 gas
Proposed: safeTxHash 0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb, 0 of 1 confirmations. Owners confirm and execute it in Safe{Wallet}.
Safe{Wallet}: https://app.safe.global/transactions/tx?safe=sep:0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b&id=multisig_0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b_0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb
```

### A Transaction Builder file

See [contract-upgrade](../../examples/contract-upgrade/).

```sh
safe tx propose --chain sep --safe "$SAFE" --from-file examples/contract-upgrade/sep.json \
  --note "Upgrade the proxy to the new implementation" --key-file ./proposer.key --dry-run
```

```text
…
To: 0x1111111111111111111111111111111111111111
Value: 0 wei (0 in the native coin)
Data: 132 bytes, selector 0x9623609d
Operation: 0 (call)
Nonce: 2 (next free)
Note (public): Upgrade the proxy to the new implementation
safeTxHash: 0xdbf618abccd2afa10ecfe920776db0d5ce1e6818cdf83081aa72a09799dd6bde
Delegate: The delegate is not registered for this Safe and chain, and the service refuses its proposals. …
Simulation: success, 3395 gas
Dry run only; nothing was signed or sent. To send, run again without --dry-run and with --expect-hash 0xdbf618abccd2afa10ecfe920776db0d5ce1e6818cdf83081aa72a09799dd6bde.
```

### The same change on two chains

Give one file for each chain. See [same-change-on-chains](../../examples/same-change-on-chains/).

```sh
safe tx propose --chains sep,basesep --safe "$SAFE" \
  --from-file examples/same-change-on-chains/sep.json \
  --from-file examples/same-change-on-chains/basesep.json \
  --note "Revoke the USDC allowance of Permit2" --key-file ./proposer.key --dry-run
```

```text
sep: not sent, nonce 2, safeTxHash 0x159caa6993d9e4d6c66d689cae532585d3767421c7856b9060ee22f5ce1b0efa, simulation success, 17624 gas, https://app.safe.global/transactions/tx?safe=sep:0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b&id=multisig_0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b_0x159caa6993d9e4d6c66d689cae532585d3767421c7856b9060ee22f5ce1b0efa
basesep: not sent, nonce 0, safeTxHash 0x498b8780aa0dbd2940062dd1224a97b3119a5150cbca093d758509ac210606f3, simulation success, 16924 gas, https://app.safe.global/transactions/tx?safe=basesep:0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b&id=multisig_0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b_0x498b8780aa0dbd2940062dd1224a97b3119a5150cbca093d758509ac210606f3
Plan digest: 0x6197d84369c32a6b60078d65da2e0d95f172f2dae3e3cf18eb57292136168b40
Dry run only; nothing was signed or sent. To send, run again without --dry-run and with --expect-plan 0x6197d84369c32a6b60078d65da2e0d95f172f2dae3e3cf18eb57292136168b40.
```
