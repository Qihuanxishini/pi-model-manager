import { isObjectRecord } from "../common.ts";
import { t } from "../i18n.ts";
import { getClientHeaderProfileLabel } from "../presets/client-headers.ts";
import { redactUrlForDisplay } from "../sensitive-redaction.ts";
import { getProviderChangeWarnings, getProviderDisplayName } from "../state-document.ts";
import type { BuiltInClientHeaderProfileId, ModelDraft, PromptRewriteRule, ProviderDraft, RequestHeaderProfileDraft, StateDocument } from "../types.ts";
import {
	formatApiShort, formatHeaderProfileListHeader, formatHeaderProfileListRow,
	formatModelListHeader, formatModelListRow, formatModelSummaryLine, getModelColumnWidths, hasFastColumn,
	formatProviderDetails, formatProviderListHeader, formatProviderListRow, formatProviderPreview, formatProviderSummaryLine, getProviderIdColumnWidth,
} from "./ui-helpers.ts";
import { modelFields, providerFields } from "./workbench-fields.ts";
import { BUILTIN_HEADERS, headerFields, headerJsonField, NEW_HEADER_ROW } from "./workbench-headers.ts";
import { promptRuleEditFields } from "./workbench-prompt-rules.ts";
import { ui, type WorkbenchPage, type WorkbenchRow } from "./workbench-types.ts";

export type WorkbenchEdit =
	| { kind: "provider"; draft: ProviderDraft; originalId?: string; baseline: string; keyVisible: boolean }
	| { kind: "model"; draft: ModelDraft; originalId?: string; baseline: string }
	| { kind: "header"; draft: RequestHeaderProfileDraft; originalId?: string; baseline: string }
	| { kind: "promptRule"; draft: PromptRewriteRule; originalId?: string; baseline: string; previewText: string };

type ProfileUsage = ReadonlyMap<string, readonly string[]>;
type Action = WorkbenchPage["back"];

export function buildProvidersPage(
	state: StateDocument,
	builtins: ReadonlySet<string>,
	actions: {
		back: Action; create: Action; editSelected: Action; removeSelected: Action; headers: Action; promptRules: Action; language: Action;
		enter(id: string): Promise<void>;
	},
): WorkbenchPage {
	const ids = Object.keys(state.providers).filter((id) => !builtins.has(id)).sort((a, b) => a.localeCompare(b));
	const modelCount = ids.reduce((count, id) => count + state.providers[id]!.models.length, 0);
	const idWidth = getProviderIdColumnWidth(ids);
	return {
		id: "providers", back: actions.back,
		title: ui("接入", "Providers"),
		titleMeta: ui(`${ids.length} 个接入 · ${modelCount} 个模型`, `${ids.length} provider${ids.length === 1 ? "" : "s"} · ${modelCount} model${modelCount === 1 ? "" : "s"}`),
		enterLabel: t("模型"), searchable: true,
		empty: ui("暂无接入 · 按 N 新建", "No providers · Press N to create one"),
		tableHeader: (width) => formatProviderListHeader(width, idWidth),
		rows: ids.map((id) => {
			const provider = state.providers[id]!;
			const name = getProviderDisplayName(id, provider);
			return {
				id, label: id, searchText: `${id} ${provider.name ?? ""} ${formatApiShort(provider.api)} ${redactUrlForDisplay(provider.baseUrl)}`,
				format: (width, theme) => formatProviderListRow(id, provider, width, theme, idWidth),
				preview: (width) => formatProviderPreview(provider, state.requestHeaderProfiles, width, idWidth),
				description: `${name === id ? id : `${id} · ${name}`}\n${formatProviderDetails(provider, state.requestHeaderProfiles)}`,
				activate: () => actions.enter(id),
			};
		}),
		actions: [
			{ key: "n", label: ui("新建", "New"), run: actions.create },
			{ key: "e", label: ui("编辑", "Edit"), requiresSelection: true, run: actions.editSelected },
			{ key: "d", label: t("删除"), requiresSelection: true, run: actions.removeSelected },
			{ key: "h", label: t("请求头"), run: actions.headers },
			{ key: "p", label: ui("提示词规则", "Prompt rules"), run: actions.promptRules },
			{ key: "l", label: ui("语言", "Language"), run: actions.language },
		],
	};
}

export function buildModelsPage(
	state: StateDocument,
	providerId: string,
	actions: { back: Action; open(id?: string): Promise<void>; editProvider: Action; removeSelected: Action },
): WorkbenchPage {
	const provider = state.providers[providerId]!;
	const columns = { ...getModelColumnWidths(provider.models), showFast: hasFastColumn(provider) };
	return {
		id: `models:${providerId}`, back: actions.back,
		title: `${providerId} / ${ui("模型", "Models")}`,
		enterLabel: t("编辑模型"), searchable: true,
		summary: formatProviderSummaryLine(provider, state.requestHeaderProfiles),
		empty: provider.nonChatModelCount
			? ui("暂无对话模型 · 按 A 添加", "No chat models yet · Press A to add")
			: ui("接入已保存，暂无模型 · 按 A 添加", "Connection saved, no models yet · Press A to add"),
		tableHeader: (width) => formatModelListHeader(provider, width, columns),
		rows: [...provider.models].sort((a, b) => a.id.localeCompare(b.id)).map((model) => ({
			id: model.id, label: model.id, searchText: `${model.id} ${model.name ?? ""}`,
			description: `${model.id}${model.name ? ` · ${model.name}` : ""}\n${formatModelSummaryLine(provider, model)}`,
			format: (width, theme) => formatModelListRow(provider, model, width, { ...columns, theme }),
			activate: () => actions.open(model.id),
		})),
		actions: [
			{ key: "a", label: t("添加模型"), run: () => actions.open() },
			{ key: "e", label: t("编辑接入"), run: actions.editProvider },
			{ key: "d", label: t("删除"), requiresSelection: true, run: actions.removeSelected },
		],
	};
}

export function buildHeadersPage(
	state: StateDocument,
	usage: ProfileUsage,
	actions: { back: Action; openBuiltin(id: BuiltInClientHeaderProfileId): void; open(id?: string): void; remove(id: string): Promise<void> },
): WorkbenchPage {
	const builtins = Object.keys(BUILTIN_HEADERS) as BuiltInClientHeaderProfileId[];
	const profiles = Object.entries(state.requestHeaderProfiles).sort(([, a], [, b]) => a.name.localeCompare(b.name));
	const rows: WorkbenchRow[] = builtins.map((id) => {
		const profile = { name: `${getClientHeaderProfileLabel(id)} · ${ui("内置", "Built-in")}`, headers: BUILTIN_HEADERS[id] };
		const providers = usage.get(`builtin:${id}`) ?? [];
		return {
			id: `builtin:${id}`, label: profile.name, searchText: `${id} ${profile.name} ${Object.keys(profile.headers).join(" ")}`,
			format: (width) => formatHeaderProfileListRow(id, profile, providers.length, width),
			description: `${ui("跟随插件更新 · 只读", "Follows plugin updates · Read-only")}\n${profile.headers["user-agent"]}\n${ui("使用方", "Used by")}: ${providers.join(" · ") || ui("无", "None")}`,
			activate: () => actions.openBuiltin(id),
		};
	});
	for (const [id, profile] of profiles) {
		const providers = usage.get(id) ?? [];
		rows.push({
			id, label: profile.name, searchText: `${id} ${profile.name} ${Object.keys(profile.headers).join(" ")}`,
			format: (width) => formatHeaderProfileListRow(id, profile, providers.length, width),
			description: `${id} · ${profile.name}\n${ui("使用方", "Used by")}: ${providers.join(" · ") || ui("无", "None")}\n${Object.keys(profile.headers).join(", ")}`,
			activate: () => actions.open(id),
			actions: [{ key: "d", label: t("删除"), run: () => actions.remove(id) }],
		});
	}
	return {
		id: "headers", back: actions.back, rows,
		title: `${t("请求头管理")} · ${builtins.length} ${ui("内置", "built-in")} · ${profiles.length} ${ui("自定义", "custom")}`,
		enterLabel: ui("查看 / 编辑", "Open"), searchable: true,
		empty: ui("暂无自定义请求头 · 按 N 新建", "No custom profiles · Press N to create one"),
		tableHeader: formatHeaderProfileListHeader,
		actions: [{ key: "n", label: t("新建自定义"), run: () => actions.open() }],
	};
}

export function buildBuiltinHeaderPage(id: BuiltInClientHeaderProfileId, back: Action, copy: Action): WorkbenchPage {
	return {
		id: `builtin-header:${id}`, back, searchable: true,
		title: `${getClientHeaderProfileLabel(id)} · ${ui("内置 · 只读", "Built-in · Read-only")}`,
		summary: ui("直接使用插件内置内容，会随插件更新；按 C 复制后可自定义。", "Uses plugin definitions and follows updates; press C to customize a copy."),
		rows: Object.entries(BUILTIN_HEADERS[id]).map(([name, value]) => ({ id: name, label: name, value, description: `${name}\n${value}` })),
		actions: [{ key: "c", label: ui("复制为自定义", "Copy to custom"), run: copy }],
	};
}

function modelOverrideWarning(override: unknown): string | undefined {
	if (!isObjectRecord(override)) return undefined;
	const fields = ["reasoning", "maxTokens", "contextWindow", "name", "input", "headers", "compat", "thinkingLevelMap", "inputLimits", "cost", "promptCache", "samplingParams", "samplingParamsByThinkingLevel"]
		.filter((key) => override[key] != null);
	if (fields.length) return ui("模型自带 modelOverrides 会优先生效：", "The model's own modelOverrides take precedence: ") + fields.join(", ");
}

export function buildEditPage(
	edit: WorkbenchEdit,
	state: StateDocument,
	usage: ProfileUsage,
	actions: {
		back: Action; save: Action; addModel: Action;
		discover(draft: ModelDraft): Promise<void>;
		template(draft: RequestHeaderProfileDraft): Promise<void>;
		focus(id: string): void;
		editRow(row: WorkbenchRow | undefined): void;
		showPreview(title: string, content: string): Promise<void>;
	},
): WorkbenchPage {
	const base = {
		id: `edit-${edit.kind}:${edit.kind === "model" ? `${edit.draft.providerId}:` : ""}${edit.originalId ?? "+"}`,
		back: actions.back, save: actions.save, dirty: JSON.stringify(edit.draft) !== edit.baseline,
	};
	if (edit.kind === "provider") {
		const { draft, originalId } = edit;
		return {
			...base,
			title: originalId ? `${draft.providerId} / ${ui("接入配置", "Connection")}` : t("新建接入"),
			rows: providerFields(draft, originalId === undefined, state.requestHeaderProfiles, () => { draft.apiKey = ""; }, {
				visible: edit.keyVisible, toggle: () => { edit.keyVisible = !edit.keyVisible; },
			}, originalId ? state.providers[originalId] : undefined),
			summary: ui("可以只保存接入配置，不添加模型。", "Save the connection independently; no model is required."),
			warning: originalId ? getProviderChangeWarnings(state.providers[originalId], draft).join("\n") || undefined : undefined,
			actions: originalId ? [{ key: "a", label: t("添加模型"), run: actions.addModel }] : [],
		};
	}
	if (edit.kind === "model") {
		const { draft, originalId } = edit;
		return {
			...base,
			title: `${draft.providerId} / ${draft.modelId || t("添加模型")}`,
			rows: modelFields(draft, () => actions.discover(draft)),
			warning: modelOverrideWarning(originalId && state.providers[draft.providerId]?.modelOverrides?.[originalId]),
			summary: !draft.providerManaged && draft.api === "openai-responses"
				? t("使用 Fast mode 前，请先保存接入配置。")
				: `${formatApiShort(draft.api)} · ${ui("保存后不会切换当前模型", "Saving keeps the current model")}`,
			actions: [],
		};
	}
	if (edit.kind === "promptRule") {
		const rows = promptRuleEditFields(edit, state, { showPreview: actions.showPreview });
		return {
			...base, rows,
			title: `${ui("提示词规则", "Prompt rule")} / ${edit.draft.name || ui("<未命名>", "<unnamed>")}`,
			summary: ui("只预览本条规则，不包含接入的内置改写。Ctrl+S 保存后生效。", "Preview tests only this rule, not the provider’s built-in rewrite. Ctrl+S applies changes."),
			actions: [],
		};
	}
	const providers = usage.get(edit.originalId ?? "") ?? [];
	const rows = headerFields(edit.draft, actions.focus);
	return {
		...base, rows,
		title: `${t("请求头管理")} / ${edit.draft.profileName || t("自定义请求头")}`,
		summary: ui(`使用方：${providers.length}`, `Used by ${providers.length} providers`) + (providers.length ? ` · ${providers.join(" · ")}` : ""),
		actions: [
			{ key: "a", label: ui("添加字段", "Add field"), run: () => {
				actions.focus(NEW_HEADER_ROW);
				actions.editRow(rows.find((row) => row.id === NEW_HEADER_ROW));
			} },
			{ key: "t", label: ui("模板", "Template"), run: () => actions.template(edit.draft) },
			{ key: "j", label: "JSON", run: () => actions.editRow(headerJsonField(edit.draft)) },
		],
	};
}
