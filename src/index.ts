import { run } from "@grammyjs/runner";
import { AcpClient } from "./acp/client";
import { ALLOWED_UPDATES, createAcpBot } from "./bot";
import { loadConfig } from "./config";
import { BOT_MENU_COMMANDS } from "./handlers/commands";
import { SessionStore } from "./store";
import { isNativeFfiAvailable } from "./utils/native-core";

const SHUTDOWN_TIMEOUT_MS = 4_000;

async function registerBotCommands(bot: ReturnType<typeof createAcpBot>["bot"]): Promise<void> {
	const commands = BOT_MENU_COMMANDS.map((c) => ({ ...c }));
	await Promise.all([
		bot.api.setMyCommands(commands),
		bot.api.setMyCommands(commands, { scope: { type: "all_private_chats" } }),
	]);
}

async function main(): Promise<void> {
	const config = loadConfig();
	const nativeOk = isNativeFfiAvailable();
	if (!nativeOk) {
		console.warn("[codexbot] libbot_core.so not found; falling back to TypeScript formatters");
	}

	const store = new SessionStore(config.dataDir);
	const acp = new AcpClient({
		codexAcpBin: config.codexAcpBin,
		codexBin: config.codexBin,
		codexHome: config.codexHome,
		openaiBaseUrl: config.openaiBaseUrl,
		openaiApiKey: config.openaiApiKey,
		skipPermissions: config.acpSkipPermissions,
		sandbox: config.acpSandbox,
		logFile: config.acpLogFile,
		proxyUrl: config.acpProxyUrl,
	});

	const { bot, mcpBridge, albums } = createAcpBot(config, store, acp);

	// Cache bot.botInfo via single getMe() so run(bot) skips duplicate init and group middleware has botInfo immediately.
	await bot.init();
	const me = bot.botInfo;

	// Sync Telegram slash command menu asynchronously so polling starts without extra API round-trips.
	void registerBotCommands(bot).catch((err) => {
		console.warn("[codexbot] setMyCommands failed:", err);
	});

	const runner = run(bot, {
		runner: {
			fetch: {
				allowed_updates: [...ALLOWED_UPDATES],
			},
		},
	});

	console.log(
		`[codexbot] started @${me.username} | mcp=127.0.0.1:${mcpBridge.port} | native=${nativeOk} | users=${config.allowedUserIds.size} | cwd=${config.defaultCwd}`,
	);

	let shuttingDown = false;
	const shutdown = async (signal: string) => {
		if (shuttingDown) {
			process.exit(1);
		}
		shuttingDown = true;
		console.log(`[codexbot] shutting down (${signal})...`);

		albums.clear();
		mcpBridge.stop();

		// Stop runner polling and shut down ACP concurrently (avoids deadlock if an in-flight turn awaits ACP).
		const stopRunner = runner.isRunning() ? runner.stop().catch(() => {}) : Promise.resolve();
		const stopAcp = acp.shutdown().catch(() => {});

		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
			timer.unref();
		});

		try {
			await Promise.race([Promise.allSettled([stopRunner, stopAcp]), timeout]);
		} finally {
			if (timer) clearTimeout(timer);
			try {
				store.close();
			} catch {}
		}
		process.exit(0);
	};

	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));

	await runner.task();
}

void main().catch((err) => {
	console.error("[codexbot] fatal:", err);
	process.exit(1);
});
