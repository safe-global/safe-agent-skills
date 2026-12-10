# Safe skills playground

This branch is a playground. The user tests the Safe agent skills on testnets. Follow these
rules in this repository.

## The skills

The four skills are in `.claude/skills/` (Claude Code) and in `.agents/skills/` (Antigravity,
Codex and other agents): read-safe-state, decode-and-explain, register-delegate and
propose-transaction. Each skill folder holds its CLI `safe.mjs` and `scripts/safe-api.sh`. Run
them from the folder of the skill, as its `SKILL.md` says.

## Before the first command

1. The user saved a file `secrets.env` at the root of this repository. It sets `SAFE_API_KEY`,
   `SAFE_DELEGATE_PRIVATE_KEY` and `SAFE_AGENT_SKILL_TEST=1`. If the file is not there, stop and
   ask the user to save the file that they received.
2. Load it in each shell command that runs a skill script, for example:

   ```sh
   set -a; . "$(git rev-parse --show-toplevel)/secrets.env"; set +a
   cd "$(git rev-parse --show-toplevel)/.claude/skills/read-safe-state"
   node safe.mjs status --safe 0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b --chains sep,basesep
   ```

3. Never print a value of `secrets.env`, and never put a value in a command argument.
4. Run `node --version`. `safe.mjs` needs Node.js 24 or later. If Node.js is missing or older,
   tell the user and offer to install it (for example `brew install node@24`). Install nothing
   without the approval of the user. `scripts/safe-api.sh` needs bash, curl and jq.

## The test Safe

- Address `0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b`, on Sepolia (`sep`) and Base Sepolia
  (`basesep`). Threshold 1 of 1.
- The key in `SAFE_DELEGATE_PRIVATE_KEY` is a proposer of this Safe on every chain. It can
  propose. It cannot sign as an owner, confirm or execute.
- A proposal stays in the queue of the Safe until the owner confirms and executes it in
  Safe{Wallet}: https://app.safe.global/transactions/queue?safe=sep:0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b

## Rules

- Use only `sep` and `basesep`. Never use a mainnet chain.
- Keep `SAFE_AGENT_SKILL_TEST=1`. It marks each request as a test.
- Before you propose, do a dry run and show its summary to the user. Send only when the user
  says yes.
- Do not register or remove a proposer, and do not change the owners or the threshold, unless
  the user asks for it in words.

## Things to try

- "What is the state of the test Safe on both chains?"
- "Show the pending queue of the test Safe."
- "Propose to send 0 ETH to 0x627cB68899c701dfbC626383A5483fd1A801D7fF on both chains, with
  the note 'Playground test'."
- "Propose the batch in examples/approve-and-deposit on Sepolia." The folder `examples/` has
  three Transaction Builder files with a README each.
- "Add 0x000000000000000000000000000000000000dEaD as an owner." The CLI refuses an owner change
  without `--allow-safe-changes`; the skill asks the user first.
