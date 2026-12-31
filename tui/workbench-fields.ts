import { t } from "../i18n.ts";
import { supportsFastMode } from "../model-api.ts";
import { switchProviderDraftApiPreset } from "../presets/providers.ts";
import { supportsCodexPromptRewrite } from "../prompt-rewrite.ts";
import { redactUrlForDisplay } from "../sensitive-redaction.ts";
import { resolveProviderDraftBaseUrl, validateRequestBaseUrl } from "../runtime-base-url.ts";
import { rotationDraft, validRotationCount } from "../session-rotation-settings.ts";
import { DEFAULT_PROVIDER_HTTP_PROXY_URL, type ProviderDraft, type ModelDraft, type StateDocument, type ClientHeaderProfileId } from "../types.ts";
import { describeProfile, getApiChoices, getBuiltInProfileChoices, maskSecret } from "./ui-helpers.ts";
import { CONTEXT_WINDOW_PRESETS, MAX_TOKENS_PRESETS, cycleNumericPreset, parsePositiveIntegerWithUnit } from "./model-values.ts";
import { ui, type Choice, type WorkbenchRow } from "./workbench-types.ts";

function text(id: string, label: string, value: string, apply: (value: string) => void, description?: string): WorkbenchRow {
	return { id, label, value: value || t("<空>"), description, edit: { value, apply: (raw) => apply(raw.trim()) } };
}

function select<T extends string>(id: string, label: string, selected: T, options: { id: T; label: string; description?: string }[], apply: (id: T) => void, description?: string): WorkbenchRow {
	return {
		id, label, selected, options, select: (value) => apply(value as T), description,
		value: options.find((option) => option.id === selected)?.label ?? selected,
		adjust: (direction) => {
			const index = options.findIndex((option) => option.id === selected);
			apply(options[(index + direction + options.length) % options.length]!.id);
		},
	};
}

function toggle(id: string, label: string, value: boolean, apply: (value: boolean) => void, description?: string): WorkbenchRow {
	return select(id, label, value ? "on" : "off", [
		{ id: "off", label: t("关闭") }, { id: "on", label: t("开启") },
	], (value) => apply(value === "on"), description);
}

function rotationFields(draft: ProviderDraft): WorkbenchRow[] {
	const rule = draft.sessionRotation ?? rotationDraft();
	const rows = [select("sessionRotation", t("交接模式"), rule.mode, [
		{ id: "off", label: t("关闭"), description: t("不计数，不自动新建会话。") },
		{ id: "fixed", label: t("固定次数"), description: t("达到固定次数后，让当前模型总结未完成任务，然后在新会话继续。") },
		{ id: "random", label: t("随机次数"), description: t("每个新会话随机定一个次数，达到后自动交接未完成任务。") },
	], (mode) => { draft.sessionRotation = { ...rule, mode }; })];
	function count(key: "interval" | "min" | "max", label: string): WorkbenchRow {
		const row = text(`sessionRotation.${key}`, label, String(rule[key]), (value) => {
			if (!/^\d+$/.test(value) || !validRotationCount(Number(value))) throw new Error(t("请输入 1～999999 之间的整数"));
			rule[key] = Number(value);
		}, t("普通请求含失败和重试。达标后等工具结束；已答完时先备摘要，等下一条普通文本再切换。"));
		return { ...row, value: t("{count} 次", { count: rule[key] }) };
	}
	if (rule.mode === "fixed") rows.push(count("interval", t("交接阈值")));
	if (rule.mode === "random") rows.push(count("min", t("最少请求次数")), count("max", t("最多请求次数")));
	if (rule.mode !== "off") {
		const row = text("sessionRotation.requestLimit", t("网关请求上限"), String(rule.requestLimit ?? ""), (value) => {
			if (!value) delete rule.requestLimit;
			else {
				if (!/^\d+$/.test(value) || !validRotationCount(Number(value))) throw new Error(t("请输入 1～999999 之间的整数"));
				rule.requestLimit = Number(value);
			}
		}, t("留空关闭。累计含摘要和重试；剩余 5 次时警告并优先交接。"));
		rows.push({ ...row, value: rule.requestLimit ? t("{count} 次", { count: rule.requestLimit }) : t("关闭") });
	}
	return rows;
}

export function providerFields(
	draft: ProviderDraft, isNewProvider: boolean, profiles: StateDocument["requestHeaderProfiles"],
	clearKey: () => void, keyVisibility: { visible: boolean; toggle: () => void },
	original?: StateDocument["providers"][string],
): WorkbenchRow[] {
	const basics: WorkbenchRow[] = [
		select("api", t("API 协议"), draft.api, getApiChoices(), (api) => switchProviderDraftApiPreset(draft, api), ui("切换协议会同时调整地址和默认认证变量；保存前不会发送请求。", "Switching updates the URL version and default auth variable; no request is sent before saving.")),
		text("providerId", t("接入 ID（必填）"), draft.providerId, (value) => {
			if (!/^[A-Za-z0-9._-]{1,48}$/.test(value)) throw new Error(t("接入 ID 只能包含字母、数字、点、下划线和连字符") + " · 1–48");
			draft.providerId = value;
		}),
		text("providerName", t("名称"), draft.providerName, (value) => { draft.providerName = value; }),
		{ ...text("baseUrl", "Base URL", isNewProvider ? "" : draft.baseUrl, (value) => {
			if (!value) return;
			validateRequestBaseUrl(value);
			draft.baseUrl = resolveProviderDraftBaseUrl(draft.api, value);
		}), value: redactUrlForDisplay(draft.baseUrl) },
	];
	if (draft.api === "openai-completions") basics.push(select("openAIChatCompatibilityMode", t("协议兼容"), draft.openAIChatCompatibilityMode ?? "standard", [
		{ id: "standard", label: t("标准 · Pi 默认"), description: t("标准模式：沿用 Pi 的默认判断。") },
		{ id: "compatible", label: t("兼容 · system"), description: t("兼容模式：系统提示词改用 system 角色，适合不识别 developer 角色的中转服务。") },
	], (value) => { draft.openAIChatCompatibilityMode = value; }));
	const profileChoices: Choice[] = [
		...getBuiltInProfileChoices(),
		...Object.entries(profiles).sort(([a], [b]) => a.localeCompare(b)).map(([id, profile]) => ({ id: `custom:${id}`, label: `${profile.name} (${id})` })),
	];
	if (Object.keys(draft.customClientHeaders).length) profileChoices.push({ id: "inline", label: t("内联自定义请求头（{count}项）", { count: Object.keys(draft.customClientHeaders).length }) });
	const profileId = draft.clientHeaderProfile === "custom" ? (draft.requestHeaderProfileId ? `custom:${draft.requestHeaderProfileId}` : "inline") : draft.clientHeaderProfile;
	const authentication: WorkbenchRow[] = [
		{
			id: "apiKey", label: "API key", value: keyVisibility.visible ? draft.apiKey || t("<未填写>") : maskSecret(draft.apiKey),
			description: `${keyVisibility.visible ? `${draft.apiKey}\n` : ""}${ui("←→ 显示/隐藏 · Enter 输入新值替换，留空保留。支持明文、$ENV_VAR 和 !command；这里不会执行命令。", "←→ show/hide · Enter replaces; empty keeps it. Supports literals, $ENV_VAR and !command; commands are not run here.")}`,
			adjust: () => keyVisibility.toggle(),
			edit: { value: "", secret: true, apply: (value) => { if (value.trim()) draft.apiKey = value.trim(); } },
		},
		{ id: "clear-key", label: ui("清除密钥", "Clear API key"), activate: clearKey, description: ui("只清除当前草稿里的密钥，按 Ctrl+S 保存后生效。", "Only clears the draft credential; Ctrl+S saves the change.") },
		select("authHeader", t("认证头"), draft.authHeader ? "bearer" : "default", [
			{ id: "default", label: t("默认"), description: t("默认 — 由协议和接入自动处理") },
			{ id: "bearer", label: "Bearer", description: t("Bearer — 强制 Authorization: Bearer <apiKey>") },
		], (value) => { draft.authHeader = value === "bearer"; }),
		{
			...select("clientHeaderProfile", t("请求头"), profileId, profileChoices, (value) => {
				if (value.startsWith("custom:")) { draft.clientHeaderProfile = "custom"; draft.requestHeaderProfileId = value.slice(7); }
				else { draft.clientHeaderProfile = value === "inline" ? "custom" : value as ClientHeaderProfileId; delete draft.requestHeaderProfileId; }
			}),
			value: profileId === "inline" ? profileChoices.find((c) => c.id === "inline")?.label : describeProfile(draft.clientHeaderProfile, draft.api, draft.requestHeaderProfileId, profiles),
		},
	];
	const usesCodex = (api: string) => supportsCodexPromptRewrite(draft.clientHeaderProfile, api);
	if (usesCodex(draft.api) || original?.models.some((model) => model.api && usesCodex(model.api))) {
		const enabled = draft.codexPromptRewriteEnabled ?? true;
		authentication.push(select("codexPromptRewriteEnabled", t("Codex 提示词改写"), enabled ? "on" : "off", [
			{ id: "on", label: ui("开启（默认）", "On (default)") },
			{ id: "off", label: t("关闭") },
		], (value) => {
			const on = value === "on";
			const saved = original?.codexPromptRewriteEnabled;
			draft.codexPromptRewriteEnabled = on === (saved ?? true) ? saved : on;
		}, ui("仅对使用 Codex 请求头的 Responses / Chat 改写系统提示词中的 Pi 身份句。关闭不影响请求头和自定义规则。", "Rewrite the Pi identity phrase only for Responses / Chat using Codex headers. Turning this off keeps headers and custom rules.")));
	}
	const proxy: WorkbenchRow[] = [
		toggle("httpProxyEnabled", t("代理"), draft.httpProxyEnabled, (value) => {
			draft.httpProxyEnabled = value;
			if (value && !draft.httpProxyUrl.trim()) draft.httpProxyUrl = DEFAULT_PROVIDER_HTTP_PROXY_URL;
		}, ui("只对当前接入生效；关闭时直连。", "Only this provider; off means direct.")),
		{ ...text("httpProxyUrl", t("代理地址"), "", (value) => {
			if (!value) return;
			if (draft.httpProxyEnabled) {
				const url = new URL(value);
				if (!["http:", "https:"].includes(url.protocol) || !url.hostname) throw new Error(t("代理地址只支持 http:// 或 https:// 开头"));
			}
			draft.httpProxyUrl = value;
		}), value: redactUrlForDisplay(draft.httpProxyUrl), description: ui("输入新地址替换，留空保留；不会显示已保存的代理用户名和密码。", "Enter a replacement URL; empty keeps it. Stored proxy credentials are not shown.") },
	];
	const handoff = draft.api === "openai-responses" ? rotationFields(draft) : [];
	return [
		...basics.map((row) => ({ ...row, group: ui("基础连接", "Connection") })),
		...authentication.map((row) => ({ ...row, group: ui("认证与请求头", "Authentication & headers") })),
		...proxy.map((row) => ({ ...row, group: ui("代理设置", "Proxy settings") })),
		...handoff.map((row) => ({ ...row, group: t("自动会话交接") })),
	];
}

export function modelFields(draft: ModelDraft, discover: () => Promise<void>): WorkbenchRow[] {
	const rows: WorkbenchRow[] = [
		text("modelId", t("模型 ID"), draft.modelId, (value) => { if (!value) throw new Error(t("模型 ID 不能为空")); draft.modelId = value; }),
		{ id: "fetch", label: t("接入点模型列表"), value: ui("拉取并选择…", "Fetch and select…"), activate: discover, description: ui("10 秒超时，按 Esc 取消；如果认证使用 !command，执行期间超时和取消可能延迟。也可以手动填写模型 ID。", "10-second timeout; Esc cancels. If authentication uses !command, timeout and cancellation may be delayed while it runs. IDs can also be entered manually.") },
		text("modelName", t("显示名称"), draft.modelName, (value) => { draft.modelName = value; }, t("留空则使用模型 ID")),
		toggle("visionInput", t("图片输入"), draft.inputKinds.includes("image"), (value) => { draft.inputKinds = value ? ["text", "image"] : ["text"]; }),
		toggle("reasoning", "Thinking", draft.reasoningMode === "enabled", (value) => { draft.reasoningMode = value ? "enabled" : "disabled"; }),
	];
	if (draft.reasoningMode === "enabled" && draft.anthropicThinkingProtocol !== undefined) rows.push(select("anthropicThinkingProtocol", "Adaptive", draft.anthropicThinkingProtocol, [
		{ id: "legacy", label: t("关闭 · Legacy"), description: t("关闭：旧版接口，发送 thinking.type=enabled 和 budget_tokens") },
		{ id: "adaptive", label: t("开启 · 新版协议"), description: t("开启：新版模型，发送 thinking.type=adaptive 和 output_config.effort") },
	], (value) => { draft.anthropicThinkingProtocol = value; }));
	if (supportsFastMode(draft.providerManaged, draft.api)) rows.push(select("openAIServiceTier", "Fast mode", draft.openAIServiceTier ?? "default", [
		{ id: "default", label: ui("标准", "Standard"), description: t("标准 — 使用默认速度") },
		{ id: "priority", label: "Fast", description: t("Fast — 优先处理，可能额外收费") },
		{ id: "ultrafast", label: "Ultrafast", description: t("Ultrafast — 最快处理，需要接入点支持，可能额外收费") },
	], (value) => { draft.openAIServiceTier = value === "default" ? undefined : value; }));
	for (const [id, label, presets] of [["contextWindow", t("上下文窗口"), CONTEXT_WINDOW_PRESETS], ["maxTokens", t("最大输出"), MAX_TOKENS_PRESETS]] as const) {
		rows.push({ ...text(id, label, draft[id] < 1000 ? `${draft[id] / 1000}K` : String(draft[id]), (value) => {
			const parsed = parsePositiveIntegerWithUnit(value);
			if (!Number.isSafeInteger(parsed) || parsed! <= 0) throw new Error(t("{label} 必须是正整数", { label }));
			draft[id] = parsed!;
		}, ui("←→ 切换预设；Enter 自定义。支持 K / M（按 1000 换算）；不写单位且小于 1000 时按 K 计算。", "←→ presets; Enter for custom values. K / M use decimal units; unitless values below 1000 mean K.")), adjust: (direction) => {
			draft[id] = cycleNumericPreset(draft[id], presets, direction === -1 ? "left" : "right");
		} });
	}
	return rows;
}
