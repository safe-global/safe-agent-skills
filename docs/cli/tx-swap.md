<!-- generated: do not edit -->

```text
usage: safe tx swap [options]

Prepare, simulate, and propose a CoW Protocol swap (approve + setPreSignature).
This command writes. A run with --json or without a terminal needs --yes.
With --dry-run it writes nothing and needs no --yes.

Options:
  --chain <value>           Chain slug supported by CoW Protocol (eth, base, arb1, gno, sep). (required)
  --safe <value>            The address of the Safe. (required)
  --sell <value>            Sell token symbol (e.g. USDC) or ERC-20 0x address. (required)
  --buy <value>             Buy token symbol (e.g. EURC) or ERC-20 0x address. (required)
  --amount <value>          Human-readable sell amount (e.g. 1000). (required)
  --slippage <value>        Slippage tolerance in basis points (default: 50 = 0.5%, max 1000).
  --note <value>            Optional public proposal note.
  --nonce <value>           Safe nonce (default: next free nonce).
  --policy <value>          Path to a local policy.yaml file.
  --approval-token <value>  ApprovalToken from safe tx approve-plan (when required by policy).
  --expect-hash <value>     Pin submission to a previously reviewed safeTxHash.
  --rpc-url <value>         JSON-RPC URL (default: public RPC in Safe Config Service).
  --out <value>             Write Transaction Builder JSON to this new path (never overwrites).
  --dry-run                 Quote, simulate, and compute hashes without posting order or proposing.

Global options:
  --json  Print exactly one JSON object on stdout.
  --yes   Let a command that writes run with --json or without a terminal.
  --help  Print the help (short form: -h).
```

<!-- end of generated part -->
