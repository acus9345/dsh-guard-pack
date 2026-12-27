# Changelog

All notable changes to this package are documented here. This project follows [Semantic Versioning](https://semver.org/).

## [0.1.3] - 2026-12-27

### Fixed
- Search patterns, `jq` filters and commit messages are no longer taken for files: `grep -rn "process.env" src`, `jq .key package.json` and `git commit -m "Read config from process.env"` were refused.
- Combined quiet flags such as `grep -qE` count as quiet, `grep -C 3 KEY .env` and `rg -L KEY .env` no longer do, and `awk -F= '{print $1}' .env` is allowed because it only shows names.
- Commands after `then`, `do`, `{` or `!`, inside PowerShell script blocks (`if (Test-Path .env) { Get-Content .env }`), and with `.env*` are checked.
- A variable inside single quotes is not expanded by the shell, so `echo '$API_KEY'` is allowed.

## [0.1.2] - 2026-12-07

### Fixed
- Allow dump-env name-only pipelines, analyze $(...)/backticks/wrappers/redirections/git/COPIERS/UPLOADERS/PowerShell env reads, and preserve downstream deny in ask mode.

## [0.1.1] - 2026-11-25

### Fixed
- Fix quiet-flag and cut -f1,2 pipeline bypasses, PowerShell env: reads, bash -lc, **/.aws/credentials matching, and glob/path normalization.

## [0.1.2] - 2026-12-07

### Fixed
- Allow dump-env name-only pipelines, analyze $(...)/backticks/wrappers/redirections/git/COPIERS/UPLOADERS/PowerShell env reads, and preserve downstream deny in ask mode.

## [0.1.0] - 2026-10-18

### Added

- Refuses reading secret files (`.env`, private keys, `.npmrc`, credentials...) with the read tool.
- Refuses shell commands that print a secret file, dump the environment, print a secret variable, copy or upload a secret file, stage one for commit, or contain a secret value literally. Works for bash and PowerShell.
- Refuses edits that write a secret into a file git would commit; secrets may go into git-ignored files.
- Redacts secrets from tool output before the model sees it.
- Recognises secrets by the real values of secret-looking variables (environment and `.env` files, URL passwords) and by well-known token formats, ignoring placeholders.
- `deny` or `ask` mode, configurable secret files, rules, extra patterns and names, and a settings page on DSH's Plugins page.

[0.1.0]: https://github.com/acus9345/dsh-guard-pack/releases/tag/dsh-block-secret-leaks-v0.1.0
