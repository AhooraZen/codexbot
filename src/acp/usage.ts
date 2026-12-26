import { closeSync, openSync, readSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	findCodexSessionFile,
	invalidateCodexSessionFileCache,
	resolveCodexHomeDir,
} from "./sessions";

const TAIL_CHUNK_BYTES = 64 * 1024;
const MAX_USAGE_CACHE = 256;
const usageCache = new Map<
	string,
	{ mtimeMs: number; size: number; result: CodexMeasuredContext | null }
>();

function setBoundedUsageCache(
	key: string,
	value: { mtimeMs: number; size: number; result: CodexMeasuredContext | null },
): void {
	if (usageCache.has(key)) {
		usageCache.delete(key);
	} else if (usageCache.size >= MAX_USAGE_CACHE) {
		const oldest = usageCache.keys().next().value;
		if (oldest !== undefined) usageCache.delete(oldest);
	}
	usageCache.set(key, value);
}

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
	return resolveCodexHomeDir(explicitHome);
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

export interface CodexMeasuredContext {
	readonly used: number;
	readonly size: number;
	readonly inputTokens: number;
	readonly cachedInputTokens: number;
	readonly outputTokens: number;
	readonly reasoningTokens: number;
	readonly lineIndex: number;
	readonly filePath: string;
	readonly compactedAfterLastTokenCount: boolean;
}

function asFiniteNumber(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

/**
 * Measure session context usage directly from a local Codex rollout JSONL file.
 * Reads backwards from EOF in 64 KB chunks and caches by (filePath, mtimeMs, size).
 * Returns null if no rollout file or `token_count` event with `last_token_usage` exists yet.
 */
export function measureCodexSessionContextUsage(
	sessionId: string,
	codexHome?: string,
): CodexMeasuredContext | null {
	const filePath = findCodexSessionFile(sessionId, codexHome);
	if (!filePath) return null;
	let info: { mtimeMs: number; size: number };
	try {
		info = statSync(filePath);
		if (info.size === 0 || info.size > 64 * 1024 * 1024) return null;
	} catch (err) {
		if ((err as { code?: unknown } | null)?.code === "ENOENT") {
			invalidateCodexSessionFileCache(sessionId, codexHome);
			usageCache.delete(filePath);
		}
		return null;
	}

	const cached = usageCache.get(filePath);
	if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
		return cached.result;
	}

	let fd: number;
	try {
		fd = openSync(filePath, "r");
	} catch (err) {
		if ((err as { code?: unknown } | null)?.code === "ENOENT") {
			invalidateCodexSessionFileCache(sessionId, codexHome);
			usageCache.delete(filePath);
		}
		return null;
	}

	let result: CodexMeasuredContext | null = null;
	try {
		let pos = info.size;
		let remainder: Buffer = Buffer.alloc(0);
		let compactedAfterLastTokenCount = false;

		const inspectLine = (lineBuf: Buffer): CodexMeasuredContext | null => {
			if (lineBuf.length === 0) return null;
			const line = lineBuf.toString("utf8");
			if (!line.includes("event_msg")) return null;
			let obj: Record<string, unknown>;
			try {
				obj = JSON.parse(line) as Record<string, unknown>;
			} catch {
				return null;
			}
			if (obj.type !== "event_msg" || !obj.payload || typeof obj.payload !== "object") {
				return null;
			}
			const payload = obj.payload as Record<string, unknown>;
			if (payload.type === "context_compacted") {
				compactedAfterLastTokenCount = true;
				return null;
			}
			if (
				payload.type !== "token_count" ||
				!payload.info ||
				typeof payload.info !== "object"
			) {
				return null;
			}
			const tokenInfo = payload.info as Record<string, unknown>;
			const lastUsage = tokenInfo.last_token_usage as
				| Record<string, unknown>
				| undefined;
			if (!lastUsage || typeof lastUsage !== "object") return null;
			const inputTokens = asFiniteNumber(lastUsage.input_tokens);
			const cachedInputTokens = asFiniteNumber(lastUsage.cached_input_tokens);
			const outputTokens = asFiniteNumber(lastUsage.output_tokens);
			const reasoningTokens = asFiniteNumber(lastUsage.reasoning_output_tokens);
			const totalRaw = asFiniteNumber(lastUsage.total_tokens);
			const used = totalRaw > 0 ? totalRaw : inputTokens + cachedInputTokens + outputTokens;
			const windowSize = asFiniteNumber(tokenInfo.model_context_window);
			return {
				used,
				size: windowSize > 0 ? windowSize : CODEX_DEFAULT_CONTEXT_LIMIT,
				inputTokens,
				cachedInputTokens,
				outputTokens,
				reasoningTokens,
				lineIndex: -1,
				filePath,
				compactedAfterLastTokenCount,
			};
		};

		while (pos > 0) {
			const readLen = Math.min(TAIL_CHUNK_BYTES, pos);
			pos -= readLen;
			const chunk = Buffer.allocUnsafe(readLen);
			const bytesRead = readSync(fd, chunk, 0, readLen, pos);
			if (bytesRead <= 0) break;
			const data =
				remainder.length > 0
					? Buffer.concat([chunk.subarray(0, bytesRead), remainder])
					: chunk.subarray(0, bytesRead);

			let lineEnd = data.length;
			for (let i = data.length - 1; i >= 0; i--) {
				if (data[i] === 0x0a) {
					const found = inspectLine(data.subarray(i + 1, lineEnd));
					if (found) {
						result = found;
						break;
					}
					lineEnd = i;
				}
			}
			if (result) break;
			remainder = Buffer.from(data.subarray(0, lineEnd));
		}

		if (!result && remainder.length > 0) {
			result = inspectLine(remainder);
		}
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}

	setBoundedUsageCache(filePath, { mtimeMs: info.mtimeMs, size: info.size, result });
	return result;
}
