@AGENTS.md

## Claude Code
- Private project notes are one level up (`../`): read `../HANDOFF.md` and the "Now" entry of
  `../TASKS-allowance-vault.md` before starting work.
- Load the `solana-dev` skill for program, client or wallet work.
- Git: repo is https://github.com/pandaa880/allowance-vault (git-flow, PRs into `develop`, squash). Never commit to `main` or `develop`.
- **Delegation:** the main Claude session oversees and writes no code. Cheaper models build and fix from a written brief, in their own worktree, with a done-check; another model reviews. Mistakes go back to the model that made them. ADRs, design decisions and installs stay with the user and the main session. Anyone given a brief for a task does that task and does not delegate it again.
