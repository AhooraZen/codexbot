import type { Context } from "grammy";
import {
	CODEX_DEFAULT_CONTEXT_LIMIT,
	fetchCodexEnvironment,
	formatTokenCount,
	resolveContextUsage,
} from "../../acp/usage";
import { chatKey } from "../../store";
import { dispatchRichReply } from "../../telegram/commands/rich-reply";
import { getActiveTurn } from "../../telegram/utils/active-turns";
import { renderProgressBar } from "../../telegram/utils/formatter/persian";
import { cleanErrorMessage } from "../../utils/secret-redactor";
import { BYPASS_MODE_ID } from "../permissions";
import {
	type BotDeps,
	ensureChatSession,
	findEffortConfigOption,
	formatModelWithEffort,
} from "../turn";
import {
	COMMANDS_PER_PAGE,
	renderInlineButtons,
	type RichBtnSpec,
	escapeCell,
	formatDurationUptime,
	getThreadId,
	renderButtonRows,
	sanitizeFooterText,
	sanitizeProxyUrl,
} from "./shared";

export async function buildDashboardView(
	deps: BotDeps,
	chatId: number,
	threadId?: number,
	extraSection?: string,
	userId?: number,
) {
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	const activeTurn = getActiveTurn(chatId, userId);
	let cache = rec.sessionId ? deps.acp.getSessionCache(rec.sessionId) : undefined;
	if (!cache && rec.sessionId && !activeTurn) {
		const handle = await ensureChatSession(deps, chatId, threadId).catch(() => null);
		if (handle) cache = deps.acp.getSessionCache(handle.sessionId);
	}

	const modelOpt = cache?.configOptions.find((o) => o.id === "model");
	const effortOpt = findEffortConfigOption(cache?.configOptions);
	const modelLabel =
		modelOpt?.options.find((o) => o.value === modelOpt.currentValue)?.name ??
		cache?.models?.currentModelId ??
		rec.modelId ??
		"default";
	const effortLabel =
		effortOpt?.options.find((o) => o.value === effortOpt.currentValue)?.name ??
		rec.thoughtLevel ??
		"default";
	const modeLabel =
		rec.modeId === BYPASS_MODE_ID
			? BYPASS_MODE_ID
			: (cache?.modes?.currentModeId ?? rec.modeId ?? "default");

	const hasLiveUsage = Boolean(cache?.usage);
	const ctxUsage = hasLiveUsage ? resolveContextUsage(cache?.usage) : undefined;
	const bar = ctxUsage
		? renderProgressBar(ctxUsage.limit > 0 ? Math.min(1, ctxUsage.used / ctxUsage.limit) : 0, 10)
		: "";
	const contextCell = ctxUsage
		? `\`${bar}\` ${ctxUsage.ratioText} (${ctxUsage.pctText})`
		: rec.sessionId
			? "_unknown (syncs after next turn)_"
			: `_0/${formatTokenCount(CODEX_DEFAULT_CONTEXT_LIMIT)} (new session)_`;

	const sidShort = rec.sessionId ? `\`${rec.sessionId.slice(0, 8)}\`` : "_auto on prompt_";
	const title = cache?.title ?? rec.title;
	const tier = cache?.tierName ? ` · ${cache.tierName}` : "";

	const turnRow: Array<[string, string]> = activeTurn
		? [
				[
					"Turn",
					`● Running since <tg-time unix="${Math.floor(activeTurn.startedAt / 1000)}" format="r">${formatDurationUptime(Date.now() - activeTurn.startedAt)}</tg-time>${activeTurn.statusNote ? ` — ${escapeCell(activeTurn.statusNote)}` : ""}`,
				],
			]
		: [];

	const tableRows: Array<[string, string]> = [
		...turnRow,
		["Session", title ? `${sidShort} — ${escapeCell(title)}` : sidShort],
		["Workspace", `\`${escapeCell(rec.cwd)}\``],
		...(rec.additionalDirs.length > 0
			? [["Extra dirs", rec.additionalDirs.map((d) => `\`${escapeCell(d)}\``).join(", ")] as [string, string]]
			: []),
		["Model", `\`${escapeCell(modelLabel)}\``],
		["Effort", `\`${escapeCell(effortLabel)}\``],
		["Mode", `\`${escapeCell(modeLabel)}\``],
		["Context", contextCell],
		[
			"ACP",
			deps.acp.pid ? `PID \`${deps.acp.pid}\` (${formatDurationUptime(deps.acp.uptimeMs)})` : "standby",
		],
	];

	const table = [
		"| Field | Value |",
		"|:------|:------|",
		...tableRows.map(([k, v]) => `| **${k}** | ${v} |`),
	].join("\n");

	const stopRow = activeTurn
		? renderButtonRows([[{ text: "Stop Active Turn", data: "turn:stop", style: "danger" }]])
		: "";
	const actionChips = renderInlineButtons([
		{ text: "Model", data: "menu:model", style: "primary" },
		{ text: "Effort", data: "menu:effort" },
		{ text: "Mode", data: "menu:mode" },
		{ text: "Usage", data: "menu:usage" },
		{ text: "Context", data: "menu:context" },
		{ text: "Compact", data: "menu:compact" },
		{ text: "Sessions", data: "menu:sessions" },
		{ text: "New Session", data: "sess:new", style: "success" },
		{ text: "Undo", data: "menu:undo" },
		{ text: "Env", data: "menu:env" },
		{ text: "Commands", data: "menu:commands" },
		...(rec.sessionId
			? [
					{
						text: "Copy Resume",
						type: "copy_text" as const,
						copyText: `codex resume ${rec.sessionId}`,
					},
				]
			: []),
	]);
	const navLinks = renderButtonRows([
		{
			align: "center",
			buttons: [
				{ text: "↻ Refresh", data: "menu:status", style: "link" },
				...(rec.sessionId ? [{ text: "Fork Session", data: "sess:fork", style: "link" as const }] : []),
			],
		},
	]);

	const footerText = rec.sessionId
		? `Codex ACP · CLI resume ==codex resume ${sanitizeFooterText(rec.sessionId.slice(0, 8))}==`
		: "Codex ACP · ==CLI-shared sessions==";

	const md = [
		`## Codex ACP${tier}`,
		"",
		table,
		...(extraSection ? ["", extraSection] : []),
		"",
		`<footer>${footerText}</footer>`,
		...(stopRow ? ["", stopRow] : []),
		"",
		actionChips,
		"",
		navLinks,
	].join("\n");
	return { md };
}

export async function buildUsageView(deps: BotDeps, chatId: number, threadId?: number) {
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	const cache = rec.sessionId ? deps.acp.getSessionCache(rec.sessionId) : undefined;
	const modelLabel = formatModelWithEffort(cache, rec.modelId) ?? "default";
	const hasLiveUsage = Boolean(cache?.usage);
	const ctxUsage = hasLiveUsage ? resolveContextUsage(cache?.usage) : undefined;
	const bar = ctxUsage
		? renderProgressBar(ctxUsage.limit > 0 ? Math.min(1, ctxUsage.used / ctxUsage.limit) : 0, 10)
		: "";
	const ctxRow = ctxUsage
		? `\`${bar}\` ${ctxUsage.ratioText} (${ctxUsage.pctText})`
		: rec.sessionId
			? "_syncs after next turn_"
			: `_0/${formatTokenCount(CODEX_DEFAULT_CONTEXT_LIMIT)} (new session)_`;

	const rows = [
		`| **Session** | ${rec.sessionId ? `\`${escapeCell(rec.sessionId.slice(0, 8))}\`` : "_none_"} |`,
		`| **Model** | \`${escapeCell(modelLabel)}\` |`,
		`| **Context** | ${ctxRow} |`,
		`| **ACP** | ${deps.acp.pid ? `PID \`${deps.acp.pid}\` (${formatDurationUptime(deps.acp.uptimeMs)})` : "standby"} |`,
	];

	const buttons = [
		renderInlineButtons([
			{ text: "↻ Refresh", data: "menu:usage", style: "primary" },
			{ text: "Model", data: "menu:model" },
			{ text: "Env", data: "menu:env" },
		]),
		"",
		renderButtonRows([
			{
				align: "center",
				buttons: [{ text: "← Back", data: "menu:status", style: "link" }],
			},
		]),
	].join("\n");

	const md = [
		"## Context & Usage",
		"",
		"<aside>ℹ\uFE0E Live token/context usage comes from Codex ACP session updates. Account billing quotas are managed in OpenAI/ChatGPT settings.</aside>",
		"",
		["| Metric | Value |", "|:-------|:------|", ...rows].join("\n"),
		"",
		"<footer>Codex ACP · ==live session context==</footer>",
		"",
		buttons,
	].join("\n");
	return { md };
}

export async function buildEnvView(deps: BotDeps, chatId: number, threadId?: number) {
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	const cache = rec.sessionId ? deps.acp.getSessionCache(rec.sessionId) : undefined;
	const envInfo = await fetchCodexEnvironment({
		codexHome: deps.config.codexHome,
	});

	const runtimeRows = [
		...(cache?.tierName ? [["Tier", `**${escapeCell(cache.tierName)}**`] as [string, string]] : []),
		["Agent", deps.acp.agentInfo ? `\`${escapeCell(deps.acp.agentInfo.name)}\` ${deps.acp.agentInfo.version ?? ""}`.trim() : "_standby_"],
		["ACP", deps.acp.pid ? `PID \`${deps.acp.pid}\` (${formatDurationUptime(deps.acp.uptimeMs)})` : "standby"],
		["Codex Home", `\`${escapeCell(envInfo.codexHome)}\``],
		["Config", envInfo.configFound ? `\`${escapeCell(envInfo.configPath)}\`` : "_not found_"],
		["Workspace", `\`${escapeCell(rec.cwd)}\``],
		["Permissions", deps.config.acpSkipPermissions ? "skip-permissions" : "interactive"],
		["Sandbox", deps.config.acpSandbox ? "✓ enabled" : "✗ disabled"],
		["Proxy", deps.config.acpProxyUrl ? `\`${escapeCell(sanitizeProxyUrl(deps.config.acpProxyUrl))}\`` : "direct"],
	];
	const runtimeTable = [
		"| Setting | Value |",
		"|:--------|:------|",
		...runtimeRows.map(([k, v]) => `| **${k}** | ${v} |`),
	].join("\n");

	const mcpRows = [
		`| **telegram** *(built-in)* | \`http\` | ✓ active (127.0.0.1:${deps.mcpBridge.port}) |`,
		...envInfo.mcpServers.map(
			(m) => `| \`${escapeCell(m.name)}\` | \`${escapeCell(m.type)}\` | ${m.status === "enabled" ? "✓ enabled" : "✗ disabled"} |`,
		),
	];
	const mcpTable = [
		"| Server | Type | Status |",
		"|:-------|:-----|:-------|",
		...mcpRows,
	].join("\n");

	const buttons = [
		renderInlineButtons([
			{ text: "↻ Refresh", data: "menu:env", style: "primary" },
			{ text: "Commands", data: "menu:commands" },
			{ text: "Usage", data: "menu:usage" },
		]),
		"",
		renderButtonRows([
			{
				align: "center",
				buttons: [{ text: "← Back", data: "menu:status", style: "link" }],
			},
		]),
	].join("\n");

	const md = [
		"## Codex Environment",
		"",
		runtimeTable,
		"",
		"### MCP Servers",
		mcpTable,
		"",
		`<footer>Runtime environment · ==${envInfo.mcpServers.length + 1} MCP servers==</footer>`,
		"",
		buttons,
	].join("\n");
	return { md };
}

export async function buildCommandsView(deps: BotDeps, chatId: number, threadId: number | undefined, page: number) {
	const session = await ensureChatSession(deps, chatId, threadId);
	const cache = deps.acp.getSessionCache(session.sessionId);
	const cmds = cache?.availableCommands ?? [];
	if (cmds.length === 0) {
		return {
			md: [
				"### Codex Commands & Skills",
				"",
				"<aside>ℹ\uFE0E No Codex slash commands advertised yet.</aside>",
				"",
				renderButtonRows([[{ text: "← Back", data: "menu:status" }]]),
			].join("\n"),
		};
	}
	const totalPages = Math.max(1, Math.ceil(cmds.length / COMMANDS_PER_PAGE));
	const safePage = Math.max(0, Math.min(page, totalPages - 1));
	const slice = cmds.slice(safePage * COMMANDS_PER_PAGE, (safePage + 1) * COMMANDS_PER_PAGE);

	const rows = slice.map((c) => {
		const desc = escapeCell(c.description || "-").slice(0, 96);
		return `| \`/${escapeCell(c.name)}\` | ${desc} |`;
	});
	const navRow: RichBtnSpec[] = [];
	if (safePage > 0) navRow.push({ text: "‹ Prev", data: `cmds:page:${safePage - 1}` });
	navRow.push({ text: "← Back", data: "menu:status" });
	if (safePage < totalPages - 1) navRow.push({ text: "Next ›", data: `cmds:page:${safePage + 1}` });

	const md = [
		`### Codex Commands & Skills (${safePage + 1}/${totalPages} · ${cmds.length} total)`,
		"",
		"| Command | Description |",
		"|:--------|:------------|",
		...rows,
		"",
		"<footer>Send any ==/command== directly in chat to run in Codex</footer>",
		"",
		renderButtonRows([navRow]),
	].join("\n");
	return { md };
}

/** Handle `/status` immediately without blocking behind an active turn. */
export async function handleStatusCommand(ctx: Context, deps: BotDeps): Promise<void> {
	const chatId = ctx.chat?.id;
	if (!chatId) return;
	const dash = await buildDashboardView(deps, chatId, getThreadId(ctx), undefined, ctx.from?.id);
	await dispatchRichReply(ctx, dash.md, { noCollapse: true });
}

/** Handle `/usage` immediately without blocking behind an active turn. */
export async function handleUsageCommand(ctx: Context, deps: BotDeps): Promise<void> {
	const chatId = ctx.chat?.id;
	if (!chatId) return;
	try {
		const view = await buildUsageView(deps, chatId, getThreadId(ctx));
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	} catch (err) {
		await dispatchRichReply(
			ctx,
			`### ✗ Usage Lookup Failed\n\n<aside>⚠\uFE0E ${escapeCell(cleanErrorMessage(err))}</aside>`,
			{
				noCollapse: true,
				replyToCaller: true,
			},
		);
	}
}

export function buildStartView(): { md: string } {
	const md = [
		"## Codex ACP",
		"",
		"<aside>Telegram bridge for OpenAI Codex with live draft streaming, native Rich Messages, and interactive approvals.</aside>",
		"",
		"<details open><summary>Commands & Capabilities</summary>",
		"",
		"- `/status` — live session, model, effort & context usage",
		"- `/context` (`/ctx`) — measure session context tokens",
		"- `/compact` — compact active session context",
		"- `/usage` — live session token & context usage",
		"- `/new [cwd]` — new session (optional directory)",
		"- `/sessions [page|query]` — browse, search & resume sessions",
		"- `/undo [page]` — rewind conversation to an earlier prompt",
		"- `/resume <id-prefix>` · `/fork` — resume or fork session",
		"- `/model` · `/effort` · `/mode` — switch model, thinking, mode",
		"- `/cwd [path]` (`cd`) · `/add_dir <path>` · `/dirs [clear]` — workspace dirs",
		"- `/ls [subpath]` · `/send <path> [caption]` — browse & send local files",
		"- `/env` · `/commands` — MCP servers & Codex slash commands",
		"- `/steer <msg>` (`/s`) — redirect active turn immediately",
		"- `/stop` — cancel active turn",
		"- Send photos, voice, audio, video, docs, or albums directly; any other `/slash` forwards to Codex.",
		"",
		"</details>",
		"",
		"<footer>Send any prompt or file · ==/status== for live dashboard</footer>",
		"",
		renderButtonRows([
			[
				{ text: "Status", data: "menu:status", style: "primary" },
				{ text: "Usage", data: "menu:usage" },
				{ text: "Sessions", data: "menu:sessions" },
			],
			[
				{ text: "Model", data: "menu:model" },
				{ text: "New Session", data: "sess:new", style: "success" },
			],
		]),
	].join("\n");
	return { md };
}
