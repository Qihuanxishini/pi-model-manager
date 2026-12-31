import { ProxyAgent } from "undici";
import { redactUrlForDisplay } from "./sensitive-redaction.ts";
import { t } from "./i18n.ts";
import type { StoredProvider } from "./types.ts";
import { DEFAULT_PROVIDER_HTTP_PROXY_URL } from "./types.ts";

type FetchWithDispatcher = typeof fetch & ((input: RequestInfo | URL, init?: RequestInit & { dispatcher?: ProxyAgent }) => Promise<Response>);
export type ProviderProxyFetch = typeof fetch & { close(): Promise<void> };
export type ProviderProxyScope = {
	wrapFetch(fetchImpl: typeof fetch): ProviderProxyFetch;
	close(): Promise<void>;
};

const PROVIDER_PROXY_CLOSERS = new Set<() => Promise<void>>();
const defaultFetch = globalThis.fetch as unknown as FetchWithDispatcher;

function normalizeProxyUrl(proxyUrl: string | undefined): string {
	return proxyUrl?.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL;
}

function createProxyAgent(proxyUrl: string, operationSignal?: AbortSignal): ProxyAgent {
	const normalized = normalizeProxyUrl(proxyUrl);
	let parsed: URL;
	try {
		parsed = new URL(normalized);
	} catch {
		throw new Error(t("代理地址无效：{url}", { url: redactUrlForDisplay(normalized) }));
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(t("代理地址目前只支持 http:// 或 https:// 代理"));
	}
	if (!parsed.hostname) throw new Error(t("代理地址必须包含主机名"));
	parsed.hash = "";
	const agent = new ProxyAgent({
		uri: parsed.toString(),
		proxyTunnel: false,
		...(operationSignal ? {
			// [喵喵喵]: fetch signal 会取消请求，但 CONNECT/TLS 握手期由 connector 自己持有的 signal 负责销毁套接字。
			proxyTls: { signal: operationSignal },
			requestTls: { signal: operationSignal },
		} : {}),
	});
	return agent;
}

export function getProviderHttpProxyUrl(provider: StoredProvider): string {
	return normalizeProxyUrl(provider.httpProxyUrl);
}

async function cancelResponseBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// The upstream body may already be locked or consumed by a custom fetch.
	}
}

// [喵喵喵]: Agent 随聊天或模型发现操作创建；同操作内分页与重试可复用，不跨操作共享取消边界。
export function createProviderProxyScope(proxyUrl: string, operationSignal?: AbortSignal): ProviderProxyScope {
	const connectionController = new AbortController();
	const forwardOperationAbort = () => connectionController.abort(operationSignal?.reason);
	if (operationSignal?.aborted) forwardOperationAbort();
	else operationSignal?.addEventListener("abort", forwardOperationAbort, { once: true });
	let agent: ProxyAgent;
	try {
		agent = createProxyAgent(proxyUrl, connectionController.signal);
	} catch (error) {
		operationSignal?.removeEventListener("abort", forwardOperationAbort);
		throw error;
	}
	let closePromise: Promise<void> | undefined;
	const close = () => {
		closePromise ??= (async () => {
			PROVIDER_PROXY_CLOSERS.delete(close);
			operationSignal?.removeEventListener("abort", forwardOperationAbort);
			if (!connectionController.signal.aborted) connectionController.abort(new Error("Provider proxy operation closed"));
			await agent.destroy();
		})();
		return closePromise;
	};
	PROVIDER_PROXY_CLOSERS.add(close);
	const wrapFetch = (fetchImpl: typeof fetch): ProviderProxyFetch => {
		const fetchWithDispatcher = fetchImpl as FetchWithDispatcher;
		const send: typeof fetch = async (input, init) => {
			const request = new Request(input, { ...init, redirect: "manual" });
			const requestInit: RequestInit & { dispatcher: ProxyAgent; duplex?: "half" } = {
				method: request.method,
				headers: request.headers,
				signal: AbortSignal.any([request.signal, connectionController.signal]),
				redirect: "manual",
				cache: request.cache,
				credentials: request.credentials,
				integrity: request.integrity,
				keepalive: request.keepalive,
				mode: request.mode,
				referrer: request.referrer,
				referrerPolicy: request.referrerPolicy,
				dispatcher: agent,
			};
			if (request.body) {
				requestInit.body = request.body;
				requestInit.duplex = "half";
			}
			const response = await fetchWithDispatcher(request.url, requestInit);
			if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
				const location = response.headers.get("location")!;
				let target = "[invalid Location]";
				try {
					target = new URL(location, request.url).origin;
				} catch {
					// Reject malformed redirects without reflecting their raw value.
				}
				await cancelResponseBody(response);
				return new Response(t("代理安全拦截：上游返回了重定向至 {target}，已拒绝跟随", { target }), {
					status: 502,
					headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
				});
			}
			return response;
		};
		Object.defineProperty(send, "close", { value: close });
		return send as ProviderProxyFetch;
	};
	return { wrapFetch, close };
}

export function createProviderProxyFetch(
	proxyUrl: string,
	fetchImpl: typeof fetch = defaultFetch,
	operationSignal?: AbortSignal,
): ProviderProxyFetch {
	return createProviderProxyScope(proxyUrl, operationSignal).wrapFetch(fetchImpl);
}

export async function closeProviderProxyAgents(): Promise<void> {
	const closers = [...PROVIDER_PROXY_CLOSERS];
	await Promise.all(closers.map((close) => close()));
}
