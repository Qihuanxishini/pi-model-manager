import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getBuiltinProviderDefaults, getBuiltinProviderIds, isBuiltinProviderId } from "../builtin-model-catalog.ts";
import { createEmptyMetadata } from "../state-metadata-store.ts";
import { createProviderDraft, validateProviderDraft } from "../state-document.ts";
import { buildStateDocumentFromModelsJson } from "../state-store.ts";
import { reconcileProvider, unregisterManagedProvider } from "../provider-registrar.ts";
import type { StateDocument } from "../types.ts";

const realRuntime = process.env.PI_MODEL_MANAGER_REAL_RUNTIME === "1";

test("真实 Pi：完整接入目录保护仅有分类器的接入，聊天默认值仍来自聊天模型", { skip: !realRuntime, timeout: 15_000 }, async () => {
	const runtime = await ModelRuntime.create({
		credentials: { async read() {}, async list() { return []; }, async modify() {}, async delete() {} },
		modelsPath: null,
		allowModelNetwork: false,
	});
	assert.ok(runtime.getProvider("typesafe"));
	assert.equal(runtime.getModels("typesafe").length, 0);
	const ids = await getBuiltinProviderIds();
	assert.deepEqual(ids, new Set(runtime.getProviders().map((provider) => provider.id)));
	assert.equal(await isBuiltinProviderId("typesafe"), true);
	assert.equal(await getBuiltinProviderDefaults("typesafe"), undefined);
	const chatModel = runtime.getModels("anthropic")[0]!;
	assert.ok(chatModel);
	assert.deepEqual(await getBuiltinProviderDefaults("anthropic"), { api: chatModel.api, baseUrl: chatModel.baseUrl });
	assert.equal(await isBuiltinProviderId("catalog-fixture"), false);

	const state: StateDocument = { version: 2, providers: {}, managedProviderIds: [], requestHeaderProfiles: {} };
	const draft = createProviderDraft();
	draft.providerId = "catalog-fixture";
	assert.deepEqual(validateProviderDraft(draft, state, ids), []);
	draft.providerId = "typesafe";
	assert.equal(validateProviderDraft(draft, state, ids).length, 1);

	await reconcileProvider({
		registerProvider() { assert.fail("内置接入不应被动态注册覆盖"); },
		unregisterProvider() { assert.fail("内置接入不应被注销"); },
	} as any, "typesafe", {
		name: "Catalog fixture", api: "openai-responses", baseUrl: "https://gateway.invalid/v1",
		managed: true, clientHeaderProfile: "disabled", models: [{ id: "fixture" }],
	});
});

test("真实 Pi：混合接入只注册对话模型，宿主仍可按类型找到同 ID 分类器与生图模型", { skip: !realRuntime, timeout: 15_000 }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-mm-mixed-"));
	const modelsPath = join(dir, "models.json");
	const doc = {
		providers: {
			"mixed-fixture": {
				name: "Mixed Fixture",
				api: "openai-responses",
				baseUrl: "https://mixed.invalid/v1",
				apiKey: "fixture-key",
				piModelManager: { managed: true },
				models: [
					{ id: "shared", name: "Shared Chat" },
					{ id: "shared", type: "classifier", api: "typesafe-system-one", name: "Shared Classifier", contextWindow: 32_768 },
					{ id: "shared", type: "image", api: "openrouter-images", name: "Shared Image", output: ["image"] },
				],
			},
		},
	};
	await writeFile(modelsPath, JSON.stringify(doc, null, 2), "utf8");
	let registeredProvider: any;
	const fakePi = {
		registerProvider(provider: any) { registeredProvider = provider; runtime.registerNativeProvider(provider); },
		unregisterProvider(id: string) { runtime.unregisterProvider(id); },
	} as any;
	const runtime = await ModelRuntime.create({
		credentials: { async read() {}, async list() { return []; }, async modify() {}, async delete() {} },
		modelsPath,
		allowModelNetwork: false,
	});
	try {
		const metadata = createEmptyMetadata();
		metadata.managedProviderIds = ["mixed-fixture"];
		const state = await buildStateDocumentFromModelsJson(doc, metadata);
		const provider = state.providers["mixed-fixture"]!;
		assert.equal(provider.models.length, 1);
		assert.equal(provider.nonChatModelCount, 2);

		await reconcileProvider(fakePi, "mixed-fixture", provider);
		assert.ok(registeredProvider);
		assert.deepEqual(registeredProvider.getModels().map((m: any) => m.id), ["shared"]);
		assert.equal(runtime.getError(), undefined);

		const chat = runtime.getModelOfType("chat", "mixed-fixture", "shared");
		const classifier = runtime.getModelOfType("classifier", "mixed-fixture", "shared");
		const image = runtime.getModelOfType("image", "mixed-fixture", "shared");
		assert.equal(chat?.api, "openai-responses");
		assert.equal(classifier?.type, "classifier");
		assert.equal(classifier?.api, "typesafe-system-one");
		assert.equal(image?.type, "image");
		assert.equal(image?.api, "openrouter-images");
	} finally {
		unregisterManagedProvider(fakePi, "mixed-fixture");
		await rm(dir, { recursive: true, force: true });
	}
});
