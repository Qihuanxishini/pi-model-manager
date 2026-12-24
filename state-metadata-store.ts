// state.json 只保存插件私有元数据；模型定义来自 Pi 原生 models.json。

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { cloneJson, isObjectRecord, stringifyJson, stripJsonNoise } from "./common.ts";
import { readStableTextFileSnapshot, type FileSignature } from "./file-snapshot.ts";
import { t } from "./i18n.ts";
import { getGeneratedCustomHeaders } from "./model-request-headers.ts";
import { isChatModelEntry, type ModelsJsonDocument } from "./models-json-manager.ts";
import { mergeModelRequestHeaders, RESERVED_REQUEST_HEADER_PROFILE_IDS } from "./presets/client-headers.ts";
import { toNativeBaseUrl } from "./runtime-base-url.ts";
import type {
	ClientHeaderProfileId,
	OpenAIResponsesStreamCompletionMode,
	OpenAIServiceTier,
	StateDocument,
	StoredModel,
	StoredProvider,
	StoredRequestHeaderProfile,
} from "./types.ts";

export const STATE_DIR = join(getAgentDir(), "extensions", "pi-model-manager");
export const STATE_PATH = join(STATE_DIR, "state.json");
export const CONFIGURATION_TRANSACTION_PATH = join(STATE_DIR, "config-transaction.json");

const METADATA_VERSION = 6;
const CLIENT_HEADER_PROFILE_IDS = new Set<ClientHeaderProfileId>(["recommended", "disabled", "claude-code", "codex-cli", "antigravity-cli", "custom"]);
const OPENAI_SERVICE_TIERS = new Set<OpenAIServiceTier>(["priority", "ultrafast"]);

interface ProviderMetadata {
	clientHeaderProfile?: ClientHeaderProfileId;
	requestHeaderProfileId?: string;
	customClientHeaders?: Record<string, string>;
	httpProxyEnabled?: boolean;
	httpProxyUrl?: string;
	openAIResponsesStreamCompletionMode?: OpenAIResponsesStreamCompletionMode;
	openAIResponsesAutoRecoveryEnabled?: boolean;
	anthropicApiRoot?: boolean;
}

interface ModelMetadata {
	openAIServiceTier?: OpenAIServiceTier;
	anthropicApiRoot?: boolean;
	generatedClientHeaders?: Record<string, string>;
	shadowedModelHeaders?: Record<string, string>;
}

export interface MetadataDocument {
	version: typeof METADATA_VERSION;
	managedProviderIds: string[];
	providers: Record<string, ProviderMetadata>;
	models: Record<string, ModelMetadata>;
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>;
}

interface HeaderSnapshotSource {
	previous: MetadataDocument;
	models: ModelsJsonDocument;
	isModelRewritten(providerId: string, modelId: string): boolean;
}

export interface MetadataStateSnapshot {
	metadata: MetadataDocument;
	source: string | undefined;
	signature: FileSignature;
	contentHash: string;
}

export function createEmptyMetadata(): MetadataDocument {
	return { version: METADATA_VERSION, managedProviderIds: [], providers: {}, models: {}, requestHeaderProfiles: {} };
}

function fail(path: string, message: string): never {
	throw new Error(t("state.json {path}: {message}", { path, message }));
}

function readOptionalString(record: Record<string, unknown>, key: string, path: string): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") fail(`${path}.${key}`, t("必须是字符串"));
	return value;
}

function readOptionalBoolean(record: Record<string, unknown>, key: string, path: string): boolean | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") fail(`${path}.${key}`, t("必须是 boolean"));
	return value;
}

function readStringRecord(value: unknown, path: string): Record<string, string> {
	if (!isObjectRecord(value)) fail(path, t("必须是对象"));
	const record: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry !== "string") fail(`${path}.${key}`, t("值必须是字符串"));
		record[key] = entry;
	}
	return record;
}

function readProviderIdList(value: unknown, path: string): string[] {
	if (!Array.isArray(value)) fail(path, t("必须是字符串数组"));
	return [...new Set(value.map((item, index) => {
		if (typeof item !== "string" || !item.trim()) fail(`${path}[${index}]`, t("必须是非空字符串"));
		return item;
	}))];
}

function readProviderMetadata(raw: unknown, path: string): ProviderMetadata {
	if (!isObjectRecord(raw)) fail(path, t("必须是对象"));
	const metadata: ProviderMetadata = {};
	if (readOptionalBoolean(raw, "anthropicApiRoot", path)) metadata.anthropicApiRoot = true;
	const profile = readOptionalString(raw, "clientHeaderProfile", path);
	if (profile !== undefined) {
		if (!CLIENT_HEADER_PROFILE_IDS.has(profile as ClientHeaderProfileId)) fail(`${path}.clientHeaderProfile`, t("未知请求头：{value}", { value: profile }));
		metadata.clientHeaderProfile = profile as ClientHeaderProfileId;
	}
	const requestHeaderProfileId = readOptionalString(raw, "requestHeaderProfileId", path);
	if (requestHeaderProfileId !== undefined) metadata.requestHeaderProfileId = requestHeaderProfileId;
	if (raw.customClientHeaders !== undefined) metadata.customClientHeaders = readStringRecord(raw.customClientHeaders, `${path}.customClientHeaders`);
	const httpProxyEnabled = readOptionalBoolean(raw, "httpProxyEnabled", path);
	if (httpProxyEnabled !== undefined) metadata.httpProxyEnabled = httpProxyEnabled;
	const httpProxyUrl = readOptionalString(raw, "httpProxyUrl", path);
	if (httpProxyUrl !== undefined) metadata.httpProxyUrl = httpProxyUrl;
	const mode = readOptionalString(raw, "openAIResponsesStreamCompletionMode", path);
	if (mode !== undefined) {
		if (mode !== "standard" && mode !== "terminal-event") fail(`${path}.openAIResponsesStreamCompletionMode`, t("未知 Responses 流结束模式：{value}", { value: mode }));
		metadata.openAIResponsesStreamCompletionMode = mode;
	}
	const autoRecoveryEnabled = readOptionalBoolean(raw, "openAIResponsesAutoRecoveryEnabled", path);
	if (autoRecoveryEnabled !== undefined) metadata.openAIResponsesAutoRecoveryEnabled = autoRecoveryEnabled;
	return metadata;
}

function readModelMetadata(raw: unknown, path: string): ModelMetadata {
	if (!isObjectRecord(raw)) fail(path, t("必须是对象"));
	const metadata: ModelMetadata = {};
	if (readOptionalBoolean(raw, "anthropicApiRoot", path)) metadata.anthropicApiRoot = true;
	const tier = readOptionalString(raw, "openAIServiceTier", path);
	if (tier !== undefined) {
		if (!OPENAI_SERVICE_TIERS.has(tier as OpenAIServiceTier)) fail(`${path}.openAIServiceTier`, t("未知 OpenAI service tier：{value}", { value: tier }));
		metadata.openAIServiceTier = tier as OpenAIServiceTier;
	}
	if (raw.generatedClientHeaders !== undefined) metadata.generatedClientHeaders = readStringRecord(raw.generatedClientHeaders, `${path}.generatedClientHeaders`);
	if (raw.shadowedModelHeaders !== undefined) metadata.shadowedModelHeaders = readStringRecord(raw.shadowedModelHeaders, `${path}.shadowedModelHeaders`);
	return metadata;
}

function readRequestHeaderProfile(raw: unknown, path: string): StoredRequestHeaderProfile {
	if (!isObjectRecord(raw)) fail(path, t("必须是对象"));
	if (typeof raw.name !== "string" || !raw.name.trim()) fail(`${path}.name`, t("必须是非空字符串"));
	return { name: raw.name, headers: readStringRecord(raw.headers, `${path}.headers`) };
}

function parseStateFile(source: string): MetadataDocument {
	const parsed = JSON.parse(stripJsonNoise(source));
	if (!isObjectRecord(parsed)) fail("", t("根节点必须是对象"));
	if (parsed.version !== METADATA_VERSION) fail(".version", t("不支持的版本：{version}，仅支持 v6。请先用兼容版本的插件升级配置。", { version: String(parsed.version) }));
	const metadata = createEmptyMetadata();
	if (parsed.providers !== undefined) {
		if (!isObjectRecord(parsed.providers)) fail(".providers", t("必须是对象"));
		for (const [id, provider] of Object.entries(parsed.providers)) {
			metadata.providers[id] = readProviderMetadata(provider, `.providers.${id}`);
		}
	}
	if (parsed.models !== undefined) {
		if (!isObjectRecord(parsed.models)) fail(".models", t("必须是对象"));
		for (const [id, model] of Object.entries(parsed.models)) {
			metadata.models[id] = readModelMetadata(model, `.models.${id}`);
		}
	}
	if (parsed.managedProviderIds === undefined) {
		// [喵喵喵]: v6 省略列表时从元数据键推导候选 ID；显式空列表不推导，接管仍须原生标记。
		const ids = new Set(Object.keys(metadata.providers));
		for (const fullId of Object.keys(metadata.models)) {
			const separator = fullId.indexOf("/");
			if (separator > 0) ids.add(fullId.slice(0, separator));
		}
		metadata.managedProviderIds = [...ids];
	} else {
		metadata.managedProviderIds = readProviderIdList(parsed.managedProviderIds, ".managedProviderIds");
	}
	if (parsed.requestHeaderProfiles !== undefined) {
		if (!isObjectRecord(parsed.requestHeaderProfiles)) fail(".requestHeaderProfiles", t("必须是对象"));
		for (const [id, profile] of Object.entries(parsed.requestHeaderProfiles)) {
			const path = `.requestHeaderProfiles.${id}`;
			if (RESERVED_REQUEST_HEADER_PROFILE_IDS.has(id)) fail(path, t("不能使用插件内置请求头保留名"));
			metadata.requestHeaderProfiles[id] = readRequestHeaderProfile(profile, path);
		}
	}
	return metadata;
}

export async function readMetadataStateSnapshot(): Promise<MetadataStateSnapshot> {
	const snapshot = await readStableTextFileSnapshot(STATE_PATH);
	const metadata = snapshot.source === undefined ? createEmptyMetadata() : parseStateFile(snapshot.source);
	return { ...snapshot, metadata };
}

function extractProviderMetadata(provider: StoredProvider): ProviderMetadata {
	const metadata: ProviderMetadata = {};
	if (toNativeBaseUrl(provider.api, provider.baseUrl).anthropicApiRoot) metadata.anthropicApiRoot = true;
	if (provider.clientHeaderProfile !== "recommended") metadata.clientHeaderProfile = provider.clientHeaderProfile;
	if (provider.clientHeaderProfile === "custom") {
		if (provider.requestHeaderProfileId) metadata.requestHeaderProfileId = provider.requestHeaderProfileId;
		if (provider.customClientHeaders && Object.keys(provider.customClientHeaders).length > 0) {
			metadata.customClientHeaders = cloneJson(provider.customClientHeaders);
		}
	}
	if (provider.httpProxyEnabled) metadata.httpProxyEnabled = true;
	const httpProxyUrl = provider.httpProxyUrl?.trim();
	if (httpProxyUrl) metadata.httpProxyUrl = httpProxyUrl;
	if (provider.openAIResponsesStreamCompletionMode === "terminal-event") {
		metadata.openAIResponsesStreamCompletionMode = "terminal-event";
	}
	if (provider.openAIResponsesAutoRecoveryEnabled) metadata.openAIResponsesAutoRecoveryEnabled = true;
	return metadata;
}

function extractModelMetadata(model: StoredModel, provider: StoredProvider, state: StateDocument): ModelMetadata {
	const metadata: ModelMetadata = {};
	const api = model.api ?? provider.api;
	if (toNativeBaseUrl(api, model.baseUrl ?? provider.baseUrl).anthropicApiRoot) metadata.anthropicApiRoot = true;
	if (model.openAIServiceTier) metadata.openAIServiceTier = model.openAIServiceTier;
	const generated = getGeneratedCustomHeaders(provider, state.requestHeaderProfiles);
	if (generated) metadata.generatedClientHeaders = generated;
	return metadata;
}

export function buildMetadataState(state: StateDocument, source?: HeaderSnapshotSource): MetadataDocument {
	const metadata = createEmptyMetadata();
	metadata.requestHeaderProfiles = cloneJson(state.requestHeaderProfiles);
	for (const [providerId, provider] of Object.entries(state.providers)) {
		if (!provider.managed) continue;
		metadata.managedProviderIds.push(providerId);
		const providerMetadata = extractProviderMetadata(provider);
		if (Object.keys(providerMetadata).length > 0) metadata.providers[providerId] = providerMetadata;
		const persistedModels = new Map(source?.models.providers[providerId]?.models?.filter(isChatModelEntry).map((model) => [model.id, model]));
		for (const model of provider.models) {
			const fullId = `${providerId}/${model.id}`;
			const modelMetadata = extractModelMetadata(model, provider, state);
			if (provider.clientHeaderProfile === "custom" && source && !source.isModelRewritten(providerId, model.id)) {
				// [喵喵喵]: 定点保存不得用新画像重算未改写模型的来源；无记录时仅认领当前画像的同值字段。
				const generated = source.previous.models[fullId]?.generatedClientHeaders ?? modelMetadata.generatedClientHeaders ?? {};
				const persisted = mergeModelRequestHeaders(undefined, persistedModels.get(model.id)?.headers) ?? {};
				modelMetadata.generatedClientHeaders = Object.fromEntries(Object.entries(generated)
					.filter(([name, value]) => persisted[name.toLowerCase()] === value));
			}
			// [喵喵喵]: 只备份本次确实写入或仍被认领的同名字段，不能把其它模型的手改值当成已覆盖。
			const generated = modelMetadata.generatedClientHeaders;
			if (generated && model.headers) {
				const shadowed = Object.entries(model.headers).filter(([name]) => Object.hasOwn(generated, name.toLowerCase()));
				if (shadowed.length) modelMetadata.shadowedModelHeaders = Object.fromEntries(shadowed);
			}
			if (Object.keys(modelMetadata).length > 0) metadata.models[fullId] = modelMetadata;
		}
	}
	return metadata;
}

export function serializeMetadataState(state: StateDocument): string {
	return stringifyJson(buildMetadataState(state));
}

export function getStatePath(): string {
	return STATE_PATH;
}
