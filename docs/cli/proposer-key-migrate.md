# safe proposer key-migrate

## What it does

`safe proposer key-migrate` moves an existing plaintext proposer key file (`--from-file`) into an
AES-256-GCM + scrypt encrypted keystore (`--to-encrypted`), macOS Keychain (`--to-keychain`), or
1Password (`--to-onepassword`). It verifies that reading back the migrated key recovers the exact
same address, and with `--shred-source` overwrites the old plaintext file with zeros and deletes it.

## Help

<!-- generated: do not edit -->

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

<!-- end of generated part -->
