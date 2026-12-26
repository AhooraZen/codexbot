export interface UsageDetails {
	readonly input_tokens: number;
	readonly input_tokens_details: {
		readonly cached_tokens: number;
	};
	readonly output_tokens: number;
	readonly output_tokens_details: {
		readonly reasoning_tokens: number;
	};
	readonly total_tokens: number;
}

export interface CapturedRequest {
	readonly id: number;
	readonly method: string;
	readonly path: string;
	readonly model: string;
	readonly reasoningEffort: string | null;
	readonly stream: boolean;
	readonly input: unknown;
	readonly inputText: string;
	readonly headers: Record<string, string>;
	readonly toolOutputs: readonly string[];
	readonly body: Record<string, unknown>;
	readonly timestamp: string;
}

export interface MockOpenAIServerOptions {
	readonly port?: number;
	readonly hostname?: string;
	readonly slowChunkDelayMs?: number;
	readonly slowChunks?: number;
	readonly defaultModel?: string;
	readonly models?: readonly string[];
}

export interface MockServerHandle {
	readonly url: string;
	readonly baseUrl: string;
	readonly port: number;
	readonly stop: (closeActiveConnections?: boolean) => void;
	readonly getRequests: () => CapturedRequest[];
	readonly reset: () => void;
}

interface ReasoningSummaryPart {
	readonly type: "summary_text";
	readonly text: string;
}

interface ReasoningOutputItem {
	readonly id: string;
	readonly type: "reasoning";
	readonly summary: readonly ReasoningSummaryPart[];
}

interface OutputTextContentPart {
	readonly type: "output_text";
	readonly text: string;
	readonly annotations: readonly [];
}

interface MessageOutputItem {
	readonly id: string;
	readonly type: "message";
	readonly status: "in_progress" | "completed";
	readonly role: "assistant";
	readonly content: readonly OutputTextContentPart[];
}

interface FunctionCallOutputItem {
	readonly id: string;
	readonly type: "function_call";
	readonly status: "in_progress" | "completed";
	readonly call_id: string;
	readonly name: string;
	readonly arguments: string;
}

type ResponseOutputItem = ReasoningOutputItem | MessageOutputItem | FunctionCallOutputItem;

type TriggerMode =
	| "normal"
	| "reasoning"
	| "slow"
	| "tool_call"
	| "tool_followup"
	| "long_markdown";

interface DeclaredTool {
	readonly name: string;
	readonly type: string;
	readonly raw: Record<string, unknown>;
}

const DEFAULT_MODELS: readonly string[] = [
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.3-codex",
	"o4-mini",
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headersToRecord(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	headers.forEach((value, key) => {
		out[key.toLowerCase()] = value;
	});
	return out;
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			parts.push(part);
			continue;
		}
		if (!isRecord(part)) continue;
		const text = part.text;
		if (typeof text === "string") parts.push(text);
	}
	return parts.join("\n");
}

function extractLatestUserText(input: unknown): string {
	if (typeof input === "string") return input;
	if (!Array.isArray(input)) return "";
	for (let i = input.length - 1; i >= 0; i -= 1) {
		const item = input[i];
		if (!isRecord(item)) continue;
		if (item.role === "user") {
			const text = extractTextFromContent(item.content);
			if (text.trim().length > 0) return text;
		}
	}
	const fallback: string[] = [];
	for (const item of input) {
		if (!isRecord(item)) continue;
		const text = extractTextFromContent(item.content);
		if (text.trim().length > 0) fallback.push(text);
	}
	return fallback.join("\n");
}

function extractToolOutputs(input: unknown): string[] {
	if (!Array.isArray(input)) return [];
	const outputs: string[] = [];
	for (const item of input) {
		if (!isRecord(item)) continue;
		if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
			const out = item.output;
			if (typeof out === "string") {
				outputs.push(out);
			} else if (out !== undefined) {
				outputs.push(JSON.stringify(out));
			}
		}
	}
	return outputs;
}

function extractDeclaredTools(tools: unknown): DeclaredTool[] {
	if (!Array.isArray(tools)) return [];
	const result: DeclaredTool[] = [];
	for (const tool of tools) {
		if (!isRecord(tool)) continue;
		const type = typeof tool.type === "string" ? tool.type : "function";
		const name =
			typeof tool.name === "string"
				? tool.name
				: isRecord(tool.function) && typeof tool.function.name === "string"
					? tool.function.name
					: "";
		if (name.length > 0) {
			result.push({ name, type, raw: tool });
		}
	}
	return result;
}

function selectFunctionCall(tools: readonly DeclaredTool[]): { name: string; args: string } {
	const shellTool = tools.find(
		(t) =>
			t.type === "function" &&
			(t.name === "shell" || t.name === "exec_command" || t.name === "shell_command"),
	);
	if (shellTool) {
		if (shellTool.name === "exec_command") {
			return { name: shellTool.name, args: JSON.stringify({ cmd: "echo MOCK_TOOL_OK" }) };
		}
		if (shellTool.name === "shell_command") {
			return { name: shellTool.name, args: JSON.stringify({ command: "echo MOCK_TOOL_OK" }) };
		}
		return {
			name: shellTool.name,
			args: JSON.stringify({ command: ["bash", "-lc", "echo MOCK_TOOL_OK"] }),
		};
	}

	const firstFunc = tools.find((t) => t.type === "function");
	if (firstFunc) {
		return { name: firstFunc.name, args: JSON.stringify({ command: "echo MOCK_TOOL_OK" }) };
	}

	return { name: "shell", args: JSON.stringify({ command: ["echo", "MOCK_TOOL_OK"] }) };
}

function detectTrigger(inputText: string, toolOutputs: readonly string[]): TriggerMode {
	if (toolOutputs.length > 0) return "tool_followup";
	const lower = inputText.toLowerCase();
	if (lower.includes("mock_slow") || lower.includes("slow stream") || lower.includes("slow sse")) {
		return "slow";
	}
	if (lower.includes("mock_tool") || lower.includes("tool call") || lower.includes("run tool")) {
		return "tool_call";
	}
	if (
		lower.includes("mock_reasoning") ||
		lower.includes("mock_think") ||
		lower.includes("reasoning summary")
	) {
		return "reasoning";
	}
	if (lower.includes("mock_long") || lower.includes("long markdown")) {
		return "long_markdown";
	}
	return "normal";
}

function buildUsage(inputText: string, outputText: string, reasoningText: string): UsageDetails {
	const inputTokens = Math.max(12, Math.ceil(inputText.length / 3) + 16);
	const cachedTokens = Math.floor(inputTokens / 3);
	const reasoningTokens = reasoningText.length > 0 ? Math.max(8, Math.ceil(reasoningText.length / 4)) : 0;
	const outputTokens = Math.max(6, Math.ceil(outputText.length / 3) + reasoningTokens);
	return {
		input_tokens: inputTokens,
		input_tokens_details: {
			cached_tokens: cachedTokens,
		},
		output_tokens: outputTokens,
		output_tokens_details: {
			reasoning_tokens: reasoningTokens,
		},
		total_tokens: inputTokens + outputTokens,
	};
}

function buildLongMarkdownReply(model: string, effort: string | null): string {
	const rows = Array.from({ length: 18 }, (_, idx) => {
		const id = idx + 1;
		return `| item_${id} | ${id % 2 === 0 ? "ready" : "active"} | ${id * 128} | Deterministic mock row #${id} verifying long-table rendering and quote preservation |`;
	}).join("\n");

	const fillerLines = Array.from(
		{ length: 24 },
		(_, idx) =>
			`- Section ${idx + 1}: Mock verification paragraph confirming long markdown output exceeds 4000 characters without premature truncation or malformed entity boundaries (chunk=${idx + 1}).`,
	).join("\n");

	return [
		`## Long Markdown Verification (${model}, effort=${effort ?? "default"})`,
		"",
		"| Key | State | Tokens | Notes |",
		"| --- | --- | ---: | --- |",
		rows,
		"",
		"```ts",
		"export function verifyLongReply(input: string): { length: number; ok: boolean } {",
		"  return { length: input.length, ok: input.length > 4000 };",
		"}",
		"```",
		"",
		"متن فارسی برای بررسی نمایش راست‌به‌چپ (RTL) و حفظ کامل جدول‌ها، کدها و نشانه‌گذاری در پاسخ‌های طولانی.",
		"",
		"<aside>==highlighted note== inside aside block for rich markdown parity.</aside>",
		"",
		fillerLines,
		"",
		"<footer>==status: ok== · **bold footer** · `codex-mock`</footer>",
	].join("\n");
}

function splitIntoChunks(text: string, chunkSize: number): string[] {
	const chunks: string[] = [];
	for (let i = 0; i < text.length; i += chunkSize) {
		chunks.push(text.slice(i, i + chunkSize));
	}
	return chunks.length > 0 ? chunks : [""];
}

function delay(ms: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function formatSseEvent(event: string, data: Record<string, unknown>): string {
	return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
}

function buildResponseEnvelope(params: {
	id: string;
	model: string;
	status: "in_progress" | "completed";
	output: readonly ResponseOutputItem[];
	usage: UsageDetails | null;
	reasoningEffort: string | null;
	createdAt: number;
}): Record<string, unknown> {
	return {
		id: params.id,
		object: "response",
		created_at: params.createdAt,
		status: params.status,
		error: null,
		incomplete_details: null,
		model: params.model,
		output: params.output,
		reasoning: {
			effort: params.reasoningEffort,
			summary: "auto",
		},
		usage: params.usage,
	};
}

export function startMockOpenAIServer(options: MockOpenAIServerOptions = {}): MockServerHandle {
	const hostname = options.hostname ?? "127.0.0.1";
	const port = options.port ?? 0;
	const slowChunkDelayMs = options.slowChunkDelayMs ?? 150;
	const slowChunks = options.slowChunks ?? 40;
	const defaultModel = options.defaultModel ?? "gpt-5.4";
	const models = options.models ?? DEFAULT_MODELS;

	const requests: CapturedRequest[] = [];
	let seq = 0;

	const server = Bun.serve({
		hostname,
		port,
		async fetch(req: Request): Promise<Response> {
			const url = new URL(req.url);
			const path = url.pathname;

			if (req.method === "GET" && path === "/health") {
				return Response.json({ ok: true });
			}

			if (req.method === "GET" && path === "/__requests") {
				const limitRaw = url.searchParams.get("limit");
				const limit = limitRaw ? Number.parseInt(limitRaw, 10) : NaN;
				const data =
					Number.isFinite(limit) && limit > 0 ? requests.slice(-limit) : requests.slice();
				return Response.json({ requests: data });
			}

			if (req.method === "POST" && path === "/__reset") {
				requests.length = 0;
				seq = 0;
				return Response.json({ ok: true });
			}

			if (req.method === "GET" && path === "/v1/models") {
				const now = Math.floor(Date.now() / 1000);
				return Response.json({
					object: "list",
					data: models.map((id) => ({
						id,
						object: "model",
						created: now,
						owned_by: "mock-openai",
					})),
				});
			}

			if (req.method === "POST" && path === "/v1/responses") {
				let parsed: Record<string, unknown> = {};
				try {
					const raw: unknown = await req.json();
					if (isRecord(raw)) parsed = raw;
				} catch {
					return Response.json(
						{ error: { message: "Invalid JSON body", type: "invalid_request_error" } },
						{ status: 400 },
					);
				}

				seq += 1;
				const id = seq;
				const model = typeof parsed.model === "string" && parsed.model.length > 0 ? parsed.model : defaultModel;
				const reasoningObj = isRecord(parsed.reasoning) ? parsed.reasoning : null;
				const reasoningEffort =
					reasoningObj && typeof reasoningObj.effort === "string" ? reasoningObj.effort : null;
				const stream = parsed.stream === true;
				const input = parsed.input;
				const inputText = extractLatestUserText(input);
				const toolOutputs = extractToolOutputs(input);
				const declaredTools = extractDeclaredTools(parsed.tools);

				requests.push({
					id,
					method: req.method,
					path,
					model,
					reasoningEffort,
					stream,
					input,
					inputText,
					headers: headersToRecord(req.headers),
					toolOutputs,
					body: parsed,
					timestamp: new Date().toISOString(),
				});

				const trigger = detectTrigger(inputText, toolOutputs);
				const createdAt = Math.floor(Date.now() / 1000);
				const responseId = `resp_mock_${id}`;
				const msgItemId = `msg_mock_${id}`;
				const reasoningItemId = `rs_mock_${id}`;
				const callItemId = `fc_mock_${id}`;
				const callId = `call_mock_${id}`;

				const snippet = inputText.replace(/\s+/g, " ").trim().slice(0, 80);
				let reasoningText = "";
				let assistantText = "";
				let toolCall: { name: string; args: string } | null = null;

				switch (trigger) {
					case "reasoning":
						reasoningText = `Analyzing request for model=${model} effort=${reasoningEffort ?? "default"}. Planning deterministic response.`;
						assistantText = `MOCK_REASONING_REPLY model=${model} effort=${reasoningEffort ?? "default"} text=${snippet}`;
						break;
					case "slow":
						assistantText = Array.from(
							{ length: slowChunks },
							(_, i) => `chunk-${i + 1} `,
						).join("");
						break;
					case "tool_call":
						toolCall = selectFunctionCall(declaredTools);
						break;
					case "tool_followup": {
						const latestToolOut = (toolOutputs[toolOutputs.length - 1] ?? "").trim().slice(0, 120);
						assistantText = `MOCK_TOOL_RESULT model=${model} effort=${reasoningEffort ?? "default"} output=${latestToolOut}`;
						break;
					}
					case "long_markdown":
						assistantText = buildLongMarkdownReply(model, reasoningEffort);
						break;
					case "normal":
					default:
						assistantText = `MOCK_REPLY model=${model} effort=${reasoningEffort ?? "default"} text=${snippet}`;
						break;
				}

				const usage = buildUsage(
					inputText,
					toolCall ? toolCall.args : assistantText,
					reasoningText,
				);

				if (!stream) {
					const output: ResponseOutputItem[] = [];
					if (reasoningText.length > 0) {
						output.push({
							id: reasoningItemId,
							type: "reasoning",
							summary: [{ type: "summary_text", text: reasoningText }],
						});
					}
					if (toolCall) {
						output.push({
							id: callItemId,
							type: "function_call",
							status: "completed",
							call_id: callId,
							name: toolCall.name,
							arguments: toolCall.args,
						});
					} else {
						output.push({
							id: msgItemId,
							type: "message",
							status: "completed",
							role: "assistant",
							content: [{ type: "output_text", text: assistantText, annotations: [] }],
						});
					}

					return Response.json(
						buildResponseEnvelope({
							id: responseId,
							model,
							status: "completed",
							output,
							usage,
							reasoningEffort,
							createdAt,
						}),
					);
				}

				const encoder = new TextEncoder();
				let sequenceNumber = 0;
				const nextSeq = (): number => {
					const current = sequenceNumber;
					sequenceNumber += 1;
					return current;
				};

				const bodyStream = new ReadableStream<Uint8Array>({
					async start(controller) {
						const send = (event: string, data: Record<string, unknown>): boolean => {
							if (req.signal.aborted) return false;
							try {
								controller.enqueue(
									encoder.encode(formatSseEvent(event, { ...data, sequence_number: nextSeq() })),
								);
								return true;
							} catch {
								return false;
							}
						};

						const createdEnvelope = buildResponseEnvelope({
							id: responseId,
							model,
							status: "in_progress",
							output: [],
							usage: null,
							reasoningEffort,
							createdAt,
						});

						send("response.created", { response: createdEnvelope });
						send("response.in_progress", { response: createdEnvelope });

						const completedItems: ResponseOutputItem[] = [];
						let outputIndex = 0;

						if (reasoningText.length > 0) {
							const rsAdded: ReasoningOutputItem = {
								id: reasoningItemId,
								type: "reasoning",
								summary: [],
							};
							send("response.output_item.added", {
								output_index: outputIndex,
								item: rsAdded,
							});
							send("response.reasoning_summary_part.added", {
								item_id: reasoningItemId,
								output_index: outputIndex,
								summary_index: 0,
								part: { type: "summary_text", text: "" },
							});

							for (const delta of splitIntoChunks(reasoningText, 24)) {
								if (!send("response.reasoning_summary_text.delta", {
									item_id: reasoningItemId,
									output_index: outputIndex,
									summary_index: 0,
									delta,
								})) {
									return;
								}
							}

							send("response.reasoning_summary_text.done", {
								item_id: reasoningItemId,
								output_index: outputIndex,
								summary_index: 0,
								text: reasoningText,
							});
							send("response.reasoning_summary_part.done", {
								item_id: reasoningItemId,
								output_index: outputIndex,
								summary_index: 0,
								part: { type: "summary_text", text: reasoningText },
							});

							const rsDone: ReasoningOutputItem = {
								id: reasoningItemId,
								type: "reasoning",
								summary: [{ type: "summary_text", text: reasoningText }],
							};
							completedItems.push(rsDone);
							send("response.output_item.done", {
								output_index: outputIndex,
								item: rsDone,
							});
							outputIndex += 1;
						}

						if (toolCall) {
							const callAdded: FunctionCallOutputItem = {
								id: callItemId,
								type: "function_call",
								status: "in_progress",
								call_id: callId,
								name: toolCall.name,
								arguments: "",
							};
							send("response.output_item.added", {
								output_index: outputIndex,
								item: callAdded,
							});
							for (const delta of splitIntoChunks(toolCall.args, 20)) {
								if (!send("response.function_call_arguments.delta", {
									item_id: callItemId,
									output_index: outputIndex,
									delta,
								})) {
									return;
								}
							}
							send("response.function_call_arguments.done", {
								item_id: callItemId,
								output_index: outputIndex,
								arguments: toolCall.args,
							});
							const callDone: FunctionCallOutputItem = {
								...callAdded,
								status: "completed",
								arguments: toolCall.args,
							};
							completedItems.push(callDone);
							send("response.output_item.done", {
								output_index: outputIndex,
								item: callDone,
							});
						} else {
							const msgAdded: MessageOutputItem = {
								id: msgItemId,
								type: "message",
								status: "in_progress",
								role: "assistant",
								content: [],
							};
							send("response.output_item.added", {
								output_index: outputIndex,
								item: msgAdded,
							});
							send("response.content_part.added", {
								item_id: msgItemId,
								output_index: outputIndex,
								content_index: 0,
								part: { type: "output_text", text: "", annotations: [] },
							});

							const chunks =
								trigger === "slow"
									? Array.from({ length: slowChunks }, (_, i) => `chunk-${i + 1} `)
									: splitIntoChunks(assistantText, trigger === "long_markdown" ? 120 : 24);

							for (const delta of chunks) {
								if (trigger === "slow") {
									const ok = await delay(slowChunkDelayMs, req.signal);
									if (!ok) {
										try {
											controller.close();
										} catch {
											// already closed
										}
										return;
									}
								}
								if (!send("response.output_text.delta", {
									item_id: msgItemId,
									output_index: outputIndex,
									content_index: 0,
									delta,
								})) {
									try {
										controller.close();
									} catch {
										// already closed
									}
									return;
								}
							}

							send("response.output_text.done", {
								item_id: msgItemId,
								output_index: outputIndex,
								content_index: 0,
								text: assistantText,
							});
							send("response.content_part.done", {
								item_id: msgItemId,
								output_index: outputIndex,
								content_index: 0,
								part: { type: "output_text", text: assistantText, annotations: [] },
							});
							const msgDone: MessageOutputItem = {
								id: msgItemId,
								type: "message",
								status: "completed",
								role: "assistant",
								content: [{ type: "output_text", text: assistantText, annotations: [] }],
							};
							completedItems.push(msgDone);
							send("response.output_item.done", {
								output_index: outputIndex,
								item: msgDone,
							});
						}

						send("response.completed", {
							response: buildResponseEnvelope({
								id: responseId,
								model,
								status: "completed",
								output: completedItems,
								usage,
								reasoningEffort,
								createdAt,
							}),
						});

						try {
							controller.close();
						} catch {
							// already closed
						}
					},
				});

				return new Response(bodyStream, {
					status: 200,
					headers: {
						"content-type": "text/event-stream; charset=utf-8",
						"cache-control": "no-cache",
						connection: "keep-alive",
					},
				});
			}

			return Response.json({ error: { message: `Not found: ${path}` } }, { status: 404 });
		},
	});

	const boundPort = server.port ?? port;
	const url = `http://${hostname}:${boundPort}`;
	const baseUrl = `${url}/v1`;

	return {
		url,
		baseUrl,
		port: boundPort,
		stop: (closeActiveConnections = true) => {
			server.stop(closeActiveConnections);
		},
		getRequests: () => requests.slice(),
		reset: () => {
			requests.length = 0;
			seq = 0;
		},
	};
}
