import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AcpSessionSummary } from "./types";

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
	if (!cleanId) return null;
	const sessionsRoot = join(resolveCodexHomeDir(codexHome), "sessions");
	if (!existsSync(sessionsRoot)) return null;
	return walkFindSessionJsonl(sessionsRoot, cleanId, 0);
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
	try {
		const info = statSync(filePath);
		if (info.size === 0 || info.size > 64 * 1024 * 1024) return [];
		raw = readFileSync(filePath, "utf8");
	} catch {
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
	return chosen;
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
		const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
		if (lineIndex <= 0) {
			return { ok: true, remainingLines: 0, deletedLines: lines.length };
		}
		const keepCount = Math.min(lineIndex, lines.length);
		const kept = lines.slice(0, keepCount);
		const deleted = Math.max(0, lines.length - keepCount);
		writeFileSync(filePath, `${kept.join("\n")}\n`, "utf8");
		return { ok: true, remainingLines: kept.length, deletedLines: deleted };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, remainingLines: 0, deletedLines: 0, error: message };
	}
}
