// models-json-sync.ts
//
// 将插件自有 state 中的接入/模型同步到 Pi 原生配置：
// - models.json 承载模型定义，供 /model、--list-models、workflow 子代理等原生路径读取。
// - settings.json 的 enabledModels 只在用户已经启用模型范围过滤时追加新模型；未配置时保持“全部启用”。

import {
	CONFIG_DIR_NAME,
	getAgentDir,
	ModelRegistry,
	ModelRuntime,
	resolveModelScopeWithDiagnostics,
	SettingsManager,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import settingsFileLock from "proper-lockfile";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteText } from "./atomic-write.ts";
import { cloneJson, copyNativeModelOptions, copyStringRecord, formatUnknownError, getModelFullId, isObjectRecord, stringifyJson, stripJsonNoise } from "./common.ts";
import { withConfigurationLock } from "./configuration-lock.ts";
import { readStableTextFileSnapshot } from "./file-snapshot.ts";
import { t } from "./i18n.ts";
import {
	deleteModelInDoc,
	deleteProviderInDoc,
	isChatModelEntry,
	markProviderEntryAsPluginManaged,
	setModelInDoc,
	setProviderInDoc,
	type ModelsJsonDocument,
	type ModelsJsonModelEntry,
	type ModelsJsonProviderEntry,
} from "./models-json-manager.ts";
import { buildPersistedModelHeaders } from "./model-request-headers.ts";
import { normalizeThinkingLevelMap } from "./presets/thinking.ts";
import { toNativeBaseUrl } from "./runtime-base-url.ts";
import type {
	StateDocument,
	StoredModel,
	StoredProvider,
	StoredRequestHeaderProfile,
} from "./types.ts";

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

interface NativeModelVerification {
	ok: boolean;
	warnings: string[];
}

interface EnabledModelUpdate {
	mode: "all-enabled" | "updated" | "unchanged";
	scope?: "global" | "project";
}

function copyRecord(value: unknown): Record<string, unknown> | undefined {
	return isObjectRecord(value) ? cloneJson(value) : undefined;
}

function copyCost(value: StoredModel["cost"]): ModelsJsonModelEntry["cost"] {
	return cloneJson(value);
}

function copyInput(value: StoredModel["input"]): ModelsJsonModelEntry["input"] {
	return [...value];
}

function buildModelsJsonModelEntry(
	provider: StoredProvider,
	model: StoredModel,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>,
	existing?: ModelsJsonModelEntry,
): ModelsJsonModelEntry {
	const next: ModelsJsonModelEntry = { ...existing, id: model.id, ...copyNativeModelOptions(model) };
	if (model.name) next.name = model.name;
	else delete next.name;
	if (model.api) next.api = model.api;
	else delete next.api;
	if (model.baseUrl || (provider.managed && model.api && model.api !== provider.api)) {
		next.baseUrl = provider.managed
			? toNativeBaseUrl(model.api ?? provider.api, model.baseUrl ?? provider.baseUrl).baseUrl
			: model.baseUrl;
	} else delete next.baseUrl;
	next.reasoning = model.reasoning;
	if (model.thinkingLevelMap) next.thinkingLevelMap = { ...model.thinkingLevelMap };
	else delete next.thinkingLevelMap;
	next.input = copyInput(model.input);
	next.contextWindow = model.contextWindow;
	next.maxTokens = model.maxTokens;
	next.cost = copyCost(model.cost);
	const headers = buildPersistedModelHeaders(provider, model, requestHeaderProfiles);
	if (headers) next.headers = headers;
	else delete next.headers;
	if (model.compat) next.compat = copyRecord(model.compat);
	else delete next.compat;
	return next;
}

function buildModelsJsonProviderEntry(
	provider: StoredProvider,
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile> = {},
	existing?: ModelsJsonProviderEntry,
): ModelsJsonProviderEntry {
	const next: ModelsJsonProviderEntry = existing ? { ...existing } : {};
	if (provider.name) next.name = provider.name;
	else delete next.name;
	next.baseUrl = provider.managed ? toNativeBaseUrl(provider.api, provider.baseUrl).baseUrl : provider.baseUrl;
	next.api = provider.api;
	if (provider.apiKey) next.apiKey = provider.apiKey;
	else delete next.apiKey;
	if (provider.authHeader !== undefined) next.authHeader = provider.authHeader;
	else delete next.authHeader;
	const providerHeaders = copyStringRecord(provider.headers);
	if (providerHeaders) next.headers = providerHeaders;
	else delete next.headers;
	if (provider.compat) next.compat = copyRecord(provider.compat);
	else delete next.compat;
	if (provider.modelOverrides) next.modelOverrides = cloneJson(provider.modelOverrides);
	else delete next.modelOverrides;
	// [喵喵喵]: 接入级保存只替换对话条目，保留其他类型的原始字段和相对位置。
	const pending = new Map(provider.models.map((model) => [model.id, model]));
	next.models = (existing?.models ?? []).flatMap((entry) => {
		if (!isChatModelEntry(entry)) return [entry];
		const model = pending.get(entry.id);
		if (!model) return [];
		pending.delete(entry.id);
		return [buildModelsJsonModelEntry(provider, model, requestHeaderProfiles, entry)];
	});
	for (const model of pending.values()) {
		next.models.push(buildModelsJsonModelEntry(provider, model, requestHeaderProfiles));
	}
	return markProviderEntryAsPluginManaged(next);
}

export function buildSynchronizedModelsDocument(
	document: StateDocument,
	sourceDocument: ModelsJsonDocument,
	removedProviderIds: string[] = [],
	changedProviderIds: string[] = document.managedProviderIds,
): ModelsJsonDocument {
	let nextDocument = sourceDocument;
	for (const providerId of removedProviderIds) {
		nextDocument = deleteProviderInDoc(nextDocument, providerId);
	}
	for (const providerId of [...new Set(changedProviderIds)]) {
		const provider = document.providers[providerId];
		if (!provider) {
			nextDocument = deleteProviderInDoc(nextDocument, providerId);
			continue;
		}
		const entry = buildModelsJsonProviderEntry(
			provider,
			document.requestHeaderProfiles,
			nextDocument.providers[providerId],
		);
		nextDocument = setProviderInDoc(nextDocument, providerId, entry);
	}
	return nextDocument;
}

/** 只修正受管理模型的档位映射，不改写其它原生字段或未接管接入。 */
export function normalizeManagedThinkingMaps(source: ModelsJsonDocument, state: StateDocument): ModelsJsonDocument {
	let result = source;
	for (const [providerId, provider] of Object.entries(state.providers)) {
		const entry = source.providers[providerId];
		if (!provider.managed || !entry?.models) continue;
		let changed = false;
		let overrides = entry.modelOverrides;
		const models = entry.models.map((model) => {
			if (!isChatModelEntry(model)) return model;
			const override = entry.modelOverrides?.[model.id];
			const reasoning = isObjectRecord(override) && typeof override.reasoning === "boolean" ? override.reasoning : model.reasoning;
			const map = normalizeThinkingLevelMap(reasoning ?? false);
			if (!map) return model;
			if (isObjectRecord(override) && override.thinkingLevelMap !== undefined && !isDeepStrictEqual(override.thinkingLevelMap, map)) {
				overrides = { ...overrides, [model.id]: { ...override, thinkingLevelMap: map } };
				changed = true;
			}
			if (isDeepStrictEqual(model.thinkingLevelMap, map)) return model;
			changed = true;
			return { ...model, thinkingLevelMap: map };
		});
		if (changed) {
			const next = { ...entry, models, ...(overrides ? { modelOverrides: overrides } : {}) };
			result = { ...result, providers: { ...result.providers, [providerId]: next } };
		}
	}
	return result;
}

export function buildModelsDocumentWithSynchronizedModel(
	document: StateDocument,
	sourceDocument: ModelsJsonDocument,
	providerId: string,
	modelId: string,
	replacedModelId?: string,
): ModelsJsonDocument {
	const provider = document.providers[providerId];
	if (!provider) throw new Error(t("接入不存在：{providerId}", { providerId }));
	const model = provider.models.find((candidate) => candidate.id === modelId);
	if (!model) throw new Error(t("模型不存在：{fullId}", { fullId: getModelFullId(providerId, modelId) }));
	const sourceProvider = sourceDocument.providers[providerId];
	const sourceModel = sourceProvider?.models?.find(
		(candidate) => isChatModelEntry(candidate) && (candidate.id === modelId || candidate.id === replacedModelId),
	);
	const entry = buildModelsJsonModelEntry(
		provider,
		model,
		document.requestHeaderProfiles,
		sourceModel,
	);
	// [喵喵喵]: 接入可能只在首个模型声明连接信息。新模型不能依赖兄弟节点，也不提升为接入默认值。
	if (!sourceProvider?.api) entry.api ??= provider.api;
	if (!sourceProvider?.baseUrl) entry.baseUrl ??= provider.managed
		? toNativeBaseUrl(entry.api ?? provider.api, provider.baseUrl).baseUrl : provider.baseUrl;
	return setModelInDoc(sourceDocument, providerId, entry, replacedModelId);
}

export function buildModelsDocumentWithoutModel(
	document: StateDocument,
	sourceDocument: ModelsJsonDocument,
	providerId: string,
	modelId: string,
): ModelsJsonDocument {
	const provider = document.providers[providerId];
	if (!provider) throw new Error(t("接入不存在：{providerId}", { providerId }));
	const next = deleteModelInDoc(sourceDocument, providerId, modelId);
	const entry = next.providers[providerId];
	if (entry?.models && !entry.models.some(isChatModelEntry)) {
		// [喵喵喵]: 删除最后一个对话模型后仍要能读回接入，不能从剩余的其他类型推断连接信息。
		entry.api ??= provider.api;
		entry.baseUrl ??= provider.managed ? toNativeBaseUrl(provider.api, provider.baseUrl).baseUrl : provider.baseUrl;
	}
	return next;
}
function splitThinkingSuffix(pattern: string): { base: string; suffix: string } {
	const index = pattern.lastIndexOf(":");
	if (index < 0) return { base: pattern, suffix: "" };
	const maybeLevel = pattern.slice(index + 1);
	if (!THINKING_LEVELS.has(maybeLevel)) return { base: pattern, suffix: "" };
	return { base: pattern.slice(0, index), suffix: pattern.slice(index) };
}

function dedupeModelPatterns(patterns: string[]): string[] {
	const seen = new Set<string>();
	const next: string[] = [];
	for (const pattern of patterns) {
		const base = splitThinkingSuffix(pattern).base.toLowerCase();
		if (seen.has(base)) continue;
		seen.add(base);
		next.push(pattern);
	}
	return next;
}

async function scopeIncludesModel(runtime: ModelRuntime, patterns: string[], fullModelId: string): Promise<boolean> {
	// [喵喵喵]: Pi 优先解析精确引用，再做通配或模糊匹配；模型 ID 本身也可以含 / 和 [1m]。
	const { scopedModels } = await resolveModelScopeWithDiagnostics(patterns, runtime);
	return scopedModels.some(({ model }) => getModelFullId(model.provider, model.id) === fullModelId);
}

function sameModelPatternBase(left: string, right: string): boolean {
	return left.toLowerCase() === right.toLowerCase();
}

async function upsertEnabledModelPattern(
	runtime: ModelRuntime,
	patterns: string[],
	fullModelId: string,
	replacedFullModelId?: string,
): Promise<string[]> {
	const next = replacedFullModelId ? dedupeModelPatterns(patterns.map((pattern) => {
		const { base, suffix } = splitThinkingSuffix(pattern);
		return sameModelPatternBase(base, replacedFullModelId) ? `${fullModelId}${suffix}` : pattern;
	})) : patterns;
	if (next.includes(fullModelId) || await scopeIncludesModel(runtime, next, fullModelId)) return next;
	return [...next, fullModelId];
}

function removeEnabledModelPatterns(patterns: string[], fullModelIds: readonly string[]): string[] {
	const removedIds = new Set(fullModelIds.map((fullModelId) => fullModelId.toLowerCase()));
	return patterns.filter((pattern) => !removedIds.has(splitThinkingSuffix(pattern).base.toLowerCase()));
}

function removeEnabledProviderPatterns(patterns: string[], providerId: string): string[] {
	const providerPrefix = `${providerId}/`.toLowerCase();
	return patterns.filter((pattern) => !splitThinkingSuffix(pattern).base.toLowerCase().startsWith(providerPrefix));
}

// [喵喵喵]: Bun 编译版 Pi 下 createRequire 无法寻址 proper-lockfile 的传递依赖 graceful-fs，
// 必须走 ESM 导入让 Node/Bun 的 ESM 解析器接管 (issue #3)

interface LockedSettingsUpdate {
	configured: boolean;
	outcome: EnabledModelUpdate;
}

type SettingsContext = Pick<ExtensionCommandContext, "cwd" | "isProjectTrusted">;
type UpdatePatterns = (patterns: string[]) => string[] | Promise<string[]>;

async function updateLockedSettings(
	path: string,
	scope: "global" | "project",
	update: UpdatePatterns,
): Promise<LockedSettingsUpdate> {
	const initialSnapshot = await readStableTextFileSnapshot(path);
	if (initialSnapshot.source === undefined) {
		return { configured: false, outcome: { mode: "all-enabled" } };
	}
	const release = await settingsFileLock.lock(path, {
		realpath: false,
		retries: { retries: 10, factor: 1, minTimeout: 20, maxTimeout: 20 },
	});
	try {
		const snapshot = await readStableTextFileSnapshot(path);
		const settings = snapshot.source === undefined ? {} : JSON.parse(stripJsonNoise(snapshot.source));
		if (!isObjectRecord(settings)) throw new Error(t("{path} 根节点必须是对象", { path }));
		const current = settings.enabledModels;
		if (!Array.isArray(current)) return { configured: false, outcome: { mode: "all-enabled" } };
		const patterns = current.filter((item): item is string => typeof item === "string");
		if (patterns.length === 0) return { configured: true, outcome: { mode: "all-enabled" } };
		const next = await update(patterns);
		if (JSON.stringify(next) === JSON.stringify(patterns)) {
			return { configured: true, outcome: { mode: "unchanged", scope } };
		}
		const currentSnapshot = await readStableTextFileSnapshot(path);
		if (currentSnapshot.contentHash !== snapshot.contentHash) {
			throw new Error(t("{path} 已被未遵守 Pi 文件锁的编辑器修改；已取消 enabledModels 同步，请重试。", { path }));
		}
		settings.enabledModels = next;
		await atomicWriteText(path, stringifyJson(settings));
		return { configured: true, outcome: { mode: "updated", scope } };
	} finally {
		await release();
	}
}

async function updateEnabledModelsForNextPiStart(
	ctx: SettingsContext,
	update: UpdatePatterns,
): Promise<EnabledModelUpdate> {
	if (ctx.isProjectTrusted()) {
		const projectUpdate = await updateLockedSettings(join(ctx.cwd, CONFIG_DIR_NAME, "settings.json"), "project", update);
		if (projectUpdate.configured) return projectUpdate.outcome;
	}
	return (await updateLockedSettings(join(getAgentDir(), "settings.json"), "global", update)).outcome;
}

export async function enableModelForNextPiStart(
	ctx: SettingsContext,
	fullModelId: string,
	runtime: ModelRuntime,
	replacedFullModelId?: string,
): Promise<EnabledModelUpdate> {
	return withConfigurationLock(() => updateEnabledModelsForNextPiStart(
		ctx,
		(patterns) => upsertEnabledModelPattern(runtime, patterns, fullModelId, replacedFullModelId),
	));
}

export async function removeModelFromNextPiStart(ctx: SettingsContext, fullModelId: string): Promise<EnabledModelUpdate> {
	return withConfigurationLock(() => updateEnabledModelsForNextPiStart(
		ctx,
		(patterns) => removeEnabledModelPatterns(patterns, [fullModelId]),
	));
}

export async function removeProviderFromNextPiStart(ctx: SettingsContext, providerId: string): Promise<EnabledModelUpdate> {
	return withConfigurationLock(() => updateEnabledModelsForNextPiStart(
		ctx,
		(patterns) => removeEnabledProviderPatterns(patterns, providerId),
	));
}

function replaceEnabledProviderPatterns(
	patterns: string[],
	oldProviderId: string,
	newProviderId: string,
): string[] {
	const oldPrefix = `${oldProviderId}/`;
	let changed = false;
	const next = patterns.map((pattern) => {
		const { base, suffix } = splitThinkingSuffix(pattern);
		if (!base.toLowerCase().startsWith(oldPrefix.toLowerCase())) return pattern;
		changed = true;
		return `${newProviderId}/${base.slice(oldPrefix.length)}${suffix}`;
	});
	return changed ? dedupeModelPatterns(next) : patterns;
}


export async function replaceProviderInEnabledModelsForNextPiStart(
	ctx: SettingsContext,
	oldProviderId: string,
	newProviderId: string,
): Promise<EnabledModelUpdate> {
	if (oldProviderId === newProviderId) return { mode: "unchanged" };
	return withConfigurationLock(() => updateEnabledModelsForNextPiStart(
		ctx,
		(patterns) => replaceEnabledProviderPatterns(patterns, oldProviderId, newProviderId),
	));
}

async function verifyRegistryModel(
	label: string,
	registry: ModelRegistry,
	providerId: string,
	modelId: string,
): Promise<string[]> {
	const warnings: string[] = [];
	const model = registry.find(providerId, modelId);
	if (!model) {
		warnings.push(t("{label} 未找到模型 {fullId}", { label, fullId: `${providerId}/${modelId}` }));
		return warnings;
	}
	if (!registry.hasConfiguredAuth(model)) {
		warnings.push(t("{label} 找到模型 {fullId}，但 API key 未配置或不可解析", { label, fullId: `${providerId}/${modelId}` }));
		return warnings;
	}
	const auth = await registry.getApiKeyAndHeaders(model);
	if (!auth.ok) warnings.push(t("{label} 请求认证解析失败：{error}", { label, error: auth.error }));
	return warnings;
}

// [喵喵喵]: 同步与校验共用落盘后的原生目录，避免当前会话的临时注册影响重启范围。
export function createNativeModelRuntime(): Promise<ModelRuntime> {
	const agentDir = getAgentDir();
	return ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
	});
}
export async function verifyNativeModelAvailable(
	ctx: ExtensionCommandContext,
	providerId: string,
	modelId: string,
	runtime: ModelRuntime,
): Promise<NativeModelVerification> {
	const warnings: string[] = [];
	warnings.push(...await verifyRegistryModel(t("当前会话 registry"), ctx.modelRegistry, providerId, modelId));
	try {
		const registry = new ModelRegistry(runtime);
		warnings.push(...await verifyRegistryModel(t("原生 models.json registry"), registry, providerId, modelId));
	} catch (error) {
		warnings.push(t("原生 models.json registry 校验失败：{error}", { error: formatUnknownError(error) }));
	}
	try {
		const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
		const [failure] = settings.drainErrors();
		if (failure) throw failure.error;
		const patterns = settings.getEnabledModels();
		const fullId = getModelFullId(providerId, modelId);
		if (patterns?.length && !await scopeIncludesModel(runtime, patterns, fullId)) {
			warnings.push(t("按保存后的 enabledModels 解析，未选中模型 {fullId}", { fullId }));
		}
	} catch (error) {
		warnings.push(t("enabledModels 校验失败：{error}", { error: formatUnknownError(error) }));
	}
	return { ok: warnings.length === 0, warnings };
}
