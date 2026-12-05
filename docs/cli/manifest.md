# safe manifest

## What it does

`safe manifest` prints the contract of the CLI as JSON: each command, its options, the exit
codes and the error codes. It reads nothing from the network and writes nothing. An agent can
read it once to learn the commands, in place of the text of `--help`. With `--json`, the same
object is in `data`.

## Help

<!-- generated: do not edit -->

```text
usage: safe manifest [options]

Print the commands, options, exit codes and error codes as JSON.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->

## Examples

### Print the contract

```sh
safe manifest
```

```text
{
  "name": "safe",
  "version": "1.0.0",
  "globalOptions": [
    {
      "name": "json",
      "type": "boolean",
      "required": false,
      "multiple": false,
      "description": "Print exactly one JSON object on stdout."
    },
…
  "errorCodes": {
    "usage": 2,
    "refused": 2,
    "rate_limited": 3,
    "quota_exhausted": 3,
    "rejected": 4,
    "server_error": 5,
    "network_error": 5,
    "internal": 5
  }
}
```

### Find the commands that write

```sh
safe manifest --json | jq -r '.data.commands[] | select(.writes) | .name'
```

```text
tx propose
proposer add
proposer remove
```
