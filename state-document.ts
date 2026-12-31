// state-document.ts
//
// 纯函数模块：draft ↔ stored 转换、validate、upsert/delete、显示用助手。
// 不做 IO，不依赖 ctx/pi；测试时直接喂 fixture 即可。
//
// 设计原则：
//   - 所有 upsert/delete 都返回新 StateDocument（不可变，深拷贝再改）
//   - validate 返回 string[]（空数组 = 通过）
//   - builtInProviderIds 由调用方传入，校验“接入 ID 不与 pi 内置 id 冲突”
//     （由调用方从 catalog 边界传入，避免本纯函数模块依赖 Pi 运行时 API）

import { validateHeaderName, validateHeaderValue } from "node:http";
import { cloneJson, cloneStringRecord, copyNativeModelOptions, copyStringRecord, hasStringRecordEntries, isObjectRecord, trimOrFallback } from "./common.ts";
import {
	getConfigValueEnvVarNames,
	getSingleConfigValueEnvVarName,
	isCommandConfigValue,
} from "./config-value-reference.ts";
import { joinLocalizedList, t } from "./i18n.ts";
import { isApiKind, supportsFastMode } from "./model-api.ts";
import { rotationDraft, rotationFromDraft, rotationKey, validateRotation } from "./session-rotation-settings.ts";
import { RESERVED_REQUEST_HEADER_PROFILE_IDS } from "./presets/client-headers.ts";
import { findPresetForApi } from "./presets/providers.ts";
import { normalizeThinkingLevelMap } from "./presets/thinking.ts";
import { isSensitiveHeaderName } from "./sensitive-redaction.ts";
import { checkPromptRewritePattern, PROMPT_REWRITE_MATCH_MODES } from "./prompt-rewrite.ts";
import { fromNativeBaseUrl, validateRequestBaseUrl } from "./runtime-base-url.ts";
import type {
	ApiKind,
	CompatSettings,
	OpenAIChatCompatibilityMode,
	ModelDraft,
	ProviderDraft,
	RequestHeaderProfileDraft,
	PromptRewriteRule,
	StateDocument,
	StoredModel,
	StoredProvider,
	StoredRequestHeaderProfile,
} from "./types.ts";
import { DEFAULT_PROVIDER_HTTP_PROXY_URL, ZERO_COST } from "./types.ts";

// ========== 小工具 ==========

const ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_PROVIDER_ID_LENGTH = 48;

function getOpenAIChatCompatibilityMode(compat: CompatSettings | undefined): OpenAIChatCompatibilityMode {
	return compat?.supportsDeveloperRole === false ? "compatible" : "standard";
}

export interface ManagedRequestContext {
	provider: StoredProvider;
	storedModel: StoredModel;
}

export function resolveManagedRequest(
	state: StateDocument,
	model: { provider: string; id: string; api: string } | undefined,
): ManagedRequestContext | undefined {
	if (!model) return undefined;
	const provider = state.providers[model.provider];
	if (!provider?.managed) return undefined;
	const storedModel = provider.models.find((candidate) => candidate.id === model.id);
	// [喵喵喵]: 请求归属按原生协议精确匹配，不可把未知的模型级协议回退成接入默认协议。
	if (!storedModel || (storedModel.api ?? provider.api) !== model.api) return undefined;
	return { provider, storedModel };
}

export function getProviderDisplayName(providerId: string, provider: StoredProvider): string {
	return trimOrFallback(provider.name, providerId.replace(/^custom-/, ""));
}

export function getAuthStatus(apiKey: string | undefined): {
	kind: "unset" | "command" | "key" | "missing" | "env" | "template";
	variables?: string[];
} {
	if (!apiKey) return { kind: "unset" };
	if (isCommandConfigValue(apiKey)) return { kind: "command" };
	const variables = getConfigValueEnvVarNames(apiKey);
	if (!variables.length) return { kind: "key" };
	const missing = variables.filter((name) => !process.env[name]);
	if (missing.length) return { kind: "missing", variables: missing };
	return { kind: getSingleConfigValueEnvVarName(apiKey) ? "env" : "template", variables };
}


// ========== draft 工厂 ==========

export function createProviderDraft(api: ApiKind = "openai-responses"): ProviderDraft {
	const preset = findPresetForApi(api);
	return {
		providerId: "",
		providerName: preset.defaultProviderName,
		api,
		openAIChatCompatibilityMode: "standard",
		baseUrl: preset.baseUrl,
		apiKey: preset.apiKey,
		authHeader: preset.authHeader,
		clientHeaderProfile: "recommended",
		customClientHeaders: {},
		httpProxyEnabled: false,
		httpProxyUrl: DEFAULT_PROVIDER_HTTP_PROXY_URL,
		sessionRotation: rotationDraft(),
	};
}

export function createProviderDraftFromStored(providerId: string, stored: StoredProvider): ProviderDraft {
	const { api } = stored;
	const preset = findPresetForApi(api);
	return {
		providerId,
		providerName: stored.name ?? (providerId.replace(/^custom-/, "") || preset.defaultProviderName),
		api,
		openAIChatCompatibilityMode: getOpenAIChatCompatibilityMode(stored.compat),
		baseUrl: stored.managed ? stored.baseUrl : fromNativeBaseUrl(api, stored.baseUrl),
		apiKey: stored.apiKey ?? "",
		authHeader: stored.authHeader ?? preset.authHeader,
		clientHeaderProfile: stored.clientHeaderProfile ?? "recommended",
		codexPromptRewriteEnabled: stored.codexPromptRewriteEnabled,
		requestHeaderProfileId: stored.requestHeaderProfileId,
		customClientHeaders: cloneStringRecord(stored.customClientHeaders),
		httpProxyEnabled: stored.httpProxyEnabled ?? false,
		httpProxyUrl: stored.httpProxyUrl?.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL,
		sessionRotation: rotationDraft(stored.sessionRotation),
	};
}

function createModelDraftFromProvider(providerDraft: ProviderDraft, providerManaged: boolean): ModelDraft {
	const preset = findPresetForApi(providerDraft.api);
	return {
		providerId: providerDraft.providerId,
		providerManaged,
		api: providerDraft.api,
		baseUrl: providerDraft.baseUrl,
		apiKey: providerDraft.apiKey,
		authHeader: providerDraft.authHeader,
		clientHeaderProfile: providerDraft.clientHeaderProfile,
		requestHeaderProfileId: providerDraft.requestHeaderProfileId,
		customClientHeaders: cloneStringRecord(providerDraft.customClientHeaders),
		httpProxyEnabled: providerDraft.httpProxyEnabled,
		httpProxyUrl: providerDraft.httpProxyUrl,

		modelId: "",
		modelName: "",
		// 新建模型默认开启视觉输入；不支持图片的模型可在编辑器里关闭。
		inputKinds: ["text", "image"],
		reasoningMode: preset.defaultReasoning ? "enabled" : "disabled",
		anthropicThinkingProtocol: providerDraft.api === "anthropic-messages" ? "adaptive" : undefined,
		contextWindow: preset.contextWindow,
		maxTokens: preset.maxTokens,
		openAIServiceTier: undefined,
	};
}

export function createModelDraftForStoredProvider(providerId: string, stored: StoredProvider): ModelDraft {
	return {
		...createModelDraftFromProvider(createProviderDraftFromStored(providerId, stored), stored.managed),
		providerHeaders: cloneStringRecord(stored.headers),
	};
}

export function createModelDraftFromStoredModel(
	providerId: string,
	stored: StoredProvider,
	model: StoredModel,
): ModelDraft {
	const effectiveApi = model.api ?? stored.api;
	const override = stored.modelOverrides?.[model.id];
	const modelAdaptiveOverride = model.compat?.forceAdaptiveThinking;
	const usesAdaptiveThinking = modelAdaptiveOverride === true
		|| (modelAdaptiveOverride === undefined && stored.compat?.forceAdaptiveThinking === true);
	return {
		providerId,
		providerManaged: stored.managed,
		providerHeaders: cloneStringRecord(stored.headers),
		modelHeaders: cloneStringRecord(model.headers),
		modelOverrideHeaders: isObjectRecord(override) ? copyStringRecord(override.headers) : undefined,
		api: effectiveApi,
		baseUrl: stored.managed
			? model.baseUrl ?? stored.baseUrl
			: fromNativeBaseUrl(effectiveApi, model.baseUrl ?? stored.baseUrl),
		apiKey: stored.apiKey ?? "",
		authHeader: stored.authHeader ?? false,
		clientHeaderProfile: stored.clientHeaderProfile ?? "recommended",
		requestHeaderProfileId: stored.requestHeaderProfileId,
		customClientHeaders: cloneStringRecord(stored.customClientHeaders),
		httpProxyEnabled: stored.httpProxyEnabled ?? false,
		httpProxyUrl: stored.httpProxyUrl?.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL,

		modelId: model.id,
		modelName: model.name ?? "",
		inputKinds: [...model.input],
		reasoningMode: model.reasoning ? "enabled" : "disabled",
		anthropicThinkingProtocol: effectiveApi === "anthropic-messages"
			? (usesAdaptiveThinking ? "adaptive" : "legacy")
			: undefined,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		openAIServiceTier: supportsFastMode(stored.managed, effectiveApi) ? model.openAIServiceTier : undefined,
	};
}

// ========== validate ==========

function validateUrl(url: string, label: string, errors: string[]): void {
	try {
		validateRequestBaseUrl(url);
	} catch (error) {
		errors.push(error instanceof TypeError ? t("{label} 不是有效 URL", { label }) : (error as Error).message);
	}
}

function validateHttpProxyUrl(url: string, errors: string[]): void {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") errors.push(t("代理地址只支持 http:// 或 https:// 开头"));
		if (!parsed.hostname) errors.push(t("代理地址必须包含主机名"));
	} catch {
		errors.push(t("代理地址不是有效 URL"));
	}
}

export function validateProviderDraft(
	draft: ProviderDraft,
	document: StateDocument,
	builtInProviderIds: ReadonlySet<string>,
	oldProviderId?: string,
): string[] {
	const errors: string[] = [];
	const id = draft.providerId.trim();

	if (!id) errors.push(t("接入 ID 不能为空"));
	else if (!ID_PATTERN.test(id)) errors.push(t("接入 ID 只能包含字母、数字、点、下划线和连字符"));
	else if (id.length > MAX_PROVIDER_ID_LENGTH) errors.push(t("接入 ID 最多 {count} 个字符", { count: MAX_PROVIDER_ID_LENGTH }));

	if (id && oldProviderId !== id && document.providers[id]) {
		errors.push(t("接入 ID 已存在：{id}", { id }));
	}
	if (id && !document.providers[id]) {
		const stale = document.promptRewriteRules?.find((rule) => rule.providerIds.includes(id)
			&& !(oldProviderId && rule.providerIds.includes(oldProviderId)));
		if (stale) errors.push(t("提示词规则「{name}」仍引用不存在的接入 {providerId}。请先修改该规则的作用接入，再使用这个 ID。", { name: stale.name, providerId: id }));
	}
	if (id && builtInProviderIds.has(id)) {
		errors.push(t("接入 ID 与 pi 内置接入冲突：{id}（请改用其它 ID）", { id }));
	}

	if (!draft.baseUrl.trim()) errors.push(t("Base URL 不能为空"));
	else validateUrl(draft.baseUrl.trim(), "Base URL", errors);
	const rotation = rotationFromDraft(draft);
	const rotationError = rotation && validateRotation(rotation);
	if (rotationError) errors.push(rotationError);

	if (draft.clientHeaderProfile === "custom") {
		const profileId = draft.requestHeaderProfileId?.trim();
		if (!profileId && !hasStringRecordEntries(draft.customClientHeaders)) errors.push(t("请选择一个自定义请求头"));
		else if (profileId && !document.requestHeaderProfiles[profileId]) errors.push(t("自定义请求头不存在：{profileId}", { profileId }));
	}

	if (draft.httpProxyEnabled) {
		const proxyUrl = draft.httpProxyUrl.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL;
		validateHttpProxyUrl(proxyUrl, errors);
	}

	return errors;
}

export function validateModelDraft(
	draft: ModelDraft,
	document: StateDocument,
	replacedModelId?: string,
): string[] {
	const errors: string[] = [];
	if (!draft.providerId.trim()) errors.push(t("接入 ID 不能为空"));
	if (!draft.modelId.trim()) errors.push(t("模型 ID 不能为空"));

	const provider = document.providers[draft.providerId];
	if (!provider) errors.push(t("接入配置不存在：{providerId}", { providerId: draft.providerId }));
	if (provider && !provider.managed && draft.openAIServiceTier) errors.push(t("使用 Fast mode 前，请先保存接入配置。"));

	if (!draft.baseUrl.trim()) errors.push(t("Base URL 不能为空"));
	else validateUrl(draft.baseUrl.trim(), "Base URL", errors);


	if (!Number.isInteger(draft.contextWindow) || draft.contextWindow <= 0)
		errors.push(t("上下文窗口必须是正整数"));
	if (!Number.isInteger(draft.maxTokens) || draft.maxTokens <= 0)
		errors.push(t("最大输出必须是正整数"));

	const modelId = draft.modelId.trim();
	if (modelId !== replacedModelId && provider) {
		if (provider.models.some((model) => model.id === modelId)) errors.push(t("模型已存在：{modelId}", { modelId }));
		else if (provider.modelOverrides && Object.hasOwn(provider.modelOverrides, modelId)) {
			errors.push(t("模型覆盖配置已存在：{modelId}。请更换 ID 或检查 models.json 的 modelOverrides。", { modelId }));
		}
	}

	return errors;
}

export function getProviderChangeWarnings(
	current: StoredProvider | undefined,
	draft: ProviderDraft,
): string[] {
	if (!current) return [];
	const currentBaseUrl = current.managed ? current.baseUrl : fromNativeBaseUrl(current.api, current.baseUrl);
	const baseUrlChanged = currentBaseUrl !== draft.baseUrl.trim();
	const sharedConnectionChanged = baseUrlChanged
		|| (current.apiKey ?? "") !== draft.apiKey.trim()
		|| (current.authHeader ?? false) !== draft.authHeader;
	const affected = current.models.length + (sharedConnectionChanged ? current.nonChatModelCount ?? 0 : 0);
	if (affected === 0) return [];
	const changes: string[] = [];
	if (baseUrlChanged) changes.push("Base URL");
	if ((current.apiKey ?? "") !== draft.apiKey.trim()) changes.push("API key");
	if ((current.api ?? "") !== draft.api) changes.push(t("API 协议"));
	if ((current.authHeader ?? false) !== draft.authHeader) changes.push(t("认证头"));
	if (draft.api === "openai-completions"
		&& getOpenAIChatCompatibilityMode(current.compat) !== (draft.openAIChatCompatibilityMode ?? "standard")) {
		changes.push(t("协议兼容"));
	}
	const rotation = rotationFromDraft(draft);
	if (rotationKey(current.sessionRotation) !== rotationKey(rotation) || current.sessionRotation?.requestLimit !== rotation?.requestLimit) {
		changes.push(t("自动会话交接"));
	}
	if ((current.clientHeaderProfile ?? "recommended") !== draft.clientHeaderProfile
		|| (current.requestHeaderProfileId ?? "") !== (draft.requestHeaderProfileId ?? ""))
		changes.push(t("请求头"));
	if (current.codexPromptRewriteEnabled !== draft.codexPromptRewriteEnabled) changes.push(t("Codex 提示词改写"));
	if ((current.httpProxyEnabled ?? false) !== draft.httpProxyEnabled
		|| (current.httpProxyUrl?.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL) !== (draft.httpProxyUrl.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL)) {
		changes.push(t("代理"));
	}
	if (changes.length === 0) return [];
	const details = { changes: joinLocalizedList(changes), count: affected };
	if (baseUrlChanged) return [t("将修改接入级配置：{changes}。该接入共 {count} 个模型，模型独立地址不变。", details)];
	return [t("将修改接入级配置：{changes}，会影响该接入下 {count} 个模型。", details)];
}

// ========== build：draft → stored ==========

function keepModelFieldsSupportedByApi(model: StoredModel, providerApi: ApiKind): StoredModel {
	const next = { ...model };
	if ((model.api ?? providerApi) !== "openai-responses") delete next.openAIServiceTier;
	const thinkingLevelMap = normalizeThinkingLevelMap(next.reasoning);
	if (thinkingLevelMap) next.thinkingLevelMap = thinkingLevelMap;
	else delete next.thinkingLevelMap;
	return next;
}

function buildProviderFromDraft(
	current: StoredProvider | undefined,
	draft: ProviderDraft,
): StoredProvider {
	const apiChanged = Boolean(current && current.api !== draft.api);
	const next: StoredProvider = {
		...(current ?? { models: [] }),
		name: trimOrFallback(draft.providerName, draft.providerId.trim()),
		api: draft.api,
		baseUrl: draft.baseUrl.trim(),
		managed: true,
		authHeader: draft.authHeader,
		clientHeaderProfile: draft.clientHeaderProfile,
		models: (current?.models ?? []).map((model) => {
			const nextModel = keepModelFieldsSupportedByApi(model, draft.api);
			if (current && !current.managed && (model.baseUrl !== undefined
				|| (!apiChanged && draft.baseUrl === fromNativeBaseUrl(current.api, current.baseUrl)))) {
				const api = model.api ?? current.api;
				const baseUrl = fromNativeBaseUrl(api, model.baseUrl ?? current.baseUrl);
				// [喵喵喵]: 显式地址即使与接入地址相同，也不能在接管时改成继承。
				if (model.baseUrl !== undefined || baseUrl !== draft.baseUrl) nextModel.baseUrl = baseUrl;
			}
			return nextModel;
		}),
	};
	const apiKey = draft.apiKey.trim();
	if (apiKey) next.apiKey = apiKey;
	else delete next.apiKey;
	if (draft.codexPromptRewriteEnabled !== undefined) next.codexPromptRewriteEnabled = draft.codexPromptRewriteEnabled;
	else delete next.codexPromptRewriteEnabled;
	const httpProxyUrl = draft.httpProxyUrl.trim() || DEFAULT_PROVIDER_HTTP_PROXY_URL;
	if (draft.httpProxyEnabled) next.httpProxyEnabled = true;
	else delete next.httpProxyEnabled;
	if (draft.httpProxyEnabled || httpProxyUrl !== DEFAULT_PROVIDER_HTTP_PROXY_URL) next.httpProxyUrl = httpProxyUrl;
	else delete next.httpProxyUrl;
	const rotation = rotationFromDraft(draft);
	if (rotation) {
		if (current?.sessionRotation?.scope) rotation.scope = current.sessionRotation.scope;
		next.sessionRotation = rotation;
	} else delete next.sessionRotation;
	if (draft.clientHeaderProfile === "custom" && draft.requestHeaderProfileId?.trim()) {
		next.requestHeaderProfileId = draft.requestHeaderProfileId.trim();
	} else {
		delete next.requestHeaderProfileId;
	}
	if (draft.clientHeaderProfile === "custom" && hasStringRecordEntries(draft.customClientHeaders)) {
		next.customClientHeaders = cloneStringRecord(draft.customClientHeaders);
	} else {
		delete next.customClientHeaders;
	}
	if (draft.api === "openai-completions" && draft.openAIChatCompatibilityMode !== undefined) {
		const compat: CompatSettings = cloneJson(next.compat) ?? {};
		if (draft.openAIChatCompatibilityMode === "standard") delete compat.supportsDeveloperRole;
		else compat.supportsDeveloperRole = false;
		if (Object.keys(compat).length > 0) next.compat = compat;
		else delete next.compat;
	}
	return next;
}

export function buildModelFromDraft(
	existing: StoredModel | undefined,
	draft: ModelDraft,
	providerCompat: CompatSettings | undefined = undefined,
): StoredModel {
	const modelId = draft.modelId.trim();
	const reasoning = draft.reasoningMode === "enabled";
	const compat: CompatSettings = cloneJson(existing?.compat) ?? {};
	const effectiveApi = existing?.api ?? draft.api;
	const thinkingLevelMap = normalizeThinkingLevelMap(reasoning);

	const next: StoredModel = {
		id: modelId,
		reasoning,
		input: [...draft.inputKinds],
		contextWindow: draft.contextWindow,
		maxTokens: draft.maxTokens,
		cost: cloneJson(existing?.cost) ?? { ...ZERO_COST },
		...copyNativeModelOptions(existing),
	};
	if (existing?.api) next.api = existing.api;
	if (existing?.baseUrl) next.baseUrl = existing.baseUrl;
	if (hasStringRecordEntries(existing?.headers)) next.headers = cloneStringRecord(existing?.headers);

	const name = draft.modelName.trim();
	if (name) next.name = name;

	if (thinkingLevelMap) next.thinkingLevelMap = thinkingLevelMap;

	if (supportsFastMode(draft.providerManaged, effectiveApi) && (draft.openAIServiceTier === "priority" || draft.openAIServiceTier === "ultrafast")) {
		next.openAIServiceTier = draft.openAIServiceTier;
	}

	// [喵喵喵]: 仅在启用推理时维护 Adaptive 思考协议；关闭推理时彻底清理兼容标记，避免误剥离协议头
	if (effectiveApi === "anthropic-messages" && draft.reasoningMode === "enabled" && draft.anthropicThinkingProtocol) {
		const existingOverride = existing?.compat?.forceAdaptiveThinking;
		const providerForcesAdaptiveThinking = providerCompat?.forceAdaptiveThinking === true;
		if (draft.anthropicThinkingProtocol === "adaptive") {
			if (existingOverride === true || !providerForcesAdaptiveThinking) compat.forceAdaptiveThinking = true;
			else delete compat.forceAdaptiveThinking;
		} else if (existingOverride === false || providerForcesAdaptiveThinking) {
			compat.forceAdaptiveThinking = false;
		} else {
			delete compat.forceAdaptiveThinking;
		}
	} else if (effectiveApi === "anthropic-messages" && draft.reasoningMode !== "enabled" && providerCompat?.forceAdaptiveThinking === true) {
		// [喵喵喵]: 关闭推理但接入级强制 adaptive 时显式写 false 覆盖继承值，否则合并后仍会注入 beta 请求头
		compat.forceAdaptiveThinking = false;
	} else if (isApiKind(effectiveApi)) {
		delete compat.forceAdaptiveThinking;
	}

	if (Object.keys(compat).length > 0) next.compat = compat;

	return next;
}

// ========== 提示词改写规则 ==========

export function createPromptRewriteRuleDraft(existingRules?: readonly PromptRewriteRule[]): PromptRewriteRule {
	const used = new Set((existingRules ?? []).map((rule) => rule.id));
	let index = used.size + 1;
	while (used.has(`rule-${index}`)) index += 1;
	return {
		id: `rule-${index}`,
		name: "",
		enabled: true,
		matchMode: "contains",
		pattern: "",
		replacement: "",
		providerIds: [],
	};
}

export function validatePromptRewriteRuleDraft(draft: PromptRewriteRule, document: StateDocument): string[] {
	const errors: string[] = [];
	if (!draft.name.trim()) errors.push(t("规则名称不能为空"));
	if (!(PROMPT_REWRITE_MATCH_MODES as readonly string[]).includes(draft.matchMode)) {
		errors.push(t("未知匹配方式：{value}", { value: String(draft.matchMode) }));
	} else {
		const { error } = checkPromptRewritePattern(draft.matchMode, draft.pattern);
		if (error) errors.push(error);
	}
	for (const providerId of draft.providerIds) {
		if (!document.providers[providerId]) errors.push(t("作用接入不存在：{providerId}", { providerId }));
	}
	return errors;
}

export function upsertPromptRewriteRuleInDocument(
	document: StateDocument,
	originalId: string | undefined,
	draft: PromptRewriteRule,
): StateDocument {
	const next: StateDocument = cloneJson(document);
	const rules = next.promptRewriteRules ? [...next.promptRewriteRules] : [];
	const providerIds = [...new Set(draft.providerIds.map((id) => id.trim()).filter(Boolean))];
	const index = originalId ? rules.findIndex((rule) => rule.id === originalId) : -1;
	if (index >= 0) {
		const id = rules[index]!.id;
		rules[index] = { id, name: draft.name.trim(), enabled: draft.enabled, matchMode: draft.matchMode, pattern: draft.pattern, replacement: draft.replacement, providerIds };
	} else {
		const existingIds = new Set(rules.map((rule) => rule.id));
		let id = draft.id.trim() || `rule-${rules.length + 1}`;
		let counter = 1;
		const baseId = id;
		while (existingIds.has(id)) id = `${baseId}-${++counter}`;
		rules.push({ id, name: draft.name.trim(), enabled: draft.enabled, matchMode: draft.matchMode, pattern: draft.pattern, replacement: draft.replacement, providerIds });
	}
	next.promptRewriteRules = rules;
	return next;
}

export function deletePromptRewriteRuleFromDocument(document: StateDocument, ruleId: string): StateDocument {
	const next: StateDocument = cloneJson(document);
	next.promptRewriteRules = (next.promptRewriteRules ?? []).filter((rule) => rule.id !== ruleId);
	return next;
}

export function movePromptRewriteRuleInDocument(document: StateDocument, ruleId: string, delta: -1 | 1): StateDocument {
	const next: StateDocument = cloneJson(document);
	const rules = next.promptRewriteRules ?? [];
	const index = rules.findIndex((rule) => rule.id === ruleId);
	const target = index + delta;
	if (index < 0 || target < 0 || target >= rules.length) return document;
	const [item] = rules.splice(index, 1);
	rules.splice(target, 0, item!);
	next.promptRewriteRules = rules;
	return next;
}

// ========== 请求头 ==========

export function createRequestHeaderProfileDraft(existingIds?: Iterable<string>): RequestHeaderProfileDraft {
	let profileId = "custom-headers";
	if (existingIds) {
		const set = new Set(existingIds);
		if (set.has(profileId)) {
			let counter = 1;
			while (set.has(`custom-headers-${counter}`)) {
				counter += 1;
			}
			profileId = `custom-headers-${counter}`;
		}
	}
	return {
		profileId,
		profileName: t("自定义请求头"),
		headers: {},
	};
}

export function createRequestHeaderProfileDraftFromStored(
	profileId: string,
	profile: StoredRequestHeaderProfile,
): RequestHeaderProfileDraft {
	return {
		profileId,
		profileName: profile.name,
		headers: cloneStringRecord(profile.headers),
	};
}


export function findRequestHeaderProfileProviders(document: StateDocument, profileId: string): string[] {
	return Object.entries(document.providers)
		.filter(([, provider]) => provider.managed && provider.requestHeaderProfileId === profileId)
		.map(([id]) => id);
}

export function validateRequestHeaders(headers: Record<string, string>): string[] {
	const errors: string[] = [];
	const names = new Set<string>();
	for (const [name, value] of Object.entries(headers)) {
		if (names.has(name.toLowerCase())) errors.push(t("请求头名称重复（不区分大小写）：{name}", { name }));
		names.add(name.toLowerCase());
		try { validateHeaderName(name); }
		catch { errors.push(t("请求头名称无效：{name}", { name })); }
		try { validateHeaderValue(name, value); }
		catch { errors.push(t("请求头值包含 HTTP 不支持的字符：{name}", { name })); }
	}
	const sensitiveHeaders = Object.keys(headers).filter(isSensitiveHeaderName);
	if (sensitiveHeaders.length) errors.push(t("请求头包含会明文落盘的敏感字段：{headers}（请改用 provider API key / 环境变量 / !command）", { headers: joinLocalizedList(sensitiveHeaders) }));
	return errors;
}

export function validateRequestHeaderProfileDraft(
	draft: RequestHeaderProfileDraft,
	document: StateDocument,
	oldProfileId?: string,
): string[] {
	const errors: string[] = [];
	const profileId = draft.profileId.trim();
	if (!profileId) errors.push(t("请求头 ID 不能为空"));
	else if (!ID_PATTERN.test(profileId)) errors.push(t("请求头 ID 只能包含字母、数字、点、下划线和连字符"));
	else if (RESERVED_REQUEST_HEADER_PROFILE_IDS.has(profileId)) errors.push(t("请求头 ID 是插件内置保留名：{profileId}", { profileId }));
	if (profileId && oldProfileId !== profileId && document.requestHeaderProfiles[profileId]) {
		errors.push(t("请求头 ID 已存在：{profileId}", { profileId }));
	}
	if (!draft.profileName.trim()) errors.push(t("请求头名称不能为空"));
	if (!hasStringRecordEntries(draft.headers)) errors.push(t("请求头至少需要 1 项"));
	errors.push(...validateRequestHeaders(draft.headers));
	return errors;
}

export function upsertRequestHeaderProfileInDocument(
	document: StateDocument,
	oldProfileId: string | undefined,
	draft: RequestHeaderProfileDraft,
): StateDocument {
	const next: StateDocument = cloneJson(document);
	const profileId = draft.profileId.trim();
	if (oldProfileId && oldProfileId !== profileId) {
		delete next.requestHeaderProfiles[oldProfileId];
		for (const provider of Object.values(next.providers)) {
			if (!provider.managed) continue;
			if (provider.requestHeaderProfileId === oldProfileId) provider.requestHeaderProfileId = profileId;
		}
	}
	next.requestHeaderProfiles[profileId] = {
		name: draft.profileName.trim(),
		headers: cloneStringRecord(draft.headers),
	};
	return next;
}

export function deleteRequestHeaderProfileFromDocument(document: StateDocument, profileId: string): StateDocument {
	const next: StateDocument = cloneJson(document);
	delete next.requestHeaderProfiles[profileId];
	for (const provider of Object.values(next.providers)) {
		if (!provider.managed) continue;
		if (provider.requestHeaderProfileId === profileId) {
			provider.clientHeaderProfile = "recommended";
			delete provider.requestHeaderProfileId;
		}
	}
	return next;
}

// ========== upsert / delete on document ==========

function upsertModel(models: StoredModel[], next: StoredModel, replacedId: string | undefined): StoredModel[] {
	const retained = models.filter((m) => m.id !== next.id && m.id !== replacedId);
	return [...retained, next];
}

export function upsertProviderInDocument(
	document: StateDocument,
	oldProviderId: string | undefined,
	draft: ProviderDraft,
): StateDocument {
	const next: StateDocument = cloneJson(document);
	const sourceProvider = oldProviderId
		? next.providers[oldProviderId]
		: next.providers[draft.providerId];
	const nextProvider = buildProviderFromDraft(sourceProvider, draft);
	if (oldProviderId && oldProviderId !== draft.providerId) {
		delete next.providers[oldProviderId];
		next.managedProviderIds = next.managedProviderIds.filter((providerId) => providerId !== oldProviderId);
		for (const rule of next.promptRewriteRules ?? []) {
			if (rule.providerIds.includes(oldProviderId)) {
				rule.providerIds = [...new Set(rule.providerIds.map((id) => id === oldProviderId ? draft.providerId : id))];
			}
		}
	}
	next.providers[draft.providerId] = nextProvider;
	if (nextProvider.managed && !next.managedProviderIds.includes(draft.providerId)) {
		next.managedProviderIds.push(draft.providerId);
	}
	return next;
}

export function upsertModelInDocument(
	document: StateDocument,
	draft: ModelDraft,
	options: { replacedModelId?: string } = {},
): StateDocument {
	const next: StateDocument = cloneJson(document);
	const provider = next.providers[draft.providerId];
	if (!provider) throw new Error(t("upsertModel：接入不存在：{providerId}", { providerId: draft.providerId }));
	const existing = (provider.models ?? []).find(
		(m) => m.id === options.replacedModelId || m.id === draft.modelId.trim(),
	);
	const newModel = buildModelFromDraft(existing, draft, provider.compat);
	const oldId = options.replacedModelId;
	if (oldId !== newModel.id && provider.modelOverrides) {
		if (Object.hasOwn(provider.modelOverrides, newModel.id)) {
			throw new Error(t("模型覆盖配置已存在：{modelId}。请更换 ID 或检查 models.json 的 modelOverrides。", { modelId: newModel.id }));
		}
		if (oldId && Object.hasOwn(provider.modelOverrides, oldId)) {
			provider.modelOverrides[newModel.id] = provider.modelOverrides[oldId];
			delete provider.modelOverrides[oldId];
		}
	}
	provider.models = upsertModel(provider.models ?? [], newModel, options.replacedModelId);
	return next;
}

export function deleteModelFromDocument(
	document: StateDocument,
	providerId: string,
	modelId: string,
): StateDocument {
	const next: StateDocument = cloneJson(document);
	const provider = next.providers[providerId];
	if (!provider) return next;
	provider.models = (provider.models ?? []).filter((m) => m.id !== modelId);
	return next;
}

export function assertProviderDeletionAllowed(document: StateDocument, providerId: string): void {
	// [喵喵喵]: 空列表表示全部受管接入，不能自动移除最后一个目标。
	const sole = document.promptRewriteRules?.find((rule) => rule.providerIds.length === 1 && rule.providerIds[0] === providerId);
	if (sole) throw new Error(t("接入 {providerId} 是提示词规则「{name}」的唯一目标。请先修改该规则的作用接入，再删除接入。", { providerId, name: sole.name }));
}

export function deleteProviderFromDocument(
	document: StateDocument,
	providerId: string,
): StateDocument {
	assertProviderDeletionAllowed(document, providerId);
	const next: StateDocument = cloneJson(document);
	delete next.providers[providerId];
	next.managedProviderIds = next.managedProviderIds.filter((id) => id !== providerId);
	for (const rule of next.promptRewriteRules ?? []) {
		rule.providerIds = rule.providerIds.filter((id) => id !== providerId);
	}
	return next;
}
