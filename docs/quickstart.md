# Quickstart

This page takes you from the install to a first proposal in less than 5 minutes. A proposal is
a Safe transaction that waits in the queue of the Safe. The owners confirm and execute it in
Safe{Wallet}; the CLI cannot sign as an owner.

You need:

- Node.js 24 or later.
- An API key from the [Safe developer dashboard](https://developer.safe.global).
- A Safe, and the wallet of one of its owners. The owner signs one message.

The steps use Sepolia (`sep`). Set these variables first:

```sh
SAFE=0x…     # your Safe
OWNER=0x…    # an owner of the Safe
```

## 1. Install the CLI

From a checkout, install the command `safe`:

```sh
git clone https://github.com/safe-global/safe-agent-skills.git
cd safe-agent-skills
npm ci
npm run build
npm pack
npm install --global ./safe-agent-skills-*.tgz
safe --version
```

```text
1.0.0
```

A release archive runs the CLI with no install, but only a release whose archives include
`safe.mjs`. Download the archive, and check that `tar -tzf` lists `safe.mjs`. Then unpack it into
a new directory, and write `node safe-cli/safe.mjs` in place of `safe` on this page.

```sh
VERSION=…    # a release whose archives include safe.mjs
curl -LO "https://github.com/safe-global/safe-agent-skills/releases/download/v$VERSION/propose-transaction.tar.gz"
tar -tzf propose-transaction.tar.gz | grep -x safe.mjs
mkdir safe-cli
tar -xzf propose-transaction.tar.gz -C safe-cli
node safe-cli/safe.mjs --version
```

## 2. Give the API key and the default Safe

```sh
safe init
```

`safe init` asks for the API key, hidden, and for the default Safe. It saves them with mode 0600
in `~/.config/safe-cli/config.json`, or in `$XDG_CONFIG_HOME/safe-cli/config.json` when
`XDG_CONFIG_HOME` is an absolute path. In place of the saved key, you can export `SAFE_API_KEY`:
it overrides the saved key. Then check the Safe:

```sh
safe status --chains sep
```

```text
safe: no --safe: using the default Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b of ~/.config/safe-cli/config.json
Safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b: deployed on 1 of 1 chains.
sep: "1.4.1" evm, threshold 1/1, nonce 2
Quota: 1723 of 5000 requests left, resets in 2339804 s.
```

## 3. Create a proposer key and register it

A proposer key signs proposals. It cannot confirm or execute them. Create it on your computer:

```sh
safe proposer new-key --out ./proposer.key
```

```text
0x8D0551EBa51689E12f9B8a5CC765A2D588dEE6B5
```

The owner registers it. With Safe{Wallet}, the owner opens the Safe, then Settings, Setup,
Proposers, and selects "Add proposer". The owner enters the address, adds a label, and signs in
the wallet. Do this on each chain that you use, then go to step 4. If Safe{Wallet} asks for Safe
Pro, or if the owner does not use Safe{Wallet}, register with the CLI.

Print the typed data that registers this proposer:

```sh
safe proposer typed-data --chain sep --safe "$SAFE" --key-file ./proposer.key
```

```text
…
  "domain": {
    "name": "Safe Queue Service",
    "version": "1.0",
    "chainId": 11155111,
    "safe": "0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b"
  },
  "message": {
    "delegateAddress": "0x8D0551EBa51689E12f9B8a5CC765A2D588dEE6B5",
    "totp": 499015,
    "action": "add"
  }
}
Sign with eth_signTypedData_v4 as an owner of 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b. Valid until 2026-12-05T09:00:00Z.
```

Give the typed data to the owner. The owner signs it in their wallet with
`eth_signTypedData_v4` and gives you the signature. Register the proposer before the time on the
last line:

```sh
SIG=0x…      # the signature of the owner
safe proposer add --chain sep --safe "$SAFE" --key-file ./proposer.key \
  --delegator "$OWNER" --signature "$SIG"
```

```text
safe: summary
  Proposer: 0x8D0551EBa51689E12f9B8a5CC765A2D588dEE6B5
  Safe: 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b
  Chain: sep (11155111)
  Owner: 0x627cB68899c701dfbC626383A5483fd1A801D7fF
  Label: safe-cli
0x8D0551EBa51689E12f9B8a5CC765A2D588dEE6B5 by 0x627cB68899c701dfbC626383A5483fd1A801D7fF on chain 11155111, label "safe-cli"
Registered: 0x8D0551EBa51689E12f9B8a5CC765A2D588dEE6B5 may propose to 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b on sep. It has no expiry: safe proposer remove ends it.
```

In a terminal, the command shows a summary and asks for a yes. Without a terminal, add `--yes`.

## 4. Propose a first transaction

This test transaction sends 0 ETH to the owner, so it moves nothing. Make a dry run first:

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

Check the summary, then send the same transaction with its `safeTxHash`:

```sh
safe tx propose --chain sep --safe "$SAFE" --to "$OWNER" --value 0 \
  --note "Test proposal" --key-file ./proposer.key --expect-hash <safeTxHash of the dry run>
```

```text
…
Proposed: safeTxHash 0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb, 0 of 1 confirmations. Owners confirm and execute it in Safe{Wallet}.
Safe{Wallet}: https://app.safe.global/transactions/tx?safe=sep:0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b&id=multisig_0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b_0x00670e63630ab772fa6691e5a2e21601840a52ce5a5f3a97c6ea1f885b2b06cb
```

In a terminal, the command asks for a yes. Without a terminal, add `--yes`.

The note is public: anyone who knows the Safe address can read it. Write no names, invoice
numbers or other private data in it.

## 5. The owners sign

Open the Safe{Wallet} link of the output, or the queue of the Safe in Safe{Wallet}. The owners
check the transaction, confirm it, and execute it. To see the queue in the terminal, run
`safe queue --chain sep`.

A pending transaction keeps its nonce, and the next proposal gets the nonce after it. To drop
the test transaction, the owners reject it in Safe{Wallet}.

## Next steps

- Read the page of each command in [docs/cli](cli/README.md).
- Propose a batch, an upgrade or a change on several chains: see [examples](../examples/).
- Remove the proposer when you no longer need it: see [proposer remove](cli/proposer-remove.md).
