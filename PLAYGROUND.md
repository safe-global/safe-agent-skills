# Try the Safe agent skills

You need an agent (Claude Code, Codex, Cursor or Antigravity) and the file `secrets.env` that you
received in a private message. Nothing else.

1. Get the playground:

   ```sh
   git clone -b testing https://github.com/safe-global/safe-agent-skills.git safe-playground
   cd safe-playground
   ```

2. Save the file `secrets.env` in the folder `safe-playground`. Git ignores it.
3. Start your agent in this folder, for example `claude`.
4. Ask it something, for example:

   - "What is the state of the test Safe on both chains?"
   - "Propose to send 0 ETH to 0x627cB68899c701dfbC626383A5483fd1A801D7fF on both chains, with
     the note 'Playground test'."

The agent finds the skills and the rules in this folder. It works on testnets only, with a test
Safe. Your proposals appear in the queue of the Safe in Safe{Wallet}:
https://app.safe.global/transactions/queue?safe=sep:0x49F2AB64a6741733B60d1d7a1417F0aD47A8CB5b

Proposals need Node.js 24 or later. The agent checks it and tells you if it is missing.
