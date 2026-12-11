# safe-agent-skills

Agent skills for the
[Safe Transaction Service API](https://docs.safe.global/core-api/transaction-service-overview)
and the [Safe Queue Service API](https://docs.safe.global/core-api/safe-queue-service-overview).
An agent reads Safe state, explains calldata and proposes transactions.

## Install

Everything runs **100% locally on your machine** — no hosted MCP server sits between you and
Safe{Wallet}, and no API key, private key, or passphrase ever enters chat. Pick the option that
matches your AI client:

### 1. Claude Desktop (1-click, zero terminal, zero npm)

1. Download **`safe-cli.mcpb`** from
   [GitHub Releases](https://github.com/safe-global/safe-agent-skills/releases/latest/download/safe-cli.mcpb)
   (or build it locally from a checkout with `npm run mcpb`).
2. Double-click `safe-cli.mcpb` to install the local **Safe{Labs} CLI** MCP 2.0 server and
   interactive review UI in Claude Desktop.
3. Open a new chat and send: **`Start Safe onboarding`**.

### 2. 1-Line Terminal Installer (zero `git clone`, zero npm)

Downloads the verified `safe.mjs` bundle + 4 skills from GitHub Releases, checks SHA-256 against
`SHA256SUMS`, and configures your MCP client:

```sh
curl -fsSL https://github.com/safe-global/safe-agent-skills/releases/latest/download/install.sh | bash
```

Pass `-- --target claude|claude-desktop|antigravity|codex|omp|all` (default `claude-desktop`),
or `-- --mcpb` to download, verify, and open `safe-cli.mcpb`.

### 3. Claude Code (Plugin — installs skills + local MCP server)

Type these commands in Claude Code:

```text
/plugin marketplace add safe-global/safe-agent-skills
/plugin install safe@safe-agent-skills
```

This installs both the 4 skills (`safe:read-safe-state`, `safe:decode-and-explain`,
`safe:propose-transaction`, `safe:register-delegate`) and the local `safe mcp --allow-writes`
server automatically.

### 4. Any Agent (Skills only or checkout)

- Skills only (zero build):

  ```sh
  npx skills add safe-global/safe-agent-skills
  ```

- From a git checkout:

  ```sh
  bash scripts/install-agent.sh --target claude-desktop --allow-writes
  ```

- By hand: copy a folder `skills/<name>/` into the skills folder of your agent. Each skill folder
  holds the skill (`SKILL.md`), the CLI (`safe.mjs`) and `scripts/safe-api.sh`.

### First-time onboarding (zero secrets in chat)

Once installed, send **`Start Safe onboarding`** (or run `safe_onboard`) to walk through the 3
local steps without pasting secrets into chat:

1. **Safe API key** (`safe init --web`): saves and verifies your key from
   [developer.safe.global](https://developer.safe.global) over a localhost-only `127.0.0.1`
   handoff into macOS Keychain, 1Password, or `0600` config. (You can also export `SAFE_API_KEY`.)
2. **Safe discovery**: lists Safes by owner address (`safe owner safes`) or saves a Safe address
   directly, then inspects owners, threshold, nonce, balances, and queue locally.
3. **Proposer setup** (`safe proposer setup`): creates a local vault-backed proposer key (macOS
   Keychain or 1Password) and opens your browser wallet to sign the EIP-712 proposer
   authorization. Owners always verify EIP-712 hashes and confirm/execute in Safe{Wallet}.

Node.js 24 or later is required when running from a checkout or CLI skill folder.

## How to

Paste this prompt into **Claude Desktop**, **Claude Code**, **Codex**, or **Antigravity** so
your AI handles setup and opens the 3-step Safe{Labs} onboarding card:

```text
Set up the official Safe{Labs} local CLI and MCP server from https://github.com/safe-global/safe-agent-skills.

Follow these rules:
1. Prefer the zero-npm GitHub Release installer (`curl -fsSL https://github.com/safe-global/safe-agent-skills/releases/latest/download/install.sh | bash`) or the 1-click `safe-cli.mcpb` release asset. If no release is published yet, clone the repo into ~/.safe-agent-skills, run `npm ci && npm run build && npm run mcpb`, and run `bash scripts/install-agent.sh --target claude-desktop --allow-writes`.
2. If you do not have access to my macOS terminal, do not explain internals — just give me ONE single Terminal command (or the direct `safe-cli.mcpb` link to double-click), then tell me to restart Claude Desktop (Cmd+Q) if needed and reply "ready".
3. Once the `safe` MCP server is connected, immediately call `safe_onboard` to open the 3-step Safe{Labs} onboarding card (Safe API key in Keychain/1Password, Safe discovery, and optional vault-backed proposer setup).
4. Never ask me to paste an API key, private key, or passphrase into chat, and never write a custom MCP server.
```

## Boundary

- The agent cannot sign as an owner, execute or broadcast a transaction.
- Owners confirm and execute in Safe{Wallet}.
- The API holds no keys. Your API key stays in an environment variable. The delegate key stays
  on your machine.
- A leaked delegate key lets someone post spam proposals. Nobody has to approve them.
- A delegate registration has no expiry. Remove it with `safe proposer remove` when the agent no
  longer needs it. After a leak, remove at once each row for this Safe that `safe proposer list`
  shows on each chain, with its owner as `--delegator` and `--all-chains` for an every-chain row.

## Setup

1. Install Node.js 24 or later (CI runs the latest 24.x and 26.x). `scripts/safe-api.sh` also
   needs bash, curl and jq. The specs (`npm test`) also need openssl.
2. For the CLI from a checkout, see "The safe CLI". The skill archives need no install.
3. Create an API key in the [Safe developer dashboard](https://developer.safe.global) and
   export it:

   ```sh
   export SAFE_API_KEY=<your key>
   ```

   Never pass the key as an argument and never write it to a file in this repository. The CLI
   and the script send the key only to `https://api.safe.global`.

For a self-hosted Transaction Service, set `SAFE_TX_SERVICE_URL` to its base URL, including any
chain path (for example `http://127.0.0.1:8000`). Paths that start with `/queue/` then need
`SAFE_QUEUE_SERVICE_URL`, the base URL of a self-hosted Safe Queue Service (for example
`http://127.0.0.1:8001`); the `/queue` prefix is removed from the path. The CLI and the script
then never send `SAFE_API_KEY`, because these URLs can point at any host. The chain argument then
names the chain only in messages. `SAFE_QUEUE_SERVICE_URL` works only together with
`SAFE_TX_SERVICE_URL`: set both or neither.

## Upgrade from version 1.0.0

Version 1.0.0 of the skills read the pending queue, proposed and registered delegates in the
Safe Transaction Service. The skills now use the Safe Queue Service for these
([migration guide](https://docs.safe.global/core-api/safe-queue-service-migration)). Version 1.0.0
always registered a delegate with an expiry date, and the Safe Queue Service did not copy these
registrations. Register your delegate again with `safe proposer add` (the register-delegate
skill). The new registration has no expiry.

## CLI documentation

- [Features](docs/features.md): complete overview of CLI commands, MCP 2.0 UI, vaults, CoW swaps,
  and zero-npm distribution.
- [Quickstart](docs/quickstart.md): install the CLI and send a first proposal.
- [Commands](docs/cli/README.md): a page for each command, with its `--help` and examples.
- [Examples](examples/): a contract upgrade, the same change on several chains, and an
  approve-and-deposit batch, as Transaction Builder files.

## The safe CLI

`safe` proposes transactions, registers delegates and reads the state of a Safe on each chain.
`safe --help` lists its commands, and `safe manifest` prints them as JSON. Its npm package is not
published yet. From a checkout:

```sh
npm ci && npm run build
node dist/safe.mjs --help
```

`npm run build` bundles the CLI and its dependencies into one file, `dist/safe.mjs`. The file
ends with the license text of each bundled package. To install it as the command `safe`, run
`npm pack` and `npm install --global <the .tgz file>`. This build sends the User-Agent
`safe-cli/<version> (+https://github.com/safe-global/safe-agent-skills)`.

### safe init

`safe init` saves the API key and an optional default Safe in
`$XDG_CONFIG_HOME/safe-cli/config.json` (else `~/.config/safe-cli/config.json`), with mode 0600.
In a terminal it asks for the key, hidden (empty keeps the saved key), and for the Safe. Without
prompts, each flag sets one field and the other field keeps its saved value. `--api-key-stdin`
reads the first line of stdin, and waits for it at most 10 seconds:

```sh
printf '%s\n' "$KEY" | safe init --api-key-stdin --safe <address>
```

`SAFE_API_KEY` overrides the saved key. The CLI stores no default chain, because a Safe can have
the same address on several chains: each command that writes needs `--chain` or `--chains`, and
its `--safe`. Only the commands that do not write use the default Safe. A saved config changes
only after a confirmation or with `--yes`; both show what changes. A saved config that other
users can open keeps its fields and gets mode 0600; a saved config that is not valid is replaced.

## Skills

| Skill | Use it to |
|---|---|
| [read-safe-state](skills/read-safe-state/SKILL.md) | Read owners, threshold, nonce, balances, history, the pending queue and the Safes of an owner. |
| [decode-and-explain](skills/decode-and-explain/SKILL.md) | Decode calldata, explain its effect and estimate `safeTxGas`. |
| [register-delegate](skills/register-delegate/SKILL.md) | Create a local delegate key, have an owner register it for one Safe, on one chain or on every chain, and remove it. |
| [propose-transaction](skills/propose-transaction/SKILL.md) | Propose a transaction as the delegate, with a summary of what is proposed (`--dry-run` proposes nothing); owners confirm and execute it in Safe{Wallet}. |

Each skill is a folder `skills/<name>/`. Edit only its `SKILL.md`. `npm run skills` writes the
other files of each folder from the files at the root: `safe.mjs` (the CLI bundle),
`scripts/safe-api.sh`, this README and the license. After you change one of these files or the
CLI, run `npm run skills` and commit the result. CI fails when a skill folder is not up to date.

Every release has an `index.json` that lists the skills in the
[Agent Skills discovery](https://github.com/cloudflare/agent-skills-discovery-rfc) format
(v0.2.0, the format of `https://agents.ramp.com/.well-known/agent-skills/index.json`). The one
of the latest release is at
`https://github.com/safe-global/safe-agent-skills/releases/latest/download/index.json`. Each
skill also ships as a `.tar.gz` archive that holds the files of its folder `skills/<name>/`:
`SKILL.md`, the CLI as `safe.mjs`, `scripts/safe-api.sh`, this README and the license. Its
`safe.mjs` is the same bundle, built to send the User-Agent `safe-agent-skill/1.0`, and it runs
with `node safe.mjs` with no install. The digest in the index covers all the code of a skill.
The `url` values are absolute links to the archives of the same release, so the index stays
valid when it is hosted elsewhere, for example at `/.well-known/agent-skills/index.json`.

After `npm ci`, `node scripts/pack.ts` writes the skill folders as `npm run skills` does. Then
it builds the archives from these folders and the index into `dist/`, with the same bytes on
every run. The index is not a file in this repository: it is built from the skills and from
`version` in `package.json`, so it always matches the archives next to it.

To release:

1. Merge a pull request that bumps `version` (`npm version <version> --no-git-tag-version`).
2. Run the "Draft release" workflow on `main`. It builds the archives and the index and drafts the
   release `v<version>` on that commit. It stops when that tag exists.
3. Publish the draft. GitHub then creates the tag.

Do not push a release tag by hand.

## Calling the API

`scripts/safe-api.sh` makes the API calls of the read skills. Every request sends the User-Agent
`safe-agent-skill/1.0 (+https://github.com/safe-global/safe-agent-skills)`, as the CLI of the
skill archives does. Safe counts agent adoption by these strings: do not change them, and do not
rename this repository.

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
  processes do not share this pacing, and parallel `safe tx propose` runs can pick the same
  nonce.
- GET retries on 429, 502, 503, 504 and connection errors. Other methods retry only on 429.
  A 429 whose body names the monthly quota is never retried: the quota resets only on the date
  in the body. A request makes at most 3 attempts, with exponential backoff and jitter. The
  script waits for `Retry-After` up to 30 seconds. A longer one ends the retries: a 429 then
  exits 3, and a 502, 503 or 504 exits 5.
- `SAFE_AGENT_SKILL_TEST=1` marks test traffic, for the script and for the CLI. The User-Agent
  then ends with a `test` comment:
  `safe-agent-skill/1.0 (+https://github.com/safe-global/safe-agent-skills; test)`. The CLI also
  adds `-test` to `originName` and to `declared.appName`. Set it for every test request, so that
  Safe can leave test traffic out of the adoption counts. Never set it for real use.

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

Lens (chain ID 232) is in the Safe docs list, but the Safe Config Service does not list it and
the hosted API does not serve it, so it is left out.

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
  replace the `origin` JSON of the Transaction Service. The CLI sets `originName` to its name
  (`safe-agent-skill/1.0` in the skill archives, `safe-cli/<version>` in the npm build),
  `originUrl` to the URL of this repository and `notes` to the note.
  Safe{Wallet} shows the note to the owners. The fields are public: anyone who knows the Safe
  address can read them through the API, also after the transaction is executed.

## Checks

`npm ci` (or `npm install`) runs `scripts/hooks.sh`, which sets `core.hooksPath` to `.githooks`
at the root of a git checkout. The setting is in the config of the clone, so it applies to all
worktrees of the clone. The script keeps a `core.hooksPath` that is already set to another
directory and prints how to change it. It warns when the hooks directory of the clone holds
hooks that stop running. The hooks change no file:

- `pre-commit`: the type check, ESLint on the staged `.ts` and `.mjs` files, and shellcheck on
  the staged shell files. These checks read the working tree, so the hook refuses the commit
  when a `.ts`, `.mjs`, `.json`, `scripts/*.sh` or `.githooks/*` file has unstaged changes, or
  when an untracked `.ts` or `.mjs` file exists that the `.gitignore` files do not ignore
  (`.git/info/exclude` and a personal excludes file do not hide it). Stage the changes or put
  them aside (`git stash push --keep-index`), and add or remove the untracked files. After an
  ESLint error, `npm run lint:fix` fixes the style errors that ESLint can fix.
- `commit-msg`: a conventional commit subject (`type(scope): subject`, `!` before the colon for
  a breaking change) of 72 characters or fewer, counted with node. The subjects that git writes
  pass: a `Merge ` subject while a merge is in progress, and `Squashed commit of the
  following:`. After `fixup! `, `squash! ` and `amend! `, the rest of the subject must pass; a
  rest that starts with `Merge ` passes. Inside `Revert "..."` and `Reapply "..."`, the quoted
  subject must pass, with no length limit.

The hooks do not run the tests. CI runs every check. To run one by hand:

```sh
npm test            # the tests
npm run typecheck   # tsc --noEmit
npm run lint        # ESLint (a reason on each eslint-disable), shellcheck, knip (dead code)
```

## License

[MIT](LICENSE)
