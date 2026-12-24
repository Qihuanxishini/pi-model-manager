import assert from "node:assert/strict";
import test from "node:test";
import { renameModelInDoc, type ModelsJsonDocument } from "../models-json-manager.ts";
import { buildModelFromDraft, createModelDraftFromStoredModel, createProviderDraftFromStored, getProviderChangeWarnings, upsertModelInDocument } from "../state-document.ts";
import { stripJsonNoise } from "../common.ts";
import { createEmptyMetadata } from "../state-metadata-store.ts";
import { buildStateDocumentFromModelsJson } from "../state-store.ts";
import {
	buildModelsDocumentWithSynchronizedModel,
	buildModelsDocumentWithoutModel,
	buildSynchronizedModelsDocument,
} from "../models-json-sync.ts";
import type { StateDocument, StoredModel, StoredProvider } from "../types.ts";

function createModel(id: string, name = id): StoredModel {
	return {
		id,
		name,
		reasoning: false,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 16_384,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

function createProvider(models: StoredModel[], managed = true): StoredProvider {
	return {
		name: "Managed",
		api: "openai-responses",
		baseUrl: "https://example.test/v1",
		managed,
		clientHeaderProfile: managed ? "recommended" : "disabled",
		models,
	};
}

function createState(provider: StoredProvider): StateDocument {
	return {
		version: 2,
		providers: { managed: provider },
		managedProviderIds: provider.managed ? ["managed"] : [],
		requestHeaderProfiles: {},
	};
}

function createSource(): ModelsJsonDocument {
	return {
		rootExtension: { keep: true },
		providers: {
			managed: {
				name: "Raw provider name",
				baseUrl: "https://example.test/v1",
				api: "openai-responses",
				providerExtension: "keep-provider",
				models: [
					{ id: "untouched", modelExtension: { keep: "exact" } },
					{ id: "edited", name: "Before", modelExtension: "keep-model" },
				],
			},
			external: {
				baseUrl: "https://external.test/custom",
				api: "openai-completions",
				externalExtension: [1, 2, 3],
				models: [{ id: "external-model", externalModelField: "keep" }],
			},
		},
	};
}

test("Model 保存只替换目标节点并保留顺序与未知字段", () => {
	const source = createSource();
	const untouchedBefore = structuredClone(source.providers.managed!.models![0]);
	const externalBefore = structuredClone(source.providers.external);
	const state = createState(createProvider([
		createModel("untouched"),
		createModel("edited", "After"),
	]));

	const next = buildModelsDocumentWithSynchronizedModel(state, source, "managed", "edited");

	assert.deepEqual(next.providers.managed!.models![0], untouchedBefore);
	assert.equal(next.providers.managed!.models![1]!.name, "After");
	assert.equal(next.providers.managed!.models![1]!.modelExtension, "keep-model");
	assert.equal(next.providers.managed!.providerExtension, "keep-provider");
	assert.deepEqual(next.providers.external, externalBefore);
});

test("Model 重命名保留原节点未知字段且不移动列表位置", () => {
	const source = createSource();
	const renamedSource = renameModelInDoc(source, "managed", "edited", "renamed");
	const state = createState(createProvider([
		createModel("untouched"),
		createModel("renamed", "Renamed"),
	]));

	const next = buildModelsDocumentWithSynchronizedModel(
		state,
		renamedSource,
		"managed",
		"renamed",
		"edited",
	);

	assert.deepEqual(next.providers.managed!.models!.map((model) => model.id), ["untouched", "renamed"]);
	assert.equal(next.providers.managed!.models![1]!.modelExtension, "keep-model");
	assert.equal(next.providers.managed!.models![1]!.name, "Renamed");
});

test("Model 重命名清除旧档位限制并恢复完整同名档位", () => {
	const existing: StoredModel = {
		...createModel("edited"),
		reasoning: true,
		thinkingLevelMap: { high: "custom-high", xhigh: null },
	};
	const provider = createProvider([existing]);
	const draft = createModelDraftFromStoredModel("managed", provider, existing);
	draft.modelId = "renamed";

	const renamed = buildModelFromDraft(existing, draft, provider.compat);
	assert.deepEqual(renamed.thinkingLevelMap, {
		minimal: "minimal",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: "max",
	});
});

test("Google 模型读取、编辑和保存时清除旧档位限制", async () => {
	const source: ModelsJsonDocument = {
		providers: {
			managed: {
				piModelManager: { managed: true },
				api: "google-generative-ai",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta",
				models: [{ ...createModel("edited"), reasoning: true, thinkingLevelMap: { minimal: null, high: "medium", xhigh: "xhigh" } }],
			},
		},
	};
	const metadata = createEmptyMetadata();
	metadata.managedProviderIds = ["managed"];
	const expected = { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
	const state = await buildStateDocumentFromModelsJson(source, metadata);
	const provider = state.providers.managed!;
	const existing = provider.models[0]!;
	assert.deepEqual(existing.thinkingLevelMap, expected);

	const draft = createModelDraftFromStoredModel("managed", provider, existing);
	draft.modelName = "Edited";
	provider.models[0] = buildModelFromDraft(existing, draft, provider.compat);
	const saved = buildModelsDocumentWithSynchronizedModel(state, source, "managed", "edited");
	assert.deepEqual(saved.providers.managed!.models![0]!.thinkingLevelMap, expected);
	const reloaded = await buildStateDocumentFromModelsJson(JSON.parse(JSON.stringify(saved)), metadata);
	assert.deepEqual(reloaded.providers.managed!.models[0]!.thinkingLevelMap, expected);
});

test("所有 API 与模型 ID 都开放完整同名档位并忽略存量限制", async () => {
	const { normalizeThinkingLevelMap } = await import("../presets/thinking.ts");
	const expected = { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
	const metadata = createEmptyMetadata();
	metadata.managedProviderIds = ["managed"];
	const apiKinds = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
	for (const api of apiKinds) {
		const baseUrl = api === "google-generative-ai" ? "https://gateway.invalid/v1beta" : "https://gateway.invalid/v1";
		for (const id of ["gpt-5", "gemini-2.5-flash", "custom-model"]) {
			const source: ModelsJsonDocument = { providers: { managed: {
				api, baseUrl, piModelManager: { managed: true },
				models: [{ ...createModel(id), reasoning: true, thinkingLevelMap: { minimal: null, high: "medium", xhigh: null, max: null } }],
			} } };
			const state = await buildStateDocumentFromModelsJson(source, metadata);
			assert.deepEqual(state.providers.managed!.models[0]!.thinkingLevelMap, expected, `${api}/${id}`);
		}
	}
	assert.equal(normalizeThinkingLevelMap(false), undefined);
});

test("Model 删除只删除目标节点，最后一个 Model 删除后保留 Provider", () => {
	const source = createSource();
	const stateWithProvider = createState(createProvider([createModel("untouched")]));
	const withOneModel = buildModelsDocumentWithoutModel(stateWithProvider, source, "managed", "edited");
	assert.deepEqual(withOneModel.providers.managed!.models, [source.providers.managed!.models![0]]);
	assert.ok(withOneModel.providers.managed);

	const emptyState = createState(createProvider([]));
	const emptyProvider = buildModelsDocumentWithoutModel(emptyState, withOneModel, "managed", "untouched");
	assert.deepEqual(emptyProvider.providers.managed!.models, []);
	assert.equal(emptyProvider.providers.managed!.providerExtension, "keep-provider");
	assert.deepEqual(emptyProvider.providers.external, source.providers.external);
});

test("模型独有的连接与成本扩展在普通编辑后保真，支持 BOM 配置", async () => {
	const source: ModelsJsonDocument = JSON.parse(stripJsonNoise('\uFEFF' + JSON.stringify({ providers: { managed: {
		models: [{ id: "edited", api: "openai-responses", baseUrl: "https://fixture.test/v1",
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, imageOutput: 3,
				tiers: [{ inputTokensAbove: 1000, input: 2, output: 3, cacheRead: 0, cacheWrite: 0, extension: "keep" }] } }],
	} } })));
	const state = await buildStateDocumentFromModelsJson(source, createEmptyMetadata());
	const provider = state.providers.managed!;
	const draft = createModelDraftFromStoredModel("managed", provider, provider.models[0]!);
	draft.modelName = "Renamed display";
	const updated = upsertModelInDocument(state, draft, { replacedModelId: "edited" });
	const saved = buildModelsDocumentWithSynchronizedModel(updated, source, "managed", "edited");
	assert.equal(saved.providers.managed!.api, undefined);
	assert.equal(saved.providers.managed!.baseUrl, undefined);
	assert.equal(saved.providers.managed!.models![0]!.api, "openai-responses");
	assert.equal(saved.providers.managed!.models![0]!.baseUrl, "https://fixture.test/v1");
	assert.deepEqual(saved.providers.managed!.models![0]!.cost, source.providers.managed!.models![0]!.cost);
});

test("模型改名后从空文档重建也保留 Pi 原生限额、缓存、采样和图片价格", async () => {
	const native = {
		inputLimits: { maxRequestBytes: 8000000, images: { maxPerRequest: 3, resize: { maxWidth: 1600 } } },
		promptCache: { short: 300, long: 3600 },
		samplingParams: { temperature: 0, top_p: 0.95 },
		samplingParamsByThinkingLevel: { off: { temperature: 0.1 }, high: { temperature: 0.8 } },
	};
	const model = { ...createModel("before"), ...native, reasoning: true };
	model.cost.imageOutput = 3;
	const source: ModelsJsonDocument = { providers: { managed: {
		api: "openai-responses", baseUrl: "https://fixture.test/v1", piModelManager: { managed: true }, models: [model],
	} } };
	const metadata = createEmptyMetadata();
	metadata.managedProviderIds = ["managed"];
	const state = await buildStateDocumentFromModelsJson(source, metadata);
	const provider = state.providers.managed!;
	const draft = createModelDraftFromStoredModel("managed", provider, provider.models[0]!);
	draft.modelId = "after";
	const updated = upsertModelInDocument(state, draft, { replacedModelId: "before" });
	const rebuilt = buildSynchronizedModelsDocument(updated, { providers: {} }).providers.managed!.models![0]!;
	assert.equal(rebuilt.id, "after");
	assert.equal(rebuilt.cost?.imageOutput, 3);
	for (const [key, value] of Object.entries(native)) assert.deepEqual(rebuilt[key], value, key);
});

test("模型重命名同步覆盖项并拒绝覆盖目标已有配置", async () => {
	const source = createSource();
	source.providers.managed!.modelOverrides = { edited: { maxTokens: 1000 }, untouched: { name: "keep" } };
	const state = await buildStateDocumentFromModelsJson(source, createEmptyMetadata());
	const provider = state.providers.managed!;
	const draft = createModelDraftFromStoredModel("managed", provider, provider.models[1]!);
	draft.modelId = "renamed";
	const next = upsertModelInDocument(state, draft, { replacedModelId: "edited" });
	const raw = renameModelInDoc(source, "managed", "edited", "renamed");
	const expected = { renamed: { maxTokens: 1000 }, untouched: { name: "keep" } };
	assert.deepEqual(next.providers.managed!.modelOverrides, expected);
	assert.deepEqual(raw.providers.managed!.modelOverrides, expected);
	assert.ok(source.providers.managed!.modelOverrides.edited);
	source.providers.managed!.modelOverrides.renamed = { name: "existing override" };
	assert.throws(() => renameModelInDoc(source, "managed", "edited", "renamed"), /覆盖配置已存在/);
	delete source.providers.managed!.modelOverrides.edited;
	const noSourceOverride = await buildStateDocumentFromModelsJson(source, createEmptyMetadata());
	assert.throws(() => renameModelInDoc(source, "managed", "edited", "renamed"), /覆盖配置已存在/);
	for (const replacedModelId of ["edited", undefined]) {
		assert.throws(() => upsertModelInDocument(noSourceOverride, draft, { replacedModelId }), /覆盖配置已存在/);
	}
	const deleted = buildModelsDocumentWithoutModel(state, source, "managed", "untouched");
	assert.deepEqual(deleted.providers.managed!.modelOverrides, source.providers.managed!.modelOverrides);
});

test("Provider 级同步不改写未列入目标集合的原生 Provider", () => {
	const source = createSource();
	const externalBefore = structuredClone(source.providers.external);
	const state = createState(createProvider([
		createModel("untouched"),
		createModel("edited", "After"),
	]));

	const next = buildSynchronizedModelsDocument(state, source, [], ["managed"]);
	assert.deepEqual(next.providers.external, externalBefore);
});

test("同 ID 非对话模型在读取、编辑、改名、删除与接入级同步后完整保留", async () => {
	const imageEntry = { id: "shared", type: "image", api: "openrouter-images", output: ["image"], keepImage: true };
	const classifierEntry = { id: "shared", type: "classifier", api: "typesafe-system-one", keepClassifier: 1 };
	const source: ModelsJsonDocument = {
		providers: {
			mixed: {
				api: "openai-responses",
				baseUrl: "https://mixed.test/v1",
				apiKey: "fixture-key",
				piModelManager: { managed: true },
				models: [
					imageEntry,
					{ id: "shared", name: "Chat Before", keepChat: "yes" },
					classifierEntry,
				],
			},
		},
	};
	const metadata = createEmptyMetadata();
	metadata.managedProviderIds = ["mixed"];

	const state = await buildStateDocumentFromModelsJson(source, metadata);
	const provider = state.providers.mixed!;
	assert.deepEqual(provider.models.map((m) => m.id), ["shared"]);
	assert.equal(provider.nonChatModelCount, 2);

	const providerDraft = createProviderDraftFromStored("mixed", provider);
	providerDraft.baseUrl = "https://changed.test/v1";
	assert.match(getProviderChangeWarnings(provider, providerDraft).join("\n"), /3/);

	const renamedDoc = renameModelInDoc(source, "mixed", "shared", "chat-renamed");
	assert.deepEqual(renamedDoc.providers.mixed!.models![0], imageEntry);
	assert.equal(renamedDoc.providers.mixed!.models![1]!.id, "chat-renamed");
	assert.deepEqual(renamedDoc.providers.mixed!.models![2], classifierEntry);

	const modelDraft = createModelDraftFromStoredModel("mixed", provider, provider.models[0]!);
	modelDraft.modelId = "chat-renamed";
	modelDraft.modelName = "Chat After";
	const updatedState = upsertModelInDocument(state, modelDraft, { replacedModelId: "shared" });

	const targeted = buildModelsDocumentWithSynchronizedModel(updatedState, renamedDoc, "mixed", "chat-renamed", "shared");
	assert.deepEqual(targeted.providers.mixed!.models![0], imageEntry);
	assert.equal(targeted.providers.mixed!.models![1]!.name, "Chat After");
	assert.equal(targeted.providers.mixed!.models![1]!.keepChat, "yes");
	assert.deepEqual(targeted.providers.mixed!.models![2], classifierEntry);

	const providerSynced = buildSynchronizedModelsDocument(updatedState, renamedDoc, [], ["mixed"]);
	assert.deepEqual(providerSynced.providers.mixed!.models![0], imageEntry);
	assert.equal(providerSynced.providers.mixed!.models![1]!.id, "chat-renamed");
	assert.deepEqual(providerSynced.providers.mixed!.models![2], classifierEntry);

	const emptyChatState = createState(createProvider([]));
	emptyChatState.providers.mixed = { ...provider, models: [] };
	delete emptyChatState.providers.managed;
	emptyChatState.managedProviderIds = ["mixed"];
	const afterDelete = buildModelsDocumentWithoutModel(emptyChatState, source, "mixed", "shared");
	assert.deepEqual(afterDelete.providers.mixed!.models, [imageEntry, classifierEntry]);
	assert.equal(afterDelete.providers.mixed!.api, "openai-responses");
	assert.equal(afterDelete.providers.mixed!.baseUrl, "https://mixed.test/v1");
});
