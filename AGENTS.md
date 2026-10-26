# doorman

A Claude Code mod (a plugin with a hooks module) that lets Claude run `sudo` only after the user approves each command, with the password typed into a pane inside Claude Code and never shown to the model. It must install and work with no setup, and it targets Linux only.

**Docs:** [docs/DOCS.md](docs/DOCS.md) has indexes by task and by doc, plus the current state. Read it before exploring.
**Gotchas:** [docs/gotchas.md](docs/gotchas.md) covers verified sudo and mod-API behavior. Read it before designing or building.

- Write doorman from scratch. cc-askpass is a reference only: borrow an idea or snippet only when it is genuinely the best fit, never as a shortcut ([conventions](docs/conventions.md)).
- Check each design decision and method against the Claude Code docs (the mod types file and `reference.md`), and mark anything not checked as **(unverified)**.
- Nothing may require root or system changes to install. No macOS or Windows code paths.

Keep docs current: record decisions, project rules, fixes and state changes in the doc that owns each (see docs/DOCS.md), in the same change as the code. Where the `project-docs` skill is available, load it once per session, before changing code here or recording any of these.
