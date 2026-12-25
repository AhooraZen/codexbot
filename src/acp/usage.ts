import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CodexMcpEntry {
	readonly name: string;
	readonly type: string;
	readonly status: string;
	readonly target: string;
}

export interface CodexEnvironmentInfo {
	readonly codexHome: string;
	readonly configPath: string;
	readonly configFound: boolean;
	readonly mcpServers: readonly CodexMcpEntry[];
}

const TRAILING_ZERO_M_RE = /\.?0+$/;
const TRAILING_ZERO_K_RE = /\.0$/;
const MCP_SECTION_RE = /^\[mcp_servers\.("[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\]\s*$/;
const KEY_VAL_RE = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/;

/** Resolve the Codex home directory (`CODEX_HOME` or `~/.codex`). */
export function resolveCodexHome(explicitHome?: string): string {
	const trimmed = explicitHome?.trim() || process.env.CODEX_HOME?.trim();
	return trimmed || join(homedir(), ".codex");
}

function unquoteTomlString(raw: string): string {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

/** Parse `[mcp_servers.<name>]` tables from Codex `config.toml`. */
export function parseCodexMcpConfig(tomlText: string): readonly CodexMcpEntry[] {
	if (!tomlText) return [];
	const entries: CodexMcpEntry[] = [];
	let current: {
		name: string;
		url?: string;
		command?: string;
		enabled?: boolean;
	} | null = null;

	const flush = () => {
		if (!current) return;
		const isHttp = Boolean(current.url);
		entries.push({
			name: current.name,
			type: isHttp ? "http" : "stdio",
			status: current.enabled === false ? "disabled" : "enabled",
			target: (current.url || current.command || "").trim(),
		});
		current = null;
	};

	const lines = tomlText.split(/\r?\n/);
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		if (line.startsWith("[")) {
			flush();
			const match = MCP_SECTION_RE.exec(line);
			if (match) {
				current = { name: unquoteTomlString(match[1] ?? "") };
			}
			continue;
		}
		if (!current) continue;
		const kv = KEY_VAL_RE.exec(line);
		if (!kv) continue;
		const key = kv[1];
		const rawVal = (kv[2] ?? "").replace(/\s+#.*$/, "").trim();
		if (key === "url") current.url = unquoteTomlString(rawVal);
		else if (key === "command") current.command = unquoteTomlString(rawVal);
		else if (key === "enabled") current.enabled = rawVal !== "false";
	}
	flush();
	return entries;
}

/** Read local Codex environment info (`~/.codex/config.toml`) without shelling out. */
export async function fetchCodexEnvironment(options?: {
	codexHome?: string;
}): Promise<CodexEnvironmentInfo> {
	const codexHome = resolveCodexHome(options?.codexHome);
	const configPath = join(codexHome, "config.toml");
	try {
		const text = await readFile(configPath, "utf8");
		return {
			codexHome,
			configPath,
			configFound: true,
			mcpServers: parseCodexMcpConfig(text),
		};
	} catch {
		return {
			codexHome,
			configPath,
			configFound: false,
			mcpServers: [],
		};
	}
}

/** Default fallback context window limit when Codex `usage_update` omits `size`. */
export const CODEX_DEFAULT_CONTEXT_LIMIT = 200_000;

export interface ContextUsageSummary {
	readonly used: number;
	readonly limit: number;
	readonly pct: number;
	readonly pctText: string;
	readonly ratioText: string;
}

/** Format token counts compactly (e.g. 52200 -> "52.2k", 200000 -> "200k", 1250000 -> "1.25M"). */
export function formatTokenCount(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n >= 1_000_000) {
		const m = n / 1_000_000;
		return `${Number.isInteger(m) ? m.toString() : m.toFixed(2).replace(TRAILING_ZERO_M_RE, "")}M`;
	}
	if (n >= 1_000) {
		const k = n / 1_000;
		return `${Number.isInteger(k) ? k.toString() : k.toFixed(1).replace(TRAILING_ZERO_K_RE, "")}k`;
	}
	return String(Math.round(n));
}

/** Resolve context usage relative to the session-reported window (or Codex default). */
export function resolveContextUsage(usage?: { used: number; size: number }): ContextUsageSummary {
	const used = usage && Number.isFinite(usage.used) && usage.used > 0 ? usage.used : 0;
	const rawSize = usage?.size;
	const limit =
		rawSize && Number.isFinite(rawSize) && rawSize > 0
			? rawSize
			: CODEX_DEFAULT_CONTEXT_LIMIT;
	const pctRounded = Math.round((used / limit) * 100 * 10) / 10;
	const pctText = `${Number.isInteger(pctRounded) ? pctRounded.toString() : pctRounded.toFixed(1)}%`;
	return {
		used,
		limit,
		pct: pctRounded,
		pctText,
		ratioText: `${formatTokenCount(used)}/${formatTokenCount(limit)}`,
	};
}
