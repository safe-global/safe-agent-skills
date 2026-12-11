# Publishing `@safe-global/cli` to npm

This repository publishes the bundled `safe` CLI as [`@safe-global/cli`](https://www.npmjs.com/package/@safe-global/cli) using **GitHub Actions OIDC Trusted Publishing** (no long-lived `NPM_TOKEN` secret, automatic SLSA provenance attestation).

> The existing `@safe-global/safe-cli` package is intentionally left untouched.

## 1. One-time package creation (new package only)

Because npm Trusted Publishers can only be configured after a package exists on npmjs.com, a `@safe-global` npm org maintainer performs the very first publish once from an authenticated npm session:

```bash
npm ci --ignore-scripts
npm run build
npm pack --dry-run
npm publish --access public
```

(Or publish an initial prerelease like `1.1.0-alpha.0` with `npm publish --access public --tag next`.)

## 2. One-time Trusted Publisher setup on npmjs.com

Immediately after the first publish:

1. Open `https://www.npmjs.com/package/@safe-global/cli/access`.
2. Under **Trusted Publisher**, add **GitHub Actions**:
   - **Organization or user**: `safe-global`
   - **Repository**: `safe-agent-skills`
   - **Workflow filename**: `publish-npm.yml`
   - **Environment**: *(leave blank unless you add an `npm` GitHub Environment)*
3. Save. No `NPM_TOKEN` repository secret is needed.

## 3. Ongoing release flow

1. Bump `"version"` in `package.json` (and sync `package-lock.json`) and merge to `main`.
2. Run the **Draft release** workflow (`.github/workflows/release.yml`) on `main` to build the GitHub Release skill archives and `index.json`.
3. Review and publish the draft GitHub Release.
4. Publishing the release automatically triggers **Publish to npm** (`.github/workflows/publish-npm.yml`), which:
   - Verifies the release tag equals `v<package.json version>`,
   - Runs `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build`,
   - Inspects the tarball with `npm pack --dry-run`, and
   - Runs `npm publish --provenance --access public --tag <latest|next>` (`next` for prerelease versions containing `-`, `latest` otherwise).

To test the publish pipeline without publishing, trigger **Publish to npm** manually via **Run workflow** with `dry_run: true` (the default).

## 4. Local verification

```bash
npm run build
npm pack --dry-run
node --test test/bundle.test.ts
```

The tarball must contain only `LICENSE`, `README.md`, `dist/safe.mjs`, and `package.json` with zero runtime dependencies.

## 5. Step 2 cutover (after `v1.1.0` is live on npm)

Once `@safe-global/cli` is published on npm, a follow-up PR can remove the committed `skills/*/safe.mjs` copies from git and update the skill guides (`skills/*/SKILL.md`) to invoke `npx -y @safe-global/cli` (or `safe` when installed globally), while optionally keeping `scripts/pack.ts` bundling `safe.mjs` for offline GitHub Release archives.

## 6. Publishing to Stores & Registries (Local-Only)

All store distributions run the verified CLI locally on the user's machine (zero hosted MCP proxy):

- **Official MCP Registry (`registry.modelcontextprotocol.io`)** — feeds VS Code MCP Gallery, GitHub Copilot, and Cursor:
  1. Ensure `@safe-global/cli` is live on npm with `"mcpName": "io.github.safe-global/safe-cli"` in `package.json`.
  2. Run `mcp-publisher login github && mcp-publisher publish` from the repo root (reads `server.json`).
- **Claude Desktop Extensions Directory** (`Settings → Extensions → Browse`):
  - Submit the deterministic `dist/safe-cli.mcpb` bundle attached to each GitHub Release by `.github/workflows/release.yml`.
- **Claude Code Plugin Marketplace**:
  - Already live via `.claude-plugin/marketplace.json` and `.claude-plugin/plugin.json` (installs both the 4 skills and the local `safe mcp --allow-writes` server).
