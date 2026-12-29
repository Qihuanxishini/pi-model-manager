import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test, { after } from "node:test";
import { getClientHeadersForProfile, mergeModelRequestHeaders } from "../presets/client-headers.ts";
import type { StoredModel, StoredProvider } from "../types.ts";

const agentDir = await mkdtemp(resolve(".test-request-boundaries-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { buildModelRequestHeaders } = await import("../model-request-headers.ts");
const { STATE_DIR, STATE_PATH } = await import("../state-metadata-store.ts");
const { MODELS_JSON_PATH } = await import("../models-json-manager.ts");
const { invalidateStateCache } = await import("../state-cache.ts");
const { createRequestPipeline } = await import("../request-pipeline.ts");
after(async () => { await rm(agentDir, { recursive: true, force: true }); });

const model: StoredModel = { id: "claude", reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 16000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

test("自定义 beta 保留原值，显式字段覆盖内置模板且同名头大小写不产生重复", () => {
	const custom = { "Anthropic-Beta": "interleaved-thinking-2025-05-14, custom-beta", "User-Agent": "explicit-client" };
	assert.deepEqual(getClientHeadersForProfile("custom", "anthropic-messages", custom), custom);
	assert.equal(getClientHeadersForProfile("claude-code", "anthropic-messages", {})?.["anthropic-beta"], undefined);
	const provider: StoredProvider = {
		name: "Gateway", api: "anthropic-messages", baseUrl: "https://gw.test/v1", managed: true,
		clientHeaderProfile: "recommended", headers: { "ANTHROPIC-BETA": "provider-beta", "User-Agent": "provider-client" },
		models: [model], compat: { forceAdaptiveThinking: true },
	};
	const headers = buildModelRequestHeaders(provider, { ...model, headers: { "user-AGENT": "model-client" } }, {})!;
	assert.equal(headers["user-agent"], "model-client");
	assert.equal(headers["anthropic-beta"], "provider-beta");
	provider.clientHeaderProfile = "custom";
	provider.customClientHeaders = custom;
	assert.equal(buildModelRequestHeaders(provider, model, {})?.["anthropic-beta"], custom["Anthropic-Beta"]);
	assert.deepEqual(mergeModelRequestHeaders({ "X-Test": "default" }, { "x-test": "explicit" }), { "x-test": "explicit" });
});

async function seed(managed: boolean) {
	await mkdir(STATE_DIR, { recursive: true });
	await writeFile(MODELS_JSON_PATH, JSON.stringify({ providers: { gateway: {
		api: "openai-responses", baseUrl: "https://gw.test/v1", piModelManager: { managed },
		models: [{ id: "responses" }, { id: "claude", api: "anthropic-messages" }],
	} } }));
	await writeFile(STATE_PATH, JSON.stringify({ version: 6, managedProviderIds: ["gateway"], providers: { gateway: { clientHeaderProfile: "claude-code" } }, models: { "gateway/responses": { openAIServiceTier: "priority" } }, requestHeaderProfiles: {} }));
	invalidateStateCache();
}
const context = (id: string, api: string) => ({ model: { provider: "gateway", id, api }, hasUI: false }) as any;
const prompt = () => ({ model: "responses", input: [{ role: "developer", content: "system rules" }, { role: "user", content: "hello" }] });

test("共享改写入口对未管理模型保持原样，受管理模型保留 instructions 和 service_tier 约定", async () => {
	const pipeline = createRequestPipeline();
	await seed(false);
	assert.equal(await pipeline.transform(prompt(), context("responses", "openai-responses")), undefined);
	assert.equal(await pipeline.transform({ model: "claude" }, context("claude", "anthropic-messages")), undefined);
	await seed(true);
	const original = prompt();
	const transformed = await pipeline.transform(original, context("responses", "openai-responses")) as any;
	assert.equal(transformed.instructions, "system rules");
	assert.equal(transformed.service_tier, "priority");
	assert.deepEqual(transformed.input, [{ role: "user", content: "hello" }]);
	assert.equal(original.input.length, 2);
	for (const instructions of ["existing", "", null]) {
		const existing = { ...prompt(), instructions, service_tier: "auto" };
		assert.equal(await pipeline.transform(existing, context("responses", "openai-responses")), undefined);
	}
	assert.equal(await pipeline.transform({ model: "missing" }, context("missing", "anthropic-messages")), undefined);
	assert.equal(await pipeline.transform({ model: "responses" }, context("responses", "anthropic-messages")), undefined);
	const anthropic = await pipeline.transform({ model: "claude" }, context("claude", "anthropic-messages")) as any;
	assert.equal(typeof anthropic.metadata.user_id, "string");
});

test("显式指定的其它原生协议不继承 Responses 增强，省略协议仍按接入推荐", async () => {
	const { readState } = await import("../state-store.ts");
	const { buildModelFromDraft, createModelDraftFromStoredModel } = await import("../state-document.ts");
	const { modelFields } = await import("../tui/workbench-fields.ts");
	await mkdir(STATE_DIR, { recursive: true });
	await writeFile(MODELS_JSON_PATH, JSON.stringify({ providers: { gateway: {
		api: "openai-responses", baseUrl: "https://gw.test/v1", piModelManager: { managed: true },
		models: [{ id: "vertex", api: "google-vertex", headers: { "x-native": "keep" } }, { id: "responses" }],
	} } }));
	await writeFile(STATE_PATH, JSON.stringify({ version: 6, managedProviderIds: ["gateway"], models: { "gateway/vertex": { openAIServiceTier: "priority" } } }));
	invalidateStateCache();
	const pipeline = createRequestPipeline();
	const ctx = context("vertex", "google-vertex");
	const headers = { "x-native": "keep", "user-agent": null };
	await pipeline.transformHeaders(headers, ctx);
	assert.deepEqual(headers, { "x-native": "keep", "user-agent": null });
	assert.equal(await pipeline.transform({ ...prompt(), model: "vertex" }, ctx), undefined);
	const inherited: Record<string, string | null> = {};
	await pipeline.transformHeaders(inherited, context("responses", "openai-responses"));
	assert.ok(inherited["user-agent"]);

	const provider = (await readState()).providers.gateway!;
	const vertex = provider.models[0]!;
	assert.equal(vertex.openAIServiceTier, undefined);
	assert.deepEqual(buildModelRequestHeaders(provider, vertex, {}), { "x-native": "keep" });
	const draft = createModelDraftFromStoredModel("gateway", provider, vertex);
	assert.equal(draft.api, "google-vertex");
	assert.ok(!modelFields(draft, async () => {}).some((row) => row.id === "openAIServiceTier"));
	const saved = buildModelFromDraft(vertex, { ...draft, openAIServiceTier: "priority" });
	assert.equal(saved.api, "google-vertex");
	assert.equal(saved.openAIServiceTier, undefined);
});

test("无法安全提取的首条系统内容保留原 payload", async () => {
	await seed(true);
	const payload = { model: "responses", service_tier: "auto", input: [{ role: "developer", content: [{ type: "input_image", image_url: "local-fixture" }] }] };
	assert.equal(await createRequestPipeline().transform(payload, context("responses", "openai-responses")), undefined);
});

test("transformHeaders 遇到配置读取失败时降级保留原始头并节流提示", async () => {
	await mkdir(STATE_DIR, { recursive: true });
	await writeFile(STATE_PATH, "{broken-json");
	invalidateStateCache();
	const notifications: string[] = [];
	const pipeline = createRequestPipeline();
	const headers: Record<string, string | null> = { "x-custom": "keep" };
	const ctx = { model: { provider: "gateway", id: "claude", api: "anthropic-messages" }, hasUI: true, ui: { notify(msg: string) { notifications.push(msg); } } } as any;
	await pipeline.transformHeaders(headers, ctx);
	await pipeline.transformHeaders(headers, ctx);
	assert.deepEqual(headers, { "x-custom": "keep" });
	assert.equal(notifications.length, 1);
});
