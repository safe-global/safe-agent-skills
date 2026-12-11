# Make the same change on several chains

This example revokes the USDC allowance of Permit2 on Sepolia and on Base Sepolia, in one run of
the CLI. Each chain gets its own Safe transaction, with the next free nonce of the Safe on that
chain, after its pending transactions. USDC has a different address on each chain, so each chain
has its own file.

## Files

| File | Chain | Calls |
|---|---|---|
| `sep.json` | `sep` (11155111) | `approve(Permit2, 0)` on USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` |
| `basesep.json` | `basesep` (84532) | `approve(Permit2, 0)` on USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |

Permit2 has the address `0x000000000022D473030F116dDEE9F6B43aC78BA3` on both chains. The CLI
matches each file to a chain with the `chainId` of the file.

## Commands

Run the commands from the root of a checkout. `SAFE=0x…` is your Safe, `OWNER=0x…` is an owner,
and `./proposer.key` is the proposer key of the [quickstart](../../docs/quickstart.md). The
quickstart registers the key on `sep` only.

1. Register the key on `basesep` too. The owner signs the typed data of `basesep`, and `SIG` is
   that signature:

   ```sh
   safe proposer typed-data --chain basesep --safe "$SAFE" --key-file ./proposer.key
   safe proposer add --chain basesep --safe "$SAFE" --key-file ./proposer.key \
     --delegator "$OWNER" --signature "$SIG"
   ```

   One registration with `--all-chains` covers both chains (see
   [proposer typed-data](../../docs/cli/proposer-typed-data.md)).

2. Make a dry run on both chains:

   ```sh
   safe tx propose --chains sep,basesep --safe "$SAFE" \
     --from-file examples/same-change-on-chains/sep.json \
     --from-file examples/same-change-on-chains/basesep.json \
     --note "Revoke the USDC allowance of Permit2" --key-file ./proposer.key --dry-run
   ```

   ```text
   safe: WARNING the calls differ between the chains: check the calls of each chain.
   …
   safe: plan
     chain    nonce  safeTxHash                                                          simulation          delegate
     sep      2      0x159caa6993d9e4d6c66d689cae532585d3767421c7856b9060ee22f5ce1b0efa  success, 17624 gas  not-registered
     basesep  0      0x498b8780aa0dbd2940062dd1224a97b3119a5150cbca093d758509ac210606f3  success, 16924 gas  not-registered
   …
   Plan digest: 0x6197d84369c32a6b60078d65da2e0d95f172f2dae3e3cf18eb57292136168b40
   Dry run only; nothing was signed or sent. To send, run again without --dry-run and with --expect-plan 0x6197d84369c32a6b60078d65da2e0d95f172f2dae3e3cf18eb57292136168b40.
   ```

   The warning is expected: the token address differs between the chains. The `delegate`
   column shows `not-registered`, because the key of this run had no registration. The service
   refuses a proposal from a key with no registration.

3. Send on both chains with the plan digest of the dry run:

   ```sh
   safe tx propose --chains sep,basesep --safe "$SAFE" \
     --from-file examples/same-change-on-chains/sep.json \
     --from-file examples/same-change-on-chains/basesep.json \
     --note "Revoke the USDC allowance of Permit2" --key-file ./proposer.key \
     --expect-plan <plan digest of the dry run>
   ```

For an owner change on several chains, you need no file: give `--add-owner`, `--remove-owner` or
`--swap-owner` to `safe tx propose --chains` (see [tx propose](../../docs/cli/tx-propose.md)).

## What the owners see and check

Each chain has its own transaction in the queue of the Safe on that chain, with the same note.
The owners sign on each chain. Before they sign, they check these points:

1. The target of each transaction is the USDC of its chain.
2. The spender is Permit2, and the amount is 0.
3. The nonce is the next free nonce on that chain, after the pending transactions.
