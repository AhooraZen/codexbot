# Changelog

All notable changes to **codexbot** are documented here.
Versioning starts at `1.3.0` and bumps patch on each commit (`1.3.1`, `1.3.2`, ...).

## [Unreleased]

### Changed
- Mirrored 1:1 TypeScript fallback parity updates in `src/telegram/utils/formatter/{rich-markdown,code-parser,cards}.ts`, `src/utils/native-core.ts`, and `tests/ts-rust-parity.test.ts` from `acpbot`, and documented parity + direct official Telegram Bot API fetch rules in `AGENTS.md`.

## [1.3.15] - 2026-12-30

### Fixed
- **Copy button attribute escaping & surrogate-safe truncation**:
  - Mirrored `escapeBtnAttr` (`&`, `<`, `>`, `"`) in `renderSingleTgButton` and Unicode code-point-safe `clipCopyText()` in `/undo` (`sessions-undo.ts` & `callbacks.ts`) from `acpbot`.

## [1.3.14] - 2026-12-29

### Changed
- **Bot API 10.5 guidance in model prompt & MCP tool**: mirrored `src/acp/telegram-prompt.ts` and `telegram_send_rich_message` description in `src/mcp/telegram-bridge.ts` from `acpbot`.

## [1.3.13] - 2026-12-29

### Changed
- **Compact Bot API 10.5 flowing chip menus (`RichTextButton` + `style="link"`)**:
  - Mirrored compact native `<p><tg-button>` chip layout and centered borderless `style="link"` navigation rows in `/status`, `/usage`, and `/env` (`src/handlers/commands/info-views.ts`).

## [1.3.12] - 2026-12-29

### Performance
- Upgraded `AcpClient.listSessions` cache to 45s fresh / 3m stale-while-revalidate (matching `acpbot`) so `/sessions` opens instantly.

## [1.3.11] - 2026-12-29

### Changed
- **Mobile-first Rich Message button layouts & Bot API 10.4 parser parity**:
  - Mirrored smart mobile row auto-packing (`packButtonsForMobile`), `align`, `type="disabled"`, `style="link"`, `icon-custom-emoji-id`, and `renderInlineButtons()` in `src/handlers/commands/shared.ts`.
  - Updated `/status`, `/usage`, `/env`, and `/undo` menus to eliminate cramped 4-button rows on mobile and use native `disabled` pagination pills.
  - Mirrored `code-parser.ts` (`style: "link"` strip on fallback) and `rich-markdown.ts` (empty `<p></p>` strip) from `acpbot`.

## [1.3.10] - 2026-12-28

### Added
- **Persistent custom group triggers (`telegram_set_group_trigger`)**: mirrored SQLite `bot_settings` table in `src/store.ts`, dynamic `matchAndStripPrefixTrigger()` + `normalizeTriggerPhrases()` in `src/bot.ts`, and `telegram_set_group_trigger` MCP tool (keeps `codex` as default trigger).

## [1.3.9] - 2026-12-27

### Changed
- **Skip duplicate self-bot reply dumps**: mirrored `formatReplyContextPrefix()` change in `src/telegram/utils/quote.ts` to skip the full `> [Replying to message]` prefix when replying directly to this bot's own message (already in session history). Explicit partial quotes and replies to other bots/users remain included.

## [1.3.8] - 2026-12-27

### Changed
- **Draft streamer & status cards parity**: mirrored `src/telegram/utils/draft-streamer.ts` and `src/telegram/utils/formatter/cards.ts` from `acpbot` (`<tg-thinking>` tag stripping, `renderToolStatusTable` with `maxRows`, `!isPrivateChat` guard on `pushDelta`).

## [1.3.7] - 2026-12-27

### Fixed
- **Group `Previous output` formatting & final cleanup**: mirrored `sanitizePreviousOutput()` in `src/acp/turn-progress.ts` to strip `<tg-thinking>` / `<tg-button-row>` and convert `<aside>`/`<cite>`/`<footer>` to clean Markdown blockquote/italic text (no more raw or escaped tags inside `<details>`). `buildTurnResponseMarkdown()` in `src/handlers/turn.ts` now drops `Previous output` completely once the final response completes (kept for mid-work/running, `/stop`, `/steer`, and question handoff cards).

## [1.3.5] - 2026-12-26

### Changed
- **Permission prompt auto-delete after 5s**: on every outcome (allow, deny, cancel, timeout), permission prompts now show the decision footer with `deleting in 5s` (buttons removed) and delete themselves after `5s` (`PERMISSION_DELETE_DELAY_MS`).

## [1.3.4] - 2026-12-26

### Changed
- **Modularized `src/handlers/commands.ts`** (`2,636` → `506` LOC) with zero behavior change: extracted `shared.ts`, `model-views.ts`, `info-views.ts`, `sessions-undo.ts`, `turn-actions.ts`, and `callbacks.ts` under `src/handlers/commands/`. All public exports and Codex-specific behavior preserved verbatim.

## [1.3.2] - 2026-12-26

### Fixed
- **CI lockfile sync**: updated `bun.lock` to match `@types/bun@^1.5.0` so `bun install --frozen-lockfile` passes in GitHub Actions.

## [1.3.1] - 2026-12-26

### Fixed
- **Audit wave (`8cd172e`)**: fixed blank-line `lineIndex` mismatch and `lineIndex <= 0` empty truncation in `truncateCodexSessionToLine` (atomic `.tmp` + rename), dropped cumulative `total_token_usage` fallback in `measureCodexSessionContextUsage`, added 64 KB backwards tail-chunk reader + `(filePath, mtimeMs, size)` cache, validated `sessionId` format before rollout lookup/truncation, async permission rejection handling + guarded `respondPermission`, independent `autoApproveSessions` for pre-bind `bypass` mode, group `/stop` cross-user guard + `threadId`-scoped `active-turns.ts`, `QuestionBroker` `chat.id` check, bounded caches across `client.ts`/`commands.ts`/`questions.ts`, proxy credential redaction + MCP `timingSafeEqual`/`Host`/`Origin`/`args.blocks` redaction, `fetchPublicUrl` `redirect: "manual"`, `os.homedir()` defaults, `umask 077`, fail-closed `SHA256SUMS` verification, pinned `actions/checkout` SHA, `.github/workflows/ci.yml`, `scripts/check-parity.ts`, tightened `tests/e2e-codex-live.test.ts` & `tests/usage-env.test.ts`, and updated `README.md`.

## [1.3.0] - 2026-12-26

### Added
- **Fast cross-platform updater (`update.sh` / `update.ps1`)**: locates existing checkout via script dir, `$PWD`, active systemd unit/process cwd, and shallow common dirs; runs `git pull --ff-only`; syncs dependencies; updates SHA-256-verified `bot_core` binary from `AhooraZen/acpbot` (`releases/latest/download` fallback `bot-core-latest`); prompts `[y/N]` before restarting via `./codexbot.sh restart` / `.\codexbot.ps1 restart`.
- **Optional native `bot_core.dll` install in `install.ps1`**: adds `-WithCore` / `-NoCore` with SHA-256 verification using `[System.IO.Path]::GetTempPath()` and `[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture`.
- **Versioning & release automation**: `scripts/bump-version.ts`, `.githooks/pre-commit` (`core.hooksPath .githooks`), and `.github/workflows/release.yml` fetching verified `bot_core` binaries from `AhooraZen/acpbot` and attaching changelog notes on every `v*` tag.

### Fixed
- **systemd `PATH` missing `codex-acp`/`bun`**: `codexbot.sh` now always prepends `$HOME/.local/bin`, `$HOME/.bun/bin`, `$HOME/.cargo/bin`, and `/usr/local/bin` to `PATH` so restarts under `systemd-run` or cron find user-local toolchains.

## [0.1.0] - 2026-12-25

- Initial codexbot port from acpbot for `@agentclientprotocol/codex-acp` (`b9ce367`).
