# safe profile add

## What it does

`safe profile add` saves a named Safe profile in `$XDG_CONFIG_HOME/safe-cli/profiles.json`.
Profiles supply a default `--safe` for read-only commands (never for commands that write).

## Help

<!-- generated: do not edit -->

```text
usage: safe profile add [options]

Add or update a named Safe profile for read-only commands.

Options:
  --name <value>         Profile name (letters, digits, _, -). (required)
  --safe <value>         The Safe address. (required)
  --description <value>  Optional description.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
