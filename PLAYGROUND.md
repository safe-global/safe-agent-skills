# Try the Safe agent skills

This branch holds the skills before their release. Test them as a new user: you need nothing
from the Safe team.

## What you need

- An AI agent that reads skills: Claude Code, Codex, Cursor, Antigravity or another one.
- Node.js 24 or later. Your agent can check it for you.
- A browser wallet (MetaMask, Rabby or another one) with a little Sepolia ETH from a faucet.

## Steps

1. Create an API key: sign in at https://developer.safe.global, and create a key in API Keys.
2. If you have no Safe on Sepolia: open https://app.safe.global, connect your wallet, select
   Sepolia, and create a Safe with your wallet as the owner. Pay for the creation now, not
   later: the skills need a deployed Safe.
3. Install the skills in a new folder, and give them the key:

   ```sh
   mkdir safe-playground && cd safe-playground
   npx skills add https://github.com/safe-global/safe-agent-skills/tree/testing
   export SAFE_API_KEY=<your key>
   ```

   The installer asks for which agents to install. Claude Code can use the plugin instead:
   `/plugin marketplace add safe-global/safe-agent-skills@testing`, then
   `/plugin install safe@safe-agent-skills`.

4. Start your agent in the same terminal and folder. A desktop app needs `SAFE_API_KEY` in its
   environment. Then ask the agent, for example:

   - "Show me my Safe 0x… on Sepolia."
   - "I want you to propose transactions to my Safe. Set it up." The agent makes a proposer
     key. You add its address in Safe{Wallet}: Settings, Setup, Proposers, Add proposer.
   - "Propose to send 0 ETH to my wallet on Sepolia, with the note 'First test'." Then confirm
     and execute it in Safe{Wallet}.
   - "Explain the pending transactions of my Safe."

The agent cannot sign as an owner or execute a transaction: you do that in Safe{Wallet}. After
the release, the same install works without `/tree/testing` and `@testing`.
