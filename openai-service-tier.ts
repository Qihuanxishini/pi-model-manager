// openai-service-tier.ts
//
// 模型级 OpenAI Responses service_tier 注入。

import type { OpenAIServiceTier } from "./types.ts";

type PayloadRecord = Record<string, unknown>;

export function injectOpenAIServiceTier(
	payload: PayloadRecord,
	tier: OpenAIServiceTier | undefined,
): PayloadRecord | undefined {
	// [喵喵喵]: 调用方的显式档位保持优先；默认档只是不注入，不强制改写上游策略。
	if ("service_tier" in payload) return undefined;
	if (tier !== "priority" && tier !== "ultrafast") return undefined;

	return {
		...payload,
		service_tier: tier,
	};
}
