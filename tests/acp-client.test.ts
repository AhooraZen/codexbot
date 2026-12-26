import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient, findEffortConfigOption, resolveEffortConfigId } from "../src/acp/client";
import type { AcpSessionUpdate } from "../src/acp/types";

const tempDirs: string[] = [];

function writeFakeCodexAcp(dir: string): string {
	const binPath = join(dir, "fake-codex-acp");
	const script = `#!/usr/bin/env bun
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let lastPromptText = "";
let authCalled = false;

let currentEffort = "low";

function makeConfigOptions(modelVal: string, effortVal: string) {
	return [
		{
			id: "model",
			name: "Model",
			description: "Model Codex uses",
			category: "model",
			type: "select",
			currentValue: modelVal,
			options: [{ value: "gpt-5-codex", name: "5 Codex", description: null }],
		},
		{
			id: "reasoning_effort",
			name: "Reasoning effort",
			description: "How much reasoning effort the model should use",
			category: "thought_level",
			type: "select",
			currentValue: effortVal,
			options: [
				{ value: "low", name: "Low", description: null },
				{ value: "medium", name: "Medium", description: null },
				{ value: "high", name: "High", description: null },
			],
		},
	];
}

function send(obj: unknown) {
	process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	const { id, method, params } = msg;

	if (method === "initialize") {
		if (args.length > 0) {
			send({ jsonrpc: "2.0", id, error: { code: -32600, message: "unexpected args: " + args.join(" ") } });
			return;
		}
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "@agentclientprotocol/codex-acp", title: "Codex", version: "2.18.0" },
				authMethods: [{ id: "api-key", name: "API Key", description: null }],
			},
		});
		return;
	}

	if (method === "authenticate") {
		authCalled = params?.methodId === "api-key";
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/new") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				sessionId: "01a2ade8-test-session",
				models: {
					currentModelId: "gpt-5-codex[medium]",
					availableModels: [{ modelId: "gpt-5-codex[medium]", name: "GPT-5 Codex", description: null }],
				},
				modes: {
					currentModeId: "workspace-write",
					availableModes: [
						{ id: "read-only", name: "Read Only", description: null },
						{ id: "workspace-write", name: "Workspace Write", description: null },
					],
				},
				configOptions: makeConfigOptions("gpt-5-codex", currentEffort),
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "01a2ade8-test-session",
				update: {
					sessionUpdate: "available_commands_update",
					availableCommands: [{ name: "compact", description: "Compact context", input: null }],
				},
			},
		});
		return;
	}

	if (method === "session/set_mode") {
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/set_config_option") {
		if (params.configId === "thought_level") {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } });
			return;
		}
		if (params.configId === "reasoning_effort") {
			if (!["low", "medium", "high"].includes(params.value)) {
				send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } });
				return;
			}
			currentEffort = params.value;
		}
		const configOptions = makeConfigOptions(
			params.configId === "model" ? params.value : "gpt-5-codex",
			currentEffort,
		);
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "config_option_update", configOptions },
			},
		});
		send({ jsonrpc: "2.0", id, result: { configOptions } });
		return;
	}

	if (method === "session/prompt") {
		lastPromptText = (params.prompt ?? []).map((b: { text?: string }) => b.text ?? "").join("");
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "session_info_update",
					_meta: { codex: { threadStatus: { type: "active", activeFlags: [] } } },
				},
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "usage_update",
					used: 97,
					size: 258400,
				},
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: (authCalled ? "auth=ok " : "auth=no ") + lastPromptText.slice(0, 20),
					},
				},
			},
		});
		// Real codex-acp can return usage: null
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: null } });
		return;
	}

	if (method === "session/resume" || method === "session/load") {
		// Real codex-acp omits sessionId in resume/load response
		send({
			jsonrpc: "2.0",
			id,
			result: {
				modes: {
					currentModeId: "read-only",
					availableModes: [{ id: "read-only", name: "Read Only", description: null }],
				},
				configOptions: [],
			},
		});
		return;
	}

	if (method === "session/list") {
		send({ jsonrpc: "2.0", id, result: { sessions: [], nextCursor: null } });
		return;
	}

	if (method === "session/close") {
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown: " + method } });
});
`;
	writeFileSync(binPath, script, "utf8");
	chmodSync(binPath, 0o755);
	return binPath;
}

describe("AcpClient codex-acp wire compatibility", () => {
	const dir = mkdtempSync(join(tmpdir(), "codexbot-acp-wire-"));
	tempDirs.push(dir);
	const fakeBin = writeFakeCodexAcp(dir);
	const acp = new AcpClient({
		codexAcpBin: fakeBin,
		openaiApiKey: "dummy-test-key",
	});

	afterAll(async () => {
		await acp.shutdown();
		for (const d of tempDirs) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	test("spawns with no agy flags, authenticates api-key, handles null descriptions/usage, prepends system prompt once, and handles resume/load without sessionId", async () => {
		const init = await acp.ensureConnected();
		expect(init.protocolVersion).toBe(1);
		expect(init.agentInfo?.name).toBe("@agentclientprotocol/codex-acp");

		const state = await acp.newSession({
			cwd: dir,
			systemPromptAppend: "SYSTEM_RULE",
		});
		expect(state.sessionId).toBe("01a2ade8-test-session");

		await acp.setMode(state.sessionId, "read-only");
		const updatedOpts = await acp.setConfigOption(state.sessionId, "model", "gpt-5-codex");
		expect(updatedOpts[0]?.currentValue).toBe("gpt-5-codex");

		const updates: AcpSessionUpdate[] = [];
		const off = acp.onSessionUpdate(state.sessionId, (u) => updates.push(u));
		const res = await acp.prompt(state.sessionId, [{ type: "text", text: "hello" }]);
		off();

		expect(res.stopReason).toBe("end_turn");
		expect(res.usage).toBeNull();
		const chunk = updates.find(
			(u): u is Extract<AcpSessionUpdate, { sessionUpdate: "agent_message_chunk" }> =>
				u.sessionUpdate === "agent_message_chunk",
		);
		expect(chunk?.content.text).toContain("auth=ok");
		expect(chunk?.content.text).toContain("SYSTEM_RULE");
		expect(updates.some((u) => u.sessionUpdate === "usage_update" && u.size === 258400)).toBe(true);
		expect(updates.some((u) => u.sessionUpdate === "session_info_update")).toBe(true);

		const resumed = await acp.resumeSession({ sessionId: state.sessionId, cwd: dir });
		expect(resumed.sessionId).toBe(state.sessionId);

		const loaded = await acp.loadSession({ sessionId: state.sessionId, cwd: dir });
		expect(loaded.sessionId).toBe(state.sessionId);

		await acp.closeSession(state.sessionId);
	});

	test("normalizes effort configId aliases to reasoning_effort, validates values, and updates cached usage", async () => {
		const state = await acp.newSession({ cwd: dir });
		expect(findEffortConfigOption(state.configOptions)?.id).toBe("reasoning_effort");
		expect(resolveEffortConfigId(state.configOptions, "thought_level")).toBe("reasoning_effort");
		expect(resolveEffortConfigId(state.configOptions, "effort")).toBe("reasoning_effort");
		expect(resolveEffortConfigId(state.configOptions, "reasoning_effort")).toBe("reasoning_effort");

		// Calling with legacy `thought_level` alias must route to `reasoning_effort` and normalize case
		const updated = await acp.setConfigOption(state.sessionId, "thought_level", "HIGH");
		expect(findEffortConfigOption(updated)?.currentValue).toBe("high");

		// Invalid value must fail cleanly with valid options list
		await expect(acp.setConfigOption(state.sessionId, "thought_level", "bogus")).rejects.toThrow(
			/Invalid reasoning_effort value "bogus"\. Valid values: low, medium, high/,
		);

		// setCachedUsage matches acpbot contract
		acp.setCachedUsage(state.sessionId, { used: 1234, size: 258400 });
		expect(acp.getSessionCache(state.sessionId)?.usage).toEqual({ used: 1234, size: 258400 });
		acp.setCachedUsage(state.sessionId, undefined);
		expect(acp.getSessionCache(state.sessionId)?.usage).toBeUndefined();

		await acp.closeSession(state.sessionId);
	});

	test("preserves exact thought_level id for legacy/mock schemas", () => {
		const legacyOpts = [
			{
				id: "thought_level",
				name: "Thought Level",
				type: "select",
				currentValue: "high",
				options: [{ value: "high", name: "High" }],
			},
		];
		expect(findEffortConfigOption(legacyOpts)?.id).toBe("thought_level");
		expect(resolveEffortConfigId(legacyOpts, "thought_level")).toBe("thought_level");
		expect(resolveEffortConfigId(legacyOpts, "reasoning_effort")).toBe("thought_level");
	});
});
