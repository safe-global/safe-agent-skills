# Publishing Safe CLI, `.mcpb`, and MCP Registry (Zero-npm First)

All primary distribution channels work **100% from GitHub Releases** with SHA-256 verification — no npm account or npm publish permissions are required.

## 1. GitHub Release (Primary — builds `.mcpb`, `safe.mjs`, `server.json`, `SHA256SUMS`, `install.sh`)

1. Bump `"version"` in `package.json` (and sync `package-lock.json`) and merge to `main`.
2. Run the **Draft release** workflow (`.github/workflows/release.yml`) on `main`.
3. Review the draft release `v<version>` — it automatically attaches:
   - `safe-cli.mcpb` (1-click Claude Desktop Extension)
   - `safe.mjs` (self-contained local CLI + MCP 2.0 server)
   - `SHA256SUMS` (SHA-256 digests for `safe.mjs` and `safe-cli.mcpb`)
   - `server.json` (MCP Registry manifest with `registryType: "mcpb"` and exact `fileSha256`)
   - `install.sh` (1-line SHA-256-verified terminal installer)
   - `*.tar.gz` + `index.json` (4 Agent Skill archives + discovery index)
4. Click **Publish release**.

Once published:
- **Claude Desktop** users can double-click `safe-cli.mcpb` directly.
- **Terminal / AI agents** can run `curl -fsSL https://github.com/safe-global/safe-agent-skills/releases/latest/download/install.sh | bash`.
- **Claude Code** users can run `/plugin marketplace add safe-global/safe-agent-skills` and `/plugin install safe@safe-agent-skills`.
- **Agent Skills** users can run `npx skills add safe-global/safe-agent-skills`.

## 2. Official MCP Registry (`registry.modelcontextprotocol.io` — Zero npm)

Feeds **VS Code MCP Gallery**, **GitHub Copilot**, and **Cursor** using GitHub OAuth only:

```bash
curl -fsSL https://github.com/safe-global/safe-agent-skills/releases/latest/download/server.json -o server.json
mcp-publisher login github
mcp-publisher publish
```

`server.json` uses `registryType: "mcpb"` pointing to the GitHub Release `safe-cli.mcpb` URL with its exact `fileSha256`.

## 3. Claude Desktop Extensions Directory

Submit the `safe-cli.mcpb` asset from the published GitHub Release to Anthropic's Desktop Extension Directory (`https://clau.de/desktop-extention-submission`) for in-app 1-click install and updates.

## 4. Optional: npm (`@safe-global/cli`) via OIDC Trusted Publishing

> The existing `@safe-global/safe-cli` package is intentionally left untouched.

If a `@safe-global` npm org maintainer later enables npm publishing:
1. Run one-time bootstrap publish: `npm ci --ignore-scripts && npm run build && npm publish --access public`.
2. Configure Trusted Publisher on `https://www.npmjs.com/package/@safe-global/cli/access` for `safe-global/safe-agent-skills` workflow `publish-npm.yml`.
3. Future GitHub Releases will also auto-publish `@safe-global/cli` with SLSA `--provenance`.
