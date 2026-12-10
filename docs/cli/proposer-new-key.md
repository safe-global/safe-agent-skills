# safe proposer new-key

## What it does

`safe proposer new-key` creates a proposer key in a new file with mode 0600 and prints only its
address. A missing parent directory gets mode 0700. It never replaces a file, and it sends
nothing. Next, an owner signs the typed data of `safe proposer typed-data` to register the
address.

## Help

<!-- generated: do not edit -->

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

<!-- end of generated part -->

## Examples

### Create a key

```sh
safe proposer new-key --out ./keys/proposer.key
ls -l ./keys
```

```text
0xD296e278657032B7dF5Fd250fa0F563c39812d42
total 4
-rw------- 1 user staff 67 Dec  5 08:30 proposer.key
```

### Keep an existing key

The CLI refuses (exit code 2) and the file stays as it is.

```sh
safe proposer new-key --out ./keys/proposer.key
```

```text
safe: ./keys/proposer.key exists. An existing key file is never replaced: choose another --out path.
```
