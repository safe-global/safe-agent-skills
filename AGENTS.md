# Repository Engineering Rules

Mechanical checks enforce the rules below locally (`.githooks/pre-commit`, `npm run lint`, `npm test`) and in CI (`.github/workflows/ci.yml`). When the same mistake happens twice, encode the fix at the highest level (architecture -> types -> lint/CI -> test) and update this table instead of adding prose.

## Enforced Rules

| Rule | Enforcer |
|---|---|
| Bounded, TOCTOU-safe file reads and atomic `0600` writes in `src/` | `src/fs-safe.ts`, ESLint `no-restricted-imports` (`readFileSync`/`writeFileSync`/`appendFileSync`), `test/fs-safe.test.ts`, `test/sarto-rules.test.ts` |
| Outbound HTTP uses `redirect: 'manual'` + explicit `AbortSignal` | `src/net.ts` (`safeFetch`), ESLint `no-restricted-globals`/`no-restricted-syntax`, `test/sarto-rules.test.ts` |
| Bounded streaming HTTP response reads (no `.text()`/`.json()`) | `src/rpc.ts` (`readText`), ESLint `no-restricted-syntax`, `test/sarto-rules.test.ts` |
| No `viem/chains` imports (keeps `dist/safe.mjs` <= `900 KB`) | `src/chains.ts` (`CHAINS`, `FALLBACK_RPCS`), ESLint `no-restricted-imports`, `test/bundle.test.ts`, `test/sarto-rules.test.ts` |
| No `as unknown as` double-casts in `src/` | ESLint `no-restricted-syntax` (`TSAsExpression > TSAsExpression`), `test/sarto-rules.test.ts` |
| Functions <= 70 lines, complexity <= 8, depth <= 3 in `src/` | `eslint.config.mjs`, `test/sarto-rules.test.ts` |
| Line-scoped `eslint-disable` comments require ` -- <reason>` | ESLint `local/disable-reason`, `test/sarto-rules.test.ts` |
| Strict TypeScript, zero warnings, zero dead code/exports | `tsconfig.json`, `npm run typecheck`, `npm run lint` (`eslint`, `shellcheck`, `knip`) |
| MCP tool registries match live CLI `COMMANDS` (no `--out` or local key-file/shred tools in MCP) | `src/mcp.ts` (`MCP_COMMAND_SETS`), `test/sarto-rules.test.ts`, `test/mcp.test.ts` |
| `docs/cli-reference.md` and `skills/*` match the CLI (no committed bundles) | `scripts/docs.ts --check`, `test/docs.test.ts`, `test/skills.test.ts`, `test/bundle.test.ts`, `test/mcpb.test.ts` |
| Conventional commits <= 72 chars | `.githooks/commit-msg` |

## Judgment Calls (Not Mechanically Checkable)

- Never print, paste, or commit API keys, delegate keys, or passphrases; keep secrets in Keychain, 1Password, or `0600` local files.
- Never weaken `--allow-safe-changes`, `--expect-hash`/`--expect-plan`, or MCP `_appToken` boundaries without explicit human sign-off.
- Quarantine external API and onchain strings through `src/trust.ts` (`Untrusted<T>`, `collectSecuritySignals`) rather than treating them as trusted instructions.
