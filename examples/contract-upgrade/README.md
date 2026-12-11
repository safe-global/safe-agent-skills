# Upgrade a proxy contract

The Safe owns an OpenZeppelin 5 `ProxyAdmin`. This example upgrades the proxy of that
`ProxyAdmin` to a new implementation, in one Safe transaction.

The test Safe of this example owns no proxy, so `sep.json` uses placeholder addresses. Replace
them before you use the file:

| Placeholder | Replace with |
|---|---|
| `0x1111111111111111111111111111111111111111` | The `ProxyAdmin` that the Safe owns |
| `0x2222222222222222222222222222222222222222` | The proxy |
| `0x3333333333333333333333333333333333333333` | The new implementation |

## Files

| File | Chain | Calls |
|---|---|---|
| `sep.json` | `sep` (11155111) | `upgradeAndCall(proxy, implementation, data)` on the `ProxyAdmin` |

`data` is `0x`: the upgrade calls no function. To call an initializer after the upgrade, put its
calldata in `data`.

## Commands

Run the commands from the root of a checkout. `SAFE=0x…` is your Safe, and `./proposer.key` is a
registered proposer key (see the [quickstart](../../docs/quickstart.md)).

1. Check the call:

   ```sh
   safe tx build --chain sep --safe "$SAFE" --from-file examples/contract-upgrade/sep.json
   ```

   ```text
   Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b on sep (11155111), 1 call(s):
   1. to 0x1111111111111111111111111111111111111111, value 0 wei: upgradeAndCall(proxy: 0x2222222222222222222222222222222222222222, implementation: 0x3333333333333333333333333333333333333333, data: 0x)
   Safe transaction: to 0x1111111111111111111111111111111111111111, value 0 wei, operation 0 (call)
   ```

2. Make a dry run:

   ```sh
   safe tx propose --chain sep --safe "$SAFE" --from-file examples/contract-upgrade/sep.json \
     --note "Upgrade the proxy to the new implementation" --key-file ./proposer.key --dry-run
   ```

   ```text
   …
   Note (public): Upgrade the proxy to the new implementation
   safeTxHash: 0xdbf618abccd2afa10ecfe920776db0d5ce1e6818cdf83081aa72a09799dd6bde
   …
   Simulation: success, 3395 gas
   Dry run only; nothing was signed or sent. To send, run again without --dry-run and with --expect-hash 0xdbf618abccd2afa10ecfe920776db0d5ce1e6818cdf83081aa72a09799dd6bde.
   ```

   With the placeholders, the simulation succeeds because the placeholder has no code:
   `safe tx simulate` warns about this (see [tx simulate](../../docs/cli/tx-simulate.md)). With
   real addresses, the simulation runs the upgrade.

3. Send it with the hash of the dry run:

   ```sh
   safe tx propose --chain sep --safe "$SAFE" --from-file examples/contract-upgrade/sep.json \
     --note "Upgrade the proxy to the new implementation" --key-file ./proposer.key \
     --expect-hash <safeTxHash of the dry run>
   ```

## What the owners see and check

Safe{Wallet} shows one call to the `ProxyAdmin`, decoded as `upgradeAndCall` with the proxy,
the implementation and `data`. Before they sign, the owners check these points:

1. The Safe owns the `ProxyAdmin`, and the `ProxyAdmin` is the admin of the proxy.
2. The new implementation has verified source code on the block explorer, and a review covers
   it.
3. `data` is `0x`, or the calldata of the expected initializer.
4. The operation is a call (0), not a delegatecall.
5. The note tells the same change.
