import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AcpSessionSummary } from "./types";

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,}$/;
const MAX_CACHE_ENTRIES = 256;

const sessionFileCache = new Map<string, string>();
const sessionPromptsCache = new Map<
	string,
	{ mtimeMs: number; size: number; prompts: CodexPromptEntry[] }
>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
	if (map.has(key)) {
		map.delete(key);
	} else if (map.size >= maxSize) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}

function isEnoent(err: unknown): boolean {
	return (err as { code?: unknown } | null)?.code === "ENOENT";
}

export function invalidateCodexSessionFileCache(sessionId: string, codexHome?: string): void {
	const cleanId = sessionId.trim();
	if (!cleanId) return;
	const sessionsRoot = join(resolveCodexHomeDir(codexHome), "sessions");
	sessionFileCache.delete(`${sessionsRoot}\0${cleanId}`);
}

export function parseUpdatedAtMs(iso?: string): number {
	if (!iso || (iso.charCodeAt(0) === 48 && iso.startsWith("0001-01-01"))) return 0;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** Deduplicate ACP sessions by ID and sort descending by updatedAt. */
export function sortAndDedupeSessions(
	acpSessions: readonly AcpSessionSummary[],
): AcpSessionSummary[] {
	if (acpSessions.length === 0) return [];
	const deduped = new Map<string, AcpSessionSummary>();
	for (let i = 0; i < acpSessions.length; i++) {
		const session = acpSessions[i];
		if (session && !deduped.has(session.sessionId)) {
			deduped.set(session.sessionId, session);
		}
	}
	const keyed = new Array<{ session: AcpSessionSummary; ms: number }>(deduped.size);
	let idx = 0;
	for (const session of deduped.values()) {
		keyed[idx++] = { session, ms: parseUpdatedAtMs(session.updatedAt) };
	}
	keyed.sort((a, b) => b.ms - a.ms);
	const out = new Array<AcpSessionSummary>(keyed.length);
	for (let i = 0; i < keyed.length; i++) {
		const item = keyed[i];
		if (item) out[i] = item.session;
	}
	return out;
}

/** Resolve Codex home directory (`explicitHome`, `CODEX_HOME`, or `~/.codex`). */
export function resolveCodexHomeDir(explicitHome?: string): string {
	const trimmed = explicitHome?.trim() || process.env.CODEX_HOME?.trim();
	return trimmed || join(homedir(), ".codex");
}

function walkFindSessionJsonl(dir: string, sessionId: string, depth: number): string | null {
	if (depth > 5) return null;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return null;
	}
	// Check files first (newest names sort last for ISO-dated rollouts)
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.includes(sessionId)) {
			return join(dir, entry.name);
		}
	}
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.isDirectory()) {
			const found = walkFindSessionJsonl(join(dir, entry.name), sessionId, depth + 1);
			if (found) return found;
		}
	}
	return null;
}

/** Locate the local Codex rollout JSONL file for a session ID, if present. */
export function findCodexSessionFile(sessionId: string, codexHome?: string): string | null {
	const cleanId = sessionId.trim();
	if (!cleanId || !SESSION_ID_RE.test(cleanId)) return null;
	const sessionsRoot = join(resolveCodexHomeDir(codexHome), "sessions");
	const cacheKey = `${sessionsRoot}\0${cleanId}`;
	const cached = sessionFileCache.get(cacheKey);
	if (cached) {
		if (existsSync(cached)) return cached;
		sessionFileCache.delete(cacheKey);
		sessionPromptsCache.delete(cached);
	}
	if (!existsSync(sessionsRoot)) return null;
	const found = walkFindSessionJsonl(sessionsRoot, cleanId, 0);
	if (found) {
		setBounded(sessionFileCache, cacheKey, found, MAX_CACHE_ENTRIES);
	}
	return found;
}

export interface CodexPromptEntry {
	readonly lineIndex: number;
	readonly text: string;
	readonly createdAt?: string;
}

function isBoilerplateUserMessage(text: string): boolean {
	const t = text.trimStart();
	return (
		t.startsWith("<environment_context>") ||
		t.startsWith("<permissions instructions>") ||
		t.startsWith("<user_instructions>") ||
		t.startsWith("# AGENTS.md instructions")
	);
}

function extractResponseItemUserText(payload: Record<string, unknown>): string {
	const content = payload.content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const obj = item as Record<string, unknown>;
		if (
			(obj.type === "input_text" || obj.type === "text") &&
			typeof obj.text === "string" &&
			obj.text.trim()
		) {
			parts.push(obj.text);
		}
	}
	return parts.join("\n").trim();
}

/**
 * Read user prompts from a local Codex rollout JSONL file (newest first).
 * Prefers `event_msg` (`user_message`) and falls back to `response_item` user messages.
 */
export function readCodexSessionPrompts(
	sessionId: string,
	codexHome?: string,
): CodexPromptEntry[] {
	const filePath = findCodexSessionFile(sessionId, codexHome);
	if (!filePath) return [];
	let raw: string;
	let info: { mtimeMs: number; size: number };
	try {
		info = statSync(filePath);
		if (info.size === 0 || info.size > 64 * 1024 * 1024) return [];
		const cached = sessionPromptsCache.get(filePath);
		if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
			return [...cached.prompts];
		}
		raw = readFileSync(filePath, "utf8");
	} catch (err) {
		if (isEnoent(err)) {
			invalidateCodexSessionFileCache(sessionId, codexHome);
			sessionPromptsCache.delete(filePath);
		}
		return [];
	}

	const lines = raw.split(/\r?\n/);
	const eventPrompts: CodexPromptEntry[] = [];
	const responsePrompts: CodexPromptEntry[] = [];

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line || !line.trim()) continue;
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const payload = obj.payload;
		if (!payload || typeof payload !== "object") continue;
		const p = payload as Record<string, unknown>;
		const ts = typeof obj.timestamp === "string" ? obj.timestamp : undefined;

		if (obj.type === "event_msg" && p.type === "user_message" && typeof p.message === "string") {
			const text = p.message.trim();
			if (text && !isBoilerplateUserMessage(text)) {
				eventPrompts.push({ lineIndex: i, text, ...(ts ? { createdAt: ts } : {}) });
			}
		} else if (
			obj.type === "response_item" &&
			p.type === "message" &&
			p.role === "user"
		) {
			const text = extractResponseItemUserText(p);
			if (text && !isBoilerplateUserMessage(text)) {
				responsePrompts.push({ lineIndex: i, text, ...(ts ? { createdAt: ts } : {}) });
			}
		}
	}

	const chosen = eventPrompts.length > 0 ? eventPrompts : responsePrompts;
	chosen.reverse();
	setBounded(
		sessionPromptsCache,
		filePath,
		{ mtimeMs: info.mtimeMs, size: info.size, prompts: chosen },
		MAX_CACHE_ENTRIES,
	);
	return [...chosen];
}

export interface TruncateSessionResult {
	readonly ok: boolean;
	readonly remainingLines: number;
	readonly deletedLines: number;
	readonly error?: string;
}

/**
 * Truncate a local Codex rollout JSONL file cleanly before `lineIndex`.
 * Preserves header/metadata lines before the target prompt.
 */
export function truncateCodexSessionToLine(
	sessionId: string,
	lineIndex: number,
	codexHome?: string,
): TruncateSessionResult {
	const filePath = findCodexSessionFile(sessionId, codexHome);
	if (!filePath) {
		return { ok: false, remainingLines: 0, deletedLines: 0, error: "rollout file not found" };
	}
	try {
		const raw = readFileSync(filePath, "utf8");
		const lines = raw.split(/\r?\n/);
		if (lines.length > 0 && lines[lines.length - 1] === "") {
			lines.pop();
		}
		const keepCount = lineIndex <= 0 ? 0 : Math.min(lineIndex, lines.length);
		const kept = lines.slice(0, keepCount);
		const deleted = Math.max(0, lines.length - keepCount);
		const content = kept.length > 0 ? `${kept.join("\n")}\n` : "";
		const tmpPath = `${filePath}.tmp.${process.pid}`;
		try {
			writeFileSync(tmpPath, content, "utf8");
			renameSync(tmpPath, filePath);
		} catch (writeErr) {
			try {
				unlinkSync(tmpPath);
			} catch {}
			throw writeErr;
		}
		sessionPromptsCache.delete(filePath);
		return { ok: true, remainingLines: kept.length, deletedLines: deleted };
	} catch (err) {
		if (isEnoent(err)) {
			invalidateCodexSessionFileCache(sessionId, codexHome);
			sessionPromptsCache.delete(filePath);
		}
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, remainingLines: 0, deletedLines: 0, error: message };
	}
}
