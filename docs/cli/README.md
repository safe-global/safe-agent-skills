# The safe commands

Each page tells what a command does, shows its `--help`, and gives examples. To install the CLI
and send a first proposal, see the [quickstart](../quickstart.md). For complete cases with
Transaction Builder files, see the [examples](../../examples/).

## Commands

<!-- generated: do not edit -->

| Command | What it does | Writes |
|---|---|---|
| [`safe manifest`](manifest.md) | Print the commands, options, exit codes and error codes as JSON. | no |
| [`safe init`](init.md) | Save the API key and a default Safe for the commands that do not write. There is no default chain. A saved config changes only after a confirmation or with --yes. | no |
| [`safe auth status`](auth-status.md) | Show whether a Safe API key is configured, its storage source, and optional quota (never prints the key). | no |
| [`safe tx propose`](tx-propose.md) | Propose a transaction as a registered delegate; owners confirm and execute it in Safe{Wallet}. | yes |
| [`safe proposer new-key`](proposer-new-key.md) | Create a proposer key (file, encrypted keystore, macOS Keychain, or 1Password) and print its address, never the key. | no |
| [`safe proposer key-migrate`](proposer-key-migrate.md) | Migrate a plaintext proposer key file into an encrypted keystore, macOS Keychain, or 1Password. | no |
| [`safe proposer typed-data`](proposer-typed-data.md) | Print the typed data that an owner signs in a wallet to register a proposer. | no |
| [`safe proposer add`](proposer-add.md) | Register a proposer of a Safe with the typed-data signature of an owner. | yes |
| [`safe proposer list`](proposer-list.md) | List the proposers of a Safe on this chain and on every chain, also those for every Safe. | no |
| [`safe proposer remove`](proposer-remove.md) | Remove a proposer of a Safe; the proposer key signs its own removal. | yes |
| [`safe proposer setup`](proposer-setup.md) | Open a one-shot localhost browser wizard to create a vault-backed proposer key (Keychain or 1Password) and register it via an owner wallet EIP-712 signature. | yes |
| [`safe tx build`](tx-build.md) | Build one Safe transaction from a Transaction Builder JSON file; several calls become a MultiSendCallOnly batch. | no |
| [`safe tx owner`](tx-owner.md) | Build a Safe transaction that changes the owners or the threshold, from the state of the Safe on the chain. | no |
| [`safe tx simulate`](tx-simulate.md) | Simulate a Safe transaction on the current chain state; no signature needed. | no |
| [`safe tx decode`](tx-decode.md) | Decode calldata or a Transaction Builder file and show structural warnings. Read only. | no |
| [`safe tx verify`](tx-verify.md) | Independently compute domainHash, messageHash, and safeTxHash for hardware-wallet signing verification. Read only. | no |
| [`safe tx reject`](tx-reject.md) | Build a 0-value self-call rejection transaction to cancel a pending nonce. Read only. | no |
| [`safe tx transfer`](tx-transfer.md) | Build a native or ERC-20 transfer (or CSV/JSON batch payout) with onchain decimals and balance checks. Read only. | no |
| [`safe tx swap`](tx-swap.md) | Prepare, simulate, and propose a CoW Protocol swap (approve + setPreSignature). | yes |
| [`safe tx module`](tx-module.md) | Build a Safe transaction to enable or disable a module from onchain state. Read only. | no |
| [`safe tx guard`](tx-guard.md) | Build a Safe transaction to set or remove the transaction or module guard. Read only. | no |
| [`safe tx fallback`](tx-fallback.md) | Build a Safe transaction to set or remove the fallback handler. Read only. | no |
| [`safe tx approve-hash`](tx-approve-hash.md) | Build an approveHash(bytes32) call for a parent owner Safe to approve a child Safe transaction. Read only. | no |
| [`safe tx approve-plan`](tx-approve-plan.md) | Human-confirmed interactive command that mints a single-use ApprovalToken for tx propose --approval-token. | no |
| [`safe policy check`](policy-check.md) | Check a Safe transaction or Transaction Builder file against a local policy YAML file. Read only. | no |
| [`safe status`](status.md) | Show the chains where a Safe is deployed, its state on each, and the API quota. | no |
| [`safe brief`](brief.md) | Single-turn, trust-partitioned Safe snapshot: deployed chains, balances, pending queue, proposers, injection signals, and next actions. | no |
| [`safe prepare`](prepare.md) | Declarative JSON/YAML intent pipeline: build calls, pack MultiSend, check policy and risks, and output a ready-to-approve dry-run plan. | no |
| [`safe queue`](queue.md) | Show the pending queue of a Safe, or one transaction, decoded: calls, batches, nested Safes and token amounts. Read only. | no |
| [`safe balances`](balances.md) | Show native and ERC-20 token balances of a Safe on one or more chains. Read only. | no |
| [`safe history`](history.md) | Show executed transactions of a Safe (multisig, module and incoming transfers). Read only. | no |
| [`safe owner safes`](owner-safes.md) | List the Safes of an owner address on one or more chains. Read only. | no |
| [`safe messages`](messages.md) | List or inspect EIP-1271 off-chain Safe messages and independently verify their messageHash. Read only. | no |
| [`safe export setup`](export-setup.md) | Write the onchain setup of a Safe on each chain, and where the chains differ, as YAML. | no |
| [`safe setup verify`](setup-verify.md) | Verify live onchain Safe setup against a baseline setup YAML file. Read only. | no |
| [`safe setup sync`](setup-sync.md) | Plan Safe transactions (and optional Transaction Builder JSON) to reconcile drifted chains to a target setup. Read only. | no |
| [`safe label set`](label-set.md) | Save a local trusted label for an address (separate from untrusted API metadata). | no |
| [`safe label remove`](label-remove.md) | Remove a local label from the trusted address book. | no |
| [`safe label list`](label-list.md) | List all local trusted address labels. | no |
| [`safe profile add`](profile-add.md) | Add or update a named Safe profile for read-only commands. | no |
| [`safe profile use`](profile-use.md) | Set or clear the active Safe profile. | no |
| [`safe profile remove`](profile-remove.md) | Remove a saved Safe profile. | no |
| [`safe profile list`](profile-list.md) | List all saved Safe profiles and the active profile. | no |
| [`safe mcp`](mcp.md) | Run a stdio Model Context Protocol (MCP) server exposing safe CLI commands as typed tools. | no |

| Exit code | Meaning |
|---|---|
| 0 | Success |
| 2 | Bad input, or a local rule refused the command. Nothing was signed, and nothing was written to a service. |
| 3 | Rate limit or monthly quota reached. |
| 4 | The service refused the request. |
| 5 | Server or network error. For a write, the outcome is unknown. |

<!-- end of generated part -->

## Commands that write

`tx propose`, `proposer add` and `proposer remove` send a request that changes the state of the
service. In a terminal, they show a summary and ask for a yes. With `--json` or without a
terminal, they need `--yes`: give it only after you check the values. `safe tx propose
--dry-run` writes nothing and needs no `--yes`.

## About the examples

- The examples ran on Sepolia (`sep`) and Base Sepolia (`basesep`), with a test Safe that has
  one owner.
- The commands use shell variables: `SAFE=0x…` is the Safe, `OWNER=0x…` is an owner of the
  Safe, and `OTHER_SAFE=0x…` is another address. `./proposer.key` is a proposer key file from
  `safe proposer new-key`.
- The excerpts leave out the status lines on stderr, such as
  `safe: sep GET /api/v1/safes/… -> 200 (rate limit: …)`. `…` marks other text that is left
  out. A config path shows as `~/.config/safe-cli/config.json`.
- `tx propose` shows its `--dry-run` form. `proposer add` and `proposer remove` show their
  refusal without `--yes`. The [quickstart](../quickstart.md) run and the removal of its proposer
  sent the requests that the pages quote.
- The generated parts come from the CLI: `npm run docs` writes them, and `npm test` fails when a
  page and the CLI differ.
