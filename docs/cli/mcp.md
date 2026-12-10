# safe mcp

## What it does

`safe mcp` runs a stdio JSON-RPC 2.0 Model Context Protocol (MCP) server exposing `safe` CLI
commands as typed MCP tools (`safe_status`, `safe_queue`, `safe_tx_verify`, etc.). By default only
read-only tools are exposed; pass `--allow-writes` to also expose write tools.

## Help

<!-- generated: do not edit -->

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
