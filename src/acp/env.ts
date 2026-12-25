const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"] as const;
const DEFAULT_LOOPBACK_NO_PROXY = "localhost,127.0.0.1,::1";

export interface CodexChildEnvOptions {
	readonly proxyUrl?: string;
	readonly codexHome?: string;
	readonly openaiBaseUrl?: string;
	readonly openaiApiKey?: string;
}

/**
 * Build subprocess environment for `codex-acp` / `codex` invocations.
 * Propagates proxy variables while keeping loopback MCP traffic unproxied,
 * and passes through `CODEX_*` / `OPENAI_*` settings when provided.
 */
export function buildCodexChildEnv(
	optionsOrProxyUrl?: string | CodexChildEnvOptions,
	baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
	const opts: CodexChildEnvOptions =
		typeof optionsOrProxyUrl === "string"
			? { proxyUrl: optionsOrProxyUrl }
			: (optionsOrProxyUrl ?? {});
	const childEnv: Record<string, string | undefined> = { ...baseEnv };

	if (opts.codexHome) childEnv.CODEX_HOME = opts.codexHome;
	if (opts.openaiBaseUrl) childEnv.OPENAI_BASE_URL = opts.openaiBaseUrl;
	if (opts.openaiApiKey) childEnv.OPENAI_API_KEY = opts.openaiApiKey;

	const effectiveProxy = opts.proxyUrl || childEnv.ALL_PROXY || childEnv.all_proxy;
	if (effectiveProxy) {
		childEnv.ALL_PROXY = effectiveProxy;
		childEnv.all_proxy = effectiveProxy;
		childEnv.HTTP_PROXY = effectiveProxy;
		childEnv.http_proxy = effectiveProxy;
		childEnv.HTTPS_PROXY = effectiveProxy;
		childEnv.https_proxy = effectiveProxy;
	}

	const existingNoProxy = childEnv.NO_PROXY || childEnv.no_proxy;
	let noProxyVal: string;
	if (!existingNoProxy) {
		noProxyVal = DEFAULT_LOOPBACK_NO_PROXY;
	} else {
		const parts = existingNoProxy.split(",");
		const noProxyBase: string[] = [];
		for (let i = 0; i < parts.length; i++) {
			const trimmed = parts[i]?.trim();
			if (trimmed) noProxyBase.push(trimmed);
		}
		for (const localHost of LOOPBACK_HOSTS) {
			if (!noProxyBase.includes(localHost)) {
				noProxyBase.push(localHost);
			}
		}
		noProxyVal = noProxyBase.join(",");
	}
	childEnv.NO_PROXY = noProxyVal;
	childEnv.no_proxy = noProxyVal;

	return childEnv;
}
