// state-store.ts
//
// StateDocument 合成层：从 Pi 原生 models.json 读取模型定义，再叠加
// state.json 中的插件私有元数据，提供 TUI 与运行时注册使用的统一视图。

import { setTimeout as delay } from "node:timers/promises";
import { getBuiltinProviderDefaults } from "./builtin-model-catalog.ts";
import { cloneJson, cloneStringRecord, copyNativeModelOptions, getModelFullId, hasStringRecordEntries, isObjectRecord } from "./common.ts";
import { readStableTextFileSnapshot } from "./file-snapshot.ts";
import { t } from "./i18n.ts";
import { isApiKind } from "./model-api.ts";
import {
	getModelsJsonPath,
	hasPluginManagedProviderMarker,
	isChatModelEntry,
	readModelsJsonSnapshot,
	type ModelsJsonDocument,
	type ModelsJsonSnapshot,
	type ModelsJsonModelEntry,
	type ModelsJsonProviderEntry,
} from "./models-json-manager.ts";
import {
	getClientHeadersForProfile,
	stripManagedClientHeaders,
	resolveProviderCustomHeaders,
} from "./presets/client-headers.ts";
import { normalizeThinkingLevelMap } from "./presets/thinking.ts";
import { hasDisabledCodexTemplate } from "./prompt-rewrite.ts";
import { fromNativeBaseUrl } from "./runtime-base-url.ts";
import {
	CONFIGURATION_TRANSACTION_PATH,
	getStatePath as getMetadataStatePath,
	readMetadataStateSnapshot,
	type MetadataDocument,
	type MetadataStateSnapshot,
} from "./state-metadata-store.ts";
import type {
	ApiKind,
	ModelInputKind,
	StateDocument,
	StoredModel,
	StoredProvider,
	TokenCost,
	TokenCostTier,
} from "./types.ts";
import { ZERO_COST } from "./types.ts";

const INPUT_KINDS = new Set<ModelInputKind>(["text", "image"]);

function readNonNegativeNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function readCostTier(value: unknown): TokenCostTier | undefined {
	if (!isObjectRecord(value)) return undefined;
	const inputTokensAbove = value.inputTokensAbove;
	if (typeof inputTokensAbove !== "number" || !Number.isFinite(inputTokensAbove) || inputTokensAbove < 0) return undefined;
	return {
		...cloneJson(value),
		inputTokensAbove,
		input: readNonNegativeNumber(value.input),
		output: readNonNegativeNumber(value.output),
		cacheRead: readNonNegativeNumber(value.cacheRead),
		cacheWrite: readNonNegativeNumber(value.cacheWrite),
	};
}

function readModelCost(model: ModelsJsonModelEntry): TokenCost {
	const cost = model.cost;
	if (!cost) return { ...ZERO_COST };
	const stored: TokenCost = {
		...cloneJson(cost),
		input: readNonNegativeNumber(cost.input),
		output: readNonNegativeNumber(cost.output),
		cacheRead: readNonNegativeNumber(cost.cacheRead),
		cacheWrite: readNonNegativeNumber(cost.cacheWrite),
	};
	const tiers = cost.tiers?.map(readCostTier).filter((tier): tier is TokenCostTier => Boolean(tier));
	if (tiers && tiers.length > 0) stored.tiers = tiers;
	return stored;
}

function readModelInput(model: ModelsJsonModelEntry): ModelInputKind[] {
	const input = model.input?.filter((item): item is ModelInputKind => INPUT_KINDS.has(item as ModelInputKind));
	return input && input.length > 0 ? [...new Set(input)] : ["text"];
}

function stripProviderInheritedHeaders(
	modelHeaders: Record<string, string> | undefined,
	providerHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!modelHeaders || !providerHeaders) return modelHeaders;
	const result = cloneStringRecord(modelHeaders);
	for (const [pName, pValue] of Object.entries(providerHeaders)) {
		for (const [mName, mValue] of Object.entries(result)) {
			if (mName.toLowerCase() === pName.toLowerCase() && mValue === pValue) {
				delete result[mName];
			}
		}
	}
	return hasStringRecordEntries(result) ? result : undefined;
}

function buildStoredModelFromModelsJson(
	providerId: string,
	providerApi: ApiKind,
	providerBaseUrl: string,
	providerNativeBaseUrl: string,
	providerHeaders: Record<string, string> | undefined,
	managed: boolean,
	clientHeaderProfile: StoredProvider["clientHeaderProfile"],
	customClientHeaders: Record<string, string>,
	model: ModelsJsonModelEntry,
	metadata: MetadataDocument,
): StoredModel | undefined {
	if (!model.id || typeof model.id !== "string") return undefined;
	const explicitApi = typeof model.api === "string" && model.api ? model.api : undefined;
	const effectiveApi = explicitApi ?? providerApi;
	const modelCompat = model.compat ? cloneJson(model.compat) : undefined;
	const customHeaders = managed && clientHeaderProfile === "custom"
		? getClientHeadersForProfile("custom", effectiveApi, customClientHeaders)
		: undefined;
	// [喵喵喵]: 原生接入可能复用旧 ID；仅在两侧接管标记都有效时读取模型私有配置。
	const modelMetadata = managed ? metadata.models[getModelFullId(providerId, model.id)] : undefined;
	const nativeHeaders = managed
		? stripProviderInheritedHeaders(stripManagedClientHeaders(model.headers,
			modelMetadata?.generatedClientHeaders ?? customHeaders, modelMetadata?.shadowedModelHeaders), providerHeaders)
		: cloneStringRecord(model.headers);
	const stored: StoredModel = {
		id: model.id,
		reasoning: model.reasoning ?? false,
		input: readModelInput(model),
		contextWindow: model.contextWindow && model.contextWindow > 0 ? model.contextWindow : 128000,
		maxTokens: model.maxTokens && model.maxTokens > 0 ? model.maxTokens : 16000,
		cost: readModelCost(model),
		...copyNativeModelOptions(model),
	};
	if (explicitApi) stored.api = explicitApi;
	let modelBaseUrl = model.baseUrl ?? providerBaseUrl;
	if (managed && model.baseUrl) {
		modelBaseUrl = fromNativeBaseUrl(effectiveApi, model.baseUrl, modelMetadata?.anthropicApiRoot);
	} else if (managed && effectiveApi !== providerApi) {
		modelBaseUrl = fromNativeBaseUrl(effectiveApi, providerNativeBaseUrl, modelMetadata?.anthropicApiRoot);
	}
	if (model.baseUrl !== undefined || modelBaseUrl !== providerBaseUrl) stored.baseUrl = modelBaseUrl;
	if (nativeHeaders) stored.headers = nativeHeaders;
	if (model.name) stored.name = model.name;
	const thinkingLevelMap = normalizeThinkingLevelMap(stored.reasoning);
	if (thinkingLevelMap) stored.thinkingLevelMap = thinkingLevelMap;
	if (modelCompat) stored.compat = modelCompat;
	if (effectiveApi === "openai-responses" && modelMetadata?.openAIServiceTier) {
		stored.openAIServiceTier = modelMetadata.openAIServiceTier;
	}
	return stored;
}

async function buildStoredProviderFromModelsJson(
	providerId: string,
	entry: ModelsJsonProviderEntry,
	metadata: MetadataDocument,
): Promise<StoredProvider | undefined> {
	if (!entry.models) return undefined;
	const rawModels = entry.models.filter(isChatModelEntry);

	const firstModel = rawModels[0];
	const builtInDefaults = await getBuiltinProviderDefaults(providerId);
	const api = [entry.api, firstModel?.api, builtInDefaults?.api].find(isApiKind);
	const nativeBaseUrl = entry.baseUrl ?? firstModel?.baseUrl ?? builtInDefaults?.baseUrl;
	if (!api || !nativeBaseUrl) return undefined;

	const providerMetadata = metadata.providers[providerId];
	const managed = metadata.managedProviderIds.includes(providerId) && hasPluginManagedProviderMarker(entry);
	const baseUrl = managed
		? fromNativeBaseUrl(api, nativeBaseUrl, providerMetadata?.anthropicApiRoot)
		: nativeBaseUrl;
	const clientHeaderProfile = managed ? providerMetadata?.clientHeaderProfile ?? "recommended" : "disabled";
	const customClientHeaders = managed && clientHeaderProfile === "custom"
		? resolveProviderCustomHeaders(providerMetadata ?? {}, metadata.requestHeaderProfiles)
		: {};
	const providerCompat = entry.compat ? cloneJson(entry.compat) : undefined;
	const models = rawModels
		.map((model) => buildStoredModelFromModelsJson(
			providerId,
			api,
			baseUrl,
			nativeBaseUrl,
			entry.headers,
			managed,
			clientHeaderProfile,
			customClientHeaders,
			model,
			metadata,
		))
		.filter((model): model is StoredModel => Boolean(model));
	if (rawModels.length > 0 && models.length === 0) return undefined;

	const provider: StoredProvider = {
		name: entry.name || providerId,
		api,
		baseUrl,
		managed,
		clientHeaderProfile,
		models,
	};
	const nonChatModelCount = entry.models.length - rawModels.length;
	if (nonChatModelCount) provider.nonChatModelCount = nonChatModelCount;
	if (entry.apiKey) provider.apiKey = entry.apiKey;
	if (entry.authHeader !== undefined) provider.authHeader = entry.authHeader;
	if (entry.headers !== undefined) provider.headers = cloneJson(entry.headers);
	if (providerCompat) provider.compat = providerCompat;
	if (entry.modelOverrides !== undefined) provider.modelOverrides = cloneJson(entry.modelOverrides);
	if (managed && providerMetadata?.codexPromptRewriteEnabled !== undefined) {
		provider.codexPromptRewriteEnabled = providerMetadata.codexPromptRewriteEnabled;
	} else if (managed && hasDisabledCodexTemplate(metadata.promptRewriteRules, providerId)) {
		// [喵喵喵]: 旧配置没有独立开关。读取时还原停用选择，下一次正常保存时随接入落盘。
		provider.codexPromptRewriteEnabled = false;
	}
	if (managed && provider.clientHeaderProfile === "custom" && providerMetadata?.requestHeaderProfileId) {
		provider.requestHeaderProfileId = providerMetadata.requestHeaderProfileId;
	}
	if (managed && provider.clientHeaderProfile === "custom" && hasStringRecordEntries(providerMetadata?.customClientHeaders)) {
		provider.customClientHeaders = cloneJson(providerMetadata!.customClientHeaders!);
	}
	if (managed && providerMetadata?.httpProxyEnabled !== undefined) provider.httpProxyEnabled = providerMetadata.httpProxyEnabled;
	if (managed && providerMetadata?.httpProxyUrl !== undefined) provider.httpProxyUrl = providerMetadata.httpProxyUrl;
	if (managed && provider.api === "openai-responses" && providerMetadata?.sessionRotation) {
		provider.sessionRotation = cloneJson(providerMetadata.sessionRotation);
	}
	return provider;
}

export async function buildStateDocumentFromModelsJson(
	document: ModelsJsonDocument,
	metadata: MetadataDocument,
): Promise<StateDocument> {
	const providers: StateDocument["providers"] = {};
	for (const [providerId, entry] of Object.entries(document.providers)) {
		const provider = await buildStoredProviderFromModelsJson(providerId, entry, metadata);
		if (provider) providers[providerId] = provider;
	}
	return {
		version: 2,
		providers,
		managedProviderIds: Object.entries(providers)
			.filter(([, provider]) => provider.managed)
			.map(([providerId]) => providerId),
		requestHeaderProfiles: metadata.requestHeaderProfiles,
		...(metadata.promptRewriteRules ? { promptRewriteRules: metadata.promptRewriteRules.map((rule) => ({ ...rule, providerIds: [...rule.providerIds] })) } : {}),
	};
}

interface StateSourceSnapshot {
	models: ModelsJsonSnapshot;
	metadata: MetadataStateSnapshot;
}

/** 读取一致的双文件快照；事务存在或内容变化时返回 undefined，读取和解析错误仍向上传播。 */
export async function tryReadStateSnapshot(): Promise<StateSourceSnapshot | undefined> {
	const journalBefore = await readStableTextFileSnapshot(CONFIGURATION_TRANSACTION_PATH);
	if (journalBefore.source !== undefined) return undefined;
	const [models, metadata] = await Promise.all([
		readModelsJsonSnapshot(),
		readMetadataStateSnapshot(),
	]);
	const [modelsAfter, metadataAfter, journalAfter] = await Promise.all([
		readStableTextFileSnapshot(getModelsJsonPath()),
		readStableTextFileSnapshot(getMetadataStatePath()),
		readStableTextFileSnapshot(CONFIGURATION_TRANSACTION_PATH),
	]);
	if (journalAfter.source === undefined
		&& modelsAfter.contentHash === models.contentHash
		&& metadataAfter.contentHash === metadata.contentHash) {
		return { models, metadata };
	}
	return undefined;
}

export interface ConfigurationSnapshot {
	document: StateDocument;
	native: ModelsJsonDocument;
}

export async function readConfigurationSnapshot(): Promise<ConfigurationSnapshot> {
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const snapshot = await tryReadStateSnapshot();
		if (snapshot) {
			const native = snapshot.models.document;
			return { native, document: await buildStateDocumentFromModelsJson(native, snapshot.metadata.metadata) };
		}
		if (attempt < 2) await delay(10);
	}
	throw new Error(t("models.json/state.json 正在事务更新或持续变化；请稍后重试。"));
}

export async function readState(): Promise<StateDocument> {
	return (await readConfigurationSnapshot()).document;
}
export function getStatePath(): string {
	return getMetadataStatePath();
}
