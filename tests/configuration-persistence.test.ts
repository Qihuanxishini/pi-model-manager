import assert from "node:assert/strict";
import fs, { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";

const agentDir = join(tmpdir(), `pi-model-manager-persistence-${process.pid}`);
process.env.PI_CODING_AGENT_DIR = agentDir;

const { hashTextContent } = await import("../file-snapshot.ts");
const {
	persistManagedConfiguration,
	persistModelConfiguration,
	recoverPendingConfigurationTransaction,
	syncManagedThinkingMaps,
} = await import("../configuration-persistence.ts");
const { STATE_DIR, STATE_PATH } = await import("../state-metadata-store.ts");
const { MODELS_JSON_PATH } = await import("../models-json-manager.ts");
const { readState, readConfigurationSnapshot } = await import("../state-store.ts");

const transactionPath = join(STATE_DIR, "config-transaction.json");

beforeEach(async () => {
	await rm(agentDir, { recursive: true, force: true });
	await mkdir(STATE_DIR, { recursive: true });
});

after(async () => {
	await rm(agentDir, { recursive: true, force: true });
});

const modelRegistry = {
	async refresh() { return { aborted: false, errors: new Map() }; },
	getError: () => undefined,
};

function jsonSource(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

function transition(oldSource: string, targetSource: string) {
	return {
		oldSource,
		oldHash: hashTextContent(oldSource),
		targetSource,
		targetHash: hashTextContent(targetSource),
	};
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

test("配置已就绪且无事务时，启动恢复和档位检查不获取写锁", async (t) => {
	const modelsSource = jsonSource({ providers: { managed: {
		api: "openai-responses", baseUrl: "https://fixture.test/v1", piModelManager: { managed: true }, models: [{ id: "ready" }],
	} } });
	const metadataSource = jsonSource({ version: 6, managedProviderIds: ["managed"], providers: {},
		models: {}, requestHeaderProfiles: {} });
	await writeFile(MODELS_JSON_PATH, modelsSource);
	await writeFile(STATE_PATH, metadataSource);
	const originalMkdir = fs.mkdir;
	const mkdirMock = t.mock.method(fs, "mkdir", (...args: Parameters<typeof fs.mkdir>) => {
		assert.notEqual(args[0], join(STATE_DIR, "config.lock"), "只读启动不应尝试获取配置写锁");
		return originalMkdir(...args);
	});
	syncBuiltinESMExports();
	t.after(() => { mkdirMock.mock.restore(); syncBuiltinESMExports(); });

	assert.equal(await recoverPendingConfigurationTransaction(), false);
	assert.equal(await syncManagedThinkingMaps(), false);
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), modelsSource);
	assert.equal(await readFile(STATE_PATH, "utf8"), metadataSource);
	assert.equal(await pathExists(transactionPath), false);
});

test("只读档位检查期间出现事务时，回到锁内恢复并按最新配置判定", async (t) => {
	const models = (id: string) => jsonSource({ providers: { managed: {
		api: "openai-responses", baseUrl: "https://fixture.test/v1", piModelManager: { managed: true }, models: [{ id }],
	} } });
	const metadata = (_id: string) => jsonSource({ version: 6, managedProviderIds: ["managed"], providers: {},
		models: {}, requestHeaderProfiles: {} });
	const oldModels = models("old");
	const targetModels = models("new");
	const oldState = metadata("old");
	const targetState = metadata("new");
	await writeFile(MODELS_JSON_PATH, oldModels);
	await writeFile(STATE_PATH, oldState);
	const originalReadFile = fs.readFile;
	let modelReads = 0;
	let interrupted = false;
	const readFileMock = t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
		if (args[0] === MODELS_JSON_PATH && ++modelReads === 2) {
			await writeFile(transactionPath, jsonSource({ version: 1, createdAt: new Date().toISOString(),
				modelsJson: transition(oldModels, targetModels), metadataState: transition(oldState, targetState) }));
			await writeFile(MODELS_JSON_PATH, targetModels);
			interrupted = true;
		}
		return originalReadFile(...args);
	});
	syncBuiltinESMExports();
	t.after(() => { readFileMock.mock.restore(); syncBuiltinESMExports(); });

	assert.equal(await syncManagedThinkingMaps(), false);
	assert.equal(interrupted, true, "必须覆盖快路径读取后的并发变化窗口");
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), targetModels);
	assert.equal(await readFile(STATE_PATH, "utf8"), targetState);
	assert.equal(await pathExists(transactionPath), false);
});

test("存量受管理档位在注册前持久化修正且再次启动不重写", async () => {
	const model = { id: "m", reasoning: true, thinkingLevelMap: { high: "medium", max: null } };
	const managed = { api: "openai-responses", baseUrl: "https://fixture.test/v1", piModelManager: { managed: true },
		models: [model], modelOverrides: { m: { thinkingLevelMap: { xhigh: null }, maxTokens: 1000 } } };
	const external = { ...managed, piModelManager: undefined };
	await writeFile(MODELS_JSON_PATH, jsonSource({ providers: { managed, external } }));
	await writeFile(STATE_PATH, jsonSource({ version: 6, managedProviderIds: ["managed"], providers: {}, models: {}, requestHeaderProfiles: {} }));
	assert.equal(await syncManagedThinkingMaps(), true);
	const first = await readFile(MODELS_JSON_PATH, "utf8");
	const saved = JSON.parse(first);
	const expected = { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
	assert.deepEqual(saved.providers.managed.models[0].thinkingLevelMap, expected);
	assert.deepEqual(saved.providers.managed.modelOverrides.m, { thinkingLevelMap: expected, maxTokens: 1000 });
	assert.deepEqual(saved.providers.external, JSON.parse(JSON.stringify(external)));
	assert.equal(await syncManagedThinkingMaps(), false);
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), first);
});

test("保存仅刷新本地目录，返回错误与取消不能伪装为完全成功", async () => {
	const ctx = { modelRegistry: {
		refresh: async (options: unknown) => {
			assert.deepEqual(options, { allowNetwork: false });
			return { aborted: true, errors: new Map([["fixture", new Error("refresh fixture error")]]) };
		},
		getError: () => "config fixture error",
	} } as any;
	const result = await persistManagedConfiguration(ctx, (document) => ({ document, changedProviderIds: [], removedProviderIds: [] }));
	assert.equal(result.warnings.length, 1);
	assert.match(result.warnings[0]!, /refresh fixture error/);
	assert.match(result.warnings[0]!, /config fixture error/);
	assert.match(result.warnings[0]!, /刷新已取消/);
	assert.equal(await pathExists(transactionPath), false);
});

test("未完成双文件事务会补齐旧版本一端并删除意图文件", async () => {
	const oldModels = jsonSource({ providers: { managed: { models: [{ id: "old" }] } } });
	const targetModels = jsonSource({ providers: { managed: { models: [{ id: "new" }] } } });
	const oldState = jsonSource({ version: 6, managedProviderIds: [], providers: {}, models: {}, requestHeaderProfiles: {} });
	const targetState = jsonSource({ version: 6, managedProviderIds: ["managed"], providers: {}, models: {}, requestHeaderProfiles: {} });
	const journal = {
		version: 1,
		createdAt: new Date().toISOString(),
		modelsJson: transition(oldModels, targetModels),
		metadataState: transition(oldState, targetState),
	};
	await writeFile(MODELS_JSON_PATH, targetModels, "utf8");
	await writeFile(STATE_PATH, oldState, "utf8");
	await writeFile(transactionPath, jsonSource(journal), "utf8");

	await assert.rejects(readState(), /正在事务更新/);
	assert.equal(await recoverPendingConfigurationTransaction(), true);
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), targetModels);
	assert.equal(await readFile(STATE_PATH, "utf8"), targetState);
	assert.equal(await pathExists(transactionPath), false);
});

test("恢复遇到事务外部内容时不覆盖任一文件并保留意图", async () => {
	const expectedOldModels = jsonSource({ providers: {} });
	const externalModels = jsonSource({ providers: { external: { models: [{ id: "external" }] } } });
	const targetModels = jsonSource({ providers: { managed: { models: [{ id: "new" }] } } });
	const oldState = jsonSource({ version: 6, managedProviderIds: [], providers: {}, models: {}, requestHeaderProfiles: {} });
	const targetState = jsonSource({ version: 6, managedProviderIds: ["managed"], providers: {}, models: {}, requestHeaderProfiles: {} });
	const journal = {
		version: 1,
		createdAt: new Date().toISOString(),
		modelsJson: transition(expectedOldModels, targetModels),
		metadataState: transition(oldState, targetState),
	};
	await writeFile(MODELS_JSON_PATH, externalModels, "utf8");
	await writeFile(STATE_PATH, oldState, "utf8");
	await writeFile(transactionPath, jsonSource(journal), "utf8");

	await assert.rejects(recoverPendingConfigurationTransaction(), /既不是事务旧版本，也不是目标版本/);
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), externalModels);
	assert.equal(await readFile(STATE_PATH, "utf8"), oldState);
	assert.equal(await pathExists(transactionPath), true);
});

test("真实 Model 持久化事务只更新目标节点并刷新 registry", async () => {
	const untouchedModel = { id: "untouched", untouchedExtension: { preserve: true } };
	const models = {
		rootExtension: "preserve-root",
		providers: {
			managed: {
				name: "Managed",
				piModelManager: { managed: true },
				api: "openai-responses",
				baseUrl: "https://example.test/v1",
				providerExtension: "preserve-provider",
				models: [
					untouchedModel,
					{ id: "edited", name: "Before", editedExtension: "preserve-model" },
				],
			},
			external: {
				api: "openai-completions",
				baseUrl: "https://external.test/custom",
				externalExtension: true,
				models: [{ id: "external", headers: { "x-native": "keep" } }],
			},
		},
	};
	const metadata = {
		version: 6,
		managedProviderIds: ["managed"],
		providers: {},
		models: {},
		requestHeaderProfiles: {},
	};
	await writeFile(MODELS_JSON_PATH, jsonSource(models), "utf8");
	await writeFile(STATE_PATH, jsonSource(metadata), "utf8");

	let refreshCount = 0;
	const ctx = {
		modelRegistry: {
			refresh: async () => {
				refreshCount += 1;
				return modelRegistry.refresh();
			},
			getError: modelRegistry.getError,
		},
	} as any;
	await persistModelConfiguration(ctx, (latest) => {
		assert.equal(latest.providers.managed!.managed, true);
		assert.equal(latest.providers.external!.managed, false);
		const document = structuredClone(latest);
		const edited = document.providers.managed!.models.find((model) => model.id === "edited")!;
		edited.name = "After";
		return { document, changedProviderIds: ["managed"], removedProviderIds: [] };
	}, "managed", "edited");

	const saved = JSON.parse(await readFile(MODELS_JSON_PATH, "utf8"));
	assert.deepEqual(saved.providers.managed.models[0], untouchedModel);
	assert.equal(saved.providers.managed.models[1].name, "After");
	assert.equal(saved.providers.managed.models[1].editedExtension, "preserve-model");
	assert.equal(saved.providers.managed.piModelManager.managed, true);
	assert.deepEqual(saved.providers.external, models.providers.external);
	assert.equal(saved.rootExtension, "preserve-root");
	assert.equal(refreshCount, 1);
	assert.equal(await pathExists(transactionPath), false);
});

test("仅保存 Metadata 时保持 models.json 原始文本不变", async () => {
	const modelsSource = '{"providers":{"external":{"api":"openai-completions","baseUrl":"https://external.test/v1","models":[{"id":"external"}]}}}\n\n';
	const metadata = {
		version: 6,
		managedProviderIds: [],
		providers: {},
		models: {},
		requestHeaderProfiles: {},
	};
	await writeFile(MODELS_JSON_PATH, modelsSource, "utf8");
	await writeFile(STATE_PATH, jsonSource(metadata), "utf8");
	const ctx = { modelRegistry } as any;

	await persistManagedConfiguration(ctx, (latest) => {
		const document = structuredClone(latest);
		document.requestHeaderProfiles.example = { name: "Example", headers: { "x-client": "test" } };
		return { document, changedProviderIds: [], removedProviderIds: [] };
	});

	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), modelsSource);
});

test("旧版配置在读取、启动同步和保存时均拒绝处理，保留双文件原文", async () => {
	const models = jsonSource({ providers: { managed: {
		api: "openai-responses", baseUrl: "https://fixture.test", piModelManager: { managed: true },
		models: [{ id: "old", reasoning: true, thinkingLevelMap: { high: "medium" } }],
	} } });
	await writeFile(MODELS_JSON_PATH, models);
	const ctx = { modelRegistry: { async refresh() { assert.fail("拒写不得刷新 registry"); } } } as any;
	for (const version of [1, 2, 3, 4, 5]) {
		const metadata = jsonSource({ version, managedProviderIds: ["managed"], providers: {}, models: {}, requestHeaderProfiles: {} });
		await writeFile(STATE_PATH, metadata);
		await assert.rejects(readState(), /仅支持 v6/);
		await assert.rejects(syncManagedThinkingMaps(), /仅支持 v6/);
		await assert.rejects(persistManagedConfiguration(ctx, () => assert.fail("旧版配置不得进入 mutation")), /仅支持 v6/);
		assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), models);
		assert.equal(await readFile(STATE_PATH, "utf8"), metadata);
		assert.equal(await pathExists(transactionPath), false);
	}
});

test("atomicWriteText 显式传入 SECURE_FILE_MODE 时配置文件落地 0o600", async () => {
	const { atomicWriteText, SECURE_FILE_MODE } = await import("../atomic-write.ts");
	assert.equal(SECURE_FILE_MODE, 0o600);
	const testFile = join(agentDir, "secure-test.json");
	await atomicWriteText(testFile, '{"secure":true}', SECURE_FILE_MODE);
	const content = await readFile(testFile, "utf8");
	assert.equal(content, '{"secure":true}');
	if (process.platform === "win32") return;
	assert.equal((await stat(testFile)).mode & 0o777, 0o600);
});

test("atomicWriteText 未传 mode 时不强制权限，共享配置文件保持默认 umask", async () => {
	const { atomicWriteText } = await import("../atomic-write.ts");
	const testFile = join(agentDir, "shared-test.json");
	const controlFile = join(agentDir, "shared-control.json");
	await atomicWriteText(testFile, "{}");
	await writeFile(controlFile, "{}", "utf8");
	if (process.platform === "win32") return;
	const [testStats, controlStats] = await Promise.all([stat(testFile), stat(controlFile)]);
	assert.equal(testStats.mode & 0o777, controlStats.mode & 0o777);
});

test("内置 Codex 只在运行时派生，保存保留显式头且不复制接入头", async () => {
	const { getClientHeadersForProfile } = await import("../presets/client-headers.ts");
	const explicitVersion = getClientHeadersForProfile("codex-cli", "openai-responses", {})!.version!;
	await writeFile(MODELS_JSON_PATH, jsonSource({ providers: { codex: {
		api: "openai-responses", baseUrl: "https://fixture.test/v1", piModelManager: { managed: true },
		models: [{ id: "provider-ua" }, { id: "model-ua" }, { id: "explicit-version" }],
	} } }));
	await writeFile(STATE_PATH, jsonSource({ version: 6, managedProviderIds: ["codex"], providers: {}, models: {}, requestHeaderProfiles: {} }));
	const ctx = { modelRegistry } as any;
	await persistManagedConfiguration(ctx, (latest) => {
		const document = structuredClone(latest);
		const provider = document.providers.codex!;
		provider.headers = { "User-Agent": "codex_exec/0.166.0" };
		provider.models[1]!.headers = { "user-agent": "codex-tui/0.167.0" };
		provider.models[2]!.headers = { Version: explicitVersion };
		return { document, changedProviderIds: ["codex"], removedProviderIds: [] };
	});
	const reloaded = (await readState()).providers.codex!;
	assert.equal(reloaded.models[0]!.headers, undefined);
	assert.deepEqual(reloaded.models[1]!.headers, { "user-agent": "codex-tui/0.167.0" });
	assert.deepEqual(reloaded.models[2]!.headers, { version: explicitVersion });
	await persistManagedConfiguration(ctx, (latest) => {
		const document = structuredClone(latest);
		document.providers.codex!.headers = { "user-agent": "codex_exec/0.168.0" };
		document.providers.codex!.models[1]!.headers = { "user-agent": "codex-tui/0.169.0" };
		return { document, changedProviderIds: ["codex"], removedProviderIds: [] };
	});
	const raw = JSON.parse(await readFile(MODELS_JSON_PATH, "utf8")).providers.codex.models;
	assert.equal(raw[0].headers, undefined);
	assert.deepEqual(raw[1].headers, { "user-agent": "codex-tui/0.169.0" });
	assert.deepEqual(raw[2].headers, { version: explicitVersion });
	const { buildModelRequestHeaders } = await import("../model-request-headers.ts");
	const stored = (await readState()).providers.codex!;
	assert.equal(buildModelRequestHeaders(stored, stored.models[0]!, {})!.version, "0.168.0");
	assert.equal(buildModelRequestHeaders(stored, stored.models[1]!, {})!.originator, "codex-tui");
	await persistManagedConfiguration(ctx, (latest) => {
		const document = structuredClone(latest);
		document.providers.codex!.clientHeaderProfile = "disabled";
		return { document, changedProviderIds: ["codex"], removedProviderIds: [] };
	});
	const disabled = JSON.parse(await readFile(MODELS_JSON_PATH, "utf8")).providers.codex.models;
	assert.equal(disabled[0].headers, undefined);
	assert.deepEqual(disabled[1].headers, { "user-agent": "codex-tui/0.169.0" });
	assert.equal(disabled[2].headers.version, explicitVersion);
});

test("同名原生接入没有接管标记时，不继承旧 Fast 档位，重新接管也不恢复", async () => {
	const { createModelDraftFromStoredModel, createProviderDraftFromStored, upsertProviderInDocument, validateModelDraft } = await import("../state-document.ts");
	await writeFile(MODELS_JSON_PATH, jsonSource({ providers: { reused: {
		api: "anthropic-messages", baseUrl: "https://fixture.test", models: [{ id: "m", api: "openai-responses" }],
	} } }));
	await writeFile(STATE_PATH, jsonSource({ version: 6, managedProviderIds: ["reused"], models: { "reused/m": { openAIServiceTier: "ultrafast" } } }));
	const state = await readState();
	const provider = state.providers.reused!;
	assert.equal(provider.managed, false);
	assert.equal(provider.models[0]!.openAIServiceTier, undefined);
	const draft = createModelDraftFromStoredModel("reused", provider, provider.models[0]!);
	draft.modelName = "Renamed";
	assert.deepEqual(validateModelDraft(draft, state, "m"), []);

	const connection = createProviderDraftFromStored("reused", provider);
	await persistManagedConfiguration({ modelRegistry } as any, (latest) => ({
		document: upsertProviderInDocument(latest, "reused", connection), changedProviderIds: ["reused"], removedProviderIds: [],
	}));
	const reloaded = (await readState()).providers.reused!;
	assert.equal(reloaded.managed, true);
	assert.equal(reloaded.models[0]!.api, "openai-responses");
	assert.equal(reloaded.models[0]!.openAIServiceTier, undefined);
});

test("定点保存保留自定义头来源和用户显式头，更新方案不遗留旧值", async () => {
	const oldHeaders = { "x-client": "old", "x-retired": "remove" };
	const models = [
		{ id: "generated", headers: { ...oldHeaders, "x-user-header": "keep" } },
		{ id: "edited", headers: { ...oldHeaders, "x-retired": "user-value" } },
	];
	const providers = {
		custom: { api: "openai-responses", baseUrl: "https://fixture.test/v1", piModelManager: { managed: true }, models },
		native: { api: "openai-responses", baseUrl: "https://fixture.test/v1", models: [{ id: "native", headers: oldHeaders }] },
	};
	await writeFile(MODELS_JSON_PATH, jsonSource({ providers }));
	await writeFile(STATE_PATH, jsonSource({ version: 6, managedProviderIds: ["custom"],
		providers: { custom: { clientHeaderProfile: "custom", requestHeaderProfileId: "own" } },
		models: Object.fromEntries(models.map(({ id }) => [`custom/${id}`, { generatedClientHeaders: oldHeaders }])),
		requestHeaderProfiles: { own: { name: "Own", headers: oldHeaders } },
	}));
	const ctx = { modelRegistry } as any;
	await persistModelConfiguration(ctx, (latest) => {
		latest.providers.custom!.models[0]!.name = "Edited";
		return { document: latest, changedProviderIds: ["custom"], removedProviderIds: [] };
	}, "custom", "generated");
	const metadata = JSON.parse(await readFile(STATE_PATH, "utf8"));
	assert.deepEqual(metadata.models["custom/generated"].generatedClientHeaders, oldHeaders);
	assert.deepEqual(metadata.models["custom/edited"].generatedClientHeaders, { "x-client": "old" });
	await persistManagedConfiguration(ctx, (latest) => {
		latest.requestHeaderProfiles.own!.headers = { "x-client": "new" };
		return { document: latest, changedProviderIds: ["custom"], removedProviderIds: [] };
	});
	const saved = JSON.parse(await readFile(MODELS_JSON_PATH, "utf8"));
	assert.deepEqual(saved.providers.custom.models[0].headers, { "x-client": "new", "x-user-header": "keep" });
	assert.deepEqual(saved.providers.custom.models[1].headers, { "x-client": "new", "x-retired": "user-value" });
	assert.deepEqual(saved.providers.native, providers.native);
});

test("自定义方案只恢复仍被覆盖的原生头，同值也保留，手改与删除优先", async () => {
	const ctx = { modelRegistry } as any;
	const headers = { "X-Test": "$NATIVE_ROUTE", "X-Same": "same", "X-Edit": "original", "X-Delete": "original" };
	const models = [{ id: "m", headers }, { id: "other" }];
	await writeFile(MODELS_JSON_PATH, jsonSource({ providers: { demo: {
		api: "openai-responses", baseUrl: "https://fixture.test/v1", piModelManager: { managed: true }, models,
	} } }));
	await writeFile(STATE_PATH, jsonSource({ version: 6, managedProviderIds: ["demo"] }));
	await persistManagedConfiguration(ctx, (document) => {
		Object.assign(document.providers.demo!, { clientHeaderProfile: "custom", requestHeaderProfileId: "sample" });
		document.requestHeaderProfiles.sample = { name: "Sample", headers: { "x-test": "active", "x-same": "same", "x-edit": "active", "x-delete": "active" } };
		return { document, changedProviderIds: ["demo"], removedProviderIds: [] };
	});
	const raw = JSON.parse(await readFile(MODELS_JSON_PATH, "utf8"));
	const active = raw.providers.demo.models[0].headers;
	assert.equal(active["x-test"], "active");
	active["x-edit"] = "edited";
	delete active["x-delete"];
	await writeFile(MODELS_JSON_PATH, jsonSource(raw));
	await persistModelConfiguration(ctx, (document) => ({ document, changedProviderIds: ["demo"], removedProviderIds: [] }), "demo", "other");
	const { deleteRequestHeaderProfileFromDocument } = await import("../state-document.ts");
	await persistManagedConfiguration(ctx, (latest) => ({
		document: deleteRequestHeaderProfileFromDocument(latest, "sample"), changedProviderIds: ["demo"], removedProviderIds: [],
	}));
	const saved = JSON.parse(await readFile(MODELS_JSON_PATH, "utf8")).providers.demo.models;
	assert.deepEqual(saved[0].headers, { "x-test": "$NATIVE_ROUTE", "x-same": "same", "x-edit": "edited" });
	assert.equal(saved[1].headers, undefined);
	assert.equal((await readFile(STATE_PATH, "utf8")).includes("$NATIVE_ROUTE"), false);
});

test("锁内拒绝旧草稿和已变化的删除范围，允许独立模型保存", async () => {
	const { createProviderDraftFromStored, createModelDraftFromStoredModel, createRequestHeaderProfileDraftFromStored } = await import("../state-document.ts");
	const { saveProviderConfiguration, saveModelConfiguration, deleteProviderConfiguration, deleteModelConfiguration } = await import("../model-mutations.ts");
	const { saveRequestHeaderProfileConfiguration, deleteRequestHeaderProfileConfiguration } = await import("../header-profile-mutations.ts");
	const ctx = { cwd: agentDir, isProjectTrusted: () => true, modelRegistry } as any;
	const pi = {} as any;
	const native = { api: "openai-completions", baseUrl: "https://one.test/v1", models: [{ id: "a" }, { id: "b" }] };
	const models = { providers: { fixture: native, other: { ...native, piModelManager: { managed: true } } } };
	const metadata = { version: 6, managedProviderIds: ["other"], requestHeaderProfiles: { own: { name: "Own", headers: { "x-test": "v1" } } } };
	await writeFile(MODELS_JSON_PATH, jsonSource(models));
	await writeFile(STATE_PATH, jsonSource(metadata));
	const confirmed = await readConfigurationSnapshot();
	const baseline = confirmed.document;
	const provider = baseline.providers.fixture!;
	const connection = { ...createProviderDraftFromStored("fixture", provider), providerName: "Draft" };
	const profile = createRequestHeaderProfileDraftFromStored("own", baseline.requestHeaderProfiles.own!);
	const [a, b] = provider.models.map((m) => createModelDraftFromStoredModel("fixture", provider, m));
	const conflict = /目标配置已在其他地方更改/;
	native.baseUrl = "https://two.test/v1";
	await writeFile(MODELS_JSON_PATH, jsonSource(models));
	await assert.rejects(saveProviderConfiguration(pi, ctx, connection, "fixture", baseline), conflict);
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), jsonSource(models));
	native.baseUrl = provider.baseUrl;
	native.models.push({ id: "added" });
	await writeFile(MODELS_JSON_PATH, jsonSource(models));
	await assert.rejects(deleteProviderConfiguration(pi, ctx, "fixture", confirmed), conflict);
	Object.assign(native.models[0]!, { maxTokens: 1234 });
	await writeFile(MODELS_JSON_PATH, jsonSource(models));
	await assert.rejects(saveModelConfiguration(pi, ctx, a!, "a", baseline), conflict);
	await assert.rejects(deleteModelConfiguration(pi, ctx, "fixture", "a", confirmed), conflict);
	await writeFile(STATE_PATH, jsonSource({ ...metadata, providers: { other: { clientHeaderProfile: "custom", requestHeaderProfileId: "own" } } }));
	await assert.rejects(deleteRequestHeaderProfileConfiguration(pi, ctx, "own", baseline), conflict);
	metadata.requestHeaderProfiles.own.headers["x-test"] = "v2";
	await writeFile(STATE_PATH, jsonSource(metadata));
	await assert.rejects(saveRequestHeaderProfileConfiguration(pi, ctx, profile, "own", baseline), conflict);
	assert.equal(await readFile(STATE_PATH, "utf8"), jsonSource(metadata));
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), jsonSource(models));
	assert.equal(await pathExists(transactionPath), false);
	await saveModelConfiguration(pi, ctx, { ...b!, modelName: "Allowed" }, "b", baseline);
	const saved = (await readState()).providers.fixture!;
	assert.equal(saved.models[0]!.maxTokens, 1234);
	assert.equal(saved.models[1]!.name, "Allowed");
	assert.equal(saved.models[2]!.id, "added");
});

test("过期编辑器创建和重命名发生重名时，锁内拒绝且不覆盖双文件", async () => {
	const { createProviderDraft, createModelDraftForStoredProvider } = await import("../state-document.ts");
	const { saveProviderConfiguration, saveModelConfiguration } = await import("../model-mutations.ts");
	const { saveRequestHeaderProfileConfiguration } = await import("../header-profile-mutations.ts");
	const modelsSource = jsonSource({ providers: {
		taken: { api: "openai-responses", baseUrl: "https://fixture.test/v1", piModelManager: { managed: true }, models: [{ id: "kept" }, { id: "other" }] },
		source: { api: "openai-responses", baseUrl: "https://source.test/v1", piModelManager: { managed: true }, models: [{ id: "source-model" }] },
	} });
	const metadataSource = jsonSource({ version: 6, managedProviderIds: ["taken", "source"], providers: {}, models: {},
		requestHeaderProfiles: { taken: { name: "Kept", headers: { "x-tenant": "kept" } }, source: { name: "Source", headers: { "x-tenant": "source" } } } });
	await writeFile(MODELS_JSON_PATH, modelsSource);
	await writeFile(STATE_PATH, metadataSource);
	const latest = await readState();
	const providerDraft = { ...createProviderDraft(), providerId: "taken", providerName: "Must not overwrite" };
	const modelDraft = { ...createModelDraftForStoredProvider("taken", latest.providers.taken!), modelId: "kept", modelName: "Must not overwrite" };
	const ctx = { modelRegistry: { async refresh() { assert.fail("失败保存不得刷新 registry"); } } } as any;
	const pi = { registerProvider() { assert.fail("失败保存不得注册 provider"); } } as any;
	for (const oldId of [undefined, "source"]) {
		await assert.rejects(saveProviderConfiguration(pi, ctx, providerDraft, oldId, latest), /接入 ID 已存在/);
		await assert.rejects(saveRequestHeaderProfileConfiguration(pi, ctx,
			{ profileId: "taken", profileName: "Must not overwrite", headers: { "x-tenant": "changed" } }, oldId, latest), /请求头 ID 已存在/);
	}
	for (const oldId of [undefined, "other"]) {
		await assert.rejects(saveModelConfiguration(pi, ctx, modelDraft, oldId, latest), /模型已存在/);
	}
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), modelsSource);
	assert.equal(await readFile(STATE_PATH, "utf8"), metadataSource);
	assert.equal(await pathExists(transactionPath), false);
});

test("未列 models 的原生接入仍占用 ID，新建接入拒写", async () => {
	const { createProviderDraft } = await import("../state-document.ts");
	const { saveProviderConfiguration } = await import("../model-mutations.ts");
	const modelsSource = jsonSource({ providers: { reserved: { headers: { "x-existing": "keep" }, modelOverrides: { original: { contextWindow: 32000 } } } } });
	const metadataSource = jsonSource({ version: 6, managedProviderIds: [], providers: {}, models: {}, requestHeaderProfiles: {} });
	await writeFile(MODELS_JSON_PATH, modelsSource);
	await writeFile(STATE_PATH, metadataSource);
	const latest = await readState();
	assert.equal(latest.providers.reserved, undefined, "原生覆盖节点不会出现在可编辑目录");
	const draft = { ...createProviderDraft(), providerId: "reserved", baseUrl: "https://fixture.test/v1", apiKey: "fixture-key" };
	const ctx = { modelRegistry: { async refresh() { assert.fail("拒写不得刷新 registry"); } } } as any;
	await assert.rejects(saveProviderConfiguration({} as any, ctx, draft, undefined, latest), /models.json 中已存在接入/);
	assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), modelsSource);
	assert.equal(await readFile(STATE_PATH, "utf8"), metadataSource);
	assert.equal(await pathExists(transactionPath), false);
});

test("providers 类型损坏拒绝事务且保留原文，字段缺失仍允许初始化", async () => {
	const metadataSource = jsonSource({ version: 6, managedProviderIds: [], providers: {}, models: {}, requestHeaderProfiles: {} });
	await writeFile(STATE_PATH, metadataSource);
	const ctx = { modelRegistry } as any;
	for (const providers of [null, [{ id: "keep" }], "keep", false, 7]) {
		const source = jsonSource({ providers, rootExtension: "keep" });
		await writeFile(MODELS_JSON_PATH, source);
		await assert.rejects(persistManagedConfiguration(ctx, () => assert.fail("损坏配置不得进入 mutation")), /models.json.providers.*对象/);
		assert.equal(await readFile(MODELS_JSON_PATH, "utf8"), source);
		assert.equal(await readFile(STATE_PATH, "utf8"), metadataSource);
		assert.equal(await pathExists(transactionPath), false);
	}
	await writeFile(MODELS_JSON_PATH, jsonSource({ rootExtension: "keep" }));
	await persistManagedConfiguration(ctx, (latest) => ({ document: latest, changedProviderIds: [], removedProviderIds: [] }));
	assert.deepEqual((await readState()).providers, {});
	assert.equal(JSON.parse(await readFile(MODELS_JSON_PATH, "utf8")).rootExtension, "keep");
});


test("空接入保存、重读及删除末模型后仍保留连接配置", async () => {
	const { createProviderDraft } = await import("../state-document.ts");
	const { saveProviderConfiguration, deleteModelConfiguration } = await import("../model-mutations.ts");
	const draft = { ...createProviderDraft(), providerId: "empty-connection", providerName: "Empty connection", baseUrl: "https://fixture.test/v1", apiKey: "$FIXTURE_PROVIDER_KEY" };
	const ctx = { cwd: agentDir, isProjectTrusted: () => true, modelRegistry, ui: { notify() {} } } as any;
	const pi = { registerProvider() { assert.fail("空接入不应注册为可聊天模型"); } } as any;
	await saveProviderConfiguration(pi, ctx, draft, undefined, await readState());
	const expected = (await readState()).providers[draft.providerId]!;
	assert.ok(expected, "空接入必须能从双文件配置重新读取");
	assert.deepEqual(expected.models, []);
	assert.equal(expected.apiKey, draft.apiKey);
	const raw = JSON.parse(await readFile(MODELS_JSON_PATH, "utf8"));
	assert.deepEqual(raw.providers[draft.providerId].models, []);
	raw.providers[draft.providerId].models = [{ id: "only-model" }];
	await writeFile(MODELS_JSON_PATH, jsonSource(raw));
	await deleteModelConfiguration(pi, ctx, draft.providerId, "only-model", await readConfigurationSnapshot());
	assert.deepEqual((await readState()).providers[draft.providerId], expected);
	assert.deepEqual(JSON.parse(await readFile(MODELS_JSON_PATH, "utf8")).providers[draft.providerId].models, []);
});


test("原生接入仅在末模型声明连接信息时，删除后仍可重读并添加模型", async () => {
	const { createModelDraftForStoredProvider } = await import("../state-document.ts");
	const { deleteModelConfiguration, saveModelConfiguration } = await import("../model-mutations.ts");
	const providers = {
		"native-model-api": { baseUrl: "https://fixture.test/v1", models: [{ id: "only-model", api: "openai-completions" }] },
		"native-model-connection": { headers: { "x-fixture": "keep" }, nativeField: "keep", models: [{ id: "only-model", api: "anthropic-messages", baseUrl: "https://fixture.test/claude" }] },
	};
	await writeFile(MODELS_JSON_PATH, jsonSource({ providers }));
	await writeFile(STATE_PATH, jsonSource({ version: 6, managedProviderIds: [], providers: {}, models: {}, requestHeaderProfiles: {} }));
	const ctx = { cwd: agentDir, isProjectTrusted: () => true, modelRegistry, ui: { notify() {} } } as any;
	const pi = { registerProvider() { assert.fail("不得接管原生接入"); } } as any;
	for (const [id, original] of Object.entries(providers)) {
		const confirmed = await readConfigurationSnapshot();
		const before = confirmed.document.providers[id]!;
		await deleteModelConfiguration(pi, ctx, id, "only-model", confirmed);
		const reloaded = await readState();
		assert.deepEqual(reloaded.providers[id], { ...before, models: [] }, "删除末模型后接入必须仍可管理");
		assert.deepEqual(JSON.parse(await readFile(MODELS_JSON_PATH, "utf8")).providers[id], {
			...original, api: before.api, baseUrl: before.baseUrl, models: [],
		});
		const draft = { ...createModelDraftForStoredProvider(id, reloaded.providers[id]!), modelId: "replacement" };
		await saveModelConfiguration(pi, ctx, draft, undefined, reloaded);
		const restored = (await readState()).providers[id]!;
		assert.equal(restored.managed, false);
		assert.deepEqual(restored.models.map((model) => model.id), ["replacement"]);
	}
});
