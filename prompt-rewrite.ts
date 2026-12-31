// prompt-rewrite.ts
//
// 纯函数模块：系统提示词改写规则的校验、预览与 payload 投影。
// 只改发往上游请求副本里的系统指令字段，不改本地会话消息或 user/assistant 正文。

import { isObjectRecord } from "./common.ts";
import { t } from "./i18n.ts";
import { resolveClientHeaderProfile } from "./presets/client-headers.ts";
import type { ClientHeaderProfileId, PromptRewriteMatchMode, PromptRewriteRule } from "./types.ts";

type PayloadRecord = Record<string, unknown>;

export const PROMPT_REWRITE_MATCH_MODES: readonly PromptRewriteMatchMode[] = ["contains", "prefix", "regex"];
export const MAX_PROMPT_REWRITE_PATTERN_LENGTH = 16_384;

const PROMPT_CONTENT_PART_TYPES = ["text", "input_text"] as const;
const CODEX_REWRITE = {
	matchMode: "contains",
	pattern: "running inside pi, a coding agent harness",
	replacement: "running inside Codex CLI, a coding agent harness",
} as const;

export function supportsCodexPromptRewrite(profile: ClientHeaderProfileId, api: string): boolean {
	return (api === "openai-responses" || api === "openai-completions") && resolveClientHeaderProfile(profile, api) === "codex-cli";
}

function targetsProvider(rule: PromptRewriteRule, providerId: string): boolean {
	return !rule.providerIds.length || rule.providerIds.includes(providerId);
}

export function hasDisabledCodexTemplate(rules: readonly PromptRewriteRule[] | undefined, providerId: string): boolean {
	return rules?.some((rule) => !rule.enabled && targetsProvider(rule, providerId)
		&& rule.matchMode === CODEX_REWRITE.matchMode && rule.pattern === CODEX_REWRITE.pattern && rule.replacement === CODEX_REWRITE.replacement) ?? false;
}

export function checkPromptRewritePattern(mode: PromptRewriteMatchMode, pattern: string): { error?: string; regex?: RegExp } {
	if (!pattern) return { error: t("匹配内容不能为空") };
	if (pattern.length > MAX_PROMPT_REWRITE_PATTERN_LENGTH) {
		return { error: t("匹配内容最多 {max} 个字符", { max: MAX_PROMPT_REWRITE_PATTERN_LENGTH }) };
	}
	if (mode !== "regex") return {};
	try {
		return { regex: new RegExp(pattern) };
	} catch (error) {
		if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
		return { error: t("正则表达式无效：{error}", { error: error.message }) };
	}
}

/** 按单条规则替换文本；正则只替换首个匹配位置并支持 $1 等捕获组插值。 */
export function applyPromptRewriteToText(
	text: string,
	rule: Pick<PromptRewriteRule, "matchMode" | "pattern" | "replacement">,
): { matched: boolean; output: string; error?: string } {
	const { error, regex } = checkPromptRewritePattern(rule.matchMode, rule.pattern);
	if (error) return { matched: false, output: text, error };
	try {
		if (rule.matchMode === "contains") {
			if (!text.includes(rule.pattern)) return { matched: false, output: text };
			return { matched: true, output: text.split(rule.pattern).join(rule.replacement) };
		}
		if (rule.matchMode === "prefix") {
			if (!text.startsWith(rule.pattern)) return { matched: false, output: text };
			return { matched: true, output: rule.replacement + text.slice(rule.pattern.length) };
		}
		if (!regex?.test(text)) return { matched: false, output: text };
		return { matched: true, output: text.replace(regex, rule.replacement) };
	} catch (error) {
		// [喵喵喵]: 正则可能在首次匹配时才编译，替换结果也可能超出引擎的字符串上限。
		if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
		return { matched: false, output: text, error: error.message };
	}
}

function transformTextValue(
	value: unknown,
	run: (text: string) => string | undefined,
): unknown {
	if (typeof value === "string") {
		const next = run(value);
		return next === undefined || next === value ? undefined : next;
	}
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const first = value[0];
	if (!isObjectRecord(first) || typeof first.type !== "string" || !(PROMPT_CONTENT_PART_TYPES as readonly string[]).includes(first.type)) return undefined;
	if (typeof first.text !== "string") return undefined;
	const next = run(first.text);
	if (next === undefined || next === first.text) return undefined;
	return [{ ...first, text: next }, ...value.slice(1)];
}

function isInstructionMessage(item: unknown): item is PayloadRecord {
	if (!isObjectRecord(item)) return false;
	if (item.role !== "system" && item.role !== "developer") return false;
	return item.type === undefined || item.type === "message";
}

/** 定位 Responses / Chat / Anthropic 请求正文中的系统指令文本并不可变替换。 */
function rewriteSystemField(
	payload: PayloadRecord,
	api: string,
	run: (text: string) => string | undefined,
): PayloadRecord | undefined {
	if (api === "openai-responses" || api === "openai-completions") {
		if (payload.instructions !== undefined && payload.instructions !== null) {
			const next = transformTextValue(payload.instructions, run);
			return next === undefined ? undefined : { ...payload, instructions: next };
		}
		if (api === "openai-completions") {
			const messages = payload.messages;
			if (!Array.isArray(messages) || messages.length === 0 || !isInstructionMessage(messages[0])) return undefined;
			const next = transformTextValue(messages[0].content, run);
			if (next === undefined) return undefined;
			return { ...payload, messages: [{ ...messages[0], content: next }, ...messages.slice(1)] };
		}
		const input = payload.input;
		if (!Array.isArray(input) || input.length === 0 || !isInstructionMessage(input[0])) return undefined;
		const next = transformTextValue(input[0].content, run);
		if (next === undefined) return undefined;
		return { ...payload, input: [{ ...input[0], content: next }, ...input.slice(1)] };
	}
	if (api === "anthropic-messages") {
		if (payload.system === undefined || payload.system === null) return undefined;
		const next = transformTextValue(payload.system, run);
		return next === undefined ? undefined : { ...payload, system: next };
	}
	return undefined;
}

/** 自定义规则首条命中即停（即使输出不变）；全部未命中时才尝试内置改写。 */
export function applyPromptRewriteRules(
	payload: unknown,
	rules: readonly PromptRewriteRule[] | undefined,
	context: { providerId: string; api: string; codexPromptRewrite?: boolean },
): PayloadRecord | undefined {
	if (!isObjectRecord(payload)) return undefined;
	const applicable = rules?.filter((rule) => rule.enabled && rule.pattern && targetsProvider(rule, context.providerId)) ?? [];
	if (!applicable.length && !context.codexPromptRewrite) return undefined;

	const run = (text: string): string | undefined => {
		for (const rule of applicable) {
			const result = applyPromptRewriteToText(text, rule);
			if (result.matched) return result.output;
		}
		if (context.codexPromptRewrite) return applyPromptRewriteToText(text, CODEX_REWRITE).output;
		return undefined;
	};
	return rewriteSystemField(payload, context.api, run);
}

/** 内置规则模板，供 TUI 一键添加与后续维护复用。 */
export function builtinPromptRewriteTemplates() {
	return [{
		key: "codex-harness",
		label: t("Pi 特征句改写为 Codex CLI"),
		description: t("把 Pi 身份句改为 Codex CLI。保存为独立规则后，即使关闭接入的内置改写，它仍按所选范围生效。"),
		rule: { ...CODEX_REWRITE, enabled: true },
	}];
}
