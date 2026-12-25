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
