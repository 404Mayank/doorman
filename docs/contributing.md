# Contributing

## Load it

```sh
git clone https://github.com/404Mayank/doorman.git
cd doorman
claude --plugin-dir .
```

Don't type your real password into a build you are changing. Password flows are tested in containers, with a throwaway user (`tests/e2e/`).

## Checks

Run from the repo root.

| Command | What it checks | Needs |
|:---|:---|:---|
| `claude plugin validate .` | The manifests and the hooks, as Claude Code loads them | |
| `claude plugin test .` | The unit and hook tests | |
| `sh tests/shell/run.sh` | The scripts in `bin/`, with a fake sudo | |
| `npx -y -p typescript tsc -p .` | Types | `.claude-plugin/types/`, written once Claude Code has loaded the mod |
| `sh tests/e2e/run.sh` | Real Claude Code, sudo and PAM on Ubuntu, Fedora and Arch | Docker, and the network the first time |

GitHub Actions runs these on each push and pull request: `ci.yml` all but the containers, `e2e.yml` the containers when the code changes. A push to `main` with a new `version` in `.claude-plugin/plugin.json` is tagged and released.

## Docs

Start at [DOCS.md](DOCS.md): it indexes the spec, the decisions and the verified platform behaviour, and says what is still open. [AGENTS.md](../AGENTS.md) has the project's rules.
