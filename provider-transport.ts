// 在 Pi 已构造请求后选择传输路线；协议判断始终使用真实网关地址。

import { lazyStream, type Provider } from "@earendil-works/pi-ai";
import { isObjectRecord } from "./common.ts";
import { getClaudeCodeSessionId } from "./claude-code-compat.ts";
import { applyCodexRequestHeaders } from "./codex-compat.ts";
import { mergeModelRequestHeaders, resolveClientHeaderProfile } from "./presets/client-headers.ts";
import { t } from "./i18n.ts";
import { getProviderHttpProxyUrl, openTemporaryLocalProxyRoute } from "./local-proxy-service.ts";
import { appendUrlPath, resolveRuntimeBaseUrl, validateRequestBaseUrl } from "./runtime-base-url.ts";
import type { ApiKind, StoredProvider } from "./types.ts";

const RESPONSES_TERMINAL_EVENTS = new Set([
	"response.completed",
	"response.incomplete",
	"response.failed",
	"error",
]);

function findSseFrameBoundary(buffer: Uint8Array, start: number): number {
	for (let index = start; index < buffer.length; index += 1) {
		if (buffer[index] === 10 && buffer[index + 1] === 10) return index + 2;
		if (buffer[index] === 13 && buffer[index + 1] === 13) return index + 2;
		if (buffer[index] === 13 && buffer[index + 1] === 10 && buffer[index + 2] === 13 && buffer[index + 3] === 10) return index + 4;
	}
	return -1;
}

function isResponsesTerminalFrame(frame: Uint8Array): boolean {
	const text = new TextDecoder().decode(frame);
	let eventType: string | undefined;
	const dataLines: string[] = [];
	for (const line of text.split(/\r?\n|\r/)) {
		if (line.startsWith("event:")) eventType = line.slice("event:".length).trim();
		if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trimStart());
	}
	if (eventType && RESPONSES_TERMINAL_EVENTS.has(eventType)) return true;
	const data = dataLines.join("\n").trim();
	if (!data || data === "[DONE]") return false;
	try {
		const parsed = JSON.parse(data) as { type?: unknown };
		return typeof parsed.type === "string" && RESPONSES_TERMINAL_EVENTS.has(parsed.type);
	} catch {
		return false;
	}
}

function wrapResponsesTerminalStream(response: Response): Response {
	if (!response.body || !response.ok) return response;
	const reader = response.body.getReader();
	let buffer = new Uint8Array(4096);
	let start = 0;
	let end = 0;
	let scan = 0;
	let terminal = false;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			while (!terminal) {
				const boundary = findSseFrameBoundary(buffer.subarray(0, end), scan);
				if (boundary >= 0) {
					const frame = buffer.slice(start, boundary);
					start = scan = boundary;
					terminal = isResponsesTerminalFrame(frame);
					controller.enqueue(frame);
					if (terminal) {
						controller.close();
						await reader.cancel().catch(() => {});
					}
					return;
				}
				// [喵喵喵]: 边界最长 4 字节，只重扫尾部；缓冲区按倍数扩容，避免长 frame 每个 chunk 都复制和重扫全量。
				scan = Math.max(start, end - 3);
				const next = await reader.read();
				if (next.done) {
					if (end > start) controller.enqueue(buffer.slice(start, end));
					controller.close();
					return;
				}
				if (end + next.value.length > buffer.length) {
					const remaining = end - start;
					if (remaining + next.value.length > buffer.length) {
						const grown = new Uint8Array(Math.max(buffer.length * 2, remaining + next.value.length));
						grown.set(buffer.subarray(start, end));
						buffer = grown;
					} else buffer.copyWithin(0, start, end);
					scan -= start;
					end = remaining;
					start = 0;
				}
				buffer.set(next.value, end);
				end += next.value.length;
			}
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

export function createProviderTransport(native: Provider, provider: StoredProvider): Provider {
	const endpoints = new Map(provider.models.map((model) => {
		const api = model.api ?? provider.api;
		const baseUrl = resolveRuntimeBaseUrl(api as ApiKind, model.baseUrl ?? provider.baseUrl);
		const profile = resolveClientHeaderProfile(provider.clientHeaderProfile, api as ApiKind);
		const explicitHeaderNames = new Set(Object.keys(mergeModelRequestHeaders(provider.headers, model.headers) ?? {}));
		return [model.id, { api, baseUrl, profile, explicitHeaderNames }];
	}));
	const proxyUrl = provider.httpProxyEnabled ? getProviderHttpProxyUrl(provider) : undefined;

	const wrap = (stream: Provider["streamSimple"], simple: boolean): Provider["streamSimple"] => (model, context, options = {}) => lazyStream(model, async () => {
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
			if (proxyUrl) throw new Error(t("该协议尚不支持接入级代理：{api}", { api: model.api }));
			return stream(upstreamModel, context, options);
		}
		const usesCodexHeaders = model.api !== "google-generative-ai" && endpoint.profile === "codex-cli";
		if (!proxyUrl
			&& !usesCodexHeaders
			&& model.api !== "anthropic-messages"
			&& !(model.api === "openai-responses" && provider.openAIResponsesStreamCompletionMode === "terminal-event")) {
			return stream(upstreamModel, context, options);
		}
		const wrapFetch = (fetchImpl: typeof fetch): typeof fetch => async (input, init) => {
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
			let response: Response;
			if (!proxyUrl) {
				response = await fetchImpl(request);
			} else {
				const route = await openTemporaryLocalProxyRoute(native.id, request.url, proxyUrl);
				try {
					// [喵喵喵]: 经由本地代理转发时强制禁止自动跟随重定向，防止客户端绕过代理直连上游
					response = await fetchImpl(new Request(route.url, new Request(request, { redirect: "manual" })));
				} finally {
					// [喵喵喵]: 收到响应头时转发端已经取得路由；删除查找项不会中断已建立的 SSE 流。
					route.close();
				}
			}
			if (model.api === "openai-responses"
				&& provider.openAIResponsesStreamCompletionMode === "terminal-event") {
				// [喵喵喵]: 某些中转已发出正式终态事件却保持连接；完整转交该 frame 后即可按协议结束本地流。
				return wrapResponsesTerminalStream(response);
			}
			return response;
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
	});

	return {
		...native,
		stream: wrap(native.stream.bind(native), false) as Provider["stream"],
		streamSimple: wrap(native.streamSimple.bind(native), true),
	};
}
