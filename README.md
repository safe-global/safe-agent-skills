# safe-agent-skills

Agent skills for the
[Safe Transaction Service API](https://docs.safe.global/core-api/transaction-service-overview)
and the [Safe Queue Service API](https://docs.safe.global/core-api/safe-queue-service-overview).
An agent reads Safe state, explains calldata and proposes transactions.

## Boundary

- The agent cannot sign as an owner, execute or broadcast a transaction.
- Owners confirm and execute in Safe{Wallet}.
- The API holds no keys. Your API key stays in an environment variable. The delegate key stays
  on your machine.
- A leaked delegate key lets someone post spam proposals. Nobody has to approve them.
- A delegate registration has no expiry. Remove it with `node scripts/sign-delegate.ts remove`
  when the agent no longer needs it, and at once when the key leaks.

## Setup

1. Install Node.js 24 or later (CI runs the latest 24.x and 26.x), bash, curl and jq. The specs
   (`npm test`) also need openssl.
2. Run `npm ci` in this directory.
3. Create an API key in the [Safe developer dashboard](https://developer.safe.global) and
   export it:

   ```sh
   export SAFE_API_KEY=<your key>
   ```

   Never pass the key as an argument and never write it to a file in this repository. The
   script sends the key only to `https://api.safe.global`.

For a self-hosted Transaction Service, set `SAFE_TX_SERVICE_URL` to its base URL, including any
chain path (for example `http://127.0.0.1:8000`). Paths that start with `/queue/` then need
`SAFE_QUEUE_SERVICE_URL`, the base URL of a self-hosted Safe Queue Service (for example
`http://127.0.0.1:8001`); the script removes the `/queue` prefix from the path. The script then
never sends `SAFE_API_KEY`, because these URLs can point at any host. The chain argument then
names the chain only in messages. `SAFE_QUEUE_SERVICE_URL` works only together with
`SAFE_TX_SERVICE_URL`: set both or neither.

## Upgrade from version 1.0.0

Version 1.0.0 of the skills read the pending queue, proposed and registered delegates in the
Safe Transaction Service. The skills now use the Safe Queue Service for these
([migration guide](https://docs.safe.global/core-api/safe-queue-service-migration)). Version 1.0.0
always registered a delegate with an expiry date, and the Safe Queue Service did not copy these
registrations. Register your delegate again with `node scripts/sign-delegate.ts submit` (the
register-delegate skill). The new registration has no expiry.

## Skills

| Skill | Use it to |
|---|---|
| [read-safe-state](skills/read-safe-state.md) | Read owners, threshold, nonce, balances, history, the pending queue and the Safes of an owner. |
| [decode-and-explain](skills/decode-and-explain.md) | Decode calldata, explain its effect and estimate `safeTxGas`. |
| [register-delegate](skills/register-delegate.md) | Create a local delegate key, have an owner register it for one Safe on one chain, and remove it. |
| [propose-transaction](skills/propose-transaction.md) | Propose a transaction as the delegate, with a summary of what is proposed (`--dry-run` proposes nothing); owners confirm and execute it in Safe{Wallet}. |

Every release has an `index.json` that lists the skills in the
[Agent Skills discovery](https://github.com/cloudflare/agent-skills-discovery-rfc) format
(v0.2.0, the format of `https://agents.ramp.com/.well-known/agent-skills/index.json`). The one
of the latest release is at
`https://github.com/safe-global/safe-agent-skills/releases/latest/download/index.json`. Each
skill ships as a `.tar.gz` archive with its file as `SKILL.md`, the scripts, `package.json`,
`package-lock.json`, this README and the license. The `url` values are absolute links to the
archives of the same release, so the index stays valid when it is hosted elsewhere, for example
at `/.well-known/agent-skills/index.json`.

`node scripts/pack.ts` builds the archives and the index into `dist/`, with the same bytes on
every run. The index is not a file in this repository: it is built from the skills and from
`version` in `package.json`, so it always matches the archives next to it.

To release:

1. Merge a pull request that bumps `version` (`npm version <version> --no-git-tag-version`).
2. Run the "Draft release" workflow on `main`. It builds the archives and the index and drafts the
   release `v<version>` on that commit. It stops when that tag exists.
3. Publish the draft. GitHub then creates the tag.

Do not push a release tag by hand.

## Local MCP server

`node src/cli.ts mcp` lets an agent use a Safe through the
[Model Context Protocol](https://modelcontextprotocol.io), also an agent with no shell and no
access to files. The server runs on your machine, and an MCP client starts it. It only reads:
no tool signs, proposes or executes a transaction.

| Tool | Use it to |
|---|---|
| `safe_status` | Show the chains where a Safe is deployed, with its owners, threshold, nonce, guard and modules. |
| `safe_tx_build` | Build one Safe transaction from Transaction Builder JSON. |
| `safe_tx_owner` | Build a transaction that changes the owners or the threshold. |
| `safe_tx_simulate` | Simulate a transaction and show the changes of assets, approvals and control of the Safe. |
| `safe_auth_status` | Show where the API key comes from, never the key. |

Clone this repository and run `npm ci`. Then add the server to your client. For Claude Code:

```sh
claude mcp add safe -- node /path/to/safe-agent-skills/src/cli.ts mcp \
  --rpc eth=https://rpc.example.com
```

Clients with a JSON configuration take the same command:

```json
{
  "mcpServers": {
    "safe": {
      "command": "node",
      "args": ["/path/to/safe-agent-skills/src/cli.ts", "mcp", "--rpc", "eth=https://rpc.example.com"]
    }
  }
}
```

- `--rpc <chain>=<url>` sets the RPC of a chain; repeat it for more chains. The default is the
  public RPC of the Safe Config Service. It can refuse or limit the simulation of effects
  (`diff`), as on Sepolia. Other users of your machine can see a key that is part of this URL.
- The agent cannot set an RPC: a node that lies can make a harmful transaction look safe.
- `node src/cli.ts init` saves an API key and a default Safe. Run it in a terminal: the agent has
  no tool for it, and you never need to paste a key into a chat.

## Calling the API

`scripts/safe-api.sh` is the single entry point for API calls. Every request sends the
User-Agent `safe-agent-skill/1.0 (+https://github.com/safe-global/safe-agent-skills)`. Safe
counts agent adoption by this string: do not change it, and do not rename this repository.

```sh
scripts/safe-api.sh <chain> <METHOD> <path> [body] [--each <address>...]
scripts/safe-api.sh sep GET /api/v1/safes/0xSafe/
scripts/safe-api.sh sep GET '/api/v1/safes/{safe}/' --each 0xSafeA 0xSafeB
scripts/safe-api.sh sep GET '/queue/api/v1/multisig-transactions/queue?safes=0xSafe:11155111'
```

- A path that starts with `/api/v1/` or `/api/v2/` goes to the Safe Transaction Service. The
  chain slug is part of the URL: `https://api.safe.global/tx-service/<chain>/api/...`. There is
  no default chain.
- A path that starts with `/decoder/` goes to the Safe Decoder Service at
  `https://api.safe.global/decoder`. It serves all chains: the chain ID is in the request body.
  It has no self-hosted form here, so the script refuses it while `SAFE_TX_SERVICE_URL` is set.
- A path that starts with `/queue/` goes to the Safe Queue Service at
  `https://api.safe.global/queue`, for example `/queue/api/v1/delegates`. It serves all chains:
  the chain ID is in the query or in the body as `chainId` (in `safes=<safe>:<chainId>` for the
  pending queue). The chain argument names the chain only in messages. Queue Service paths have
  no trailing slash. With `SAFE_TX_SERVICE_URL` set, these paths need `SAFE_QUEUE_SERVICE_URL`
  (see Setup).
- The Safe Queue Service ignores a query parameter name that it does not know, with no error. A
  misspelled filter returns HTTP 200 without that filter.
- `scripts/safe-api.sh sep GET /api/v1/about/ethereum-rpc/` gives the chain ID of a slug as
  `chain_id`.
- The body is a JSON string, `@file`, or `-` for stdin.
- The script refuses a path with spaces, control characters, a `.` or `..` segment (also
  `%2e`), or an encoded slash or backslash (`%2f`, `%5c`, `\`) before the `?`. It also refuses
  a `SAFE_TX_SERVICE_URL` or `SAFE_QUEUE_SERVICE_URL` that is not an `http://` or `https://` URL
  or that has spaces or control characters. It sends nothing.
- The response body goes to stdout. Statuses and explanations go to stderr.
- `--each` replaces `{safe}` in the path and prints one JSON line per Safe:
  `{"safe": ..., "status": ..., "body": ...}`.
- Within one process, requests are serial and never faster than 5 per second. Separate
  processes do not share this pacing, and parallel `propose.ts` runs can pick the same nonce.
- GET retries on 429, 502, 503, 504 and connection errors. Other methods retry only on 429.
  A 429 whose body names the monthly quota is never retried: the quota resets only on the date
  in the body. A request makes at most 3 attempts, with exponential backoff and jitter. The
  script waits for `Retry-After` up to 30 seconds. A longer one ends the retries: a 429 then
  exits 3, and a 502, 503 or 504 exits 5.
- `SAFE_AGENT_SKILL_TEST=1` marks test traffic. The User-Agent then ends with a `test` comment:
  `safe-agent-skill/1.0 (+https://github.com/safe-global/safe-agent-skills; test)`. `propose.ts`
  also adds `-test` to `originName` and to `declared.appName`. Set it for every test request, so
  that Safe can leave test traffic out of the adoption counts. Never set it for real use.

| Exit code | Meaning |
|---|---|
| 0 | Success (HTTP 2xx) |
| 2 | Usage or configuration error; no request was sent |
| 3 | HTTP 429 after the last attempt. The message names the monthly quota of the Safe API account only when the hosted API answers with a body that contains `monthly quota` (any case), for example `The monthly quota of 50000 requests on the Builder plan is used`. Otherwise it says "rate limited". Both print the `Retry-After` and `X-RateLimit-*` headers. |
| 4 | Redirect (HTTP 3xx), for example a self-hosted service that wants a trailing slash, or other client error (HTTP 4xx) |
| 5 | Server error (HTTP 5xx) or network error |

With `--each`, the exit code is the code of the first failed Safe. A 429 stops the run.

## Chains

Source: [Safe docs, Supported Networks, Transaction Service](https://docs.safe.global/advanced/smart-account-supported-networks?service=Transaction+Service).
Slugs with chain IDs:

`eth` (1), `oeth` (10), `xdc` (50), `bnb` (56), `gno` (100), `unichain` (130), `pol` (137),
`monad` (143), `sonic` (146), `okb` (196), `opbnb` (204), `zksync` (324), `wc`
(480), `bot` (677), `stable` (988), `hyper` (999), `kairos` (1001), `pharos` (1672), `peaq`
(3338), `tempo` (4217), `mega` (4326), `robinhood` (4663), `mantle` (5000), `mnt-sep` (5003),
`arc` (5042), `kaia` (8217), `base` (8453), `plasma` (9745), `monad-testnet` (10143), `chi`
(10200), `0g` (16661), `fluent` (25363), `arb1` (42161), `celo` (42220), `tempo-moderato` (42431),
`hemi` (43111), `avax` (43114), `robinhood-testnet` (46630), `ink` (57073), `linea` (59144), `bep`
(80069), `berachain` (80094), `basesep` (84532), `ctc` (102030), `scr` (534352), `katana`
(747474), `arc-testnet` (5042002), `celo-sep` (11142220), `sep` (11155111), `aurora` (1313161554)

An unknown slug gets HTTP 404. The OpenAPI spec of a chain is at
`https://api.safe.global/tx-service/<chain>/schema/`.

The Safe Queue Service serves the chains of the Safe Config Service; no endpoint lists them. On
a chain that it does not support, the pending queue and a proposal get HTTP 503 (exit code 5).
Its OpenAPI spec is at `https://api.safe.global/queue/openapi.json`.

## Quotas

One HTTP request is one API unit. All keys of an account share its quota. The Builder plan
allows 5 requests per second and 50,000 calls per month
([plans](https://safe.global/api), [Quotas & Limits](https://docs.safe.global/core-api/api-authentication)).
The response headers `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`
(seconds) report a per-IP counter that keyed and anonymous calls share. They do not show the
account quota. The script prints them on its status line as "rate limit". When a response
has the header `X-RateLimit-Warning`, the script prints it on stderr, also for a 2xx.

## Two different "origin" fields

- The gateway log field `http_origin` is the browser `Origin` request header.
- `originName`, `originUrl` and `notes` are fields in the body of a proposed transaction. They
  replace the `origin` JSON of the Transaction Service. `propose.ts` sets `originName` to
  `safe-agent-skill/1.0`, `originUrl` to the URL of this repository and `notes` to the note.
  Safe{Wallet} shows the note to the owners. The fields are public: anyone who knows the Safe
  address can read them through the API, also after the transaction is executed.

## License

[MIT](LICENSE)
