// 从上游 API 拉取模型列表（OpenAI / Anthropic / Google）。
// 整次发现共享一个 10 秒 AbortSignal，并限制响应体、模型数量与终端不安全字符。

import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { createIsolatedModelRuntime } from "../builtin-model-catalog.ts";
import { formatUnknownError } from "../common.ts";
import { t } from "../i18n.ts";
import { openTemporaryLocalProxyRoute, type TemporaryLocalProxyRoute } from "../local-proxy-service.ts";
import { mergeModelRequestHeaders } from "../presets/client-headers.ts";
import { buildModelRequestHeaders } from "../model-request-headers.ts";
import { appendUrlPath, resolveRuntimeBaseUrl, validateRequestBaseUrl } from "../runtime-base-url.ts";
import { isSensitiveHeaderName, redactSensitiveText } from "../sensitive-redaction.ts";
import type { ApiKind, ClientHeaderProfileId, ModelListFetchOutcome } from "../types.ts";
import { extractValidatedModelIds, nextModelPageCursor, readBoundedResponseText, waitWithSignal } from "./model-list-validation.ts";

const MODEL_LIST_TIMEOUT_MS = 10_000;
const MAX_MODEL_LIST_PAGES = 100;
const TEMP_PROVIDER_ID = "pi-model-manager-fetch";
const TEMP_MODEL_ID = "__model_list_probe__";

function throwIfAborted(signal: AbortSignal): void {
	if (!signal.aborted) return;
	throw signal.reason instanceof Error ? signal.reason : new Error(t("模型发现已取消"));
}

interface ResolvedFetchAuth {
	apiKey: string;
	headers: Record<string, string>;
	redactionSecrets: string[];
}

function collectSensitiveHeaderValues(headers: Record<string, string> | undefined): string[] {
	if (!headers) return [];
	return Object.entries(headers)
		.filter(([name]) => isSensitiveHeaderName(name))
		.map(([, value]) => value);
}

async function resolveFetchAuth(
	params: FetchModelIdsParams,
	modelHeaders: Record<string, string> | undefined,
	signal: AbortSignal,
): Promise<ResolvedFetchAuth> {
	const providerConfig: ProviderConfig = {
		name: "pi-model-manager model list probe",
		baseUrl: resolveRuntimeBaseUrl(params.api, params.baseUrl),
		apiKey: params.apiKey.trim(),
		api: params.api,
		authHeader: params.authHeader,
		headers: params.providerHeaders,
		models: [{
			id: TEMP_MODEL_ID,
			name: TEMP_MODEL_ID,
			api: params.api,
			headers: modelHeaders,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1,
			maxTokens: 1,
		}],
	};

	const runtime = await waitWithSignal(createIsolatedModelRuntime({ signal }), signal);
	runtime.registerProvider(TEMP_PROVIDER_ID, providerConfig);
	const model = runtime.getModel(TEMP_PROVIDER_ID, TEMP_MODEL_ID);
	if (!model) throw new Error(t("临时模型注册失败，无法解析模型列表认证"));
	const resolvedAuth = await waitWithSignal(runtime.getAuth(model), signal);
	if (!resolvedAuth) throw new Error(t("请求认证解析失败"));
	const apiKey = resolvedAuth.auth.apiKey;
	if (!apiKey) throw new Error(t("API key 未配置或解析为空，无法拉取模型列表"));

	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(resolvedAuth.auth.headers ?? {})) {
		if (typeof value === "string") headers[name] = value;
	}
	return {
		apiKey,
		headers,
		redactionSecrets: [params.apiKey.trim(), apiKey, ...collectSensitiveHeaderValues(headers)].filter(Boolean),
	};
}

interface ModelListProxyConfig {
	providerId: string;
	proxyUrl: string;
}

async function openProxyRouteWithSignal(
	proxyConfig: ModelListProxyConfig,
	url: string,
	signal: AbortSignal,
): Promise<TemporaryLocalProxyRoute> {
	const routePromise = openTemporaryLocalProxyRoute(proxyConfig.providerId, url, proxyConfig.proxyUrl);
	try {
		return await waitWithSignal(routePromise, signal);
	} catch (error) {
		routePromise.then((route) => route.close(), () => undefined);
		throw error;
	}
}

async function requestModelPage(
	url: URL,
	headers: Record<string, string>,
	signal: AbortSignal,
	redactionSecrets: readonly string[],
	budget: { bytes: number },
): Promise<unknown> {
	throwIfAborted(signal);
	// [喵喵喵]: 直连也不能自动跳转；fetch 跨域只会剥离部分标准认证头，不会剥离 x-api-key / x-goog-api-key。
	const response = await fetch(url, { headers, signal, redirect: "manual" });
	const text = await readBoundedResponseText(response, signal, budget);
	if (!response.ok) {
		const reason = response.status === 401 || response.status === 403 ? t("认证失败，请检查 API key 和认证头")
			: response.status === 404 ? t("模型列表接口不存在，可继续手动添加模型")
			: response.status === 429 ? t("模型列表请求被限流，请稍后重试")
			: response.status >= 500 ? t("模型列表上游服务异常") : t("模型列表请求失败");
		throw new Error(`${reason} (HTTP ${response.status}): ${redactSensitiveText(text, redactionSecrets).slice(0, 240)}`);
	}
	return JSON.parse(text);
}

async function requestModelIds(
	url: string,
	headers: Record<string, string>,
	api: ApiKind,
	proxyConfig: ModelListProxyConfig | undefined,
	signal: AbortSignal,
	redactionSecrets: readonly string[],
): Promise<string[]> {
	throwIfAborted(signal);
	let temporaryProxyRoute: TemporaryLocalProxyRoute | undefined;
	try {
		temporaryProxyRoute = proxyConfig
			? await openProxyRouteWithSignal(proxyConfig, url, signal)
			: undefined;
		const endpoint = new URL(temporaryProxyRoute?.url ?? url);
		const budget = { bytes: 0, count: 0 };
		const cursors = new Set<string>();
		const ids = new Set<string>();
		for (let page = 1; page <= MAX_MODEL_LIST_PAGES; page++) {
			const envelope = await requestModelPage(endpoint, headers, signal, redactionSecrets, budget);
			const cursor = nextModelPageCursor(envelope, api);
			if (!cursor && page === 1) return extractValidatedModelIds(envelope, api);
			for (const id of extractValidatedModelIds(envelope, api, budget)) ids.add(id);
			if (!cursor) return [...ids].sort((a, b) => a.localeCompare(b));
			if (cursors.has(cursor)) throw new Error(t("模型列表分页标记重复，无法获取完整列表"));
			cursors.add(cursor);
			// [喵喵喵]: 只把标记作为查询参数，所有页面共用原地址、认证、代理路由和资源上限。
			endpoint.searchParams.set(api === "google-generative-ai" ? "pageToken" : "after_id", cursor);
		}
		throw new Error(t("模型列表超过 {maxPages} 页，无法获取完整列表", { maxPages: MAX_MODEL_LIST_PAGES }));
	} finally {
		temporaryProxyRoute?.close();
	}
}

export interface FetchModelIdsParams {
	providerId: string;
	providerManaged?: boolean;
	providerHeaders?: Record<string, string>;
	modelHeaders?: Record<string, string>;
	api: ApiKind;
	baseUrl: string;
	apiKey: string;
	authHeader?: boolean;
	clientHeaderProfile: ClientHeaderProfileId;
	customClientHeaders: Record<string, string>;
	httpProxyEnabled: boolean;
	httpProxyUrl: string;
}

async function fetchModelIdsWithSignal(
	params: FetchModelIdsParams,
	signal: AbortSignal,
	redactionSecrets: string[],
): Promise<ModelListFetchOutcome> {
	throwIfAborted(signal);
	validateRequestBaseUrl(params.baseUrl);
	const modelHeaders = buildModelRequestHeaders(
		{
			api: params.api,
			managed: params.providerManaged ?? true,
			headers: params.providerHeaders,
			clientHeaderProfile: params.clientHeaderProfile,
			customClientHeaders: params.customClientHeaders,
		},
		{ headers: params.modelHeaders },
		{},
	);
	const auth = await resolveFetchAuth(params, modelHeaders, signal);
	redactionSecrets.push(...auth.redactionSecrets);
	const defaults: Record<string, string> = { accept: "application/json" };
	if (params.api === "anthropic-messages") {
		defaults["x-api-key"] = auth.apiKey;
		defaults["anthropic-version"] = "2023-06-01";
	} else if (params.api === "google-generative-ai") defaults["x-goog-api-key"] = auth.apiKey;
	else defaults.authorization = `Bearer ${auth.apiKey}`;
	const headers = mergeModelRequestHeaders(defaults, auth.headers)!;
	const proxyConfig = params.httpProxyEnabled
		? { providerId: params.providerId, proxyUrl: params.httpProxyUrl }
		: undefined;

	// [喵喵喵]: 列表与聊天共享 API 根地址；错误不触发跨路径或跨认证形式的探测。
	const modelIds = await requestModelIds(
		appendUrlPath(resolveRuntimeBaseUrl(params.api, params.baseUrl), "models"),
		headers,
		params.api,
		proxyConfig,
		signal,
		redactionSecrets,
	);
	return { status: "loaded", modelIds };
}

export async function fetchModelIds(
	params: FetchModelIdsParams,
	cancellationSignal?: AbortSignal,
): Promise<ModelListFetchOutcome> {
	const controller = new AbortController();
	let timedOut = false;
	const cancel = () => controller.abort(cancellationSignal?.reason ?? new Error(t("模型发现已取消")));
	if (cancellationSignal?.aborted) cancel();
	else cancellationSignal?.addEventListener("abort", cancel, { once: true });
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(t("模型列表请求总计超时（10 秒）")));
	}, MODEL_LIST_TIMEOUT_MS);
	const redactionSecrets = [
		params.apiKey.trim(),
		...collectSensitiveHeaderValues(params.providerHeaders),
		...collectSensitiveHeaderValues(params.modelHeaders),
		...collectSensitiveHeaderValues(params.customClientHeaders),
	].filter(Boolean);
	try {
		return await fetchModelIdsWithSignal(params, controller.signal, redactionSecrets);
	} catch (error) {
		if (cancellationSignal?.aborted) return { status: "cancelled" };
		const message = timedOut
			? t("模型列表请求总计超时（10 秒）")
			: redactSensitiveText(formatUnknownError(error), redactionSecrets);
		return { status: "failed", message };
	} finally {
		clearTimeout(timeout);
		cancellationSignal?.removeEventListener("abort", cancel);
	}
}
