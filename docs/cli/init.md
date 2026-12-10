# safe init

## What it does

`safe init` saves the API key and a default Safe with mode 0600 in
`~/.config/safe-cli/config.json`, or in `$XDG_CONFIG_HOME/safe-cli/config.json` when
`XDG_CONFIG_HOME` is an absolute path. In a terminal, it asks for the key (hidden) and for the
Safe. With `--api-key-stdin` or `--safe`, it asks for no value, and each flag sets one field. A
saved config changes only after a confirmation or with `--yes`. Only the commands that do not
write use the default Safe, and `SAFE_API_KEY` overrides the saved key.

## Help

<!-- generated: do not edit -->

```text
usage: safe init [options]

Save the API key and a default Safe for the commands that do not write. There is no default chain. A saved config changes only after a confirmation or with --yes.

Options:
  --api-key-stdin             Read the API key from stdin, one line; ask nothing. Keeps the saved Safe without --safe.
  --safe <value>              The default Safe of the commands that do not write; ask nothing. Keeps the saved key without --api-key-stdin.
  --web                       Open a one-shot localhost browser page (127.0.0.1) to paste, verify, and store the API key without exposing it to the terminal or agent.
  --no-open                   With --web: print the local setup URL without opening the browser automatically.
  --from-clipboard            Read the API key from the OS clipboard, verify it live, save to 0600 config, and clear the clipboard.
  --api-key-ref <value>       Store a 1Password op:// API key reference in auth.json (no secret on disk).
  --api-key-keychain <value>  Store a macOS Keychain API key account pointer in auth.json.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

### Save a default Safe

Here the key stays in `SAFE_API_KEY`, so the config gets no key.

```sh
safe init --safe "$SAFE"
```

```text
Saved: ~/.config/safe-cli/config.json
API key: not set
Default Safe: 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b (new)
safe: SAFE_API_KEY is set, and it overrides the key of the config.
safe: Quota: 1753 of 5000 requests left, resets in 2340418 s. A gateway can accept an unknown key, so this reply does not prove the key.
```

### Change a saved config without a terminal

Without a terminal, the CLI cannot ask, so it refuses (exit code 2) and tells what would change.

```sh
safe init --safe "$OTHER_SAFE"
```

```text
safe: ~/.config/safe-cli/config.json exists. Add --yes to save: API key: not set; Default Safe: 0x000000000000000000000000000000000000bEEF (replaced)
```

### Confirm the change with --yes

```sh
safe init --safe "$OTHER_SAFE" --yes
```

```text
Saved: ~/.config/safe-cli/config.json
API key: not set
Default Safe: 0x000000000000000000000000000000000000bEEF (replaced)
…
```

To save the key without a prompt, pipe it: `printf '%s\n' "$KEY" | safe init --api-key-stdin`.
When a config exists, add `--yes`. Never pass the key as an argument.
