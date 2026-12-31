// 在 Pi 已构造请求后选择传输路线；协议判断始终使用真实网关地址。

import { lazyStream, type Provider } from "@earendil-works/pi-ai";
import { formatUnknownError, isObjectRecord } from "./common.ts";
import { beginRotation, takeRotationTurn, type RotationAttempt } from "./session-rotation-store.ts";
import { getClaudeCodeSessionId } from "./claude-code-compat.ts";
import { applyCodexRequestHeaders } from "./codex-compat.ts";
import { mergeModelRequestHeaders, resolveClientHeaderProfile } from "./presets/client-headers.ts";
import { t } from "./i18n.ts";
import { getProviderHttpProxyUrl, createProviderProxyScope } from "./provider-proxy.ts";
import type { ProviderProxyScope } from "./provider-proxy.ts";
import { appendUrlPath, resolveRuntimeBaseUrl, validateRequestBaseUrl } from "./runtime-base-url.ts";
import type { ApiKind, StoredProvider } from "./types.ts";

export function createProviderTransport(native: Provider, provider: StoredProvider): Provider {
	const endpoints = new Map(provider.models.map((model) => {
		const api = model.api ?? provider.api;
		const baseUrl = resolveRuntimeBaseUrl(api, model.baseUrl ?? provider.baseUrl);
		const profile = resolveClientHeaderProfile(provider.clientHeaderProfile, api);
		const explicitHeaderNames = new Set(Object.keys(mergeModelRequestHeaders(provider.headers, model.headers) ?? {}));
		return [model.id, { api, baseUrl, profile, explicitHeaderNames }];
	}));
	const proxyUrl = provider.httpProxyEnabled ? getProviderHttpProxyUrl(provider) : undefined;

	type StreamArgs = Parameters<Provider["streamSimple"]>;
	const start = (stream: Provider["streamSimple"], simple: boolean, model: StreamArgs[0], context: StreamArgs[1], options: StreamArgs[2] = {}, onUpstreamRequest?: () => void, onProxyScope?: (scope: ProviderProxyScope) => void) => {
		const endpoint = endpoints.get(model.id);
		if (!endpoint || endpoint.api !== model.api) throw new Error(t("请求模型不属于当前接入配置：{modelId}", { modelId: model.id }));
		validateRequestBaseUrl(endpoint.baseUrl);
		// [喵喵喵]: options.headers 已经过宿主头钩子；发送层不能再次合并配置而复活被删除的头。
		// [喵喵喵]: SDK 合并默认 User-Agent 时会改变大小写键的迭代顺序；先统一键名，保留钩子的最终覆盖和 null 删除。
		options = { ...options, headers: options.headers && Object.fromEntries(Object.entries(options.headers).map(([name, value]) => [name.toLowerCase(), value])) };
		// [喵喵喵]: models.json 会叠加在动态 provider 之上；还原用户侧 API 根地址，不能让原生持久化形式参与路径拼接。
		let upstreamModel = { ...model, baseUrl: endpoint.baseUrl };
		if (model.api === "google-generative-ai") {
			if (simple && model.reasoning && options.reasoning) {
				const level = options.reasoning;
				const originalOptions = options;
				const restoreModel = (requestModel: typeof model) => ({
					...requestModel,
					reasoning: model.reasoning,
					samplingParamsByThinkingLevel: model.samplingParamsByThinkingLevel,
				});
				const { reasoning: _reasoning, ...nativeOptions } = options;
				// [喵喵喵]: 禁用原生档位转换而非借用低档位；通用限额仍由 streamSimple 计算，采样参数按真实选择预先合并。
				upstreamModel = { ...upstreamModel, reasoning: false, samplingParamsByThinkingLevel: undefined };
				options = {
					...nativeOptions,
					samplingParams: {
						...model.samplingParams,
						...model.samplingParamsByThinkingLevel?.[level],
						...options.samplingParams,
					},
					async onPayload(payload, requestModel) {
						if (!isObjectRecord(payload) || !isObjectRecord(payload.config)) {
							throw new Error("Google request payload is missing its config object");
						}
						payload.config.thinkingConfig = { includeThoughts: true, thinkingLevel: level.toUpperCase() };
						// [喵喵喵]: 先提供最终档位，再调用原有钩子；钩子的替换、修改和拒绝都保留。
						return originalOptions.onPayload?.(payload, restoreModel(requestModel));
					},
					onResponse: originalOptions.onResponse
						? (response, requestModel) => originalOptions.onResponse!(response, restoreModel(requestModel))
						: undefined,
					onProviderStreamEvent: originalOptions.onProviderStreamEvent
						? (event, requestModel) => originalOptions.onProviderStreamEvent!(event, restoreModel(requestModel))
						: undefined,
				};
			}
			// [喵喵喵]: Google 适配器先按精确键拼入默认 User-Agent，再构造 Headers；使用该拼写才能覆盖而不是合并成两个值。
			if (options.headers?.["user-agent"] !== undefined) {
				const { "user-agent": userAgent, ...headers } = options.headers;
				options = { ...options, headers: { ...headers, "User-Agent": userAgent } };
			}
		} else if (model.api !== "openai-completions" && model.api !== "openai-responses" && model.api !== "anthropic-messages") {
			if (proxyUrl) throw new Error(t("该协议暂不支持设置代理：{api}", { api: model.api }));
			return stream(upstreamModel, context, options);
		}
		const usesCodexHeaders = model.api !== "google-generative-ai" && endpoint.profile === "codex-cli";
		if (!proxyUrl && !usesCodexHeaders && model.api !== "anthropic-messages" && !onUpstreamRequest) {
			return stream(upstreamModel, context, options);
		}
		const proxyScope = proxyUrl ? createProviderProxyScope(proxyUrl, options.signal) : undefined;
		if (proxyScope) onProxyScope?.(proxyScope);
		const wrapFetch = (fetchImpl: typeof fetch): typeof fetch => {
			const send = proxyScope ? proxyScope.wrapFetch(fetchImpl) : fetchImpl;
			return async (input, init) => {
				let request = new Request(input, init);
				if (model.api === "anthropic-messages") {
					const url = new URL(request.url);
					const sdkEndpoint = new URL(appendUrlPath(endpoint.baseUrl, "v1", "messages"));
					if (url.origin !== sdkEndpoint.origin || url.pathname !== sdkEndpoint.pathname) {
						throw new Error(t("Anthropic 请求路径与当前适配契约不符"));
					}
					// [喵喵喵]: 仅替换 SDK 明确追加的端点路径，保留 beta 等请求参数，不对 URL 做全局 /v1 替换。
					url.pathname = new URL(appendUrlPath(endpoint.baseUrl, "messages")).pathname;
					request = new Request(url, request);
					if (endpoint.profile === "claude-code") {
						// [喵喵喵]: 此时 Pi 已按正文能力生成 beta；显式配置及头钩子的 null 删除均优先于身份补充。
						const explicitHeaderNames = new Set([
							...endpoint.explicitHeaderNames,
							...Object.keys(model.headers ?? {}).map((name) => name.toLowerCase()),
							...Object.keys(options.headers ?? {}).map((name) => name.toLowerCase()),
						]);
						if (!explicitHeaderNames.has("anthropic-beta")) {
							const betas = new Set((request.headers.get("anthropic-beta") ?? "").split(",").map((beta) => beta.trim()).filter(Boolean));
							betas.add("claude-code-20250219");
							request.headers.set("anthropic-beta", [...betas].join(","));
						}
						if (!explicitHeaderNames.has("x-claude-code-session-id")) {
							// [喵喵喵]: 从已构造的 body 取会话 ID，避免重试或会话重置后读取全局状态造成头与 metadata 错配。
							const payload: unknown = await request.clone().json().catch(() => undefined);
							const sessionId = getClaudeCodeSessionId(payload);
							if (sessionId) request.headers.set("x-claude-code-session-id", sessionId);
						}
					}
				}
				if (usesCodexHeaders) {
					// [喵喵喵]: options.headers 已经过宿主头钩子，null 删除也属于显式结果；只清理 SDK 在其后新增的默认指纹。
					const explicitHeaderNames = new Set([
						...endpoint.explicitHeaderNames,
						...Object.keys(options.headers ?? {}).map((name) => name.toLowerCase()),
					]);
					await applyCodexRequestHeaders(request, model.api as ApiKind, options.sessionId, explicitHeaderNames);
				}
				onUpstreamRequest?.();
				return send(request);
			};
		};
		const onPayload = options.onPayload;
		if (model.api === "google-generative-ai" && proxyUrl && onPayload) {
			// [喵喵喵]: Google SDK 优先使用单次请求的 httpOptions.fetch；钩子替换它时也必须经过代理。
			options.onPayload = async (payload, requestModel) => {
				const replacement = await onPayload(payload, requestModel);
				const params = replacement === undefined ? payload : replacement;
				if (!isObjectRecord(params) || !isObjectRecord(params.config)) return replacement;
				const { httpOptions } = params.config;
				if (!isObjectRecord(httpOptions) || typeof httpOptions.fetch !== "function") return replacement;
				return { ...params, config: {
					...params.config,
					httpOptions: { ...httpOptions, fetch: wrapFetch(httpOptions.fetch as typeof fetch) },
				} };
			};
		}
		return stream(upstreamModel, context, { ...options, fetch: wrapFetch(options.fetch ?? globalThis.fetch) });
	};

	const wrap = (stream: Provider["streamSimple"], simple: boolean): Provider["streamSimple"] => (model, context, options = {}) => {
		const rule = provider.managed && provider.api === "openai-responses" && model.api === "openai-responses" && provider.sessionRotation;
		const turn = simple && rule && options.sessionId && takeRotationTurn(options.signal, options.sessionId);
		const proxyScopes = new Set<ProviderProxyScope>();
		const closeProxyScopes = () => {
			const active = [...proxyScopes];
			proxyScopes.clear();
			for (const scope of active) void scope.close().catch((error) => process.emitWarning(t("关闭代理失败：{error}", { error: formatUnknownError(error) }), "pi-model-manager"));
		};
		const run = (onUpstreamRequest?: () => void) => start(stream, simple, model, context, options, onUpstreamRequest, (scope) => proxyScopes.add(scope));
		if (!rule || !turn) return lazyStream(model, async () => run(), {
			onEvent(event) { if (event.type === "done" || event.type === "error") closeProxyScopes(); },
			onResult: closeProxyScopes,
		}, options.signal);

		let attempt: RotationAttempt | undefined;
		const finish = () => {
			closeProxyScopes();
			const current = attempt;
			attempt = undefined;
			if (!current) return;
			try {
				current.finish();
			} catch (error) {
				// [喵喵喵]: 已结束或已发出的回复不能因本地写盘失败而触发上游重试。
				process.emitWarning(t("保存交接进度失败：{error}", { error: formatUnknownError(error) }), "pi-model-manager");
			}
		};
		return lazyStream(model, async () => {
			// [喵喵喵]: 只记实际发送次数；会话 ID、缓存键和上下文都由 Pi 自身管理。
			attempt = await beginRotation(turn, native.id, rule, options.signal);
			options.signal?.throwIfAborted();
			const budget = turn.budget;
			if (budget) {
				const remaining = budget.limit - budget.total;
				if (remaining <= 0) throw new Error(t("网关请求已达上限 {limit}，请新建会话。", { limit: budget.limit }));
				if (options.maxRetries !== undefined) options = { ...options, maxRetries: Math.min(options.maxRetries, remaining - 1) };
			}
			return run(() => {
				if (!attempt) throw new Error(t("请求已结束"));
				if (budget) {
					if (!attempt.recordRequest()) throw new Error(t("网关请求已达上限 {limit}，请新建会话。", { limit: budget.limit }));
					return;
				}
				try {
					attempt.recordRequest();
				} catch (error) {
					process.emitWarning(t("保存交接进度失败：{error}", { error: formatUnknownError(error) }), "pi-model-manager");
				}
			});
		}, {
			onEvent(event) {
				if (event.type === "done" || event.type === "error") finish();
			},
			onResult: finish,
		}, options.signal);
	};

	return {
		...native,
		stream: wrap(native.stream.bind(native), false) as Provider["stream"],
		streamSimple: wrap(native.streamSimple.bind(native), true),
	};
}
