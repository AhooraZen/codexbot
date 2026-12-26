import { startMockOpenAIServer } from "./mock-openai-responses";

const portRaw = process.env.MOCK_OPENAI_PORT;
const parsedPort = portRaw ? Number.parseInt(portRaw, 10) : 0;
const port = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 0;
const hostname = process.env.MOCK_OPENAI_HOST ?? "127.0.0.1";

const slowDelayRaw = process.env.MOCK_SLOW_DELAY_MS;
const slowChunkDelayMs = slowDelayRaw ? Number.parseInt(slowDelayRaw, 10) : undefined;
const slowChunksRaw = process.env.MOCK_SLOW_CHUNKS;
const slowChunks = slowChunksRaw ? Number.parseInt(slowChunksRaw, 10) : undefined;

const handle = startMockOpenAIServer({
	hostname,
	port,
	...(Number.isFinite(slowChunkDelayMs) ? { slowChunkDelayMs } : {}),
	...(Number.isFinite(slowChunks) ? { slowChunks } : {}),
});

console.log(handle.url);

let shuttingDown = false;
function shutdown(): void {
	if (shuttingDown) return;
	shuttingDown = true;
	handle.stop(true);
	process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
