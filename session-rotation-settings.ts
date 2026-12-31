import { isObjectRecord } from "./common.ts";
import { t } from "./i18n.ts";
import type { ProviderDraft, SessionRotation, SessionRotationDraft } from "./types.ts";

export function rotationDraft(rule?: SessionRotation): SessionRotationDraft {
	return {
		mode: rule?.mode ?? "off",
		interval: rule?.mode === "fixed" ? rule.interval : 80,
		min: rule?.mode === "random" ? rule.min : 75,
		max: rule?.mode === "random" ? rule.max : 90,
		requestLimit: rule?.requestLimit,
	};
}

export function rotationFromDraft(draft: ProviderDraft): SessionRotation | undefined {
	const rule = draft.sessionRotation;
	if (draft.api !== "openai-responses" || !rule || rule.mode === "off") return undefined;
	const limit = rule.requestLimit === undefined ? {} : { requestLimit: rule.requestLimit };
	return rule.mode === "fixed" ? { mode: rule.mode, interval: rule.interval, ...limit } : { mode: rule.mode, min: rule.min, max: rule.max, ...limit };
}

export function validRotationCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 999999;
}

export function validateRotation(rule: unknown): string | undefined {
	if (!isObjectRecord(rule) || (rule.mode !== "fixed" && rule.mode !== "random")
		|| (rule.scope !== undefined && (typeof rule.scope !== "string" || !rule.scope.trim()))) return t("自动会话交接配置无效");
	const highest = rule.mode === "fixed" ? rule.interval : rule.max;
	if (!validRotationCount(highest) || (rule.requestLimit !== undefined && !validRotationCount(rule.requestLimit))) return t("请输入 1～999999 之间的整数");
	if (rule.mode === "random") {
		if (!validRotationCount(rule.min)) return t("请输入 1～999999 之间的整数");
		if (rule.min > highest) return t("最少请求次数不能大于最多请求次数");
	}
	if (rule.requestLimit !== undefined && rule.requestLimit <= highest) return t("网关请求上限必须大于交接阈值或随机区间上限");
}

export function nearRequestLimit(total: number, limit?: number): boolean {
	return limit !== undefined && total > 0 && total >= limit - 5;
}

// [喵喵喵]: 上限只保护剩余额度，单独调整不能重新抽取目标或清零已有累计请求。
export function rotationKey(rule?: SessionRotation): string {
	if (!rule) return "off";
	return rule.mode === "fixed" ? `fixed:${rule.interval}` : `random:${rule.min}:${rule.max}`;
}
