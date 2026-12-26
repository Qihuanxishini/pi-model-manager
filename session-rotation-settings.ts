import { isObjectRecord } from "./common.ts";
import { t } from "./i18n.ts";
import type { ProviderDraft, SessionRotation, SessionRotationDraft } from "./types.ts";

export function rotationDraft(rule?: SessionRotation): SessionRotationDraft {
	return {
		mode: rule?.mode ?? "off",
		interval: rule?.mode === "fixed" ? rule.interval : 100,
		min: rule?.mode === "random" ? rule.min : 80,
		max: rule?.mode === "random" ? rule.max : 100,
	};
}

export function rotationFromDraft(draft: ProviderDraft): SessionRotation | undefined {
	const rule = draft.sessionRotation;
	if (draft.api !== "openai-responses" || !rule || rule.mode === "off") return undefined;
	return rule.mode === "fixed" ? { mode: rule.mode, interval: rule.interval } : { mode: rule.mode, min: rule.min, max: rule.max };
}

export function validRotationCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 999999;
}

export function validateRotation(rule: unknown): string | undefined {
	if (!isObjectRecord(rule) || (rule.mode !== "fixed" && rule.mode !== "random")
		|| (rule.scope !== undefined && (typeof rule.scope !== "string" || !rule.scope.trim()))) return t("会话 ID 轮换配置无效");
	if (rule.mode === "fixed") return validRotationCount(rule.interval) ? undefined : t("请输入 1～999999 之间的整数");
	if (!validRotationCount(rule.min) || !validRotationCount(rule.max)) return t("请输入 1～999999 之间的整数");
	if (rule.min > rule.max) return t("最少请求次数不能大于最多请求次数");
}

export function rotationKey(rule?: SessionRotation): string {
	if (!rule) return "off";
	return rule.mode === "fixed" ? `fixed:${rule.interval}` : `random:${rule.min}:${rule.max}`;
}
