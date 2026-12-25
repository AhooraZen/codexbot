import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCodexChildEnv } from "../src/acp/env";
import {
	CODEX_DEFAULT_CONTEXT_LIMIT,
	fetchCodexEnvironment,
	formatTokenCount,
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
});
