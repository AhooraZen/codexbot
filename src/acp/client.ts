import { type Subprocess } from "bun";
import { z } from "zod";
import { buildCodexChildEnv } from "./env";
import { sortAndDedupeSessions } from "./sessions";
import {
	type AcpConfigOption,
	AcpConfigOptionSchema,
	type AcpContentBlock,
	type AcpHttpMcpServer,
	type AcpInitializeResult,
	AcpInitializeResultSchema,
	type AcpPermissionRequest,
	AcpPermissionRequestParamsSchema,
	type AcpPromptResult,
	AcpPromptResultSchema,
	AcpSessionResponseSchema,
	type AcpSessionCache,
	type AcpSessionState,
	AcpSessionStateSchema,
	type AcpSessionSummary,
	AcpSessionSummarySchema,
	type AcpSessionUpdate,
	parseJsonRpcEnvelopeFast,
	parseSessionUpdateNotificationFast,
} from "./types";

export interface AcpClientOptions {
	readonly codexAcpBin: string;
	readonly codexBin?: string;
	readonly codexHome?: string;
	readonly openaiBaseUrl?: string;
	readonly openaiApiKey?: string;
	readonly skipPermissions?: boolean;
	readonly sandbox?: boolean;
	readonly logFile?: string;
	readonly proxyUrl?: string;
}

interface PendingRpc {
	readonly method: string;
	readonly resolve: (value: unknown) => void;
	readonly reject: (err: Error) => void;
	readonly timer?: ReturnType<typeof setTimeout>;
}

export type SessionUpdateHandler = (update: AcpSessionUpdate) => void;
export type PermissionRequestHandler = (req: AcpPermissionRequest) => void | Promise<void>;

const ListSessionsResultSchema = z.object({
	sessions: z.array(AcpSessionSummarySchema),
	nextCursor: z.string().nullable().optional(),
});

const SetConfigResultSchema = z.object({
	configOptions: z.array(AcpConfigOptionSchema),
});

const DEFAULT_CANCEL_GRACE_MS = 1_500;
const LIST_SESSIONS_CACHE_TTL_MS = 45_000;
const LIST_SESSIONS_STALE_TTL_MS = 3 * 60_000;
const MAX_SESSION_CACHE = 500;
const EFFORT_OPTION_IDS = new Set(["reasoning_effort", "thought_level", "effort"]);

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
	if (map.has(key)) {
		map.delete(key);
	} else if (map.size >= maxSize) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}

/** Find the session's reasoning/effort config option across codex-acp and legacy/mock schemas. */
export function findEffortConfigOption(
	configOptions: readonly AcpConfigOption[] | undefined,
): AcpConfigOption | undefined {
	if (!configOptions || configOptions.length === 0) return undefined;
	return (
		configOptions.find((o) => o.id === "reasoning_effort") ??
		configOptions.find((o) => o.category === "thought_level") ??
		configOptions.find((o) => o.id === "thought_level") ??
		configOptions.find((o) => o.id === "effort")
	);
}

/** Resolve an effort alias (e.g. `thought_level` / `effort`) to the session's actual config option id. */
export function resolveEffortConfigId(
	configOptions: readonly AcpConfigOption[] | undefined,
	requestedId: string,
): string {
	if (!configOptions || configOptions.length === 0) return requestedId;
	if (configOptions.some((o) => o.id === requestedId)) return requestedId;
	if (EFFORT_OPTION_IDS.has(requestedId)) {
		const effortOpt = findEffortConfigOption(configOptions);
		if (effortOpt) return effortOpt.id;
	}
	return requestedId;
}

/** Persistent JSON-RPC 2.0 client over `codex-acp` stdio. */
export class AcpClient {
	private readonly options: AcpClientOptions;
	private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
	private initPromise: Promise<AcpInitializeResult> | null = null;
	private initializedInfo: AcpInitializeResult | null = null;
	private startedAt = 0;
	private nextRpcId = 1;
	private closing = false;
	private listSessionsVersion = 0;
	private listSessionsCache: {
		readonly sessions: readonly AcpSessionSummary[];
		readonly freshUntil: number;
		readonly staleUntil: number;
	} | null = null;
	private listSessionsInFlight: Promise<readonly AcpSessionSummary[]> | null = null;

	private readonly pending = new Map<number | string, PendingRpc>();
	private readonly attachedSessions = new Set<string>();
	private readonly sessionCache = new Map<string, AcpSessionCache>();
	private readonly sessionListeners = new Map<string, Set<SessionUpdateHandler>>();
	private readonly permissionListeners = new Set<PermissionRequestHandler>();
	private readonly pendingSystemPrompts = new Map<string, string>();

	constructor(options: AcpClientOptions) {
		this.options = options;
	}

	get pid(): number | null {
		return this.proc?.pid ?? null;
	}

	get uptimeMs(): number {
		return this.proc && this.startedAt > 0 ? Date.now() - this.startedAt : 0;
	}

	get agentInfo(): AcpInitializeResult["agentInfo"] | undefined {
		return this.initializedInfo?.agentInfo;
	}

	isSessionAttached(sessionId: string): boolean {
		return this.proc !== null && this.attachedSessions.has(sessionId);
	}

	getSessionCache(sessionId: string): AcpSessionCache | undefined {
		return this.sessionCache.get(sessionId);
	}

	setCachedUsage(sessionId: string, usage: { used: number; size: number } | undefined): void {
		const cache = this.ensureSessionCache(sessionId);
		cache.usage = usage;
	}

	onSessionUpdate(sessionId: string, handler: SessionUpdateHandler): () => void {
		let set = this.sessionListeners.get(sessionId);
		if (!set) {
			set = new Set();
			this.sessionListeners.set(sessionId, set);
		}
		set.add(handler);
		return () => {
			set?.delete(handler);
			if (set && set.size === 0) {
				this.sessionListeners.delete(sessionId);
			}
		};
	}

	onPermissionRequest(handler: PermissionRequestHandler): () => void {
		this.permissionListeners.add(handler);
		return () => {
			this.permissionListeners.delete(handler);
		};
	}

	async ensureConnected(): Promise<AcpInitializeResult> {
		if (this.proc && this.initializedInfo) {
			return this.initializedInfo;
		}
		if (this.initPromise) {
			return this.initPromise;
		}
		this.initPromise = this.spawnAndInitialize().finally(() => {
			this.initPromise = null;
		});
		return this.initPromise;
	}

	private async spawnAndInitialize(): Promise<AcpInitializeResult> {
		this.closing = false;
		const cmd = [this.options.codexAcpBin];
		const childEnv = buildCodexChildEnv({
			proxyUrl: this.options.proxyUrl,
			codexHome: this.options.codexHome,
			openaiBaseUrl: this.options.openaiBaseUrl,
			openaiApiKey: this.options.openaiApiKey,
		});
		if (this.options.codexBin && this.options.codexBin !== "codex") {
			childEnv.CODEX_PATH = this.options.codexBin;
		}
		if (this.options.skipPermissions) {
			childEnv.INITIAL_AGENT_MODE = "agent-full-access";
		} else if (this.options.sandbox) {
			childEnv.INITIAL_AGENT_MODE = "workspace-write";
		}

		const proc = Bun.spawn(cmd, {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: childEnv,
		});
		this.proc = proc;
		this.startedAt = Date.now();
		this.attachedSessions.clear();

		void this.readStdoutLoop(proc);
		void this.readStderrLoop(proc);
		void proc.exited.then((code) => {
			if (this.proc !== proc) return;
			this.handleProcessExit(code);
		});

		const rawInit = await this.sendRawRequest(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
				},
				clientInfo: { name: "codexbot", version: "0.1.0" },
			},
			20_000,
		);
		const parsed = AcpInitializeResultSchema.parse(rawInit);
		const hasApiKey = Boolean(
			this.options.openaiApiKey || childEnv.OPENAI_API_KEY || childEnv.CODEX_API_KEY,
		);
		const supportsApiKeyAuth = parsed.authMethods?.some((m) => m.id === "api-key") ?? false;
		if (hasApiKey && supportsApiKeyAuth) {
			await this.sendRawRequest("authenticate", { methodId: "api-key" }, 15_000).catch((err) => {
				console.warn("[codex-acp] api-key authenticate failed:", err);
			});
		}
		this.initializedInfo = parsed;
		return parsed;
	}

	private invalidateSessionListCache(): void {
		this.listSessionsVersion++;
		this.listSessionsCache = null;
	}

	private handleProcessExit(code: number): void {
		this.proc = null;
		this.initializedInfo = null;
		this.attachedSessions.clear();
		this.startedAt = 0;
		this.invalidateSessionListCache();
		this.listSessionsInFlight = null;
		const reason = this.closing
			? new Error("ACP client shut down")
			: new Error(`ACP process exited unexpectedly (code ${code})`);
		for (const entry of this.pending.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(reason);
		}
		this.pending.clear();
		if (!this.closing) {
			console.error(`[acp] ${reason.message}`);
		}
	}

	private dispatchRawLine(rawLine: string): void {
		if (rawLine.length === 0) return;
		if (rawLine.charCodeAt(0) === 123) {
			this.handleInboundLine(rawLine);
			return;
		}
		const trimmed = rawLine.trim();
		if (trimmed.length > 0) {
			this.handleInboundLine(trimmed);
		}
	}

	private async readStdoutLoop(proc: Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
		const reader = proc.stdout.getReader();
		const decoder = new TextDecoder();
		let pending = "";
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				const chunk = decoder.decode(value, { stream: true });
				if (chunk.length === 0) continue;
				let nl = chunk.indexOf("\n");
				if (nl === -1) {
					pending += chunk;
					continue;
				}
				let start = 0;
				if (pending.length > 0) {
					const end = nl > 0 && chunk.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
					const firstLine = end > 0 ? pending + chunk.slice(0, end) : pending;
					pending = "";
					this.dispatchRawLine(firstLine);
					start = nl + 1;
					nl = chunk.indexOf("\n", start);
				}
				while (nl !== -1) {
					if (nl > start) {
						const end = chunk.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
						if (end > start) {
							this.dispatchRawLine(chunk.slice(start, end));
						}
					}
					start = nl + 1;
					nl = chunk.indexOf("\n", start);
				}
				if (start < chunk.length) {
					pending = chunk.slice(start);
				}
			}
			const tail = pending + decoder.decode();
			if (tail.length > 0) {
				this.dispatchRawLine(tail);
			}
		} catch (err) {
			if (!this.closing) {
				console.error("[acp] stdout read error:", err);
			}
		} finally {
			reader.releaseLock();
		}
	}

	private async readStderrLoop(proc: Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
		const reader = proc.stderr.getReader();
		const decoder = new TextDecoder();
		let pending = "";
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				const chunk = decoder.decode(value, { stream: true });
				if (chunk.length === 0) continue;
				let nl = chunk.indexOf("\n");
				if (nl === -1) {
					pending += chunk;
					continue;
				}
				let start = 0;
				if (pending.length > 0) {
					const firstLine = (pending + chunk.slice(0, nl)).trim();
					pending = "";
					if (firstLine) console.warn(`[codex-acp] ${firstLine}`);
					start = nl + 1;
					nl = chunk.indexOf("\n", start);
				}
				while (nl !== -1) {
					const line = chunk.slice(start, nl).trim();
					start = nl + 1;
					if (line) console.warn(`[codex-acp] ${line}`);
					nl = chunk.indexOf("\n", start);
				}
				if (start < chunk.length) {
					pending = chunk.slice(start);
				}
			}
			const tail = (pending + decoder.decode()).trim();
			if (tail) console.warn(`[codex-acp] ${tail}`);
		} catch {
			// Ignore stderr close errors
		} finally {
			reader.releaseLock();
		}
	}

	private handleInboundLine(line: string): void {
		let rawJson: unknown;
		try {
			rawJson = JSON.parse(line);
		} catch {
			console.warn("[acp] Non-JSON stdout line:", line.slice(0, 200));
			return;
		}
		const msg = parseJsonRpcEnvelopeFast(rawJson);
		if (!msg) return;

		// 1. Hot path: session/update notification (method without id)
		if (msg.id === undefined) {
			if (msg.method === "session/update") {
				const parsed = parseSessionUpdateNotificationFast(msg.params);
				if (!parsed) return;
				this.handleSessionUpdate(parsed.sessionId, parsed.update);
			}
			return;
		}

		// 2. Server -> client JSON-RPC request (has both method and id)
		if (msg.method !== undefined) {
			this.handleServerRequest(msg.id, msg.method, msg.params);
			return;
		}

		// 3. JSON-RPC response to our outbound request
		const pending = this.pending.get(msg.id);
		if (!pending) return;
		if (pending.timer) clearTimeout(pending.timer);
		this.pending.delete(msg.id);
		if (msg.error) {
			pending.reject(new Error(`ACP ${pending.method} error (${msg.error.code}): ${msg.error.message}`));
		} else {
			pending.resolve(msg.result);
		}
	}

	private handleServerRequest(rpcId: number | string, method: string, params: unknown): void {
		if (method === "session/request_permission") {
			const parsed = AcpPermissionRequestParamsSchema.safeParse(params);
			if (!parsed.success) {
				this.sendJsonRpcError(rpcId, -32602, "Invalid permission request params");
				return;
			}
			if (this.permissionListeners.size === 0) {
				this.respondPermission(rpcId, { outcome: "cancelled" });
				return;
			}
			const req: AcpPermissionRequest = {
				rpcId,
				sessionId: parsed.data.sessionId,
				toolCall: parsed.data.toolCall,
				options: parsed.data.options,
			};
			for (const handler of this.permissionListeners) {
				Promise.resolve()
					.then(() => handler(req))
					.catch((err) => {
						console.error("[acp] permission listener error:", err);
					});
			}
			return;
		}
		this.sendJsonRpcError(rpcId, -32601, `Unsupported client method: ${method}`);
	}

	private handleSessionUpdate(sessionId: string, update: AcpSessionUpdate): void {
		switch (update.sessionUpdate) {
			case "available_commands_update":
				this.ensureSessionCache(sessionId).availableCommands = update.availableCommands;
				break;
			case "usage_update":
				this.ensureSessionCache(sessionId).usage = { used: update.used, size: update.size };
				break;
			case "session_info_update":
				if (typeof update.title === "string") {
					this.ensureSessionCache(sessionId).title = update.title;
					this.invalidateSessionListCache();
				}
				break;
			case "current_mode_update": {
				const cache = this.ensureSessionCache(sessionId);
				if (cache.modes) {
					cache.modes = { ...cache.modes, currentModeId: update.currentModeId };
				}
				break;
			}
			case "config_option_update":
				this.ensureSessionCache(sessionId).configOptions = update.configOptions;
				break;
			default:
				break;
		}

		const listeners = this.sessionListeners.get(sessionId);
		if (listeners) {
			for (const listener of listeners) {
				try {
					listener(update);
				} catch (err) {
					console.error("[acp] session update listener error:", err);
				}
			}
		}
	}

	private ensureSessionCache(sessionId: string): AcpSessionCache {
		let cache = this.sessionCache.get(sessionId);
		if (!cache) {
			cache = {
				sessionId,
				configOptions: [],
				availableCommands: [],
			};
		}
		setBounded(this.sessionCache, sessionId, cache, MAX_SESSION_CACHE);
		return cache;
	}

	private cacheSessionState(state: AcpSessionState): void {
		const cache = this.ensureSessionCache(state.sessionId);
		if (state.models) cache.models = state.models;
		if (state.modes) cache.modes = state.modes;
		if (state.configOptions) cache.configOptions = state.configOptions;
		this.attachedSessions.add(state.sessionId);
	}

	private writeLine(obj: Record<string, unknown>): void {
		if (!this.proc) {
			throw new Error("ACP process is not running");
		}
		this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
		this.proc.stdin.flush();
	}

	private sendJsonRpcError(id: number | string, code: number, message: string): void {
		this.writeLine({ jsonrpc: "2.0", id, error: { code, message } });
	}

	private sendRawRequest(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
		const id = this.nextRpcId++;
		return new Promise((resolve, reject) => {
			const timer =
				timeoutMs !== undefined && timeoutMs > 0
					? setTimeout(() => {
							this.pending.delete(id);
							reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
						}, timeoutMs)
					: undefined;
			this.pending.set(id, { method, resolve, reject, timer });
			try {
				this.writeLine({ jsonrpc: "2.0", id, method, params });
			} catch (err) {
				if (timer) clearTimeout(timer);
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	private async request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
		await this.ensureConnected();
		return this.sendRawRequest(method, params, timeoutMs);
	}

	async newSession(params: {
		cwd: string;
		additionalDirectories?: readonly string[];
		mcpServers?: readonly AcpHttpMcpServer[];
		systemPromptAppend?: string;
	}): Promise<AcpSessionState> {
		const res = await this.request("session/new", {
			cwd: params.cwd,
			mcpServers: params.mcpServers ?? [],
			...(params.additionalDirectories && params.additionalDirectories.length > 0
				? { additionalDirectories: params.additionalDirectories }
				: {}),
		});
		const state = AcpSessionStateSchema.parse(res);
		if (params.systemPromptAppend) {
			this.pendingSystemPrompts.set(state.sessionId, params.systemPromptAppend);
		}
		this.cacheSessionState(state);
		this.invalidateSessionListCache();
		return state;
	}

	async resumeSession(params: {
		sessionId: string;
		cwd: string;
		mcpServers?: readonly AcpHttpMcpServer[];
		systemPromptAppend?: string;
	}): Promise<AcpSessionState> {
		const res = await this.request("session/resume", {
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServers: params.mcpServers ?? [],
		});
		const parsed = AcpSessionResponseSchema.parse(res);
		const state: AcpSessionState = { ...parsed, sessionId: parsed.sessionId ?? params.sessionId };
		this.cacheSessionState(state);
		return state;
	}

	async loadSession(params: {
		sessionId: string;
		cwd: string;
		mcpServers?: readonly AcpHttpMcpServer[];
		systemPromptAppend?: string;
	}): Promise<AcpSessionState> {
		const res = await this.request(
			"session/load",
			{
				sessionId: params.sessionId,
				cwd: params.cwd,
				mcpServers: params.mcpServers ?? [],
			},
			60_000,
		);
		const parsed = AcpSessionResponseSchema.parse(res);
		const state: AcpSessionState = { ...parsed, sessionId: parsed.sessionId ?? params.sessionId };
		this.cacheSessionState(state);
		return state;
	}

	async listSessions(options?: { readonly forceRefresh?: boolean }): Promise<readonly AcpSessionSummary[]> {
		const now = Date.now();
		if (!options?.forceRefresh) {
			if (this.listSessionsCache && this.listSessionsCache.staleUntil > now) {
				if (this.listSessionsCache.freshUntil <= now && !this.listSessionsInFlight) {
					void this.listSessions({ forceRefresh: true }).catch(() => {});
				}
				return this.listSessionsCache.sessions;
			}
			if (this.listSessionsInFlight) {
				return this.listSessionsInFlight;
			}
		}

		const version = this.listSessionsVersion;
		const promise = this.fetchAllSessions()
			.then((sessions) => {
				if (this.listSessionsVersion === version) {
					const doneAt = Date.now();
					this.listSessionsCache = {
						sessions,
						freshUntil: doneAt + LIST_SESSIONS_CACHE_TTL_MS,
						staleUntil: doneAt + LIST_SESSIONS_STALE_TTL_MS,
					};
				}
				return sessions;
			})
			.finally(() => {
				if (this.listSessionsInFlight === promise) {
					this.listSessionsInFlight = null;
				}
			});

		this.listSessionsInFlight = promise;
		return promise;
	}

	private async fetchAllSessions(): Promise<readonly AcpSessionSummary[]> {
		const MAX_LIST_PAGES = 20;
		const acpSessions: AcpSessionSummary[] = [];
		const seenCursors = new Set<string>();
		let cursor: string | undefined;

		for (let page = 0; page < MAX_LIST_PAGES; page++) {
			const res = await this.request("session/list", cursor ? { cursor } : {});
			const parsed = ListSessionsResultSchema.parse(res);
			for (const rawSession of parsed.sessions) {
				acpSessions.push({
					sessionId: rawSession.sessionId,
					cwd: rawSession.cwd,
					...(rawSession.title ? { title: rawSession.title } : {}),
					...(rawSession.updatedAt ? { updatedAt: rawSession.updatedAt } : {}),
				});
			}
			const next = parsed.nextCursor ?? undefined;
			if (!next || seenCursors.has(next)) {
				break;
			}
			seenCursors.add(next);
			cursor = next;
		}

		return sortAndDedupeSessions(acpSessions);
	}

	async forkSession(params: { sessionId: string; cwd: string }): Promise<AcpSessionState> {
		const res = await this.request("session/fork", {
			sessionId: params.sessionId,
			cwd: params.cwd,
		});
		const state = AcpSessionStateSchema.parse(res);
		this.cacheSessionState(state);
		this.invalidateSessionListCache();
		return state;
	}

	async closeSession(sessionId: string): Promise<void> {
		if (!this.proc) return;
		await this.request("session/close", { sessionId });
		this.attachedSessions.delete(sessionId);
		this.sessionCache.delete(sessionId);
		this.pendingSystemPrompts.delete(sessionId);
		this.invalidateSessionListCache();
	}

	async setMode(sessionId: string, modeId: string): Promise<void> {
		await this.request("session/set_mode", { sessionId, modeId });
		const cache = this.ensureSessionCache(sessionId);
		if (cache.modes) {
			cache.modes = { ...cache.modes, currentModeId: modeId };
		}
	}

	async setModel(sessionId: string, modelId: string): Promise<void> {
		await this.request("session/set_model", { sessionId, modelId });
		const cache = this.ensureSessionCache(sessionId);
		if (cache.models) {
			cache.models = { ...cache.models, currentModelId: modelId };
		}
	}

	async setConfigOption(
		sessionId: string,
		configId: string,
		value: string,
	): Promise<readonly AcpConfigOption[]> {
		const existingCache = this.sessionCache.get(sessionId);
		const resolvedConfigId = resolveEffortConfigId(existingCache?.configOptions, configId);
		let resolvedValue = value;
		const targetOpt = existingCache?.configOptions.find((o) => o.id === resolvedConfigId);
		const isEffortOpt =
			targetOpt !== undefined &&
			(EFFORT_OPTION_IDS.has(targetOpt.id) || targetOpt.category === "thought_level");
		if (isEffortOpt && targetOpt.options.length > 0) {
			const lower = value.toLowerCase();
			const match = targetOpt.options.find((o) => o.value.toLowerCase() === lower);
			if (!match) {
				const valid = targetOpt.options.map((o) => o.value).join(", ");
				throw new Error(
					`Invalid ${resolvedConfigId} value "${value}". Valid values: ${valid}`,
				);
			}
			resolvedValue = match.value;
		}
		const res = await this.request("session/set_config_option", {
			sessionId,
			configId: resolvedConfigId,
			value: resolvedValue,
		});
		const parsed = SetConfigResultSchema.parse(res);
		const cache = this.ensureSessionCache(sessionId);
		cache.configOptions = parsed.configOptions;
		if (resolvedConfigId === "model" && cache.models) {
			cache.models = { ...cache.models, currentModelId: resolvedValue };
		}
		return parsed.configOptions;
	}

	async prompt(
		sessionId: string,
		prompt: readonly AcpContentBlock[],
		signal?: AbortSignal,
		cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
	): Promise<AcpPromptResult> {
		await this.ensureConnected();
		if (signal?.aborted) {
			throw new Error("Prompt aborted before start");
		}
		const rpcId = this.nextRpcId;
		let onAbort: (() => void) | undefined;
		let cancelTimer: ReturnType<typeof setTimeout> | undefined;
		if (signal) {
			onAbort = () => {
				this.cancel(sessionId);
				if (cancelGraceMs > 0) {
					cancelTimer = setTimeout(() => {
						const entry = this.pending.get(rpcId);
						if (!entry) return;
						if (entry.timer) clearTimeout(entry.timer);
						this.pending.delete(rpcId);
						entry.reject(new Error("Prompt cancelled"));
					}, cancelGraceMs);
					cancelTimer.unref?.();
				}
			};
			signal.addEventListener("abort", onAbort, { once: true });
		}
		try {
			const pendingSystem = this.pendingSystemPrompts.get(sessionId);
			let effectivePrompt = prompt;
			if (pendingSystem) {
				this.pendingSystemPrompts.delete(sessionId);
				effectivePrompt = [
					{ type: "text", text: `${pendingSystem}\n\n---\n\n` },
					...prompt,
				];
			}
			// No fixed RPC timeout for long-running agent turns; cancelled via AbortSignal
			const res = await this.sendRawRequest("session/prompt", {
				sessionId,
				prompt: effectivePrompt,
			});
			return AcpPromptResultSchema.parse(res);
		} finally {
			if (cancelTimer) clearTimeout(cancelTimer);
			if (signal && onAbort) {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	cancel(sessionId: string): void {
		if (!this.proc) return;
		try {
			this.writeLine({
				jsonrpc: "2.0",
				method: "session/cancel",
				params: { sessionId },
			});
		} catch (err) {
			console.warn("[acp] failed to send session/cancel:", err);
		}
	}

	respondPermission(
		rpcId: number | string,
		outcome: { readonly outcome: "selected"; readonly optionId: string } | { readonly outcome: "cancelled" },
	): void {
		if (!this.proc) return;
		try {
			this.writeLine({
				jsonrpc: "2.0",
				id: rpcId,
				result: { outcome },
			});
		} catch (err) {
			console.warn("[acp] failed to send permission response:", err);
		}
	}

	async shutdown(): Promise<void> {
		this.closing = true;
		const proc = this.proc;
		if (!proc) return;
		try {
			proc.stdin.end();
		} catch {}
		const exited = await Promise.race([
			proc.exited.then(() => true),
			new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
		]);
		if (!exited) {
			try {
				proc.kill("SIGTERM");
			} catch {}
			await Promise.race([
				proc.exited,
				new Promise<void>((r) => setTimeout(r, 1000)),
			]);
		}
		this.proc = null;
		this.initializedInfo = null;
		this.attachedSessions.clear();
		this.invalidateSessionListCache();
		this.listSessionsInFlight = null;
	}
}
