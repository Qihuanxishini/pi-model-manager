import type { ThinkingLevelMap } from "../types.ts";

const THINKING_LEVEL_MAP: ThinkingLevelMap = {
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

export function normalizeThinkingLevelMap(reasoning: boolean): ThinkingLevelMap | undefined {
	if (!reasoning) return undefined;
	return { ...THINKING_LEVEL_MAP };
}
