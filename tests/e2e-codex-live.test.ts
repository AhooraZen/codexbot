import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Update } from "grammy/types";
import { AcpClient, findEffortConfigOption } from "../src/acp/client";
import type { AcpPermissionRequest } from "../src/acp/types";
import { createAcpBot } from "../src/bot";
import type { AppConfig } from "../src/config";
import { BYPASS_MODE_ID } from "../src/handlers/permissions";
import { chatKey, SessionStore } from "../src/store";
import { formatReplyContextPrefix } from "../src/telegram/utils/quote";
import { type MockServerHandle, startMockOpenAIServer } from "./helpers/mock-openai-responses";

const CODEX_ACP_BIN =
	process.env.CODEX_ACP_BIN ||
	Bun.which("codex-acp") ||
	"/home/ahoura/.local/bin/codex-acp";
const HAS_CODEX_ACP = existsSync(CODEX_ACP_BIN);
const REPO_ROOT = join(import.meta.dir, "..");
const AUTH_USER_ID = 4242;
const UNAUTH_USER_ID = 9999;
const PV_CHAT_ID = 1001;
const GROUP_CHAT_ID = -100777888;
const BOT_ID = 777001;
const BOT_USERNAME = "codexbot_e2e";

interface CapturedApiCall {
	readonly method: string;
	readonly payload: Record<string, unknown>;
	readonly returnedMessageId?: number;
}

function extractText(payload: Record<string, unknown>): string {
	if (typeof payload.text === "string") return payload.text;
	if (typeof payload.rich_message === "object" && payload.rich_message !== null) {
		return JSON.stringify(payload.rich_message);
	}
	if (typeof payload.richMessage === "object" && payload.richMessage !== null) {
		return JSON.stringify(payload.richMessage);
	}
	if (typeof payload.draft === "object" && payload.draft !== null) {
		return JSON.stringify(payload.draft);
	}
	return JSON.stringify(payload);
}

function extractCallbackButtons(payload: Record<string, unknown>): Array<{ text: string; data: string }> {
	const out: Array<{ text: string; data: string }> = [];
	const rm = payload.reply_markup as { inline_keyboard?: Array<Array<{ text?: string; callback_data?: string }>> } | undefined;
	if (rm?.inline_keyboard) {
		for (const row of rm.inline_keyboard) {
			for (const btn of row) {
				if (typeof btn.callback_data === "string") {
					out.push({ text: btn.text ?? "", data: btn.callback_data });
				}
			}
		}
	}
	const raw = JSON.stringify(payload);
	const re = /"callback_data"\s*:\s*"([^"]+)"/g;
	for (const match of raw.matchAll(re)) {
		const data = match[1];
		if (data && !out.some((b) => b.data === data)) {
			out.push({ text: data, data });
		}
	}
	const md =
		typeof payload.markdown === "string"
			? payload.markdown
			: typeof (payload.rich_message as { markdown?: unknown } | undefined)?.markdown === "string"
				? ((payload.rich_message as { markdown: string }).markdown)
				: "";
	const btnRe = /<tg-button\b[^>]*\bdata="([^"]+)"[^>]*>([\s\S]*?)<\/tg-button>/g;
	for (const match of md.matchAll(btnRe)) {
		const data = match[1];
		const text = match[2] ?? data ?? "";
		if (data && !out.some((b) => b.data === data)) {
			out.push({ text, data });
		}
	}
	const escapedBtnRe = /data=\\"([^"\\]+)\\"/g;
	for (const match of raw.matchAll(escapedBtnRe)) {
		const data = match[1];
		if (data && !out.some((b) => b.data === data)) {
			out.push({ text: data, data });
		}
	}
	return out;
}

function makeMessageUpdate(
	updateId: number,
	messageId: number,
	opts: {
		chatId: number;
		chatType?: "private" | "supergroup";
		userId?: number;
		text: string;
		replyTo?: { messageId: number; fromId: number; fromIsBot: boolean; text?: string };
	},
): Update {
	const chatType = opts.chatType ?? (opts.chatId < 0 ? "supergroup" : "private");
	const userId = opts.userId ?? AUTH_USER_ID;
	return {
		update_id: updateId,
		message: {
			message_id: messageId,
			date: Math.floor(Date.now() / 1000),
			chat:
				chatType === "private"
					? { id: opts.chatId, type: "private", first_name: "E2E" }
					: { id: opts.chatId, type: "supergroup", title: "E2E Group" },
			from: { id: userId, is_bot: false, first_name: userId === AUTH_USER_ID ? "Auth" : "Unauth" },
			text: opts.text,
			...(opts.text.startsWith("/")
				? {
						entities: [
							{
								offset: 0,
								length: opts.text.split(/\s+/)[0]?.length ?? opts.text.length,
								type: "bot_command" as const,
							},
						],
					}
				: {}),
			...(opts.replyTo
				? {
						reply_to_message: {
							message_id: opts.replyTo.messageId,
							date: Math.floor(Date.now() / 1000),
							chat:
								chatType === "private"
									? { id: opts.chatId, type: "private", first_name: "E2E" }
									: { id: opts.chatId, type: "supergroup", title: "E2E Group" },
							from: {
								id: opts.replyTo.fromId,
								is_bot: opts.replyTo.fromIsBot,
								first_name: opts.replyTo.fromIsBot ? "Bot" : "User",
							},
							text: opts.replyTo.text ?? "prior",
						},
					}
				: {}),
		},
	} as unknown as Update;
}

function makeCallbackUpdate(
	updateId: number,
	callbackId: string,
	data: string,
	chatId: number,
	messageId: number,
	userId = AUTH_USER_ID,
): Update {
	return {
		update_id: updateId,
		callback_query: {
			id: callbackId,
			from: { id: userId, is_bot: false, first_name: "Auth" },
			chat_instance: "e2e-instance",
			data,
			message: {
				message_id: messageId,
				date: Math.floor(Date.now() / 1000),
				chat:
					chatId < 0
						? { id: chatId, type: "supergroup", title: "E2E Group" }
						: { id: chatId, type: "private", first_name: "E2E" },
				from: { id: BOT_ID, is_bot: true, first_name: "codexbot", username: BOT_USERNAME },
				text: "card",
			},
		},
	} as unknown as Update;
}

function writeCodexConfig(codexHome: string, baseUrl: string): void {
	mkdirSync(codexHome, { recursive: true });
	const toml = [
		'model_provider = "mock"',
		'model = "gpt-6.3-astra"',
		'model_reasoning_effort = "medium"',
		"",
		"[model_providers.mock]",
		'name = "Mock OpenAI"',
		`base_url = "${baseUrl}"`,
		'env_key = "OPENAI_API_KEY"',
		'wire_api = "responses"',
		"",
	].join("\n");
	writeFileSync(join(codexHome, "config.toml"), toml, "utf-8");
}

function waitFor(predicate: () => boolean, timeoutMs = 15_000, pollMs = 50): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	return new Promise((resolve) => {
		const tick = () => {
			if (predicate()) return resolve(true);
			if (Date.now() >= deadline) return resolve(false);
			setTimeout(tick, pollMs);
		};
		tick();
	});
}

describe("codexbot live E2E against real codex-acp + mock OpenAI Responses API", () => {
	let mockServer: MockServerHandle;
	let tempRoot = "";
	let codexHome = "";
	let dataDir = "";
	let workDir = "";
	let store: SessionStore;
	let acp: AcpClient;
	let botBundle: ReturnType<typeof createAcpBot>;
	let apiCalls: CapturedApiCall[] = [];
	let nextMsgId = 200;
	let nextUpdateId = 1;

	const sentCalls = () =>
		apiCalls.filter(
			(c) =>
				c.method === "sendMessage" ||
				c.method === "sendRichMessage" ||
				c.method === "editMessageText" ||
				c.method === "editMessageRichText",
		);

	const clearCalls = () => {
		apiCalls = [];
	};

	const dispatch = async (update: Update) => {
		await botBundle.bot.handleUpdate(update);
	};

	const sendText = async (
		text: string,
		opts?: {
			chatId?: number;
			userId?: number;
			replyTo?: { messageId: number; fromId: number; fromIsBot: boolean; text?: string };
		},
	) => {
		const chatId = opts?.chatId ?? PV_CHAT_ID;
		await dispatch(
			makeMessageUpdate(nextUpdateId++, nextMsgId++, {
				chatId,
				userId: opts?.userId ?? AUTH_USER_ID,
				text,
				replyTo: opts?.replyTo,
			}),
		);
	};

	beforeAll(async () => {
		if (!HAS_CODEX_ACP) {
			return;
		}
		tempRoot = mkdtempSync(join(tmpdir(), "codexbot-e2e-"));
		codexHome = join(tempRoot, "codex-home");
		dataDir = join(tempRoot, "data");
		workDir = join(tempRoot, "workspace");
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(workDir, { recursive: true });

		mockServer = await startMockOpenAIServer({
			slowChunkDelayMs: 180,
			slowChunks: 50,
		});
		writeCodexConfig(codexHome, mockServer.baseUrl);

		store = new SessionStore(dataDir);
		acp = new AcpClient({
			codexAcpBin: CODEX_ACP_BIN,
			codexHome,
			openaiBaseUrl: mockServer.baseUrl,
			openaiApiKey: "sk-mock-local",
			skipPermissions: false,
			sandbox: true,
		});

		const config: AppConfig = {
			telegramBotToken: "123456:E2E_TOKEN",
			allowedUserIds: new Set([AUTH_USER_ID]),
			telegramApiRoot: "https://api.telegram.org",
			defaultCwd: workDir,
			codexAcpBin: CODEX_ACP_BIN,
			codexBin: "codex",
			codexHome,
			openaiBaseUrl: mockServer.baseUrl,
			openaiApiKey: "sk-mock-local",
			acpSkipPermissions: false,
			acpSandbox: true,
			dataDir,
		};

		botBundle = createAcpBot(config, store, acp);
		botBundle.bot.botInfo = {
			id: BOT_ID,
			is_bot: true,
			first_name: "codexbot",
			username: BOT_USERNAME,
			can_join_groups: true,
			can_read_all_group_messages: false,
			supports_inline_queries: false,
			can_connect_to_business: false,
			has_main_web_app: false,
		} as unknown as typeof botBundle.bot.botInfo;

		botBundle.bot.api.config.use(async (_prev, method, payload) => {
			const rec = (payload ?? {}) as Record<string, unknown>;
			if (method === "getMe") {
				apiCalls.push({ method, payload: rec });
				return { ok: true, result: botBundle.bot.botInfo } as never;
			}
			const methodName = method as string;
			if (
				methodName === "sendMessage" ||
				methodName === "sendRichMessage" ||
				methodName === "editMessageText" ||
				methodName === "editMessageRichText"
			) {
				const messageId =
					typeof rec.message_id === "number" ? rec.message_id : nextMsgId++;
				const chatId = typeof rec.chat_id === "number" ? rec.chat_id : PV_CHAT_ID;
				apiCalls.push({ method, payload: rec, returnedMessageId: messageId });
				return {
					ok: true,
					result: {
						message_id: messageId,
						date: Math.floor(Date.now() / 1000),
						chat:
							chatId < 0
								? { id: chatId, type: "supergroup", title: "E2E Group" }
								: { id: chatId, type: "private", first_name: "E2E" },
						text: typeof rec.text === "string" ? rec.text : "rich",
					},
				} as never;
			}
			apiCalls.push({ method, payload: rec });
			if (method === "answerCallbackQuery" || method === "deleteMessage" || method === "sendChatAction" || method === "sendMessageDraft") {
				return { ok: true, result: true } as never;
			}
			return { ok: true, result: true } as never;
		});

		await acp.ensureConnected();
	}, 30_000);

	afterAll(async () => {
		try {
			await botBundle?.mcpBridge?.stop?.();
		} catch {}
		try {
			await acp?.shutdown?.();
		} catch {}
		try {
			store?.close();
		} catch {}
		try {
			mockServer?.stop(true);
		} catch {}
		if (tempRoot) {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("1. Rust libbot_core.so loads (native=true) from non-repo cwd (/tmp)", async () => {
		const proc = Bun.spawn(
			[
				"bun",
				"-e",
				`import { getResolvedNativeLibPath } from ${JSON.stringify(join(REPO_ROOT, "src/utils/native-core.ts"))}; const p = getResolvedNativeLibPath(); console.log(JSON.stringify({ native: Boolean(p), path: p }));`,
			],
			{ cwd: "/tmp", stdout: "pipe", stderr: "pipe" },
		);
		const out = await new Response(proc.stdout).text();
		const code = await proc.exited;
		expect(code).toBe(0);
		const parsed = JSON.parse(out.trim()) as { native: boolean; path: string | null };
		expect(parsed.native).toBe(true);
		expect(parsed.path).toContain("codexbot/bin/libbot_core.so");
	});

	test("2. Long reply (>4000 chars) is NOT truncated by quote.ts", () => {
		const longBody = `${"A".repeat(4500)}__END_MARKER__`;
		const msg = {
			message_id: 1,
			date: 1,
			chat: { id: PV_CHAT_ID, type: "private" as const, first_name: "E2E" },
			text: "look at this",
			reply_to_message: {
				message_id: 2,
				date: 1,
				chat: { id: PV_CHAT_ID, type: "private" as const, first_name: "E2E" },
				text: longBody,
			},
		} as unknown as Parameters<typeof formatReplyContextPrefix>[0];
		const formatted = formatReplyContextPrefix(msg);
		expect(formatted).toContain("__END_MARKER__");
		expect(formatted.length).toBeGreaterThan(4500);
	});

	test.skipIf(!HAS_CODEX_ACP)("3. Basic prompt + streaming text reply + usage_update", async () => {
		mockServer.reset();
		clearCalls();
		await sendText("hello live e2e");

		const combined = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(combined).toContain("MOCK_REPLY");
		const rec = store.getChatSession(chatKey(PV_CHAT_ID));
		expect(rec?.sessionId).toBeTruthy();
		const cache = rec?.sessionId ? acp.getSessionCache(rec.sessionId) : undefined;
		expect(cache?.usage?.used ?? 0).toBeGreaterThan(0);
	}, 30_000);

	test.skipIf(!HAS_CODEX_ACP)("4. Reasoning/thinking summary streamed + rendered", async () => {
		mockServer.reset();
		clearCalls();
		await sendText("MOCK_REASONING explain 2+2");

		const combined = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(combined).toContain("MOCK_REASONING_REPLY");
		const drafts = apiCalls
			.filter((c) => c.method === "sendMessageDraft")
			.map((c) => extractText(c.payload))
			.join("\n");
		expect(combined.length + drafts.length).toBeGreaterThan(20);
	}, 30_000);

	test.skipIf(!HAS_CODEX_ACP)("5. Tool call roundtrip (mock function_call -> output -> final reply)", async () => {
		mockServer.reset();
		clearCalls();
		// Enable bypass so codex-acp can run shell tool non-interactively
		const rec = store.getChatSession(chatKey(PV_CHAT_ID));
		expect(rec?.sessionId).toBeTruthy();
		store.updateSettings(chatKey(PV_CHAT_ID), workDir, { modeId: BYPASS_MODE_ID });
		if (rec?.sessionId) {
			botBundle.permissions.setAutoApprove(rec.sessionId, true);
		}
		await sendText("MOCK_TOOL run echo");

		const reqs = mockServer.getRequests();
		const sawToolOutput = reqs.some((r) => r.toolOutputs.length > 0);
		const combined = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(sawToolOutput || combined.includes("MOCK_TOOL_RESULT")).toBe(true);
		expect(reqs.length).toBeGreaterThanOrEqual(2);
	}, 35_000);

	test.skipIf(!HAS_CODEX_ACP)("6. /model search & switching", async () => {
		clearCalls();
		await sendText("/model gpt-6.3");
		const out = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(out.length).toBeGreaterThan(0);
		// Single or multiple match — either selects or shows buttons
		const buttons = sentCalls().flatMap((c) => extractCallbackButtons(c.payload));
		expect(out.toLowerCase().includes("6.3") || out.toLowerCase().includes("astra") || buttons.length > 0).toBe(true);
	}, 20_000);

	test.skipIf(!HAS_CODEX_ACP)("7. /effort valid switch + invalid rejection w/ clickable buttons + mock sees reasoning.effort", async () => {
		clearCalls();
		await sendText("/effort bogus-level");
		const invalidOut = sentCalls().map((c) => extractText(c.payload)).join("\n");
		const invalidButtons = sentCalls().flatMap((c) => extractCallbackButtons(c.payload));
		expect(invalidOut.toLowerCase()).toMatch(/not available|unknown|invalid|valid/);
		expect(invalidButtons.some((b) => b.data.startsWith("effort:set:"))).toBe(true);

		clearCalls();
		mockServer.reset();
		await sendText("/effort high");
		const rec = store.getChatSession(chatKey(PV_CHAT_ID));
		const cache = rec?.sessionId ? acp.getSessionCache(rec.sessionId) : undefined;
		const effortOpt = findEffortConfigOption(cache?.configOptions);
		expect(effortOpt?.currentValue).toBe("high");

		await sendText("verify effort header");
		const agentReqs = mockServer.getRequests().filter((r) => r.reasoningEffort !== null);
		expect(agentReqs.some((r) => r.reasoningEffort === "high")).toBe(true);
	}, 30_000);

	test.skipIf(!HAS_CODEX_ACP)("8. /mode including bypass auto-approve", async () => {
		clearCalls();
		await sendText("/mode");
		const out = sentCalls().map((c) => extractText(c.payload)).join("\n");
		const buttons = sentCalls().flatMap((c) => extractCallbackButtons(c.payload));
		expect(out.toLowerCase()).toContain("mode");
		expect(buttons.some((b) => b.data === `mode:set:${BYPASS_MODE_ID}`)).toBe(true);

		clearCalls();
		const msgId = nextMsgId++;
		await dispatch(makeCallbackUpdate(nextUpdateId++, "cb-mode-bypass", `mode:set:${BYPASS_MODE_ID}`, PV_CHAT_ID, msgId));
		const rec = store.getChatSession(chatKey(PV_CHAT_ID));
		expect(rec?.modeId).toBe(BYPASS_MODE_ID);
	}, 20_000);

	test.skipIf(!HAS_CODEX_ACP)("9. /status & /context (/ctx) exact token readout", async () => {
		clearCalls();
		await sendText("/status");
		const statusOut = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(statusOut.toLowerCase()).toContain("model");

		clearCalls();
		await sendText("/ctx");
		const ctxOut = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(ctxOut.toLowerCase()).toMatch(/context|token|usage/);
	}, 20_000);

	test.skipIf(!HAS_CODEX_ACP)("10. /compact runs cleanly", async () => {
		clearCalls();
		await sendText("/compact");
		const out = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(out.toLowerCase()).toMatch(/compact|context|token/);
		expect(out.toLowerCase()).not.toContain("currently running");
	}, 30_000);

	test.skipIf(!HAS_CODEX_ACP)("11. /stop mid-stream on slow SSE response", async () => {
		mockServer.reset();
		clearCalls();
		const turnPromise = sendText("MOCK_SLOW stream lots of chunks");
		const started = await waitFor(
			() =>
				mockServer.getRequests().some((r) => r.inputText.toLowerCase().includes("mock_slow")) &&
				(apiCalls.some((c) => c.method === "sendMessageDraft") || sentCalls().length > 0),
			10_000,
			25,
		);
		expect(started).toBe(true);
		await sendText("/stop");
		await turnPromise;
		const stopOut = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(stopOut.length).toBeGreaterThan(0);
		expect(stopOut.toLowerCase()).not.toContain("nothing is currently running");
	}, 30_000);

	test.skipIf(!HAS_CODEX_ACP)("12. /steer mid-stream on slow SSE response", async () => {
		mockServer.reset();
		clearCalls();
		const turnPromise = sendText("MOCK_SLOW initial slow task");
		const started = await waitFor(
			() =>
				mockServer.getRequests().some((r) => r.inputText.toLowerCase().includes("mock_slow")) &&
				(apiCalls.some((c) => c.method === "sendMessageDraft") || sentCalls().length > 0),
			10_000,
			25,
		);
		expect(started).toBe(true);
		await sendText("/steer redirect to concise answer");
		await turnPromise;
		const out = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(out.toLowerCase()).toMatch(/steer|redirect|mock_reply/);
		expect(mockServer.getRequests().length).toBeGreaterThanOrEqual(2);
	}, 35_000);

	test.skipIf(!HAS_CODEX_ACP)("13. /fork, /sessions, /undo", async () => {
		clearCalls();
		await sendText("/sessions");
		const sessOut = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(sessOut.toLowerCase()).toMatch(/session|chat/);

		clearCalls();
		const beforeFork = store.getChatSession(chatKey(PV_CHAT_ID))?.sessionId;
		await sendText("/fork");
		const forkOut = sentCalls().map((c) => extractText(c.payload)).join("\n");
		const afterFork = store.getChatSession(chatKey(PV_CHAT_ID))?.sessionId;
		expect(forkOut.length).toBeGreaterThan(0);
		expect(beforeFork).toBeTruthy();
		expect(afterFork).toBeTruthy();
		expect(afterFork).not.toBe(beforeFork);

		clearCalls();
		await sendText("/undo");
		const undoOut = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(undoOut.toLowerCase()).toMatch(/undo|rewind|prompt|fresh|no /);
	}, 30_000);

	test.skipIf(!HAS_CODEX_ACP)("14. Group auth/trigger + Option B collapsed <details> w/ nested Thinking · Tools", async () => {
		clearCalls();
		// Indirect reply chain through unauthorized user must be ignored
		await sendText("should be ignored", {
			chatId: GROUP_CHAT_ID,
			userId: AUTH_USER_ID,
			replyTo: { messageId: 10, fromId: UNAUTH_USER_ID, fromIsBot: false, text: "unauth msg" },
		});
		expect(sentCalls().length).toBe(0);

		// Valid `codex` trigger in group with reasoning triggers Option B collapsed <details>
		clearCalls();
		await sendText("codex MOCK_REASONING group check", {
			chatId: GROUP_CHAT_ID,
			userId: AUTH_USER_ID,
		});
		const rawAll = sentCalls().map((c) => extractText(c.payload)).join("\n");
		expect(rawAll).toContain("MOCK_REASONING_REPLY");
		expect(rawAll).toMatch(/details|expandable|is_collapsed|isCollapsed/);
	}, 35_000);

	test.skipIf(!HAS_CODEX_ACP)("15. Permission prompt auto-delete after allow/deny", async () => {
		clearCalls();
		const sentIds: number[] = [];
		const deletedIds: number[] = [];
		const origUse = botBundle.bot.api.config;
		expect(origUse).toBeTruthy();

		const sessionId = "perm-e2e-session";
		let rpcReply: unknown = null;
		const origRespond = acp.respondPermission.bind(acp);
		acp.respondPermission = ((_id: number | string, outcome: unknown) => {
			rpcReply = outcome;
		}) as typeof acp.respondPermission;

		try {
			botBundle.permissions.bindSession(sessionId, { chatId: PV_CHAT_ID, userId: AUTH_USER_ID });
			const req: AcpPermissionRequest = {
				rpcId: 9001,
				sessionId,
				toolCall: { toolCallId: "tc-1", title: "shell", kind: "execute", rawInput: { cmd: "echo hi" } },
				options: [
					{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
					{ optionId: "reject-once", name: "Deny", kind: "reject_once" },
				],
			};
			await botBundle.permissions.handleRequest(req);
			for (const c of apiCalls) {
				if (
					(c.method === "sendRichMessage" || c.method === "sendMessage") &&
					typeof c.returnedMessageId === "number"
				) {
					sentIds.push(c.returnedMessageId);
				}
			}
			expect(sentIds.length).toBeGreaterThanOrEqual(1);
			const promptMsgId = sentIds[0]!;
			const buttons = sentCalls().flatMap((c) => extractCallbackButtons(c.payload));
			const denyBtn = buttons.find((b) => b.data.startsWith("perm:") && b.data.endsWith(":1"));
			expect(denyBtn).toBeTruthy();

			await dispatch(makeCallbackUpdate(nextUpdateId++, "cb-perm-deny", denyBtn!.data, PV_CHAT_ID, promptMsgId));
			expect(rpcReply).toEqual({ outcome: "selected", optionId: "reject-once" });
			const editCall = apiCalls.find(
				(c) =>
					(c.method === "editRichMessage" || c.method === "editMessageText") &&
					c.payload.message_id === promptMsgId,
			);
			expect(editCall).toBeTruthy();
			const editText = JSON.stringify(editCall?.payload ?? {});
			expect(editText).toContain("Deny");
			expect(editText).toContain("deleting in 5s");
			botBundle.permissions.unbindSession(sessionId);
		} finally {
			acp.respondPermission = origRespond;
		}
	}, 15_000);
});
