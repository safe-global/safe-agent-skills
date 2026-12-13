# Safe CLI Reference

<!-- generated: do not edit -->

| Command | What it does | Writes |
|---|---|---|
| [`safe manifest`](#safe-manifest) | Print the commands, options, exit codes and error codes as JSON. | no |
| [`safe init`](#safe-init) | Save the API key and a default Safe for the commands that do not write. There is no default chain. A saved config changes only after a confirmation or with --yes. | no |
| [`safe auth status`](#safe-auth-status) | Show whether a Safe API key is configured, its storage source, and optional quota (never prints the key). | no |
| [`safe tx propose`](#safe-tx-propose) | Propose a transaction as a registered delegate; owners confirm and execute it in Safe{Wallet}. | yes |
| [`safe proposer new-key`](#safe-proposer-new-key) | Create a proposer key (file, encrypted keystore, macOS Keychain, or 1Password) and print its address, never the key. | no |
| [`safe proposer key-migrate`](#safe-proposer-key-migrate) | Migrate a plaintext proposer key file into an encrypted keystore, macOS Keychain, or 1Password. | no |
| [`safe proposer typed-data`](#safe-proposer-typed-data) | Print the typed data that an owner signs in a wallet to register a proposer. | no |
| [`safe proposer add`](#safe-proposer-add) | Register a proposer of a Safe with the typed-data signature of an owner. | yes |
| [`safe proposer list`](#safe-proposer-list) | List the proposers of a Safe on this chain and on every chain, also those for every Safe. | no |
| [`safe proposer remove`](#safe-proposer-remove) | Remove a proposer of a Safe; the proposer key signs its own removal. | yes |
| [`safe tx build`](#safe-tx-build) | Build one Safe transaction from a Transaction Builder JSON file; several calls become a MultiSendCallOnly batch. | no |
| [`safe tx owner`](#safe-tx-owner) | Build a Safe transaction that changes the owners or the threshold, from the state of the Safe on the chain. | no |
| [`safe tx simulate`](#safe-tx-simulate) | Simulate a Safe transaction on the current chain state; no signature needed. | no |
| [`safe tx decode`](#safe-tx-decode) | Decode calldata or a Transaction Builder file and show structural warnings. Read only. | no |
| [`safe tx verify`](#safe-tx-verify) | Independently compute domainHash, messageHash, and safeTxHash for hardware-wallet signing verification. Read only. | no |
| [`safe tx transfer`](#safe-tx-transfer) | Build a native or ERC-20 transfer (or CSV/JSON batch payout) with onchain decimals and balance checks. Read only. | no |
| [`safe tx swap`](#safe-tx-swap) | Prepare, simulate, and propose a CoW Protocol swap (approve + setPreSignature). | yes |
| [`safe status`](#safe-status) | Show the chains where a Safe is deployed, its state on each, and the API quota. | no |
| [`safe brief`](#safe-brief) | Single-turn, trust-partitioned Safe snapshot: deployed chains, balances, pending queue, proposers, injection signals, and next actions. | no |
| [`safe queue`](#safe-queue) | Show the pending queue of a Safe, or one transaction, decoded: calls, batches, nested Safes and token amounts. Read only. | no |
| [`safe balances`](#safe-balances) | Show native and ERC-20 token balances of a Safe on one or more chains. Read only. | no |
| [`safe owner safes`](#safe-owner-safes) | List the Safes of an owner address on one or more chains. Read only. | no |
| [`safe export setup`](#safe-export-setup) | Write the onchain setup of a Safe on each chain, and where the chains differ, as YAML. | no |
| [`safe mcp`](#safe-mcp) | Run a stdio Model Context Protocol (MCP) server exposing safe CLI commands as typed tools. | no |

| Exit code | Meaning |
|---|---|
| 0 | Success |
| 2 | Bad input, or a local rule refused the command. Nothing was signed, and nothing was written to a service. |
| 3 | Rate limit or monthly quota reached. |
| 4 | The service refused the request. |
| 5 | Server or network error. For a write, the outcome is unknown. |

## `safe manifest`

```text
usage: safe manifest [options]

Print the commands, options, exit codes and error codes as JSON.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe init`

```text
usage: safe init [options]

Save the API key and a default Safe for the commands that do not write. There is no default chain. A saved config changes only after a confirmation or with --yes.

Options:
  --api-key-stdin             Read the API key from stdin, one line; ask nothing. Keeps the saved Safe without --safe.
  --safe <value>              The default Safe of the commands that do not write; ask nothing. Keeps the saved key without --api-key-stdin.
  --from-clipboard            Read the API key from the OS clipboard, verify it live, save to 0600 config, and clear the clipboard.
  --api-key-ref <value>       Store a 1Password op:// API key reference in auth.json (no secret on disk).
  --api-key-keychain <value>  Store a macOS Keychain API key account pointer in auth.json.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe auth status`

```text
usage: safe auth status [options]

Show whether a Safe API key is configured, its storage source, and optional quota (never prints the key).

Options:
  --check-quota  Also query /api/v1/about/ to report live remaining API quota.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe tx propose`

```text
usage: safe tx propose [options]

Propose a transaction as a registered delegate; owners confirm and execute it in Safe{Wallet}.
This command writes. A run with --json or without a terminal needs --yes.
With --dry-run it writes nothing and needs no --yes.

Options:
  --chain <value>         The chain slug, for example sep. Or use --chains.
  --chains <value>        The chain slugs separated by commas, or all: propose on each chain where the Safe is deployed, each with its own nonce.
  --safe <value>          The address of the Safe. (required)
  --to <value>            The address that the Safe calls. Or give an owner change, or --from-file.
  --value <value>         The value in whole wei (default 0).
  --data <value>          The calldata, 0x-prefixed hex (default 0x).
  --swap-owner <value>    In place of --to: replace an owner, <old owner>:<new owner>. Each chain gets the change built from its own owners.
  --add-owner <value>     In place of --to: add an owner.
  --remove-owner <value>  In place of --to: remove an owner.
  --threshold <value>     In place of --to: the new threshold, alone or with --add-owner or --remove-owner (default: keep it, lowered to the owner count after a removal).
  --from-file <value>     In place of --to: a Transaction Builder JSON file; - reads stdin. Several calls become a MultiSendCallOnly batch. With --chains, give one file for each chain: its chainId names the chain. (repeatable)
  --note <value>          The public one-line note: anyone who knows the Safe address can read it. (required)
  --nonce <value>         The nonce; a pending nonce proposes a replacement.
  --key-file <value>      A proposer key file (mode 0600 plaintext, or encrypted keystore JSON; default SAFE_DELEGATE_PRIVATE_KEY).
  --key-ref <value>       A 1Password secret reference (op://<vault>/<item>/<field>) via the op CLI.
  --key-keychain <value>  A macOS Keychain account name under service "safe-cli-proposer".
  --passphrase-stdin      Read the encrypted keystore passphrase from the first line of stdin.
  --delegatecall          Operation 1: the target runs with the Safe's storage and funds.
  --allow-safe-changes    Allow a transaction that can change the Safe: its owners, threshold, modules, guard or singleton. --yes does not cover it.
  --dry-run               Show the proposal; sign and send nothing.
  --expect-hash <value>   Send only when this is the safeTxHash.
  --expect-plan <value>   With --chains: send only when this is the plan digest of the dry run.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe proposer new-key`

```text
usage: safe proposer new-key [options]

Create a proposer key (file, encrypted keystore, macOS Keychain, or 1Password) and print its address, never the key.

Options:
  --out <value>          The new key file, mode 0600 (or encrypted keystore with --encrypt). Never overwrites.
  --encrypt              With --out: encrypt the key file with AES-256-GCM + scrypt.
  --passphrase-stdin     With --encrypt: read the keystore passphrase from stdin.
  --keychain <value>     Store the new key in macOS Keychain under this name instead of a file.
  --onepassword <value>  Store the new key in 1Password (<vault>/<title>) via the op CLI.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe proposer key-migrate`

```text
usage: safe proposer key-migrate [options]

Migrate a plaintext proposer key file into an encrypted keystore, macOS Keychain, or 1Password.

Options:
  --from-file <value>       Existing plaintext proposer key file (mode 0600). (required)
  --to-encrypted <value>    Write an AES-256-GCM + scrypt encrypted keystore to this new path.
  --to-keychain <value>     Store the key in macOS Keychain under this account name.
  --to-onepassword <value>  Store the key in 1Password (<vault>/<title>) via the op CLI.
  --passphrase-stdin        With --to-encrypted: read the passphrase from stdin.
  --shred-source            After verified read-back, overwrite the plaintext source with zeros and delete it.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe proposer typed-data`

```text
usage: safe proposer typed-data [options]

Print the typed data that an owner signs in a wallet to register a proposer.

Options:
  --chain <value>         The chain slug, for example sep. (required)
  --safe <value>          The address of the Safe. (required)
  --key-file <value>      A proposer key file (mode 0600 plaintext, or encrypted keystore JSON; default SAFE_DELEGATE_PRIVATE_KEY).
  --key-ref <value>       A 1Password secret reference (op://<vault>/<item>/<field>) via the op CLI.
  --key-keychain <value>  A macOS Keychain account name under service "safe-cli-proposer".
  --passphrase-stdin      Read the encrypted keystore passphrase from the first line of stdin.
  --delegate <value>      The proposer address (default: the address of the proposer key).
  --all-chains            Every chain: chainId 0 in the typed data and the request. --chain still names the service.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe proposer add`

```text
usage: safe proposer add [options]

Register a proposer of a Safe with the typed-data signature of an owner.
This command writes. A run with --json or without a terminal needs --yes.

Options:
  --chain <value>         The chain slug, for example sep. (required)
  --safe <value>          The address of the Safe. (required)
  --key-file <value>      A proposer key file (mode 0600 plaintext, or encrypted keystore JSON; default SAFE_DELEGATE_PRIVATE_KEY).
  --key-ref <value>       A 1Password secret reference (op://<vault>/<item>/<field>) via the op CLI.
  --key-keychain <value>  A macOS Keychain account name under service "safe-cli-proposer".
  --passphrase-stdin      Read the encrypted keystore passphrase from the first line of stdin.
  --delegate <value>      The proposer address (default: the address of the proposer key).
  --all-chains            Every chain: chainId 0 in the typed data and the request. --chain still names the service.
  --delegator <value>     The owner that signed. (required)
  --signature <value>     The 65-byte eth_signTypedData_v4 signature of the owner. (required)
  --label <value>         A label of at most 50 characters (default safe-cli; safe-agent-skill in the skill archives).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe proposer list`

```text
usage: safe proposer list [options]

List the proposers of a Safe on this chain and on every chain, also those for every Safe.

Options:
  --chain <value>     The chain slug, for example sep. (required)
  --safe <value>      The address of the Safe. (required)
  --delegate <value>  Only the registrations of this proposer.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe proposer remove`

```text
usage: safe proposer remove [options]

Remove a proposer of a Safe; the proposer key signs its own removal.
This command writes. A run with --json or without a terminal needs --yes.

Options:
  --chain <value>         The chain slug, for example sep. (required)
  --safe <value>          The address of the Safe. (required)
  --key-file <value>      A proposer key file (mode 0600 plaintext, or encrypted keystore JSON; default SAFE_DELEGATE_PRIVATE_KEY).
  --key-ref <value>       A 1Password secret reference (op://<vault>/<item>/<field>) via the op CLI.
  --key-keychain <value>  A macOS Keychain account name under service "safe-cli-proposer".
  --passphrase-stdin      Read the encrypted keystore passphrase from the first line of stdin.
  --all-chains            Every chain: chainId 0 in the typed data and the request. --chain still names the service.
  --delegator <value>     The owner that registered it. (required)

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe tx build`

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

## `safe tx owner`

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

## `safe tx simulate`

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
  --diff             Also run eth_simulateV1 to decode asset deltas, approvals, and Safe governance events (falls back gracefully when unsupported).
  --rpc-url <value>  The JSON-RPC URL (default: the public RPC of the chain in the Safe Config Service).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe tx decode`

```text
usage: safe tx decode [options]

Decode calldata or a Transaction Builder file and show structural warnings. Read only.

Options:
  --chain <value>      The chain slug, for example sep. (required)
  --to <value>         The target address. Or use --from-file.
  --value <value>      The value in whole wei (default 0).
  --data <value>       The calldata as 0x-prefixed hex (default 0x).
  --delegatecall       Decode as operation 1 (delegatecall).
  --from-file <value>  In place of --to: a Transaction Builder JSON file; - reads stdin.
  --safe <value>       Optional Safe address to check self-calls and trusted contracts against.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe tx verify`

```text
usage: safe tx verify [options]

Independently compute domainHash, messageHash, and safeTxHash for hardware-wallet signing verification. Read only.

Options:
  --url <value>               Safe{Wallet} transaction URL (provides chain, safe, and safeTxHash).
  --chain <value>             The chain slug, for example sep (in place of --url).
  --safe <value>              The address of the Safe (in place of --url).
  --hash <value>              The 32-byte safeTxHash to verify (in place of --url).
  --expect-to <value>         Refuse unless the transaction target matches this address.
  --expect-value <value>      Refuse unless the transaction value (wei) matches this number.
  --expect-data <value>       Refuse unless the transaction calldata matches this hex.
  --expect-nonce <value>      Refuse unless the transaction nonce matches this number.
  --expect-operation <value>  Refuse unless the transaction operation matches 0 (call) or 1 (delegatecall).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe tx transfer`

```text
usage: safe tx transfer [options]

Build a native or ERC-20 transfer (or CSV/JSON batch payout) with onchain decimals and balance checks. Read only.

Options:
  --chain <value>       The chain slug, for example sep. (required)
  --safe <value>        The address of the Safe. (required)
  --to <value>          Recipient address (in place of --batch).
  --amount <value>      Human decimal amount, for example 12.5 (with --to).
  --token <value>       Optional ERC-20 token address (omit for native coin).
  --batch <value>       CSV or JSON payout file (in place of --to and --amount).
  --out <value>         Write a Transaction Builder JSON file to this new path (never overwrites).
  --skip-balance-check  Skip checking the Safe balance against transfer totals.
  --rpc-url <value>     The JSON-RPC URL (default: the public RPC in the Safe Config Service).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe tx swap`

```text
usage: safe tx swap [options]

Prepare, simulate, and propose a CoW Protocol swap (approve + setPreSignature).
This command writes. A run with --json or without a terminal needs --yes.
With --dry-run it writes nothing and needs no --yes.

Options:
  --chain <value>         Chain slug supported by CoW Protocol (eth, base, arb1, gno, sep). (required)
  --safe <value>          The address of the Safe. (required)
  --sell <value>          Sell token symbol (e.g. USDC) or ERC-20 0x address. (required)
  --buy <value>           Buy token symbol (e.g. EURC) or ERC-20 0x address. (required)
  --amount <value>        Human-readable sell amount (e.g. 1000). (required)
  --slippage <value>      Slippage tolerance in basis points (default: 50 = 0.5%, max 1000).
  --note <value>          Optional public proposal note.
  --nonce <value>         Safe nonce (default: next free nonce).
  --key-file <value>      A proposer key file (mode 0600 plaintext, or encrypted keystore JSON; default SAFE_DELEGATE_PRIVATE_KEY).
  --key-ref <value>       A 1Password secret reference (op://<vault>/<item>/<field>) via the op CLI.
  --key-keychain <value>  A macOS Keychain account name under service "safe-cli-proposer".
  --passphrase-stdin      Read the encrypted keystore passphrase from the first line of stdin.
  --expect-hash <value>   Pin submission to a previously reviewed safeTxHash.
  --rpc-url <value>       JSON-RPC URL (default: public RPC in Safe Config Service).
  --out <value>           Write Transaction Builder JSON to this new path (never overwrites).
  --dry-run               Quote, simulate, and compute hashes without posting order or proposing.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe status`

```text
usage: safe status [options]

Show the chains where a Safe is deployed, its state on each, and the API quota.

Options:
  --safe <value>    The Safe address. (required)
  --chains <value>  The chain slugs to check, separated by commas (default: every chain).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe brief`

```text
usage: safe brief [options]

Single-turn, trust-partitioned Safe snapshot: deployed chains, balances, pending queue, proposers, injection signals, and next actions.

Options:
  --safe <value>    The Safe address. (required)
  --chain <value>   Optional single chain slug (e.g. sep, eth).
  --chains <value>  Optional comma-separated chain slugs.
  --simulate        Include simulation guidance in nextActions.
  --limit <value>   Max balances/queue items per chain (default 10, max 25).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe queue`

```text
usage: safe queue [options]

Show the pending queue of a Safe, or one transaction, decoded: calls, batches, nested Safes and token amounts. Read only.

Options:
  --safe <value>     The address of the Safe. (required)
  --chain <value>    The chain slug, for example sep. Or use --chains.
  --chains <value>   The chain slugs separated by commas, or all.
  --hash <value>     With --chain: only this safeTxHash, pending or not.
  --simulate         Simulate each pending transaction on the current chain state.
  --diff             With --simulate: also run eth_simulateV1 for asset deltas, approvals, and Safe governance events.
  --rpc-url <value>  With --chain and --simulate: the JSON-RPC URL to simulate on.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe balances`

```text
usage: safe balances [options]

Show native and ERC-20 token balances of a Safe on one or more chains. Read only.

Options:
  --safe <value>    The address of the Safe. (required)
  --chain <value>   The chain slug, for example sep. Or use --chains.
  --chains <value>  The chain slugs separated by commas, or all.
  --trusted         Show only tokens that the service trusts.
  --include-spam    Include tokens that the service marks as spam.
  --limit <value>   Maximum balances to read per chain (1 to 200, default 100).

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe owner safes`

```text
usage: safe owner safes [options]

List the Safes of an owner address on one or more chains. Read only.

Options:
  --owner <value>   The owner address. (required)
  --chain <value>   The chain slug, for example sep. Or use --chains.
  --chains <value>  The chain slugs separated by commas, or all.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe export setup`

```text
usage: safe export setup [options]

Write the onchain setup of a Safe on each chain, and where the chains differ, as YAML.

Options:
  --safe <value>    The Safe address. (required)
  --chains <value>  The chain slugs to read, separated by commas, or all (default: all).
  --out <value>     Write the YAML to this new file, not to stdout. An existing file is refused.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

## `safe mcp`

```text
usage: safe mcp [options]

Run a stdio Model Context Protocol (MCP) server exposing safe CLI commands as typed tools.

Options:
  --allow-writes  Also expose write commands (tx propose, proposer add/remove). Default: read-only tools only.
  --all-tools     Expose all CLI subcommands instead of only the primary agent workflow tools.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
