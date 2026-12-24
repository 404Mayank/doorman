# doorman

A Claude Code mod (a plugin with a hooks module) that lets Claude run `sudo` only after the user approves each command, with the password typed into a pane inside Claude Code and never shown to the model. It must install and work with no setup, and it targets Linux only, and Claude Code's command-line app only (the desktop app and VS Code may come later).

**Docs:** [docs/DOCS.md](docs/DOCS.md) has indexes by task and by doc, plus the current state. Read it before exploring.
**Gotchas:** [docs/gotchas.md](docs/gotchas.md) covers verified sudo and mod-API behavior. Read it before designing or building.

- Write doorman from scratch. cc-askpass is a reference only: borrow an idea or snippet only when it is genuinely the best fit, never as a shortcut ([conventions](docs/conventions.md)).
- Check each design decision and method against the Claude Code docs (the mod types file and `reference.md`), and mark anything not checked as **(unverified)**.
- Check with `claude plugin validate --strict .`, `claude plugin test .`, `npx -y -p typescript tsc -p .` and `sh tests/shell/run.sh`, then try the change in tmux with a fake `sudo` first in `PATH`. Leave the containers (`sh tests/e2e/run.sh`) to CI for small changes (user, 2026-12-22). Never run a real sudo or use a real password while testing.
- Nothing may require root or system changes to install. No macOS or Windows code paths.

Before changing a feature, read what the docs say it's for, how it should behave and what was tried. Build for that intent, and say so if the request conflicts with it.

Keep docs current in the same change as the code, when something they say changes or is worth keeping. Condense a finished feature's working docs into its spec. Load the `project-docs` skill before editing docs, and tell agents you brief to do the same. If you don't have it, read `SKILL.md` in [404Mayank/project-docs](https://github.com/404Mayank/project-docs).
