import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test, { after } from "node:test";

await mkdir(resolve(".tmp"), { recursive: true });
const agentDir = await mkdtemp(resolve(".tmp/responses-history-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { STATE_DIR, STATE_PATH, serializeMetadataState } = await import("../state-metadata-store.ts");
const { MODELS_JSON_PATH } = await import("../models-json-manager.ts");
const { readState } = await import("../state-store.ts");
const { createRequestPipeline } = await import("../request-pipeline.ts");
const { createProviderDraft, createProviderDraftFromStored, upsertProviderInDocument } = await import("../state-document.ts");
const { providerFields } = await import("../tui/workbench-fields.ts");
after(async () => { await rm(agentDir, { recursive: true }); });

const rotation = { mode: "fixed", interval: 42, scope: "fixture" };
const legacy = JSON.stringify({ version: 6, managedProviderIds: ["gateway"], providers: {
	gateway: { openAIResponsesAutoRecoveryEnabled: true, sessionRotation: rotation },
}, models: { "gateway/demo": { openAIServiceTier: "priority" } }, requestHeaderProfiles: {} });
await mkdir(STATE_DIR, { recursive: true });
await writeFile(MODELS_JSON_PATH, JSON.stringify({ providers: { gateway: {
	api: "openai-responses", baseUrl: "https://gateway.invalid/v1", piModelManager: { managed: true }, models: [{ id: "demo" }],
} } }));
await writeFile(STATE_PATH, legacy);

test("旧恢复开关不进入接入、草稿或表单，保存时仅移除废弃配置并保留交接规则", async () => {
	const state = await readState();
	const provider = state.providers.gateway!;
	const draft = createProviderDraftFromStored("gateway", provider);
	for (const item of [provider, createProviderDraft(), draft]) assert.ok(!Object.hasOwn(item, "openAIResponsesAutoRecoveryEnabled"));
	const rows = providerFields(draft, false, {}, () => {}, { visible: false, toggle() {} });
	assert.ok(!rows.some((row) => row.id === "openAIResponsesAutoRecoveryEnabled"));
	assert.equal(rows.find((row) => row.id === "sessionRotation")?.selected, "fixed");
	assert.equal(await readFile(STATE_PATH, "utf8"), legacy, "读取旧配置不主动改写磁盘");
	const metadata = JSON.parse(serializeMetadataState(upsertProviderInDocument(state, "gateway", draft)));
	assert.equal(metadata.version, 6);
	assert.deepEqual(metadata.providers.gateway, { sessionRotation: rotation });
	assert.equal(metadata.models["gateway/demo"].openAIServiceTier, "priority");
});

test("Responses 仍提取系统指令并设置速度档位，不读取恢复记录或改写历史和工具配对", async () => {
	const model = { provider: "gateway", id: "demo", api: "openai-responses", baseUrl: "https://gateway.invalid/v1" };
	let branchReads = 0;
	const ctx = { model, hasUI: false, sessionManager: { getBranch() { branchReads++; return []; } } } as any;
	const history = [
		{ role: "user", content: "question" },
		{ type: "reasoning", id: "rs_old", summary: [], encrypted_content: "cipher-old" },
		{ type: "message", id: "msg_old", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
		{ type: "function_call", id: "fc_old", call_id: "call_keep", name: "lookup", arguments: "{}" },
		{ type: "function_call_output", call_id: "call_keep", output: "result" },
	];
	const payload = { model: model.id, previous_response_id: "resp_old", input: [{ role: "developer", content: "rules" }, ...history] };
	const before = structuredClone(payload);
	const transformed = await createRequestPipeline().transform(payload, ctx);
	assert.equal(branchReads, 0);
	assert.deepEqual(payload, before);
	assert.deepEqual(transformed, { ...before, input: before.input.slice(1), instructions: "rules", service_tier: "priority" });
});
