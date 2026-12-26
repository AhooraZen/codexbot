# Changelog

All notable changes to **codexbot** are documented here.
Versioning starts at `1.3.0` and bumps patch on each commit (`1.3.1`, `1.3.2`, ...).

## [1.3.0] - 2026-12-26

### Added
- **Fast cross-platform updater (`update.sh` / `update.ps1`)**: locates existing checkout via script dir, `$PWD`, active systemd unit/process cwd, and shallow common dirs; runs `git pull --ff-only`; syncs dependencies; updates SHA-256-verified `bot_core` binary from `AhooraZen/acpbot` (`releases/latest/download` fallback `bot-core-latest`); prompts `[y/N]` before restarting via `./codexbot.sh restart` / `.\codexbot.ps1 restart`.
- **Optional native `bot_core.dll` install in `install.ps1`**: adds `-WithCore` / `-NoCore` with SHA-256 verification using `[System.IO.Path]::GetTempPath()` and `[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture`.
- **Versioning & release automation**: `scripts/bump-version.ts`, `.githooks/pre-commit` (`core.hooksPath .githooks`), and `.github/workflows/release.yml` fetching verified `bot_core` binaries from `AhooraZen/acpbot` and attaching changelog notes on every `v*` tag.

### Fixed
- **systemd `PATH` missing `codex-acp`/`bun`**: `codexbot.sh` now always prepends `$HOME/.local/bin`, `$HOME/.bun/bin`, `$HOME/.cargo/bin`, and `/usr/local/bin` to `PATH` so restarts under `systemd-run` or cron find user-local toolchains.

## [0.1.0] - 2026-12-25

- Initial codexbot port from acpbot for `@agentclientprotocol/codex-acp` (`b9ce367`).
