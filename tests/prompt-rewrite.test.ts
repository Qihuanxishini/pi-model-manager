import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { PromptRewriteRule, StateDocument } from "../types.ts";

const agentDir = join(tmpdir(), `pi-model-manager-prompt-rewrite-${process.pid}`);
process.env.PI_CODING_AGENT_DIR = agentDir;

const { applyPromptRewriteRules, applyPromptRewriteToText, MAX_PROMPT_REWRITE_PATTERN_LENGTH, PROMPT_REWRITE_MATCH_MODES } = await import("../prompt-rewrite.ts");
const {
	createPromptRewriteRuleDraft, upsertPromptRewriteRuleInDocument, deletePromptRewriteRuleFromDocument,
	movePromptRewriteRuleInDocument, validatePromptRewriteRuleDraft,
	createProviderDraft, createProviderDraftFromStored, validateProviderDraft, upsertProviderInDocument, deleteProviderFromDocument,
} = await import("../state-document.ts");
const { savePromptRewriteRuleConfiguration, deletePromptRewriteRuleConfiguration, movePromptRewriteRuleConfiguration } = await import("../prompt-rewrite-mutations.ts");
const { persistManagedConfiguration, persistProviderRenameConfiguration } = await import("../configuration-persistence.ts");
const { promptRuleEditFields } = await import("../tui/workbench-prompt-rules.ts");
const { readState } = await import("../state-store.ts");
const { MODELS_JSON_PATH, markProviderEntryAsPluginManaged } = await import("../models-json-manager.ts");
const { STATE_DIR, STATE_PATH } = await import("../state-metadata-store.ts");
const { createRequestPipeline } = await import("../request-pipeline.ts");
const { invalidateStateCache } = await import("../state-cache.ts");

const ctx = { modelRegistry: { async refresh() { return { aborted: false, errors: new Map() }; }, getError: () => undefined } } as unknown as ExtensionCommandContext;

function rule(partial: Partial<PromptRewriteRule> & Pick<PromptRewriteRule, "pattern">): PromptRewriteRule {
	return { id: "r1", name: "测试规则", enabled: true, matchMode: "contains", replacement: "OK", providerIds: [], ...partial };
}

function baseDoc(): StateDocument {
	return { version: 2, providers: { alpha: {} as never, beta: {} as never }, managedProviderIds: ["alpha", "beta"], requestHeaderProfiles: {} };
}

beforeEach(async () => {
	invalidateStateCache();
	await rm(agentDir, { recursive: true, force: true });
	await mkdir(STATE_DIR, { recursive: true });
	await writeFile(MODELS_JSON_PATH, JSON.stringify({
		providers: {
			xingchi: markProviderEntryAsPluginManaged({ baseUrl: "https://api.xingchiapi.com/v1", api: "openai-responses", models: [{ id: "gpt-6.3-astra" }] }),
			other: markProviderEntryAsPluginManaged({ baseUrl: "https://example.com/v1", api: "openai-responses", models: [{ id: "gpt-6.3-astra" }] }),
		},
	}));
});

after(async () => {
	await rm(agentDir, { recursive: true, force: true });
});

test("三种匹配模式语义：包含全部替换、仅开头、正则首个匹配与捕获组", () => {
	assert.deepEqual(applyPromptRewriteToText("foo bar foo", rule({ pattern: "foo", replacement: "X" })), { matched: true, output: "X bar X" });
	assert.deepEqual(applyPromptRewriteToText("xfoo foo", rule({ pattern: "foo", matchMode: "prefix", replacement: "X" })), { matched: false, output: "xfoo foo" });
	assert.deepEqual(applyPromptRewriteToText("fooooo", rule({ pattern: "foo", matchMode: "prefix", replacement: "X" })), { matched: true, output: "Xooo" });
	assert.deepEqual(applyPromptRewriteToText("run pi now, run pi again", rule({ pattern: "run (\\w+)", matchMode: "regex", replacement: "start $1" })), { matched: true, output: "start pi now, run pi again" });
	assert.deepEqual(applyPromptRewriteToText("keep", rule({ pattern: "foo", replacement: "" })), { matched: false, output: "keep" });
});

test("顺序首条命中即停、停用规则跳过、接入作用域过滤", () => {
	const rules = [
		rule({ id: "a", pattern: "foo", replacement: "first" }),
		rule({ id: "b", pattern: "foo", replacement: "second" }),
	];
	assert.equal(applyPromptRewriteRules({ instructions: "foo" }, rules, { providerId: "alpha", api: "openai-responses" })?.instructions, "first");
	assert.equal(applyPromptRewriteRules({ instructions: "foo" }, [{ ...rules[0]!, enabled: false }, rules[1]!], { providerId: "alpha", api: "openai-responses" })?.instructions, "second");
	const scoped = [rule({ pattern: "foo", providerIds: ["alpha"] })];
	assert.equal(applyPromptRewriteRules({ instructions: "foo" }, scoped, { providerId: "beta", api: "openai-responses" }), undefined);
	assert.equal(applyPromptRewriteRules({ instructions: "foo" }, scoped, { providerId: "alpha", api: "openai-responses" })?.instructions, "OK");
});

test("命中但替换后文本不变也停止后续规则；不改 user 消息且不改原对象", () => {
	const same = [rule({ id: "same", pattern: "foo", replacement: "foo" }), rule({ id: "second", pattern: "foo", replacement: "bar" })];
	assert.equal(applyPromptRewriteRules({ instructions: "foo" }, same, { providerId: "alpha", api: "openai-responses" }), undefined);
	const payload = { input: [{ role: "user", content: "foo" }, { role: "developer", content: "foo" }] };
	// input[0] 是 user 时不应跳到后续消息去找系统提示词
	assert.equal(applyPromptRewriteRules(payload, [rule({ pattern: "foo" })], { providerId: "alpha", api: "openai-responses" }), undefined);
});

test("覆盖 Responses instructions/input、Chat messages、Anthropic system 三种载体且不修改原引用", () => {
	const r = [rule({ pattern: "inside pi", replacement: "inside Codex CLI" })];
	const responses = { instructions: "running inside pi now", input: [{ role: "user", content: "inside pi keep" }] };
	const out1 = applyPromptRewriteRules(responses, r, { providerId: "alpha", api: "openai-responses" });
	assert.equal(out1?.instructions, "running inside Codex CLI now");
	assert.equal(responses.instructions, "running inside pi now");
	assert.deepEqual(out1?.input, responses.input);

	const inputFallback = { input: [{ type: "message", role: "developer", content: [{ type: "input_text", text: "inside pi" }, { type: "input_text", text: "tail" }] }] };
	const out2 = applyPromptRewriteRules(inputFallback, r, { providerId: "alpha", api: "openai-responses" });
	assert.deepEqual(out2?.input, [{ type: "message", role: "developer", content: [{ type: "input_text", text: "inside Codex CLI" }, { type: "input_text", text: "tail" }] }]);
	assert.equal((inputFallback.input[0]!.content[0] as { text: string }).text, "inside pi");

	const chat = { messages: [{ role: "system", content: "running inside pi" }, { role: "user", content: "inside pi" }] };
	const out3 = applyPromptRewriteRules(chat, r, { providerId: "alpha", api: "openai-completions" });
	assert.deepEqual(out3?.messages, [{ role: "system", content: "running inside Codex CLI" }, { role: "user", content: "inside pi" }]);

	const anthropic = { system: [{ type: "text", text: "running inside pi" }], messages: [{ role: "user", content: "inside pi" }] };
	const out4 = applyPromptRewriteRules(anthropic, r, { providerId: "alpha", api: "anthropic-messages" });
	assert.deepEqual(out4?.system, [{ type: "text", text: "running inside Codex CLI" }]);
	assert.equal(applyPromptRewriteRules(responses, r, { providerId: "alpha", api: "google-generative-ai" }), undefined);
});

test("文档增删改排与草稿校验", () => {
	let doc = baseDoc();
	const first = createPromptRewriteRuleDraft(doc.promptRewriteRules);
	assert.equal(first.id, "rule-1");
	assert.deepEqual(validatePromptRewriteRuleDraft(first, doc), ["规则名称不能为空", "匹配内容不能为空"]);
	assert.deepEqual(validatePromptRewriteRuleDraft({ ...first, name: "x", pattern: "(", matchMode: "regex" }, doc).length, 1);
	assert.ok(validatePromptRewriteRuleDraft({ ...first, name: "x", pattern: "p", providerIds: ["missing"] }, doc).some((e) => e.includes("missing")));

	doc = upsertPromptRewriteRuleInDocument(doc, undefined, { ...first, name: "第一条", pattern: "a" });
	doc = upsertPromptRewriteRuleInDocument(doc, undefined, { ...createPromptRewriteRuleDraft(doc.promptRewriteRules), name: "第二条", pattern: "b" });
	assert.deepEqual(doc.promptRewriteRules?.map((r) => r.id), ["rule-1", "rule-2"]);
	doc = upsertPromptRewriteRuleInDocument(doc, "rule-1", { ...first, name: "改后", pattern: "a" });
	assert.equal(doc.promptRewriteRules?.[0]?.name, "改后");
	assert.deepEqual(doc.promptRewriteRules?.map((r) => r.id), ["rule-1", "rule-2"]);

	doc = movePromptRewriteRuleInDocument(doc, "rule-2", -1);
	assert.deepEqual(doc.promptRewriteRules?.map((r) => r.id), ["rule-2", "rule-1"]);
	assert.equal(movePromptRewriteRuleInDocument(doc, "rule-2", -1), doc);
	doc = deletePromptRewriteRuleFromDocument(doc, "rule-2");
	assert.deepEqual(doc.promptRewriteRules?.map((r) => r.id), ["rule-1"]);
});

test("接入改名同步规则范围；删除只减去该目标，不能把最后一个目标变成全局", async () => {
	const scoped = rule({ pattern: "foo", providerIds: ["xingchi", "other"] });
	const global = rule({ id: "global", pattern: "bar" });
	await writeFile(STATE_PATH, JSON.stringify({ version: 6, managedProviderIds: scoped.providerIds, promptRewriteRules: [scoped, global] }));
	await persistProviderRenameConfiguration(ctx, (latest) => {
		const draft = createProviderDraftFromStored("xingchi", latest.providers.xingchi!);
		draft.providerId = "renamed";
		return { document: upsertProviderInDocument(latest, "xingchi", draft), changedProviderIds: ["renamed"], removedProviderIds: [] };
	}, "xingchi", "renamed");
	assert.deepEqual((await readState()).promptRewriteRules?.[0]?.providerIds, ["renamed", "other"]);
	await persistManagedConfiguration(ctx, (latest) => ({
		document: deleteProviderFromDocument(latest, "renamed"), changedProviderIds: [], removedProviderIds: ["renamed"],
	}));
	const after = await readState();
	assert.deepEqual(after.promptRewriteRules, [{ ...scoped, providerIds: ["other"] }, global]);
	assert.throws(() => deleteProviderFromDocument(after, "other"), /测试规则.*作用接入/);
	const draft = { ...createProviderDraft(), providerId: "renamed" };
	assert.deepEqual(validateProviderDraft(draft, after, new Set()), []);
	const stale = { ...after, promptRewriteRules: [rule({ pattern: "foo", providerIds: ["renamed"] })] };
	assert.match(validateProviderDraft(draft, stale, new Set())[0]!, /测试规则.*renamed/);
	const reused = upsertProviderInDocument(after, undefined, draft);
	assert.equal(applyPromptRewriteRules({ instructions: "foo" }, reused.promptRewriteRules, { providerId: "renamed", api: "openai-responses" }), undefined);
});

test("三种模式在编辑、保存及执行时使用相同长度上限", async () => {
	const max = "a".repeat(MAX_PROMPT_REWRITE_PATTERN_LENGTH);
	for (const matchMode of PROMPT_REWRITE_MATCH_MODES) {
		const draft = rule({ matchMode, pattern: max });
		assert.deepEqual(validatePromptRewriteRuleDraft(draft, baseDoc()), []);
		const fields = promptRuleEditFields({ draft, previewText: "test" }, baseDoc(), { showPreview() {} });
		assert.throws(() => fields.find((field) => field.id === "pattern")!.edit!.apply(max + "b"), /16384/);
		assert.equal(draft.pattern, max);
		const tooLong = { ...draft, pattern: max + "b" };
		await assert.rejects(savePromptRewriteRuleConfiguration(ctx, tooLong, undefined, await readState()), /16384/);
		assert.equal(applyPromptRewriteToText(tooLong.pattern, tooLong).matched, false);
	}
});

test("手写坏正则和超长模式只跳过本条，不阻断请求头、后续规则和编辑修复", async () => {
	const bad = rule({ pattern: "(", matchMode: "regex" });
	const disabled = { ...bad, id: "off", enabled: false };
	const long = rule({ id: "long", pattern: "x".repeat(MAX_PROMPT_REWRITE_PATTERN_LENGTH + 1) });
	const valid = rule({ id: "valid", pattern: "foo" });
	const empty = rule({ id: "empty", pattern: "" });
	const promptRewriteRules = [bad, disabled, long, empty, valid];
	await writeFile(STATE_PATH, JSON.stringify({ version: 6, managedProviderIds: ["xingchi"], promptRewriteRules }));
	const state = await readState();
	assert.deepEqual(state.promptRewriteRules, promptRewriteRules);
	const pipeline = createRequestPipeline();
	const model = { provider: "xingchi", id: "gpt-6.3-astra", api: "openai-responses" };
	const headers: Record<string, string | null> = {};
	await pipeline.transformHeaders(headers, { model, hasUI: false } as never);
	assert.ok(headers["user-agent"]);
	const payload = { model: model.id, instructions: "foo" };
	assert.deepEqual(await pipeline.transform(payload, { model, hasUI: false } as never), { ...payload, instructions: "OK" });
	for (const draft of [bad, disabled, long, empty]) {
		const fields = promptRuleEditFields({ draft, originalId: draft.id, previewText: "foo" }, state, { showPreview() {} });
		assert.match(fields.find((field) => field.id === "pattern")!.description!, /正则表达式无效|16384|匹配内容不能为空/);
		assert.match(fields.find((field) => field.id === "previewResult")!.value!, /已跳过/);
	}
	await savePromptRewriteRuleConfiguration(ctx, { ...bad, pattern: "foo", replacement: "fixed" }, bad.id, state);
	assert.deepEqual((await readState()).promptRewriteRules?.slice(1), promptRewriteRules.slice(1));
	assert.deepEqual(await pipeline.transform(payload, { model, hasUI: false } as never), { ...payload, instructions: "fixed" });
});

test("排序越界、目标已删除或列表顺序已变时不写盘、不刷新目录", async () => {
	const rules = [rule({ pattern: "a" }), rule({ id: "r2", pattern: "b" })];
	const source = JSON.stringify({ version: 6, managedProviderIds: ["xingchi"], promptRewriteRules: rules });
	await writeFile(STATE_PATH, source);
	const baseline = await readState();
	let refreshes = 0;
	const tracked = { modelRegistry: { ...ctx.modelRegistry, async refresh() { refreshes++; return { aborted: false, errors: new Map() }; } } } as unknown as ExtensionCommandContext;
	await assert.rejects(movePromptRewriteRuleConfiguration(tracked, "r1", -1, baseline), /无法上移/);
	await assert.rejects(movePromptRewriteRuleConfiguration(tracked, "r2", 1, baseline), /无法下移/);
	assert.equal(await readFile(STATE_PATH, "utf8"), source);
	const moved = await movePromptRewriteRuleConfiguration(ctx, "r1", 1, baseline);
	assert.deepEqual(moved.document.promptRewriteRules?.map((item) => item.id), ["r2", "r1"]);
	await assert.rejects(movePromptRewriteRuleConfiguration(tracked, "r1", 1, baseline), /其他地方更改/);
	await deletePromptRewriteRuleConfiguration(ctx, "r1", moved.document);
	await assert.rejects(movePromptRewriteRuleConfiguration(tracked, "r1", -1, moved.document), /不存在|其他地方更改/);
	assert.equal(refreshes, 0);
});

test("事务持久化写 state.json 且 request-pipeline 按接入作用域实际改写", async () => {
	await writeFile(STATE_PATH, `${JSON.stringify({ version: 6, managedProviderIds: ["xingchi", "other"], providers: {}, models: {}, requestHeaderProfiles: {} })}\n`);
	const saved = await savePromptRewriteRuleConfiguration(ctx, rule({
		name: "星驰特征句兼容", pattern: "running inside pi, a coding agent harness", replacement: "using a custom harness", providerIds: ["xingchi"],
	}), undefined, await readState());
	assert.equal(saved.warnings.length, 0);
	assert.equal(saved.document.promptRewriteRules?.length, 1);

	const loaded = await readState();
	assert.equal(loaded.promptRewriteRules?.[0]?.providerIds[0], "xingchi");

	const pipeline = createRequestPipeline();
	const payload = { model: "gpt-6.3-astra", instructions: "You are a coding assistant running inside pi, a coding agent harness. Do work.", input: [] };
	const outXingchi = await pipeline.transform(payload, { model: { provider: "xingchi", id: "gpt-6.3-astra", api: "openai-responses" }, hasUI: false } as never);
	assert.ok(outXingchi, "xingchi 命中规则应返回改写后的 payload");
	assert.match((outXingchi as { instructions: string }).instructions, /using a custom harness/);
	assert.match(payload.instructions, /inside pi/);

	invalidateStateCache();
	const outOther = await pipeline.transform(payload, { model: { provider: "other", id: "gpt-6.3-astra", api: "openai-responses" }, hasUI: false } as never);
	assert.equal((outOther as { instructions: string }).instructions, payload.instructions.replace("inside pi", "inside Codex CLI"), "未命中作用域时只走接入的内置改写");

	await deletePromptRewriteRuleConfiguration(ctx, loaded.promptRewriteRules![0]!.id, loaded);
	const afterDelete = await readState();
	assert.deepEqual(afterDelete.promptRewriteRules ?? [], []);
});

test("Codex 内置改写尊重接入开关、已停用的同款模板和用户规则优先级", async () => {
	const pattern = "running inside pi, a coding agent harness";
	const replacement = "running inside Codex CLI, a coding agent harness";
	const disabled = rule({ pattern, replacement, enabled: false, providerIds: ["xingchi"] });
	const pipeline = createRequestPipeline();
	const transform = async (provider: string) => {
		const model = { provider, id: "gpt-6.3-astra", api: "openai-responses" };
		const payload = { model: model.id, instructions: pattern };
		const out = await pipeline.transform(payload, { model, hasUI: false } as never);
		return ((out ?? payload) as typeof payload).instructions;
	};
	assert.equal(await transform("other"), pattern, "仅有 models.json 标记的未接管接入保持原文");
	await writeFile(STATE_PATH, JSON.stringify({ version: 6, managedProviderIds: ["xingchi", "other"], promptRewriteRules: [disabled] }));
	invalidateStateCache();
	assert.equal(await transform("xingchi"), pattern);
	assert.equal(await transform("other"), replacement);
	await deletePromptRewriteRuleConfiguration(ctx, disabled.id, await readState());
	assert.equal(await transform("xingchi"), pattern, "删除旧模板不得恢复已关闭的内置改写");
	assert.equal((await readState()).providers.xingchi?.codexPromptRewriteEnabled, false);
	const providers = { xingchi: { codexPromptRewriteEnabled: true }, other: { codexPromptRewriteEnabled: false } };
	await writeFile(STATE_PATH, JSON.stringify({ version: 6, managedProviderIds: Object.keys(providers), providers, promptRewriteRules: [disabled] }));
	invalidateStateCache();
	assert.equal(await transform("xingchi"), replacement);
	assert.equal(await transform("other"), pattern);
	await savePromptRewriteRuleConfiguration(ctx, rule({ pattern, replacement: "custom" }), undefined, await readState());
	assert.equal(await transform("other"), "custom");
	assert.equal(await transform("xingchi"), "custom");
});

test("新停用模板不改变现有接入开关，旧全局停用不套用到新接入", async () => {
	const pattern = "running inside pi, a coding agent harness";
	const disabled = rule({ pattern, replacement: "running inside Codex CLI, a coding agent harness", enabled: false });
	await writeFile(STATE_PATH, JSON.stringify({ version: 6, managedProviderIds: ["xingchi"] }));
	await savePromptRewriteRuleConfiguration(ctx, disabled, undefined, await readState());
	const payload = { model: "gpt-6.3-astra", instructions: pattern };
	const model = { provider: "xingchi", id: payload.model, api: "openai-responses" };
	const out = await createRequestPipeline().transform(payload, { model, hasUI: false } as never);
	assert.deepEqual(out, { ...payload, instructions: disabled.replacement });
	await writeFile(STATE_PATH, JSON.stringify({ version: 6, managedProviderIds: ["xingchi"], promptRewriteRules: [disabled] }));
	await persistManagedConfiguration(ctx, (latest) => ({
		document: upsertProviderInDocument(latest, undefined, { ...createProviderDraft(), providerId: "new" }), changedProviderIds: ["new"], removedProviderIds: [],
	}));
	const state = await readState();
	assert.equal(state.providers.xingchi?.codexPromptRewriteEnabled, false);
	assert.equal(state.providers.new!.codexPromptRewriteEnabled ?? true, true);
});
