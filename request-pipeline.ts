// 请求头与正文各自读取当前配置；正文的全部改写共享同一次模型匹配。

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { injectClaudeCodeMetadata } from "./claude-code-compat.ts";
import { formatUnknownError, isObjectRecord } from "./common.ts";
import { t, type MessageKey } from "./i18n.ts";
import { applyBuiltinRequestHeaders } from "./model-request-headers.ts";
import { normalizeOpenAIResponsesInstructionsPayload } from "./openai-responses-payload.ts";
import { applyPromptRewriteRules, supportsCodexPromptRewrite } from "./prompt-rewrite.ts";
import { injectOpenAIServiceTier } from "./openai-service-tier.ts";
import { readCachedState } from "./state-cache.ts";
import { resolveManagedRequest } from "./state-document.ts";
import type { StateDocument } from "./types.ts";

type Payload = Record<string, unknown>;

interface RequestPipeline {
	transform(payload: unknown, ctx: ExtensionContext): Promise<unknown | undefined>;
	transformHeaders(headers: Record<string, string | null>, ctx: ExtensionContext): Promise<void>;
}

export function createRequestPipeline(): RequestPipeline {
	const notified = new Set<MessageKey>();

	function warnOnce(ctx: ExtensionContext, warning: MessageKey, error: unknown): void {
		if (!ctx.hasUI || notified.has(warning)) return;
		notified.add(warning);
		ctx.ui.notify(`[pi-model-manager] ${t(warning)}: ${formatUnknownError(error)}`, "warning");
	}

	async function requestState(ctx: ExtensionContext, warning: MessageKey): Promise<StateDocument | undefined> {
		try {
			return await readCachedState();
		} catch (error) {
			warnOnce(ctx, warning, error);
			return undefined;
		}
	}

	return {
		async transformHeaders(headers, ctx) {
			const model = ctx.model;
			if (!model) return;
			const state = await requestState(ctx, "请求配置读取失败，本次跳过内置请求头补充");
			if (!state) return;
			const request = resolveManagedRequest(state, model);
			if (request) applyBuiltinRequestHeaders(headers, request.provider, model.api);
		},
		async transform(initialPayload, ctx) {
			if (ctx.model?.api !== "anthropic-messages" && ctx.model?.api !== "openai-responses" && ctx.model?.api !== "openai-completions") return undefined;
			const state = await requestState(ctx, "请求配置读取失败，本次使用原始 payload");
			const model = ctx.model;
			if (!state || !model) return undefined;
			const request = resolveManagedRequest(state, model);
			if (!request || !isObjectRecord(initialPayload)) return undefined;

			let changed: Payload | undefined;
			const apply = (warning: MessageKey, run: (payload: Payload) => Payload | undefined): void => {
				try {
					const payload = changed ?? initialPayload;
					if (payload.model !== model.id) return;
					changed = run(payload) ?? changed;
				} catch (error) {
					warnOnce(ctx, warning, error);
				}
			};

			if (model.api === "anthropic-messages") {
				apply("ClaudeCode metadata 注入失败，本次请求仅使用请求头", (payload) => injectClaudeCodeMetadata(payload, model, state));
			} else if (model.api === "openai-responses") {
				apply("OpenAI Responses instructions 标准化失败，本次请求使用原始 payload", normalizeOpenAIResponsesInstructionsPayload);
				apply("Fast mode 状态读取失败，本次请求未注入 service_tier", (payload) => injectOpenAIServiceTier(payload, request.storedModel.openAIServiceTier));
			}
			const { provider } = request;
			const codexPromptRewrite = supportsCodexPromptRewrite(provider.clientHeaderProfile, model.api)
				&& provider.codexPromptRewriteEnabled !== false;
			if (codexPromptRewrite || state.promptRewriteRules?.length) {
				apply("提示词规则改写失败，本次请求使用未改写提示词", (payload) => applyPromptRewriteRules(payload, state.promptRewriteRules, {
					providerId: model.provider, api: model.api, codexPromptRewrite,
				}));
			}
			return changed;
		},
	};
}
