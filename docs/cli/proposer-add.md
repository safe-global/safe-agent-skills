# safe proposer add

## What it does

`safe proposer add` registers a proposer of a Safe in the Safe Queue Service, with the
signature of an owner over the typed data of `safe proposer typed-data`. Before it sends, it
checks that the signature recovers to `--delegator`, that the delegator is an owner, and that
the proposer is not an owner. It writes: in a terminal it shows a summary and asks, and with
`--json` or without a terminal it needs `--yes`. Then `safe proposer list` shows the
registration, and `safe tx propose` can use the key.

## Help

<!-- generated: do not edit -->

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

<!-- end of generated part -->

## Examples

### Register a proposer

This run is step 3 of the [quickstart](../quickstart.md). `SIG` is the signature of the owner.
It ran without a terminal, so it has `--yes`.

```sh
safe proposer add --chain sep --safe "$SAFE" --key-file ./proposer.key \
  --delegator "$OWNER" --signature "$SIG" --yes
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

### Without a terminal and without --yes

The CLI refuses before it checks anything (exit code 2).

```sh
safe proposer add --chain sep --safe "$SAFE" --key-file ./proposer.key \
  --delegator "$OWNER" --signature "$SIG" --json
```

```text
{"ok":false,"error":{"code":"refused","message":"proposer add writes. A run with --json or without a terminal needs --yes."}}
```
