# Conventions

> Source of truth for how work is done in this repo. Product decisions are in [decisions.md](./decisions.md); traps are in [gotchas.md](./gotchas.md).

## cc-askpass is a reference, not a base

[GoneTone/cc-askpass](https://github.com/GoneTone/cc-askpass) was looked at for comparison and didn't meet the user's needs. Design each part the cleanest way first. Then take an idea, approach or snippet from upstream only when it really is the best fit. Never copy a file wholesale or keep something because it already exists. Upstream code that is borrowed keeps its MIT notice (© 2026 GoneTone).

## Verify against the Claude Code docs

Check mod API usage and design decisions against the Claude Code docs wherever they cover them:
- `claude-code.d.ts` (in the skill's types folder) and `reference.md` in the plugin-authoring skill folder, which the engine writes when the skill loads;
- once a mod has loaded, the copy in `<mod>/.claude-plugin/types/`.

Where the docs don't settle a question, test it on the machine. Mark anything inferred as **(unverified)**, and turn it into a dated fact in [gotchas.md](./gotchas.md) once it is checked.
