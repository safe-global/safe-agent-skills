# Safe{Labs} CLI & Agent Skills — Feature Overview

`safe-agent-skills` ships a **100% local-only** Safe smart account CLI, MCP 2.0 server, interactive Safe{Labs} chat UI, and 4 official Agent Skills — **24 focused commands** and **zero new runtime npm dependencies**.

## Core Security Boundary

- **100% local execution**: no hosted MCP proxy sits between your machine and Safe{Wallet}. All ABI decoding, `MultiSendCallOnly` packing, simulation, and EIP-712 hashing run locally.
- **Multisig owners remain the execution gate**: a Safe proposer (delegate) can only stage a **0-signature draft** in the Safe{Wallet} queue. It can never sign as an owner, move funds, or execute transactions onchain.
- **Zero secrets in chat**: API keys and proposer private keys stay in macOS Keychain, 1Password, encrypted local keystores, or `0600` config files.

---

## 1. Native MCP 2.0 Server & Official Safe{Labs} Interactive Chat UI

- **Local stdio MCP 2.0 server (`safe mcp`)**:
  - Protocol version negotiation (`2025-06-18` with backward compatibility to `2024-11-05`).
  - Non-blocking concurrent stdio request handling (up to 16 in-flight requests).
  - Curated primary tool surface (`--all-tools` optional) with standard MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
  - Built-in `initialize` `instructions` for autonomous proposing of 0-signature multisig drafts (pauses only if simulation fails, Safe-change protection triggers, or `securitySignals` flags untrusted text).
- **Interactive MCP Apps UI (`ui://safe/tx-review`)**:
  - Styled with the official **Safe{Labs} Design System** (light/dark CSS custom properties, `#7ffab7` mint for fills/lines only, `#0a0a0a` text on mint, `0px` corners, official 3-path Safe mark, zero external CDNs).
  - **3-step In-Chat Onboarding Wizard (`safe_onboard`)**: Safe API key setup → Safe discovery/selection → vault-backed proposer key generation + Safe{Wallet} Settings deep link, with full back-navigation across views.
  - **Rich Review Cards**: Safe Brief, Queue, CoW Swap (sell → quoted/min buy, partner fee, slippage, `orderUid`, CoW Explorer), and TX Review cards with decoded calls, risk/simulation badges, quarantined untrusted notes + prompt-injection alert banner, copyable hardware-wallet `domainHash` / `messageHash` / `safeTxHash`, **Open in Safe{Wallet}** deep links, and an app-only **Confirm & Propose** button pinned to `--expect-hash` (TOCTOU-safe).
  - **Side-pane & Global Dashboard (`safe_review_dashboard`)** for MCP Apps hosts.
- **MCP Resources (`safe://...`)**:
  - Static resources: `safe://status`, `safe://auth`, `safe://fleet`.
  - Dynamic templates: `safe://{chain}/{safe}/brief`, `safe://{chain}/{safe}/queue`, `safe://{chain}/{safe}/balances`.
- **MCP Workflow Prompts**: `onboard`, `review-queue`, `prepare-transfer`, `audit-governance`, and `verify-hardware-tx`.

---

## 2. Zero-Leak Vaults, Onboarding, & Security Hardening

- **Proposer Key Vaults**:
  - **macOS Keychain** (`--key-keychain <name>` under service `safe-cli-proposer`).
  - **1Password** (`--key-ref op://<vault>/<item>/<field>` via the `op` CLI).
  - **Encrypted local keystore** (`scrypt` + `AES-256-GCM` with address-bound AAD, `--key-file`, `--passphrase-stdin`).
  - **`safe proposer key-migrate`**: upgrades legacy plaintext key files into a vault or encrypted keystore.
- **Zero-Leak API Key Onboarding**:
  - **In-chat `safe_onboard`**: verifies the key live against `/api/v1/about/` and stores it in macOS Keychain, 1Password, or `0600` config.
  - **`safe init --from-clipboard`**: reads, validates, saves, and immediately clears the OS clipboard.
  - **`safe init --api-key-keychain` / `--api-key-ref`**: stores non-secret vault pointers in `auth.json`.
  - **`safe auth status [--check-quota]`**: reports storage source and remaining quota without ever printing the key.
- **Compile-Time Trust Boundary & Prompt-Injection Scanner (`src/trust.ts`)**:
  - Branded `Untrusted<T>` taint tracking and trust-partitioned `{ trusted, untrusted, securitySignals }` envelopes.
  - Deterministic scanner flagging prompt-injection payloads in external API/onchain strings (`notes`, token symbols, contract names, `originName`, revert strings).
- **Core Runtime Architecture**: single-owner bounded file I/O (`src/fs-safe.ts`) and hardened outbound HTTP (`src/net.ts`), `AsyncLocalStorage`-isolated request metadata (`src/identity.ts`), concurrent-safe config reloads for long-lived MCP servers, and machine-actionable `CliError` metadata (`retryable`, `fixCommand`).

---

## 3. Swaps, Transaction Builders, Verification, & Simulation

- **Autonomous CoW Protocol Swap (`safe tx swap` / `safe_tx_swap`)**:
  - Embeds Safe's official `appCode` (`"Safe Wallet Swaps"`, `version: "1.3.0"`) and `partnerFee` (`35` bps → `0xE344241493D573428076c022835856a221dB3E26`).
  - Verifies `GPv2Settlement.vaultRelayer()`, `domainSeparator()`, Safe balance, and ERC-20 allowance directly onchain.
  - Packs exact `approve` (only when allowance is insufficient) + `setPreSignature(orderUid, true)` into `MultiSendCallOnly` (`delegatecall: true`).
  - Fail-fast key check and full `TX_PROPOSE` dry-run pre-flight **before** posting the `presign` order to CoW `/api/v1/orders` (zero orphaned orders), then proposes directly to the Safe Queue Service (supports `--dry-run`, `--out`, and all vault key flags).
- **Transaction Builders & Verification**:
  - `safe tx transfer`: native or ERC-20 transfers and CSV/JSON batch payouts with onchain decimals and balance checks.
  - `safe tx build`: packs Transaction Builder JSON calls into `MultiSendCallOnly`.
  - `safe tx owner`: owner/threshold changes built from live onchain state.
  - `safe tx verify`: independently computes `domainHash`, `messageHash`, and `safeTxHash` (supports both L1 and L2 version labels such as `1.4.1+L2` and `1.3.0+L2`, Safe{Wallet} URL parsing, and `--expect-*` assertions).
  - `safe tx decode`: ABI calldata decoding with structural risk and Safe-change warnings.
  - `safe tx simulate`: local `SimulateTxAccessor` simulation against live chain state, with optional `--diff` (`eth_simulateV1` asset-delta, approval, and Safe governance event decoding + graceful fallback).

---

## 4. Zero-npm Distribution & Cross-Agent Packaging

- **1-Click Claude Desktop Extension (`safe-cli.mcpb`)**: reproducible zero-dependency `.mcpb` (`manifest_version: "0.3"`) with Safe{Labs} icon, `user_config.api_key`, and bundled local Node server (`npm run mcpb`).
- **Zero-npm GitHub Releases (`.github/workflows/release.yml`)**: builds and attaches `safe-cli.mcpb`, `safe.mjs`, `SHA256SUMS`, `server.json` (`registryType: "mcpb"` + exact `fileSha256` for the Official MCP Registry), standalone `install.sh`, 4 skill `.tar.gz` archives, and `index.json`.
- **Standalone 1-Line Installer (`scripts/install.sh`)**: downloads and SHA-256-verifies directly from GitHub Releases (no `git clone`, no `npm ci`, no npm publish) for `claude-desktop`, `claude`, `antigravity`, `codex`, `omp`, or `all`, plus `--mcpb` mode.
- **Claude Code Plugin (`.claude-plugin/plugin.json`)**: `/plugin install safe@safe-agent-skills` wires the 4 official skills and the local `safe mcp --allow-writes` server.
- **Optional npm Publishing (`@safe-global/cli`)**: OIDC Trusted Publishing workflow (`.github/workflows/publish-npm.yml`) with SLSA provenance.

---

## Command Reference (24 Commands)

See [CLI Reference](cli-reference.md) for full `--help` output and exit codes.

| Category | Commands |
|---|---|
| **Auth & Setup** | `init`, `auth status`, `manifest`, `mcp` |
| **Proposers & Vaults** | `proposer new-key`, `proposer key-migrate`, `proposer typed-data`, `proposer add`, `proposer list`, `proposer remove` |
| **Swaps & Proposals** | `tx swap`, `tx propose`, `tx transfer`, `tx build`, `tx owner` |
| **Verification & Decoding** | `tx verify`, `tx decode`, `tx simulate` |
| **Read & Fleet Ops** | `brief`, `status`, `queue`, `balances`, `owner safes`, `export setup` |
