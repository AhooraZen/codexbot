import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient } from "../src/acp/client";
import { parseUpdatedAtMs, sortAndDedupeSessions } from "../src/acp/sessions";
import type { AcpSessionSummary } from "../src/acp/types";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeFakeCodexAcpBin(dir: string, options: { cycleCursor?: boolean } = {}): string {
	const binPath = join(dir, "fake-codex-acp");
	const cycleFlag = options.cycleCursor ? "true" : "false";
	const script = `#!/usr/bin/env bun
import { createInterface } from "node:readline";

const cycleCursor = ${cycleFlag};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(obj: unknown) {
	process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	const { id, method, params } = msg;

	if (method === "initialize") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "@agentclientprotocol/codex-acp", title: "Codex", version: "2.18.0" },
			},
		});
		return;
	}

	if (method === "session/list") {
		const cursor = params?.cursor;
		if (!cursor) {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					sessions: [
						{
							sessionId: "sess-codex-1",
							cwd: "/home/ahoura/Projects/codexbot",
							title: "Live Codex Title",
							updatedAt: "2026-12-15T14:55:00.000Z",
						},
						{
							sessionId: "sess-codex-nulls",
							cwd: "/home/ahoura/Projects/codexbot",
							title: null,
							updatedAt: null,
						},
					],
					nextCursor: "cursor-page-2",
				},
			});
			return;
		}
		if (cursor === "cursor-page-2") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					sessions: [
						{
							sessionId: "sess-live-page2",
							cwd: "/home/ahoura/Projects/page2-repo",
							title: "Live Page 2 Session",
							updatedAt: "2026-12-15T14:53:00.000Z",
						},
						{
							sessionId: "sess-codex-1",
							cwd: "/home/ahoura/Projects/codexbot",
							title: "Duplicate Ignored",
							updatedAt: "2026-12-15T14:00:00.000Z",
						},
					],
					nextCursor: cycleCursor ? "cursor-page-2" : null,
				},
			});
			return;
		}
		send({ jsonrpc: "2.0", id, result: { sessions: [], nextCursor: null } });
		return;
	}

	send({
		jsonrpc: "2.0",
		id,
		error: { code: -32601, message: "Method not found: " + method },
	});
});
`;
	writeFileSync(binPath, script, "utf8");
	chmodSync(binPath, 0o755);
	return binPath;
}

afterAll(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("ACP session sorting and deduplication", () => {
	test("parseUpdatedAtMs handles empty, sentinel, and valid ISO timestamps", () => {
		expect(parseUpdatedAtMs(undefined)).toBe(0);
		expect(parseUpdatedAtMs("0001-01-01T00:00:00Z")).toBe(0);
		expect(parseUpdatedAtMs("2026-12-15T14:55:00.000Z")).toBeGreaterThan(0);
	});

	test("sortAndDedupeSessions preserves first occurrence and sorts descending by updatedAt", () => {
		const input: AcpSessionSummary[] = [
			{ sessionId: "older", cwd: "/a", updatedAt: "2026-12-15T10:00:00Z" },
			{ sessionId: "newer", cwd: "/b", title: "First", updatedAt: "2026-12-15T14:00:00Z" },
			{ sessionId: "newer", cwd: "/b", title: "Duplicate", updatedAt: "2026-12-15T15:00:00Z" },
			{ sessionId: "undated", cwd: "/c" },
		];
		const sorted = sortAndDedupeSessions(input);
		expect(sorted.map((s) => s.sessionId)).toEqual(["newer", "older", "undated"]);
		expect(sorted[0]?.title).toBe("First");
	});
});

describe("AcpClient.listSessions pagination and cycle guard", () => {
	test("paginates nextCursor, stops on cursor cycles, and normalizes null title/updatedAt", async () => {
		const dir = makeTempDir("codexbot-client-list-");
		const fakeBin = writeFakeCodexAcpBin(dir, { cycleCursor: true });

		const acp = new AcpClient({ codexAcpBin: fakeBin });
		try {
			const sessions = await acp.listSessions();
			expect(sessions.map((s) => s.sessionId)).toEqual([
				"sess-codex-1",
				"sess-live-page2",
				"sess-codex-nulls",
			]);
			expect(sessions[0]?.title).toBe("Live Codex Title");
			expect(sessions[2]?.title).toBeUndefined();
			expect(sessions[2]?.updatedAt).toBeUndefined();
		} finally {
			await acp.shutdown();
		}
	}, 15_000);
});
