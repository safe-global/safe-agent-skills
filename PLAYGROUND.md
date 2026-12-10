# Try the Safe agent skills

Give this page to your AI agent (Claude Code, Codex, Cursor or another one) in an empty folder,
and say: "Set me up with this page." Then answer its questions. You need a browser wallet
(MetaMask, Rabby or another one) with a little Sepolia ETH from a faucet.

## For the agent

Set up the Safe agent skills of the `testing` branch for this user, on Sepolia, then help the
user try them. Work in the current folder, do the steps in order, and tell the user what you do.

1. Run `node --version`. The skills need Node.js 24 or later, and their scripts need bash, curl
   and jq. If one is missing or too old, tell the user, and install it only after the user
   agrees.
2. Install the skills:

   ```sh
   npx -y skills add https://github.com/safe-global/safe-agent-skills/tree/testing --all
   ```

   The files go to `.agents/skills/`, with links for other agents such as `.claude/skills/`. Read
   the four `SKILL.md` files (read-safe-state, decode-and-explain, register-delegate,
   propose-transaction) and follow them, also when your agent loads new skills only at its next
   start. Run the commands of a skill from its folder.
3. Ask the user to sign in at https://developer.safe.global, create an API key, and paste it to
   you. Save it once, from a skill folder. The CLI and the scripts then read it:

   ```sh
   printf '%s\n' '<the key>' | node safe.mjs init --api-key-stdin
   ```

4. Ask the user for the address of their Safe on Sepolia (`sep`). A user with no Safe creates
   one at https://app.safe.global: connect the wallet, select Sepolia, and pay for the creation
   now, because the skills need a deployed Safe. Show the Safe with the read-safe-state skill.
5. Follow the register-delegate skill: create the proposer key, give the user its address, and
   let the user add it in Safe{Wallet} at https://app.safe.global (Settings, Setup, Proposers,
   Add proposer). A staging or preview build of Safe{Wallet} writes to other services, which
   the skills do not read. Check it with `proposer list`.
6. Offer a first proposal with the propose-transaction skill, for example 0 ETH to the wallet
   of the user. Make a dry run, show its summary, and send only when the user says yes. The user
   confirms and executes it in Safe{Wallet}.
7. Then let the user ask for more: explain the pending transactions, decode a transaction,
   propose a batch from the Transaction Builder files in
   https://github.com/safe-global/safe-agent-skills/tree/testing/examples, or make the same
   change on Sepolia and Base Sepolia (`basesep`).

Rules:

- Use only `sep` and `basesep`. Never use a mainnet chain.
- Put `SAFE_AGENT_SKILL_TEST=1` in each command: it marks the requests as tests.
- Never print the API key or the proposer key. Never ask for the private key of an owner: you
  cannot sign as an owner or execute.
