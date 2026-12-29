// tui/ui-helpers.ts
//
// 共用展示助手：把 stored / draft 数据格式化成 UI 字符串。
//
// 工作区模型表按可用列宽收敛；接入摘要与完整端点供详情区复用。

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { t } from "../i18n.ts";
import { API_KINDS, supportsFastMode } from "../model-api.ts";
import { getAuthStatusText, getProviderDisplayName } from "../state-document.ts";
import { getClientHeaderProfileDisplay, getClientHeaderProfileLabel, resolveClientHeaderProfile } from "../presets/client-headers.ts";
import { redactUrlForDisplay } from "../sensitive-redaction.ts";
import type {
	ApiKind,
	ClientHeaderProfileId,
	StoredModel,
	StoredProvider,
	StoredRequestHeaderProfile,
} from "../types.ts";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

export function plainTerminalText(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}

export function maskSecret(value: string | undefined): string {
	if (!value) return t("<未填写>");
	return "********";
}
function formatContextWindow(contextWindow: number): string {
	if (contextWindow >= 1_000_000) return `${(contextWindow / 1_000_000).toFixed(contextWindow % 1_000_000 === 0 ? 0 : 1)}M`;
	if (contextWindow >= 1_000) return `${Math.round(contextWindow / 1_000)}K`;
	return String(contextWindow);
}


type ColumnAlign = "left" | "right";

interface FixedColumn {
	text: string;
	width: number;
	align?: ColumnAlign;
	color?: ThemeColor;
}

function fitColumn(text: string, columns: number, align: ColumnAlign = "left"): string {
	const clipped = truncateToWidth(plainTerminalText(text), columns, "…");
	const pad = " ".repeat(Math.max(0, columns - visibleWidth(clipped)));
	return align === "right" ? pad + clipped : clipped + pad;
}

// [喵喵喵]: 先按纯文本对齐再着色；反过来会让列宽计算受 ANSI 序列干扰。
function joinFixedColumns(columns: readonly FixedColumn[], theme?: Theme, gap = "  "): string {
	return columns
		.map((column) => {
			const cell = fitColumn(column.text, column.width, column.align);
			return theme && column.color ? theme.fg(column.color, cell) : cell;
		})
		.join(gap)
		.trimEnd();
}

function formatTableHeader(line: string): string {
	return `  ${line}`;
}

export function formatApiShort(api: string): string {
	if (api === "openai-responses") return "Responses";
	if (api === "openai-completions") return "Chat";
	if (api === "anthropic-messages") return "Claude";
	if (api === "google-generative-ai") return "Gemini";
	return plainTerminalText(api);
}

function getAuthKind(apiKey: string | undefined): string {
	const status = getAuthStatusText(apiKey);
	if (status === "no apiKey") return "auth?";
	if (status === "command apiKey") return "cmd";
	if (status.startsWith("env missing:")) return "miss";
	if (status.startsWith("env ")) return "env";
	return "key";
}

function getProviderProxyText(provider: StoredProvider): string {
	return provider.httpProxyEnabled ? "proxy" : "direct";
}

function formatProviderHeaderProfile(
	provider: StoredProvider,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile> = {},
): string {
	if (provider.clientHeaderProfile === "recommended") {
		const resolved = resolveClientHeaderProfile(provider.clientHeaderProfile, provider.api);
		return `Auto→${getClientHeaderProfileLabel(resolved)}`;
	}
	if (provider.clientHeaderProfile === "disabled") return "Off";
	if (provider.clientHeaderProfile === "custom") {
		if (provider.requestHeaderProfileId) {
			const profile = requestHeaderProfiles[provider.requestHeaderProfileId];
			return profile ? `Custom:${profile.name}` : `Custom:${provider.requestHeaderProfileId}`;
		}
		const inlineCount = Object.keys(provider.customClientHeaders ?? {}).length;
		return inlineCount > 0 ? `Inline(${inlineCount})` : "Custom?";
	}
	return getClientHeaderProfileLabel(provider.clientHeaderProfile);
}

export function formatProviderSummaryLine(
	provider: StoredProvider,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile> = {},
): string {
	return `${formatApiShort(provider.api)} · ${provider.models.length} ${t("模型")} · headers ${formatProviderHeaderProfile(provider, requestHeaderProfiles)} · proxy ${getProviderProxyText(provider)} · auth ${getAuthKind(provider.apiKey)}`;
}

export function formatProviderEndpointLine(provider: StoredProvider): string {
	const proxy = provider.httpProxyEnabled ? ` · proxy ${redactUrlForDisplay(provider.httpProxyUrl ?? "http://127.0.0.1:7890")}` : "";
	return `endpoint  ${redactUrlForDisplay(provider.baseUrl)}${proxy}`;
}

function getProviderListColumns(providerId: string, provider: StoredProvider | undefined, availableWidth: number): FixedColumn[] {
	const authKind = provider ? getAuthKind(provider.apiKey) : "";
	const id: FixedColumn = { text: provider ? providerId : `${t("接入")} ID`, width: 16 };
	const name: FixedColumn = { text: provider ? getProviderDisplayName(providerId, provider) : t("名称"), width: 14 };
	const api: FixedColumn = { text: provider ? formatApiShort(provider.api) : "API", width: 9 };
	const models: FixedColumn = { text: provider ? String(provider.models.length) : t("模型"), width: 6, align: "right" };
	const auth: FixedColumn = { text: provider ? authKind : t("认证"), width: 6, color: authKind === "auth?" || authKind === "miss" ? "warning" : undefined };
	const proxy: FixedColumn = { text: provider ? getProviderProxyText(provider) : t("代理"), width: 6 };
	const endpoint: FixedColumn = { text: provider ? redactUrlForDisplay(provider.baseUrl) : "Base URL", width: 20 };
	const columns = [id, name, api, models, auth, proxy, endpoint];
	const totalWidth = () => columns.reduce((sum, column) => sum + column.width, 0) + Math.max(0, columns.length - 1) * 2;
	for (const column of [endpoint, name, proxy, auth, api, models]) {
		if (totalWidth() <= availableWidth) break;
		columns.splice(columns.indexOf(column), 1);
	}
	const remaining = availableWidth - totalWidth();
	if (columns.includes(endpoint)) {
		const idExtra = Math.min(12, Math.floor(remaining / 3));
		id.width += idExtra;
		endpoint.width += remaining - idExtra;
	} else id.width = Math.max(0, id.width + remaining);
	return columns;
}

export function formatProviderListHeader(menuWidth: number): string {
	return formatTableHeader(joinFixedColumns(getProviderListColumns("", undefined, Math.max(0, menuWidth - 2))));
}

export function formatProviderListRow(providerId: string, provider: StoredProvider, availableWidth: number, theme: Theme): string {
	return joinFixedColumns(getProviderListColumns(providerId, provider, availableWidth), theme);
}

function getHeaderProfileColumns(id: string, profile: StoredRequestHeaderProfile | undefined, usage: number, availableWidth: number): FixedColumn[] {
	const name: FixedColumn = { text: profile?.name ?? t("名称"), width: 18 };
	const identifier: FixedColumn = { text: profile ? id : "ID", width: 20 };
	const fields: FixedColumn = { text: profile ? String(Object.keys(profile.headers).length) : t("字段"), width: 6, align: "right" };
	const providers: FixedColumn = { text: profile ? String(usage) : t("使用接入"), width: 8, align: "right" };
	const columns = [name, identifier, fields, providers];
	if (availableWidth < 58) columns.splice(1, 1);
	name.width = Math.max(1, availableWidth - columns.slice(1).reduce((sum, column) => sum + column.width + 2, 0));
	return columns;
}

export function formatHeaderProfileListHeader(width: number): string {
	return formatTableHeader(joinFixedColumns(getHeaderProfileColumns("", undefined, 0, Math.max(0, width - 2))));
}

export function formatHeaderProfileListRow(id: string, profile: StoredRequestHeaderProfile, usage: number, width: number): string {
	return joinFixedColumns(getHeaderProfileColumns(id, profile, usage, width));
}

function formatModelNameCell(model: StoredModel): string {
	return model.name && model.name !== model.id ? model.name : t("默认");
}

function formatModelInputCell(model: StoredModel): string {
	return model.input.includes("image") ? t("文本,视觉") : t("文本");
}

function formatModelThinkingCell(model: StoredModel): string {
	return model.reasoning ? t("开") : t("关");
}

function formatOpenAIServiceTier(provider: StoredProvider, model: StoredModel): string | undefined {
	if (!supportsFastMode(provider.managed, model.api ?? provider.api)) return undefined;
	if (model.openAIServiceTier === "priority") return "Fast";
	if (model.openAIServiceTier === "ultrafast") return "Ultrafast";
	return t("标准");
}

export function formatModelSummaryLine(provider: StoredProvider, model: StoredModel): string {
	const tier = formatOpenAIServiceTier(provider, model);
	return `${formatModelInputCell(model)} · Thinking ${formatModelThinkingCell(model)} · ${t("上下文")} ${formatContextWindow(model.contextWindow)} · ${t("输出")} ${formatContextWindow(model.maxTokens)}${tier ? ` · ${tier}` : ""}`;
}

interface ModelListCells {
	modelId: string;
	name: string;
	input: string;
	thinking: string;
	context: string;
	output: string;
	fast: string;
}

interface ModelTableOptions {
	theme?: Theme;
	// 按当前数据收敛后的列宽；表头与数据行必须传同一组值才能对齐。
	modelIdWidth?: number;
	nameWidth?: number;
	showFast?: boolean;
}

const MODEL_ID_COLUMN_LIMIT = 30;
const MODEL_ID_COLUMN_MIN = 14;
const MODEL_NAME_COLUMN_LIMIT = 16;
const MODEL_NAME_COLUMN_MIN = 8;

export function getModelColumnWidths(models: readonly StoredModel[]): Required<Pick<ModelTableOptions, "modelIdWidth" | "nameWidth">> {
	let longestId = 0;
	let longestName = 0;
	for (const model of models) {
		longestId = Math.max(longestId, visibleWidth(plainTerminalText(model.id)));
		longestName = Math.max(longestName, visibleWidth(plainTerminalText(formatModelNameCell(model))));
	}
	return {
		modelIdWidth: Math.min(MODEL_ID_COLUMN_LIMIT, Math.max(MODEL_ID_COLUMN_MIN, longestId)),
		nameWidth: Math.min(MODEL_NAME_COLUMN_LIMIT, Math.max(MODEL_NAME_COLUMN_MIN, longestName)),
	};
}

export function hasFastColumn(provider: StoredProvider): boolean {
	return provider.models.some((model) => supportsFastMode(provider.managed, model.api ?? provider.api));
}

function getModelListColumns(
	provider: StoredProvider,
	cells: ModelListCells,
	availableWidth: number,
	options: ModelTableOptions,
): FixedColumn[] {
	const modelIdWidth = options.modelIdWidth ?? MODEL_ID_COLUMN_LIMIT;
	const nameWidth = options.nameWidth ?? MODEL_NAME_COLUMN_LIMIT;
	const name: FixedColumn = { text: cells.name, width: nameWidth, color: cells.name === t("默认") ? "dim" : undefined };
	const input: FixedColumn = { text: cells.input, width: 10 };
	const thinking: FixedColumn = { text: cells.thinking, width: 8, color: cells.thinking === t("关") ? "dim" : undefined };
	const context: FixedColumn = { text: cells.context, width: 7, align: "right" };
	const output: FixedColumn = { text: cells.output, width: 7, align: "right" };
	// [喵喵喵]: priority / ultrafast 都可能额外计费，用 warning 提醒而不是当普通开关。
	const fast: FixedColumn = { text: cells.fast, width: 9, color: cells.fast === "Fast" || cells.fast === "Ultrafast" ? "warning" : "dim" };

	const id: FixedColumn = { text: cells.modelId, width: modelIdWidth };
	const columns = [id, name, input, thinking, context, output];
	if (options.showFast ?? hasFastColumn(provider)) columns.push(fast);
	const totalWidth = () => columns.reduce((sum, column) => sum + column.width, 0) + Math.max(0, columns.length - 1) * 2;
	for (const [column, minimum] of [[name, MODEL_NAME_COLUMN_MIN], [id, MODEL_ID_COLUMN_MIN]] as const) {
		column.width -= Math.min(Math.max(0, column.width - minimum), Math.max(0, totalWidth() - availableWidth));
	}
	for (const column of [name, context, output, fast, thinking, input]) {
		if (totalWidth() <= availableWidth) break;
		const index = columns.indexOf(column);
		if (index >= 0) columns.splice(index, 1);
	}
	id.width = Math.max(0, availableWidth - (totalWidth() - id.width));
	return columns;
}

function getModelListCells(provider: StoredProvider, model?: StoredModel): ModelListCells {
	return model
		? {
			modelId: model.id,
			name: formatModelNameCell(model),
			input: formatModelInputCell(model),
			thinking: formatModelThinkingCell(model),
			context: formatContextWindow(model.contextWindow),
			output: formatContextWindow(model.maxTokens),
			fast: formatOpenAIServiceTier(provider, model) ?? "—",
		}
		: {
			modelId: t("模型 ID"),
			name: t("显示名"),
			input: t("输入"),
			thinking: "Thinking",
			context: t("上下文"),
			output: t("输出"),
			fast: "Fast",
		};
}

export function formatModelListHeader(provider: StoredProvider, menuWidth = 100, options: ModelTableOptions = {}): string {
	return formatTableHeader(joinFixedColumns(getModelListColumns(provider, getModelListCells(provider), Math.max(0, menuWidth - 2), options)));
}

export function formatModelListRow(
	provider: StoredProvider,
	model: StoredModel,
	availableWidth = 98,
	options: ModelTableOptions = {},
): string {
	return joinFixedColumns(getModelListColumns(provider, getModelListCells(provider, model), availableWidth, options), options.theme);
}

export function getApiChoices(): { id: ApiKind; label: string }[] {
	const labels: Record<ApiKind, string> = {
		"openai-responses": t("OpenAI Responses · 标准 instructions/input wire"),
		"openai-completions": t("OpenAI Chat · 传统 chat/completions 兼容"),
		"anthropic-messages": t("Anthropic Messages · Claude / Claude Code 兼容"),
		"google-generative-ai": t("Google Gemini · Gemini 原生 API"),
	};
	return API_KINDS.map((id) => ({ id, label: labels[id] }));
}

export function getBuiltInProfileChoices(): { id: Exclude<ClientHeaderProfileId, "custom">; label: string }[] {
	return [
		{ id: "recommended", label: t("自动推荐") },
		{ id: "disabled", label: t("不添加") },
		{ id: "claude-code", label: "ClaudeCode" },
		{ id: "codex-cli", label: "Codex" },
		{ id: "antigravity-cli", label: "Antigravity CLI" },
	];
}

export function describeProfile(
	profile: ClientHeaderProfileId,
	api: ApiKind,
	requestHeaderProfileId?: string,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile> = {},
): string {
	if (profile !== "custom") return getClientHeaderProfileDisplay(profile, api);
	if (!requestHeaderProfileId) return t("自定义请求头（未选择）");
	const selected = requestHeaderProfiles[requestHeaderProfileId];
	return selected ? `${selected.name} (${requestHeaderProfileId})` : t("自定义请求头缺失：{id}", { id: requestHeaderProfileId });
}
