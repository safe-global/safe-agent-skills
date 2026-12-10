# safe proposer typed-data

## What it does

`safe proposer typed-data` prints the EIP-712 typed data that an owner signs to register a
proposer for one Safe. The registration is for one chain, or for every chain with `--all-chains`.
The last line gives the deadline of the signature: the end of the next whole UTC hour. The
command writes nothing. The owner signs the typed data with `eth_signTypedData_v4` in a wallet,
then you give the signature to `safe proposer add`.

## Help

<!-- generated: do not edit -->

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

<!-- end of generated part -->

## Examples

### Typed data for one chain

```sh
safe proposer typed-data --chain sep --safe "$SAFE" --key-file ./proposer.key
```

```text
{
  "types": {
…
  "primaryType": "Delegate",
  "domain": {
    "name": "Safe Queue Service",
    "version": "1.0",
    "chainId": 11155111,
    "safe": "0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b"
  },
  "message": {
    "delegateAddress": "0x7f9775D8ee357f73f71993AFAabB82AE57395e08",
    "totp": 499015,
    "action": "add"
  }
}
Sign with eth_signTypedData_v4 as an owner of 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b. Valid until 2026-12-05T09:00:00Z.
```

### Typed data for every chain

The chain ID becomes 0, so the registration is for every chain. `--chain` is still required.
Give `--all-chains` to `safe proposer add` too.

```sh
safe proposer typed-data --chain sep --safe "$SAFE" --key-file ./proposer.key --all-chains
```

```text
…
  "domain": {
    "name": "Safe Queue Service",
    "version": "1.0",
    "chainId": 0,
    "safe": "0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b"
  },
…
```
