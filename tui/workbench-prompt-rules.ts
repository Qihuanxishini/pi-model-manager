import { applyPromptRewriteToText, checkPromptRewritePattern, PROMPT_REWRITE_MATCH_MODES } from "../prompt-rewrite.ts";
import type { PromptRewriteMatchMode, PromptRewriteRule, StateDocument } from "../types.ts";
import { ui, type WorkbenchPage, type WorkbenchRow } from "./workbench-types.ts";

export const DEFAULT_PROMPT_PREVIEW_TEXT = "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

export function promptRuleMatchModeLabel(mode: PromptRewriteMatchMode): string {
	if (mode === "prefix") return ui("仅开头", "Prefix");
	if (mode === "regex") return ui("正则", "Regex");
	return ui("包含子串", "Contains");
}

function promptRuleScopeText(rule: PromptRewriteRule): string {
	if (!rule.providerIds.length) return ui("全部受管接入", "All managed providers");
	return rule.providerIds.length <= 2 ? rule.providerIds.join(", ") : `${rule.providerIds.slice(0, 2).join(", ")} +${rule.providerIds.length - 2}`;
}

export function buildPromptRulesPage(
	state: StateDocument,
	actions: {
		back: () => void | Promise<void>;
		selectedId: () => string | undefined;
		create: () => void;
		edit(id: string): void;
		toggle(id: string): Promise<void>;
		remove(id: string): Promise<void>;
		move(id: string, delta: -1 | 1): Promise<void>;
		template: () => Promise<void>;
	},
): WorkbenchPage {
	const rules = state.promptRewriteRules ?? [];
	const withSelected = (run: (id: string) => void | Promise<void>) => () => {
		const id = actions.selectedId();
		if (id) return run(id);
	};
	return {
		id: "prompt-rules",
		title: ui("提示词改写规则", "Prompt Rewrite Rules"),
		titleMeta: ui(`${rules.length} 条自定义规则`, `${rules.length} custom rule${rules.length === 1 ? "" : "s"}`),
		back: actions.back,
		enterLabel: ui("编辑", "Edit"),
		searchable: true,
		summary: ui("自定义规则从上到下首条命中即停。未命中时才尝试内置改写，开关在「接入配置 → 请求头」下方。", "The first matching custom rule wins. The built-in rewrite runs only if none match. Configure it below Headers in the connection editor."),
		empty: ui("暂无自定义规则 · N 新建 · T 从模板添加", "No custom rules · N New · T From template"),
		rows: rules.map((rule, index) => {
			const { error } = checkPromptRewritePattern(rule.matchMode, rule.pattern);
			const mode = promptRuleMatchModeLabel(rule.matchMode);
			const status = rule.enabled ? ui("已启用", "Enabled") : ui("已停用", "Disabled");
			return {
				id: rule.id,
				label: `${error ? "⚠" : rule.enabled ? "●" : "○"} ${rule.name}`,
				value: `${mode} · ${promptRuleScopeText(rule)}`,
				searchText: `${rule.id} ${rule.name} ${rule.matchMode} ${rule.pattern} ${rule.replacement} ${rule.providerIds.join(" ")}`,
				description: [
					error && `${ui("已跳过", "Skipped")}: ${error}`,
					`${ui("顺序", "Order")}: ${index + 1} · ${status}`,
					`${ui("匹配", "Match")} (${mode}): ${rule.pattern}`,
					`${ui("替换为", "Replace with")}: ${rule.replacement || ui("<空字符串>", "<empty string>")}`,
					`${ui("作用范围", "Scope")}: ${rule.providerIds.length ? rule.providerIds.join(", ") : ui("全部受管接入", "All managed providers")}`,
				].filter(Boolean).join("\n"),
				activate: () => actions.edit(rule.id),
			};
		}),
		actions: [
			{ key: "n", label: ui("新建", "New"), run: actions.create },
			{ key: "t", label: ui("模板", "Template"), run: actions.template },
			{ key: "e", label: ui("编辑", "Edit"), requiresSelection: true, run: withSelected(actions.edit) },
			{ key: "x", label: ui("启用/停用", "Toggle"), requiresSelection: true, run: withSelected(actions.toggle) },
			{ key: "[", label: ui("上移", "Move up"), requiresSelection: true, run: withSelected((id) => actions.move(id, -1)) },
			{ key: "]", label: ui("下移", "Move down"), requiresSelection: true, run: withSelected((id) => actions.move(id, 1)) },
			{ key: "d", label: ui("删除", "Delete"), requiresSelection: true, run: withSelected(actions.remove) },
		],
	};
}

export function promptRuleEditFields(
	edit: { draft: PromptRewriteRule; originalId?: string; previewText: string },
	state: StateDocument,
	actions: { showPreview: (title: string, content: string) => void },
): WorkbenchRow[] {
	const { draft } = edit;
	const providerHint = Object.keys(state.providers).filter((id) => state.providers[id]?.managed).slice(0, 10).join(", ");
	const preview = draft.enabled
		? applyPromptRewriteToText(edit.previewText, draft)
		: { matched: false, output: edit.previewText, error: checkPromptRewritePattern(draft.matchMode, draft.pattern).error };
	const awaitingPattern = !edit.originalId && !draft.pattern;
	const previewStatus = awaitingPattern ? ui("等待填写匹配内容", "Enter a pattern to preview")
		: preview.error ? ui("规则无效（已跳过）", "Invalid rule (skipped)")
		: !draft.enabled ? ui("已停用（本条不改写）", "Disabled (rule skipped)")
		: !preview.matched ? ui("未命中（原文不变）", "No match (unchanged)")
		: preview.output === edit.previewText ? ui("已命中（原文不变）", "Matched (unchanged)")
		: ui("已命中并改写（按 Enter 查看全文）", "Matched & rewritten (Enter to view)");
	const previewOutput = awaitingPattern ? previewStatus : preview.error ?? preview.output;
	return [
		{
			id: "name", label: ui("规则名称", "Rule name"), value: draft.name || ui("<未填写>", "<empty>"), group: ui("规则设置", "Rule"),
			edit: { value: draft.name, apply: (value) => { draft.name = value; } },
		},
		{
			id: "enabled", label: ui("启用状态", "Enabled"), value: draft.enabled ? ui("已启用", "Enabled") : ui("已停用", "Disabled"),
			options: [{ id: "on", label: ui("启用", "Enabled") }, { id: "off", label: ui("停用", "Disabled") }],
			selected: draft.enabled ? "on" : "off",
			select: (id) => { draft.enabled = id === "on"; },
			adjust: () => { draft.enabled = !draft.enabled; },
		},
		{
			id: "matchMode", label: ui("匹配方式", "Match mode"), value: promptRuleMatchModeLabel(draft.matchMode),
			selected: draft.matchMode,
			options: [
				{ id: "contains", label: promptRuleMatchModeLabel("contains"), description: ui("在系统提示词任意位置查找匹配内容，替换全部出现的位置。", "Find the pattern anywhere in the system prompt and replace every occurrence.") },
				{ id: "prefix", label: promptRuleMatchModeLabel("prefix"), description: ui("只匹配系统提示词的最开头（完全匹配前缀），命中后替换该前缀。", "Only match at the very start of the system prompt and replace that prefix.") },
				{ id: "regex", label: promptRuleMatchModeLabel("regex"), description: ui("使用 JavaScript 正则表达式匹配第一处；替换内容支持 $1 捕获组引用。", "Use a JavaScript RegExp against the first match; replacement supports $1 capture references.") },
			],
			select: (id) => { draft.matchMode = id as PromptRewriteMatchMode; },
			adjust: (direction) => {
				const modes = PROMPT_REWRITE_MATCH_MODES;
				const next = (modes.indexOf(draft.matchMode) + direction + modes.length) % modes.length;
				draft.matchMode = modes[next]!;
			},
		},
		{
			id: "pattern", label: ui("匹配内容", "Pattern"), value: draft.pattern || ui("<未填写>", "<empty>"),
			edit: {
				value: draft.pattern, multiline: true,
				apply: (value) => {
					const { error } = checkPromptRewritePattern(draft.matchMode, value);
					if (error) throw new Error(error);
					draft.pattern = value;
				},
			},
			description: !awaitingPattern && preview.error ? preview.error : ui("要匹配的文字或正则（多行编辑：Ctrl+Enter 完成）。", "Text or regex to match (multiline editor: Ctrl+Enter to finish)."),
		},
		{
			id: "replacement", label: ui("替换为", "Replace with"), value: draft.replacement || ui("<空字符串（删除匹配内容）>", "<empty string (removes match)>"),
			edit: { value: draft.replacement, multiline: true, apply: (value) => { draft.replacement = value; } },
			description: ui("留空表示把匹配内容删除；正则模式支持 $1、$& 等原生替换占位符。", "Leave empty to remove matched text; regex mode supports $1, $&, etc."),
		},
		{
			id: "providerIds", label: ui("作用接入", "Target providers"), value: draft.providerIds.length ? draft.providerIds.join(", ") : ui("全部受管接入", "All managed providers"),
			edit: {
				value: draft.providerIds.join(", "),
				apply: (raw) => {
					const ids = [...new Set(raw.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean))];
					for (const id of ids) {
						if (!state.providers[id]) throw new Error(ui(`接入 ID 不存在：${id}`, `Provider ID does not exist: ${id}`));
					}
					draft.providerIds = ids;
				},
			},
			description: ui(`用逗号分隔接入 ID；留空表示对所有受管接入生效。${providerHint ? `\n可选接入 ID 示例：${providerHint}` : ""}`, `Comma-separated provider IDs; leave empty to apply to every managed provider.${providerHint ? `\nSample provider IDs: ${providerHint}` : ""}`),
		},
		{
			id: "previewText", label: ui("测试提示词", "Preview input"), group: ui("规则预览（不写入配置）", "Rule preview (not saved)"),
			value: edit.previewText.length > 60 ? `${edit.previewText.slice(0, 60)}…` : edit.previewText || ui("<空>", "<empty>"),
			edit: { value: edit.previewText, multiline: true, apply: (value) => { edit.previewText = value; } },
			description: ui("输入一段测试系统提示词，实时查看当前规则（含未保存修改）的改写结果；Ctrl+Enter 完成编辑。", "Type a sample system prompt to preview the current rule (including unsaved edits). Ctrl+Enter to finish."),
		},
		{
			id: "previewResult", label: ui("预览结果", "Preview output"),
			value: previewStatus, description: previewOutput,
			activate: () => actions.showPreview(ui("预览输出", "Preview output"), previewOutput),
		},
	];
}
