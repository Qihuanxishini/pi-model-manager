import assert from "node:assert/strict";
import test from "node:test";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { ModelManagerWindow } from "../tui/workbench-window.ts";
import type { WorkbenchView } from "../tui/workbench-types.ts";

const realRuntime = process.env.PI_MODEL_MANAGER_REAL_RUNTIME === "1";

// [喵喵喵]: 使用真实 Input/按键解析；终端和激活回调为替身，配置只写隔离目录，不代表真实终端验收。
const tui = { terminal: { rows: 18 }, requestRender() {} } as unknown as TUI;
const theme = { fg: (_key: string, text: string) => text, bg: (_key: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;

test("工作台组件：窄窗口删除确认正文保留完整对象标识，默认取消", { skip: !realRuntime }, async () => {
	const fullId = `provider/${"model-segment-".repeat(8)}target`;
	const view: WorkbenchView = { page: { id: "models", title: "模型", rows: [], actions: [], back() {} } };
	const window = new ModelManagerWindow(tui, theme, () => view, () => {});
	try {
		const confirmed = window.confirm(`删除模型 ${fullId}`, "只删除该模型，接入保留。");
		const lines = window.render(44);
		const body = lines.slice(1, -2).map((line) => line.slice(2, -2).trim()).join("");
		assert.ok(body.includes(fullId), "截断的标题必须在正文中完整可读");
		window.handleInput("\r");
		assert.equal(await confirmed, false);
	} finally { window.dispose(); }
});


test("工作台凭据：默认脱敏、主动显隐及编辑不回填代理认证", { skip: !realRuntime }, async () => {
	const { providerFields } = await import("../tui/workbench-fields.ts");
	const { createProviderDraft } = await import("../state-document.ts");
	const draft = { ...createProviderDraft(), apiKey: "fixture-visible-key", httpProxyUrl: "http://fixture-user:fixture-password@localhost:7890" };
	const baseline = JSON.stringify(draft);
	const visibility = { visible: false, toggle() { this.visible = !this.visible; } };
	const view = (): WorkbenchView => ({ page: { id: "credentials", title: "Credentials", rows: providerFields(draft, false, {}, async () => {}, visibility), actions: [], save() {}, back() {} } });
	const window = new ModelManagerWindow(tui, theme, view, () => {});
	window.focused = true;
	try {
		window.focusContent("apiKey");
		assert.ok(!window.render(90).join("\n").includes(draft.apiKey));
		window.handleInput("\x1b[C");
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.ok(window.render(90).join("\n").includes(draft.apiKey));
		window.handleInput("\x1b[D");
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.ok(!window.render(90).join("\n").includes(draft.apiKey));
		assert.equal(JSON.stringify(draft), baseline, "显隐不修改配置草稿");
		window.focusContent("httpProxyUrl");
		window.handleInput("\r");
		assert.ok(!window.render(90).join("\n").includes("fixture-password"));
		assert.equal(view().page.rows.find((row) => row.id === "httpProxyUrl")!.edit!.value, "");
		window.handleInput("\r");
		assert.equal(JSON.stringify(draft), baseline, "留空完成仍保留原代理 URL");
		for (const reference of ["$FIXTURE_KEY", "!printf fixture-command-key"]) {
			draft.apiKey = reference;
			window.focusContent("apiKey");
			assert.ok(!window.render(90).join("\n").includes(reference));
		}
	} finally { window.dispose(); }
});

test("工作台数字字段：小值回填无修改提交保持原值", { skip: !realRuntime }, async () => {
	const { modelFields } = await import("../tui/workbench-fields.ts");
	const { createModelDraftForStoredProvider } = await import("../state-document.ts");
	const draft = createModelDraftForStoredProvider("fixture", { api: "openai-responses", baseUrl: "https://fixture.test/v1", models: [], managed: false, clientHeaderProfile: "disabled" } as any);
	const view = (): WorkbenchView => ({ page: { id: "numbers", title: "Numbers", rows: modelFields(draft, async () => {}), actions: [], save() {}, back() {} } });
	const window = new ModelManagerWindow(tui, theme, view, () => {});
	try {
		for (const field of ["contextWindow", "maxTokens"] as const) {
			for (const value of [1, 512, 999, 1000, 16384]) {
				draft[field] = value;
				window.focusContent(field);
				window.handleInput("\r");
				window.handleInput("\r");
				assert.equal(draft[field], value);
			}
		}
	} finally { window.dispose(); }
});

test("工作台提交边界：registry/runtime 故障后采用已保存身份并允许再次保存", { skip: !realRuntime, timeout: 10_000 }, async () => {
	const agentDir = await mkdtemp(join(process.cwd(), ".workbench-fixture-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let window: ModelManagerWindow | undefined;
	try {
		const { runWorkbench } = await import("../tui/workbench.ts");
		const modelsPath = join(agentDir, "models.json");
		await writeFile(modelsPath, JSON.stringify({ providers: {} }));
		let failRegistry = true;
		const ctx = { cwd: agentDir, modelRegistry: { async refresh() { if (failRegistry) throw new Error("fixture-registry-refresh-failure"); } }, ui: {
			notify() {}, async custom(factory: (...args: any[]) => ModelManagerWindow) { window = factory(tui, theme, {}, () => {}); },
		} } as any;
		await runWorkbench({ registerProvider() { throw new Error("fixture-provider-refresh-failure"); } } as any, ctx);
		const page = () => (window as unknown as { getView(): WorkbenchView }).getView().page;
		await page().actions.find((action) => action.key === "n")!.run();
		page().rows.find((row) => row.id === "providerId")!.edit!.apply("saved-provider");
		await page().save!();
		assert.equal(page().id, "edit-provider:saved-provider");
		assert.equal(page().dirty, false);
		assert.ok(window!.render(100).join("\n").includes("registry"));
		page().rows.find((row) => row.id === "providerName")!.edit!.apply("Edited again");
		await page().save!();
		assert.equal(page().dirty, false);
		assert.equal(JSON.parse(await readFile(modelsPath, "utf8")).providers["saved-provider"].name, "Edited again");

		await page().back();
		await page().actions.find((action) => action.key === "h")!.run();
		await page().actions.find((action) => action.key === "n")!.run();
		window!.handleInput("\x1b");
		await page().actions.find((action) => action.key === "a")!.run();
		for (const input of ["x-fixture", "\r", "fixture-value", "\r"]) window!.handleInput(input);
		await page().save!();
		assert.equal(page().id, "edit-header:custom-headers");
		assert.equal(page().dirty, false);
		page().rows.find((row) => row.id === "profileName")!.edit!.apply("Edited headers");
		await page().save!();
		assert.equal(page().dirty, false);
		const { readState } = await import("../state-store.ts");
		assert.deepEqual((await readState()).requestHeaderProfiles["custom-headers"], { name: "Edited headers", headers: { "x-fixture": "fixture-value" } });

		const saved = JSON.parse(await readFile(modelsPath, "utf8"));
		saved.providers["saved-provider"].models = [{ id: "old-model" }];
		await writeFile(modelsPath, JSON.stringify(saved));
		await page().back();
		await page().back();
		await page().rows.find((row) => row.id === "saved-provider")!.activate!();
		await page().rows.find((row) => row.id === "old-model")!.activate!();
		page().rows.find((row) => row.id === "modelId")!.edit!.apply("renamed-model");
		failRegistry = false;
		await page().save!();
		assert.equal(page().id, "edit-model:saved-provider:renamed-model");
		assert.equal(page().dirty, false);
		assert.match((window as unknown as { notice?: { text: string } }).notice?.text ?? "", /fixture-provider-refresh-failure/);
		page().rows.find((row) => row.id === "modelName")!.edit!.apply("Edited model");
		await page().save!();
		assert.equal(page().dirty, false);
		const models = (await readState()).providers["saved-provider"]!.models;
		assert.equal(models.length, 1);
		assert.equal(models[0]!.id, "renamed-model");
		assert.equal(models[0]!.name, "Edited model");
		await writeFile(modelsPath, "{ invalid config");
		window!.handleInput("\x1b");
		for (let attempt = 0; attempt < 100 && (window as any).running; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal((window as any).running, false);
		assert.equal(page().id, "models:saved-provider", "读取失败不能困住编辑页");
		assert.equal(page(), page(), "列表重复读取应复用同一视图");
		assert.match(window!.render(100).join("\n"), /配置读取失败/);
		await page().back();
		await page().back();
		assert.equal(window!.disposed, true);
		assert.equal(await readFile(modelsPath, "utf8"), "{ invalid config", "退出不覆盖损坏配置");
	} finally {
		window?.dispose();
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("工作台删除：命令与持久化必须使用同一轮加载的模块", { skip: !realRuntime, timeout: 30_000 }, async () => {
	const root = await mkdtemp(join(process.cwd(), ".workbench-load-fixture-"));
	const source = join(root, "extension");
	const agentDir = join(root, "agent");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let window: ModelManagerWindow | undefined;
	try {
		await mkdir(source); await mkdir(agentDir);
		for (const entry of await readdir(process.cwd(), { withFileTypes: true })) {
			if ((entry.isFile() && entry.name.endsWith(".ts")) || ["tui", "presets"].includes(entry.name)) await cp(join(process.cwd(), entry.name), join(source, entry.name), { recursive: true });
		}
		const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
		const loaded = await discoverAndLoadExtensions([join(source, "index.ts")], agentDir, agentDir);
		assert.deepEqual(loaded.errors, []);
		await writeFile(join(source, "model-mutations.ts"), 'throw new Error("fixture-lazy-module-reloaded");');
		await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-completions", baseUrl: "https://fixture.test/v1", models: [{ id: "delete-me" }, { id: "keep-me" }] } } }));
		const ctx = { cwd: agentDir, mode: "tui", modelRegistry: { async refresh() { throw new Error("fixture-registry-refresh-failure"); } }, ui: {
			notify() {}, async custom(factory: (...args: any[]) => ModelManagerWindow) { window = factory(tui, theme, {}, () => {}); },
		} } as any;
		await loaded.extensions[0]!.commands.get("model-manager")!.handler("", ctx);
		const page = () => (window as unknown as { getView(): WorkbenchView }).getView().page;
		await page().rows.find((row) => row.id === "fixture")!.activate!();
		window!.focusContent("delete-me");
		window!.confirm = async () => true;
		await page().actions.find((action) => action.key === "d")!.run();
		assert.deepEqual(page().rows.map((row) => row.id), ["keep-me"]);
		assert.match((window as unknown as { notice?: { text: string } }).notice?.text ?? "", /fixture-registry-refresh-failure/);
		window!.focusContent("keep-me");
		await page().actions.find((action) => action.key === "d")!.run();
		assert.deepEqual(page().rows, []);
		assert.deepEqual(JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")).providers.fixture.models, []);
	} finally {
		window?.dispose();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(root, { recursive: true, force: true });
	}
});
