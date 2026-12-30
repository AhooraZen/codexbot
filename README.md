# codexbot

Run OpenAI Codex from Telegram. `codexbot` wraps [`@agentclientprotocol/codex-acp`](https://www.npmjs.com/package/@agentclientprotocol/codex-acp) over stdio JSON-RPC and sends replies through Telegram Bot API 10.4 Rich Messages, with live draft streaming, inline permission buttons, media/album uploads, and a local MCP bridge for sending files back to your chat.

Built with Bun, grammY, and `bun:sqlite`. Forked from `acpbot`.

## What you need

- [Bun](https://bun.sh) 1.5.0 or newer
- OpenAI Codex CLI (`@openai/codex`), installed and logged in
- `@agentclientprotocol/codex-acp` on `PATH` (or pointed to with `CODEX_ACP_BIN`)
- A Telegram bot token from [@BotFather](https://t.me/BotFather) and your numeric Telegram user ID

Optional: `libbot_core.so` inside `bin/` (or via `BOT_CORE_LIB`) for faster native markdown/redaction helpers. If it is missing, `codexbot` falls back to pure TypeScript.

## Install

### 1. Install Codex CLI and the ACP adapter

```bash
npm install -g @openai/codex @agentclientprotocol/codex-acp
codex login
```

Verify both binaries resolve:

```bash
which codex codex-acp
codex --version
codex-acp --version
```

### 2. Install codexbot

Linux / macOS one-liner (from this repo):

```bash
git clone https://github.com/AhooraZen/codexbot.git
cd codexbot
./install.sh
```

Or manually:

```bash
bun install
cp .env.example .env
chmod 600 .env
```

Windows (PowerShell):

```powershell
git clone https://github.com/AhooraZen/codexbot.git
cd codexbot
.\install.ps1
```

Open `.env` and fill in `TELEGRAM_BOT_TOKEN` and `ALLOWED_USER_IDS`.

## Run it

Foreground:

```bash
bun run start
```

Background daemon (Linux / macOS):

```bash
./codexbot.sh start
./codexbot.sh status
./codexbot.sh logs
./codexbot.sh restart
./codexbot.sh stop
```

Windows (PowerShell):

```powershell
.\codexbot.ps1 start
.\codexbot.ps1 status
.\codexbot.ps1 logs
.\codexbot.ps1 restart
.\codexbot.ps1 stop
```

Don't run two bot instances with the same `TELEGRAM_BOT_TOKEN` at the same time. Telegram will reject one of them with a 409 polling conflict.

## Configuration

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Yes | — | Token from `@BotFather`. |
| `ALLOWED_USER_IDS` | Yes | — | Comma-separated numeric Telegram user IDs allowed to talk to the bot. |
| `TELEGRAM_API_ROOT` | No | `https://api.telegram.org` | Custom Bot API server root, if you run one. |
| `DEFAULT_CWD` | No | `~/Projects` (or `~`) | Starting workspace folder for new sessions; falls back to home directory if `~/Projects` does not exist. |
| `CODEX_ACP_BIN` | No | `codex-acp` | Binary name or path for `@agentclientprotocol/codex-acp`. |
| `CODEX_BIN` | No | `codex` | Binary name or path for OpenAI Codex CLI (`CODEX_PATH`). |
| `CODEX_HOME` | No | `~/.codex` | Custom Codex config and state directory. |
| `OPENAI_API_KEY` | No | — | API key forwarded to `codex-acp` when using key auth instead of `codex login`. |
| `OPENAI_BASE_URL` | No | — | Passed through to child env (see note below for `codex-acp` custom endpoints). |
| `ACP_SKIP_PERMISSIONS` | No | `false` | Sets `INITIAL_AGENT_MODE=agent-full-access` when `true`. |
| `ACP_SANDBOX` | No | `false` | Enables sandboxed `workspace-write` mode when `true`. |
| `ACP_LOG_FILE` | No | — | Optional file path for logs. |
| `ACP_PROXY_URL` | No | — | Proxy URL forwarded to `codex-acp`. Loopback (`localhost`, `127.0.0.1`, `::1`) is always kept out of the proxy so local MCP traffic works. |
| `DATA_DIR` | No | `./data` | Where `codexbot.db` and the PID file live. |
| `BOT_CORE_LIB` | No | — | Explicit path to `libbot_core.so`. |

### Using a custom OpenAI-compatible API

`codex-acp` ignores `OPENAI_BASE_URL` on its own. To point it at a self-hosted gateway, proxy, or local mock server, define a provider in `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`):

```toml
model = "gpt-5-codex"
model_provider = "custom"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[model_providers.custom]
name = "Custom OpenAI"
base_url = "http://127.0.0.1:4199/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
```

Note that `codex-cli 0.180.0` rejects `approval_policy = "untrusted"`; use `on-request` instead.

## Commands

| Command | What it does |
| --- | --- |
| `/start`, `/help` | Shows the dashboard and command list. |
| `/status` | Current session, workspace, model, effort, mode, and context usage. |
| `/context` (`/ctx`) | Measure current session context tokens from live updates and rollout logs. |
| `/usage` | Live session token and context window usage. |
| `/new [cwd]` | Starts a fresh Codex session (optionally in another folder). |
| `/sessions [page\|query]` | Browse, search, and resume past ACP sessions. |
| `/undo [page]` | Rewind the conversation to an earlier prompt (truncates rollout JSONL). |
| `/resume <id-prefix>` | Resume a session by ID prefix. |
| `/fork` | Fork the active session. |
| `/model`, `/effort`, `/mode` | Change model, reasoning effort, or execution mode. |
| `/cwd [path]` (`/cd`) | Show or switch workspace directory. |
| `/add_dir <path>`, `/dirs [clear]` | Attach or clear extra directories for the session. |
| `/ls [subpath]`, `/send <path> [caption]` | List files or send a local file directly to Telegram. |
| `/env` | Shows runtime settings and MCP servers from `config.toml`. |
| `/commands [page]` | Lists slash commands advertised by `codex-acp`. |
| `/compact` | Compacts the active session context. |
| `/steer <msg>` (`/s`) | Redirects a running turn without starting over. |
| `/stop` | Cancels the active turn. |

You can send photos, voice notes, audio, video, documents, or albums straight in chat. Unrecognized `/slash` commands are forwarded to Codex.

Every status card also gives you a copyable `codex resume <sessionId>` command so you can jump back into the same thread in a terminal.

## Built-in MCP tools

Every session automatically gets a loopback HTTP MCP server (`127.0.0.1`, random port, per-process secret path) with three tools:

- `telegram_send_file` — send a local image, GIF, video, voice note, audio file, or document to the chat.
- `telegram_send_media_group` — send 2 to 10 local files as an album.
- `telegram_send_rich_message` — send a standalone Bot API 10.4 Rich Message (`markdown`, `html`, or `blocks`).

## Updating

Linux / macOS:

```bash
./update.sh
```

Windows (PowerShell):

```powershell
.\update.ps1
```

Both pull the latest code, sync dependencies, download SHA-256-verified `bot_core` binaries from `AhooraZen/acpbot` when enabled/present, and optionally restart the daemon.

## Checks

Enable the repo pre-commit hook (auto-bumps patch version unless `package.json` version is already staged or `SKIP_VERSION_BUMP=1`):

```bash
git config core.hooksPath .githooks
```

Run checks manually:

```bash
bun run typecheck
bun test
```

## License

Proprietary / All Rights Reserved. See [LICENSE](LICENSE).
