// 请求头与正文各自读取当前配置；正文的全部改写共享同一次模型匹配。

import type { AgentBeforeSettleEvent, BoundaryResult, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { injectClaudeCodeMetadata } from "./claude-code-compat.ts";
import { formatUnknownError, isObjectRecord } from "./common.ts";
import { t, type MessageKey } from "./i18n.ts";
import { applyBuiltinRequestHeaders } from "./model-request-headers.ts";
import { normalizeOpenAIResponsesInstructionsPayload } from "./openai-responses-payload.ts";
import { createOpenAIResponsesRecovery } from "./openai-responses-recovery.ts";
import { injectOpenAIServiceTier } from "./openai-service-tier.ts";
import { readCachedState } from "./state-cache.ts";
import { resolveManagedRequest } from "./state-document.ts";
import type { StateDocument } from "./types.ts";

type Payload = Record<string, unknown>;

interface RequestPipeline {
	transform(payload: unknown, ctx: ExtensionContext): Promise<unknown | undefined>;
	transformHeaders(headers: Record<string, string | null>, ctx: ExtensionContext): Promise<void>;
	beginActivity(): void;
	recover(event: AgentBeforeSettleEvent, ctx: ExtensionContext): Promise<BoundaryResult | undefined>;
	observeResult(event: TurnEndEvent, ctx: ExtensionContext): void;
	finishActivity(aborted: boolean, ctx: ExtensionContext): void;
}

export function createRequestPipeline(): RequestPipeline {
	const notified = new Set<MessageKey>();
	const recovery = createOpenAIResponsesRecovery();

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
		beginActivity: recovery.beginActivity,
		observeResult: recovery.observeResult,
		finishActivity: recovery.finishActivity,
		async recover(event, ctx) {
			try {
				return await recovery.recover(event, ctx);
			} catch {
				if (ctx.hasUI) ctx.ui.notify(`[pi-model-manager] ${t("跨资源自动恢复准备失败，未自动重试")}`, "warning");
				return undefined;
			}
		},
		async transformHeaders(headers, ctx) {
			const model = ctx.model;
			if (!model) return;
			const state = await requestState(ctx, "请求配置读取失败，本次跳过内置请求头补充");
			if (!state) return;
			const request = resolveManagedRequest(state, model);
			if (request) applyBuiltinRequestHeaders(headers, request.provider, model.api);
		},
		async transform(initialPayload, ctx) {
			// [喵喵喵]: 配置读取失败也不能沿用旧请求快照；这里只开始新请求，不清理待确认的恢复结果。
			recovery.beginRequest();
			if (ctx.model?.api !== "anthropic-messages" && ctx.model?.api !== "openai-responses") return undefined;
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
				apply("跨资源恢复状态处理失败，本次请求未执行自动恢复", (payload) => recovery.transform(payload, ctx, request));
			}
			return changed;
		},
	};
}
