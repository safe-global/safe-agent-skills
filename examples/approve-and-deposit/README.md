# Approve and deposit in one batch

This example deposits 10 LINK into the Aave V3 lending pool on Sepolia. The pool can take the
tokens only after an approval, so the batch has two calls: `approve`, then `supply`. Both calls
run in one Safe transaction through MultiSendCallOnly: both run, or none runs.

The Aave V3 market on Sepolia uses its own test tokens. The LINK of this example is the test
LINK of that market (18 decimals). Get it from the faucet of the market. At the time of writing,
the USDC reserve of this market is full (error `51`, supply cap), so the example uses LINK.

## Files

| File | Chain | Calls |
|---|---|---|
| `sep.json` | `sep` (11155111) | `approve(pool, 10 LINK)` on LINK, then `supply(LINK, 10 LINK, Safe, 0)` on the pool |

| Contract | Address |
|---|---|
| LINK (test token of the market) | `0xf8Fb3713D459D7C1018BD0A49D19b4C44290EBE5` |
| Aave V3 pool | `0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951` |

The amounts are in the smallest unit: 10 LINK is `10000000000000000000`. `onBehalfOf` is
`0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b`, the test Safe of this example: replace it with your
Safe, which gets the deposit.

## Commands

Run the commands from the root of a checkout. `SAFE=0x…` is your Safe, and `./proposer.key` is a
registered proposer key (see the [quickstart](../../docs/quickstart.md)).

1. Check the calls:

   ```sh
   safe tx build --chain sep --safe "$SAFE" --from-file examples/approve-and-deposit/sep.json
   ```

   ```text
   Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b on sep (11155111), 2 call(s):
   1. to 0xf8Fb3713D459D7C1018BD0A49D19b4C44290EBE5, value 0 wei: approve(spender: 0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951, value: 10000000000000000000)
   2. to 0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951, value 0 wei: supply(asset: 0xf8Fb3713D459D7C1018BD0A49D19b4C44290EBE5, amount: 10000000000000000000, onBehalfOf: 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b, referralCode: 0)
   Safe transaction: to 0x9641d764fc13c8B624c04430C7356C1C7C8102e2 (MultiSendCallOnly 1.4.1, evm flavour), value 0 wei, operation 1 (delegatecall)
   …
   ```

2. Make a dry run. The test Safe holds no LINK, so the batch reverts in the simulation, and the
   CLI refuses it (exit code 2):

   ```sh
   safe tx propose --chain sep --safe "$SAFE" --from-file examples/approve-and-deposit/sep.json \
     --note "Deposit 10 LINK into the lending pool" --key-file ./proposer.key --dry-run
   ```

   ```text
   …
   safe: the transaction reverts in the simulation: sep: the call reverted without a reason; a call in the batch reverted; MultiSend 1.1.1, 1.3.0 and 1.4.1 do not return its reason. Nothing was signed or sent.
   ```

   MultiSendCallOnly 1.4.1, the version of the test Safe, does not return the reason; 1.5.0 does.
   To find it, simulate each call alone (see
   [tx simulate](../../docs/cli/tx-simulate.md)): the `supply` call gives
   `"ERC20: transfer amount exceeds balance"`.

3. Send 10 LINK to the Safe, then make the dry run again. It prints the summary and the
   `safeTxHash`.
4. Send it with the hash of the dry run:

   ```sh
   safe tx propose --chain sep --safe "$SAFE" --from-file examples/approve-and-deposit/sep.json \
     --note "Deposit 10 LINK into the lending pool" --key-file ./proposer.key \
     --expect-hash <safeTxHash of the dry run>
   ```

## What the owners see and check

Safe{Wallet} shows a batch of two calls, decoded: `approve` on LINK, then `supply` on the pool.
Before they sign, the owners check these points:

1. The spender of `approve` is the pool, and the amount is the amount of `supply`.
2. `asset` is the token of the `approve` call, and `onBehalfOf` is the Safe.
3. The transaction is a delegatecall to MultiSendCallOnly 1.4.1,
   `0x9641d764fc13c8B624c04430C7356C1C7C8102e2`, and to no other contract.
