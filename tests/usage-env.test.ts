import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCodexChildEnv } from "../src/acp/env";
import {
	findCodexSessionFile,
	readCodexSessionPrompts,
	truncateCodexSessionToLine,
} from "../src/acp/sessions";
import {
	CODEX_DEFAULT_CONTEXT_LIMIT,
	fetchCodexEnvironment,
	formatTokenCount,
	measureCodexSessionContextUsage,
	parseCodexMcpConfig,
	resolveContextUsage,
} from "../src/acp/usage";

describe("codex env, MCP config, and context usage helpers", () => {
	test("buildCodexChildEnv skips SSH_CONNECTION hack, propagates proxy/NO_PROXY, and passes Codex/OpenAI vars", () => {
		const env = buildCodexChildEnv(
			{
				proxyUrl: "socks5://127.0.0.1:2080",
				codexHome: "/tmp/codex-home",
				openaiBaseUrl: "http://127.0.0.1:4199/v1",
				openaiApiKey: "dummy-key",
			},
			{ PATH: "/usr/bin" },
		);
		expect(env.SSH_CONNECTION).toBeUndefined();
		expect(env.CODEX_HOME).toBe("/tmp/codex-home");
		expect(env.OPENAI_BASE_URL).toBe("http://127.0.0.1:4199/v1");
		expect(env.OPENAI_API_KEY).toBe("dummy-key");
		expect(env.ALL_PROXY).toBe("socks5://127.0.0.1:2080");
		expect(env.HTTP_PROXY).toBe("socks5://127.0.0.1:2080");
		expect(env.HTTPS_PROXY).toBe("socks5://127.0.0.1:2080");
		expect(env.NO_PROXY).toContain("127.0.0.1");
		expect(env.NO_PROXY).toContain("localhost");
		expect(env.NO_PROXY).toContain("::1");
	});

	test("parseCodexMcpConfig parses http and stdio MCP servers from config.toml", () => {
		const sample = [
			'model = "o3"',
			"",
			"[mcp_servers.context7]",
			'url = "https://mcp.context7.com/mcp"',
			"",
			'[mcp_servers."local-tool"]',
			'command = "/usr/local/bin/local-tool"',
			"enabled = false",
		].join("\n");
		expect(parseCodexMcpConfig(sample)).toEqual([
			{
				name: "context7",
				type: "http",
				status: "enabled",
				target: "https://mcp.context7.com/mcp",
			},
			{
				name: "local-tool",
				type: "stdio",
				status: "disabled",
				target: "/usr/local/bin/local-tool",
			},
		]);
	});

	test("fetchCodexEnvironment reads config.toml from explicit codexHome and handles missing files", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codexbot-env-test-"));
		try {
			const missing = await fetchCodexEnvironment({ codexHome: dir });
			expect(missing.configFound).toBe(false);
			expect(missing.mcpServers).toEqual([]);

			writeFileSync(
				join(dir, "config.toml"),
				'[mcp_servers.fs]\ncommand = "npx"\n',
				"utf8",
			);
			const found = await fetchCodexEnvironment({ codexHome: dir });
			expect(found.configFound).toBe(true);
			expect(found.mcpServers).toEqual([
				{ name: "fs", type: "stdio", status: "enabled", target: "npx" },
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("formatTokenCount and resolveContextUsage respect reported window size and Codex default", () => {
		expect(CODEX_DEFAULT_CONTEXT_LIMIT).toBe(200_000);
		expect(formatTokenCount(0)).toBe("0");
		expect(formatTokenCount(850)).toBe("850");
		expect(formatTokenCount(52_000)).toBe("52k");
		expect(formatTokenCount(52_200)).toBe("52.2k");
		expect(formatTokenCount(200_000)).toBe("200k");
		expect(formatTokenCount(1_000_000)).toBe("1M");
		expect(formatTokenCount(1_250_000)).toBe("1.25M");

		expect(resolveContextUsage(undefined)).toEqual({
			used: 0,
			limit: 200_000,
			pct: 0,
			pctText: "0%",
			ratioText: "0/200k",
		});

		expect(resolveContextUsage({ used: 50_000, size: 200_000 })).toEqual({
			used: 50_000,
			limit: 200_000,
			pct: 25,
			pctText: "25%",
			ratioText: "50k/200k",
		});

		expect(resolveContextUsage({ used: 52_200, size: 272_000 })).toEqual({
			used: 52_200,
			limit: 272_000,
			pct: 19.2,
			pctText: "19.2%",
			ratioText: "52.2k/272k",
		});
	});

	test("rollout JSONL helpers locate session, measure token_count, list prompts, and truncate in place", () => {
		const home = mkdtempSync(join(tmpdir(), "codexbot-rollout-test-"));
		try {
			const sid = "0195aaaa-bbbb-cccc-dddd-000000000001";
			const dayDir = join(home, "sessions", "2026", "12", "26");
			mkdirSync(dayDir, { recursive: true });
			const filePath = join(dayDir, `rollout-2026-12-26T10-00-00-${sid}.jsonl`);
			const lines = [
				JSON.stringify({ timestamp: "2026-12-26T10:00:00Z", type: "session_meta", payload: { id: sid } }),
				JSON.stringify({
					timestamp: "2026-12-26T10:00:01Z",
					type: "event_msg",
					payload: { type: "user_message", message: "first user prompt" },
				}),
				JSON.stringify({
					timestamp: "2026-12-26T10:00:02Z",
					type: "event_msg",
					payload: {
						type: "token_count",
						info: {
							model_context_window: 258_400,
							last_token_usage: {
								input_tokens: 10_000,
								cached_input_tokens: 2_000,
								output_tokens: 500,
								reasoning_output_tokens: 200,
								total_tokens: 12_500,
							},
						},
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-26T10:01:00Z",
					type: "event_msg",
					payload: { type: "user_message", message: "second user prompt" },
				}),
				JSON.stringify({
					timestamp: "2026-12-26T10:01:05Z",
					type: "event_msg",
					payload: { type: "context_compacted" },
				}),
			];
			writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

			expect(findCodexSessionFile(sid, home)).toBe(filePath);
			const measured = measureCodexSessionContextUsage(sid, home);
			expect(measured).not.toBeNull();
			expect(measured?.used).toBe(12_500);
			expect(measured?.size).toBe(258_400);
			expect(measured?.reasoningTokens).toBe(200);
			expect(measured?.compactedAfterLastTokenCount).toBe(true);

			const prompts = readCodexSessionPrompts(sid, home);
			expect(prompts.map((p) => p.text)).toEqual(["second user prompt", "first user prompt"]);
			expect(prompts[0]?.lineIndex).toBe(3);

			const trunc = truncateCodexSessionToLine(sid, 3, home);
			expect(trunc).toEqual({ ok: true, remainingLines: 3, deletedLines: 2 });
			expect(readCodexSessionPrompts(sid, home).map((p) => p.text)).toEqual(["first user prompt"]);
			expect(measureCodexSessionContextUsage(sid, home)?.compactedAfterLastTokenCount).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("rollout JSONL edge cases: malformed lines, blank lines + truncate, lineIndex <= 0, response_item fallback, boilerplate stripping, no total_token_usage fallback", () => {
		const home = mkdtempSync(join(tmpdir(), "codexbot-rollout-edge-"));
		try {
			const sid = "0195aaaa-bbbb-cccc-dddd-000000000002";
			const dayDir = join(home, "sessions", "2026", "12", "26");
			mkdirSync(dayDir, { recursive: true });
			const filePath = join(dayDir, `rollout-2026-12-26T10-00-00-${sid}.jsonl`);
			const lines = [
				JSON.stringify({ timestamp: "2026-12-26T10:00:00Z", type: "session_meta", payload: { id: sid } }),
				"",
				"{not valid json",
				JSON.stringify({
					timestamp: "2026-12-26T10:00:01Z",
					type: "response_item",
					payload: {
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "<environment_context>cwd=/tmp</environment_context>" }],
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-26T10:00:02Z",
					type: "response_item",
					payload: {
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "# AGENTS.md instructions\nrule" }],
					},
				}),
				"",
				JSON.stringify({
					timestamp: "2026-12-26T10:00:03Z",
					type: "response_item",
					payload: {
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "real fallback prompt 1" }],
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-26T10:00:04Z",
					type: "event_msg",
					payload: {
						type: "token_count",
						info: {
							model_context_window: 200_000,
							total_token_usage: {
								input_tokens: 90_000,
								output_tokens: 5_000,
								total_tokens: 95_000,
							},
						},
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-26T10:00:05Z",
					type: "response_item",
					payload: {
						type: "message",
						role: "user",
						content: [{ type: "text", text: "real fallback prompt 2" }],
					},
				}),
			];
			writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

			// Cumulative total_token_usage alone must NOT be used as context usage
			expect(measureCodexSessionContextUsage(sid, home)).toBeNull();

			// Malformed JSON and boilerplate skipped; response_item fallback picks real prompts
			const prompts = readCodexSessionPrompts(sid, home);
			expect(prompts.map((p) => p.text)).toEqual([
				"real fallback prompt 2",
				"real fallback prompt 1",
			]);
			const targetLine = prompts[0]!.lineIndex;
			expect(targetLine).toBe(8);

			// Truncate before targetLine preserves exact alignment even with blank lines
			const trunc = truncateCodexSessionToLine(sid, targetLine, home);
			expect(trunc.ok).toBe(true);
			expect(readCodexSessionPrompts(sid, home).map((p) => p.text)).toEqual([
				"real fallback prompt 1",
			]);

			// lineIndex <= 0 must actually truncate the file on disk
			const truncZero = truncateCodexSessionToLine(sid, 0, home);
			expect(truncZero.ok).toBe(true);
			expect(truncZero.remainingLines).toBe(0);
			expect(readFileSync(filePath, "utf8")).toBe("");
			expect(readCodexSessionPrompts(sid, home)).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
