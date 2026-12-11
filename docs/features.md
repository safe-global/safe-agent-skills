# Safe{Labs} CLI & Agent Skills — Feature Overview

`safe-agent-skills` ships a **100% local-only** Safe smart account CLI, MCP 2.0 server, interactive Safe{Labs} chat UI, and 4 official Agent Skills — **44 commands**, **zero new runtime npm dependencies**, and **428 unit tests**.

## Core Security Boundary

- **100% local execution**: no hosted MCP proxy sits between your machine and Safe{Wallet}. All ABI decoding, `MultiSendCallOnly` packing, simulation, policy enforcement, and EIP-712 hashing run locally.
- **Multisig owners remain the execution gate**: a Safe proposer (delegate) can only stage a **0-signature draft** in the Safe{Wallet} queue. It can never sign as an owner, move funds, or execute transactions onchain.
- **Zero secrets in chat**: API keys and proposer private keys stay in macOS Keychain, 1Password, encrypted local keystores, or `0600` config files via localhost-only (`127.0.0.1`) handoffs.

---

## 1. Native MCP 2.0 Server & Official Safe{Labs} Interactive Chat UI

- **Local stdio MCP 2.0 server (`safe mcp`)**:
  - Protocol version negotiation (`2025-06-18` with backward compatibility to `2024-11-05`).
  - Non-blocking concurrent stdio request handling (up to 16 in-flight requests so long onboarding flows never stall `ping` or `resources/read`).
  - Curated primary tool surface (`--all-tools` optional) with standard MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
  - Built-in `initialize` `instructions` for autonomous proposing of 0-signature multisig drafts (no babysitting unless `policy.yaml` requires an `ApprovalToken`, simulation fails, Safe-change protection triggers, or `securitySignals` flags untrusted text).
- **Interactive MCP Apps UI (`ui://safe/tx-review`)**:
  - Styled with the official **Safe{Labs} Design System** (light/dark CSS custom properties, `#7ffab7` mint for fills/lines only, `#0a0a0a` text on mint, `0px` corners, official 3-path Safe mark, zero external CDNs).
  - **3-step In-Chat Onboarding Wizard (`safe_onboard`)**: Safe API key setup → Safe discovery/selection → vault-backed proposer setup, with full back-navigation across views.
  - **Rich Review Cards**: Safe Brief, Queue, CoW Swap (sell → quoted/min buy, partner fee, slippage, `orderUid`, CoW Explorer), and TX Review cards with decoded calls, risk/policy/simulation badges, quarantined untrusted notes + prompt-injection alert banner, copyable hardware-wallet `domainHash` / `messageHash` / `safeTxHash`, **Open in Safe{Wallet}** deep links, and an app-only **Confirm & Propose** button pinned to `--expect-hash` (TOCTOU-safe).
  - **Side-pane & Global Dashboard (`safe_review_dashboard`)** for MCP Apps hosts.
- **MCP Resources (`safe://...`)**:
  - Static resources: `safe://status`, `safe://auth`, `safe://fleet`, `safe://profiles`, `safe://labels`, `safe://policy`.
  - Dynamic templates: `safe://{chain}/{safe}/brief`, `safe://{chain}/{safe}/queue`, `safe://{chain}/{safe}/balances`.
- **MCP Workflow Prompts**: `review-queue`, `prepare-transfer`, `audit-governance`, `verify-hardware-tx`, and `incident-pause`.

---

## 2. Zero-Leak Vaults, Onboarding, & Security Hardening

- **Proposer Key Vaults**:
  - **macOS Keychain** (`--key-keychain <name>` under service `safe-cli-proposer`).
  - **1Password** (`--key-ref op://<vault>/<item>/<field>` via the `op` CLI).
  - **Encrypted local keystore** (`scrypt` + `AES-256-GCM` with address-bound AAD, `--key-file`, `--passphrase-stdin`).
  - **`safe proposer key-migrate`**: upgrades legacy plaintext key files into a vault or encrypted keystore.
- **Zero-Leak API Key Onboarding**:
  - **`safe init --web` / `safe_auth_setup`**: starts an ephemeral `127.0.0.1`-only HTTP server with CSRF protection and a 120s timeout, verifies the key live against `/api/v1/about/`, saves to macOS Keychain, 1Password, or `0600` config, and returns only verification status + quota.
  - **`safe init --from-clipboard`**: reads, validates, saves, and immediately clears the OS clipboard.
  - **`safe auth status [--check-quota]`**: reports storage source and remaining quota without ever printing the key.
- **Guided Proposer Setup (`safe proposer setup` / `safe_proposer_setup`)**: localhost browser wizard that creates a vault-backed proposer key and opens your browser wallet to sign the EIP-712 proposer authorization.
- **Compile-Time Trust Boundary & Prompt-Injection Scanner (`src/trust.ts`)**:
  - Branded `Untrusted<T>` taint tracking and trust-partitioned `{ trusted, untrusted, securitySignals }` envelopes.
  - Deterministic scanner flagging prompt-injection payloads in external API/onchain strings (`notes`, token symbols, contract names, `originName`, revert strings) such as override directives and CLI flag injection.
- **Optional Human Approval Gate (`ApprovalToken`)**: local HMAC-SHA256-signed, single-use, short-lived tokens bound to `{ safeTxHash, chainId, safe, policyDigest, nonce, expiresAt }` minted via human TTY `safe tx approve-plan` and enforced via `requireApprovalToken: true` in `policy.yaml`.
- **Local Policy Engine (`safe policy check` + `policy.yaml`)**: allowlists/denylists, ETH/token value caps, delegatecall and Safe-change rules, and optional `ApprovalToken` enforcement.
- **Core Runtime Architecture**: explicit `Ports` struct, `DomainResult<T, E>`, concurrent-safe config/profile/label reloads for long-lived MCP servers, and machine-actionable `CliError` metadata (`retryable`, `fixCommand`).

---

## 3. Swaps, Transaction Builders, Verification, & Simulation

- **Autonomous CoW Protocol Swap (`safe tx swap` / `safe_tx_swap`)**:
  - Embeds Safe's official `appCode` (`"Safe Wallet Swaps"`, `version: "1.3.0"`) and `partnerFee` (`35` bps → `0xE344241493D573428076c022835856a221dB3E26`).
  - Verifies `GPv2Settlement.vaultRelayer()`, `domainSeparator()`, Safe balance, and ERC-20 allowance directly onchain.
  - Packs exact `approve` (only when allowance is insufficient) + `setPreSignature(orderUid, true)` into `MultiSendCallOnly` (`delegatecall: true`).
  - Fail-fast key check and full `TX_PROPOSE` dry-run pre-flight **before** posting the `presign` order to CoW `/api/v1/orders` (zero orphaned orders), then proposes directly to the Safe Queue Service (supports `--dry-run`, `--out`, and all vault key flags).
- **Transaction Builders**:
  - `safe tx transfer`: native or ERC-20 transfers and CSV/JSON batch payouts with onchain decimals and balance checks.
  - `safe tx build`: packs Transaction Builder JSON calls into `MultiSendCallOnly`.
  - `safe tx owner`, `safe tx module`, `safe tx guard`, `safe tx fallback`: governance and security configuration changes built from live onchain state.
  - `safe tx reject`: 0-value self-call to cancel or replace a pending nonce.
  - `safe tx approve-hash`: parent-Safe `approveHash(bytes32)` call for nested Safe approvals.
- **Hardware-Wallet Verification, Decoding, & Simulation**:
  - `safe tx verify`: independently computes `domainHash`, `messageHash`, and `safeTxHash` (supports both L1 and L2 version labels such as `1.4.1+L2` and `1.3.0+L2`, Safe{Wallet} URL parsing, and `--expect-*` assertions).
  - `safe tx decode`: ABI calldata decoding with structural risk and Safe-change warnings.
  - `safe tx simulate`: local `SimulateTxAccessor` simulation against live chain state.

---

## 4. Composite Agent Workflows & Fleet Operations

- **`safe brief`**: single-turn, trust-partitioned snapshot combining deployed chains, balances, decoded pending queue, proposers, injection signals, and next actions.
- **`safe prepare`**: declarative JSON/YAML intent pipeline (build calls → check balances → pack `MultiSendCallOnly` → enforce `policy.yaml` → simulate → output dry-run `safeTxHash` + `planDigest`).
- **Account & Multi-Chain Ops**: `safe status`, `safe queue`, `safe balances`, `safe history`, `safe owner safes`, `safe messages` (EIP-1271 off-chain message hash verification), `safe export setup`, `safe setup verify`, and `safe setup sync` (reconcile drifted multi-chain Safe setups).
- **Local Address Book & Profiles**: `safe label set|remove|list` (trusted local labels kept separate from untrusted API metadata) and `safe profile add|use|remove|list`.

---

## 5. Zero-npm Distribution & Cross-Agent Packaging

- **1-Click Claude Desktop Extension (`safe-cli.mcpb`)**: reproducible zero-dependency `.mcpb` (`manifest_version: "0.3"`) with Safe{Labs} icon, `user_config.api_key`, and bundled local Node server (`npm run mcpb`).
- **Zero-npm GitHub Releases (`.github/workflows/release.yml`)**: automatically builds and attaches `safe-cli.mcpb`, `safe.mjs`, `SHA256SUMS`, `server.json` (`registryType: "mcpb"` + exact `fileSha256` for the Official MCP Registry), standalone `install.sh`, 4 skill `.tar.gz` archives, and `index.json`.
- **Standalone 1-Line Installer (`scripts/install.sh`)**: downloads and SHA-256-verifies directly from GitHub Releases (no `git clone`, no `npm ci`, no npm publish) for `claude-desktop`, `claude`, `antigravity`, `codex`, `omp`, or `all`, plus `--mcpb` mode.
- **Claude Code Plugin (`.claude-plugin/plugin.json`)**: `/plugin install safe@safe-agent-skills` auto-wires both the 4 official skills and the local `safe mcp --allow-writes` server via `${CLAUDE_PLUGIN_ROOT}`.
- **Optional npm Publishing (`@safe-global/cli`)**: OIDC Trusted Publishing workflow (`.github/workflows/publish-npm.yml`) with SLSA provenance (leaving `@safe-global/safe-cli` untouched) whenever npm org publishing is enabled.

---

## Command Reference (44 Commands)

| Category | Commands |
|---|---|
| **Auth & Setup** | `init`, `auth status`, `manifest`, `mcp` |
| **Proposers & Vaults** | `proposer new-key`, `proposer key-migrate`, `proposer typed-data`, `proposer add`, `proposer list`, `proposer remove`, `proposer setup` |
| **Swaps & Proposals** | `tx swap`, `tx propose`, `tx approve-plan`, `prepare`, `policy check` |
| **Transaction Builders** | `tx transfer`, `tx build`, `tx owner`, `tx module`, `tx guard`, `tx fallback`, `tx reject`, `tx approve-hash` |
| **Verification & Decoding** | `tx verify`, `tx decode`, `tx simulate`, `messages` |
| **Read & Fleet Ops** | `brief`, `status`, `queue`, `balances`, `history`, `owner safes`, `export setup`, `setup verify`, `setup sync` |
| **Local Labels & Profiles** | `label set`, `label remove`, `label list`, `profile add`, `profile use`, `profile remove`, `profile list` |
