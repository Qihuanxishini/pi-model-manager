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

test("工作台组件：可搜索选择器打开后直接输入搜索，并支持最佳匹配定位与 Esc 清空/返回", { skip: !realRuntime }, async () => {
	const { sortModelIdsForSearch } = await import("../tui/model-search.ts");
	const view: WorkbenchView = { page: { id: "models", title: "模型", rows: [], actions: [], back() {} } };
	const window = new ModelManagerWindow(tui, theme, () => view, () => {});
	window.focused = true;
	try {
		const options = [
			{ id: "anthropic/claude-sonnet-4", label: "anthropic/claude-sonnet-4" },
			{ id: "claude-sonnet-4", label: "claude-sonnet-4" },
			{ id: "gpt-5", label: "gpt-5" },
		];
		const first = window.choose("上游模型列表", options, "anthropic/claude-sonnet-4", {
			searchable: true,
			rank: sortModelIdsForSearch,
			allowSave: true,
		});
		const initialFrame = window.render(80).join("\n");
		assert.ok(initialFrame.includes("\x1b_pi:c\x07"), "打开可搜索选择器时硬件光标应直接位于搜索输入框");
		assert.match(initialFrame.replace(/\x1b_[^\x07]*\x07/g, ""), /\/ 输入关键词搜索…/);
		assert.match(initialFrame, /Esc 返回/);
		assert.doesNotMatch(initialFrame, /\/ 搜索/);

		// 无需先按 / 或 Tab，直接输入即过滤并把选中项对齐到排名第 1 的最佳匹配。
		for (const ch of "claude-sonnet") window.handleInput(ch);
		assert.match(window.render(80).join("\n"), /Esc 清空搜索/);
		window.handleInput("\r");
		assert.deepEqual(await first, { id: "claude-sonnet-4", save: false });

		// 有搜索词时 Esc 清空且保持直接输入态；空搜索词时 Esc 直接关闭返回 undefined。
		const second = window.choose("上游模型列表", options, undefined, {
			searchable: true,
			rank: sortModelIdsForSearch,
			allowSave: true,
		});
		window.handleInput("g");
		window.handleInput("p");
		window.handleInput("\x1b");
		assert.match(window.render(80).join("\n"), /Esc 返回/);
		// 清空后仍可直接输入新关键词并用 Ctrl+S 确认保存。
		for (const ch of "gpt-5") window.handleInput(ch);
		window.handleInput("\x13");
		assert.deepEqual(await second, { id: "gpt-5", save: true });

		const third = window.choose("上游模型列表", [
			{ id: "gpt-5", label: "gpt-5", badge: "已添加", tone: "muted" },
			{ id: "gpt-5-mini", label: "gpt-5-mini" },
		], "gpt-5-mini", { searchable: true, allowRefresh: true });
		const refreshFrame = window.render(80).join("\n");
		assert.match(refreshFrame, /已添加/);
		assert.match(refreshFrame, /Ctrl\+R 刷新/);
		window.handleInput("\x12");
		assert.deepEqual(await third, { id: "", save: false, refresh: true });

		const fourth = window.choose("上游模型列表", options, undefined, { searchable: true });
		window.handleInput("\x1b");
		assert.equal(await fourth, undefined);
	} finally { window.dispose(); }
});

test("工作台组件：删除确认框具备警示边框、最小展示高度且单行校验错误在继续输入后清除", { skip: !realRuntime }, async () => {
	const styledTokens: string[] = [];
	const recordingTheme = {
		fg: (key: string, text: string) => { styledTokens.push(key); return text; },
		bg: (_key: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
	let applied = "";
	const view: WorkbenchView = {
		page: {
			id: "edit",
			title: "接入",
			rows: [{
				id: "baseUrl",
				label: "Base URL",
				value: "https://example.com",
				edit: {
					value: "https://example.com",
					apply(value) {
						if (!value.startsWith("https://")) throw new Error("必须以 https:// 开头");
						applied = value;
					},
				},
			}],
			actions: [],
			back() {},
		},
	};
	const window = new ModelManagerWindow(tui, recordingTheme, () => view, () => {});
	window.focused = true;
	try {
		const confirmed = window.confirm("删除模型 gpt-5", "仅删除该模型，接入点与连接配置保留。", {
			subject: "demo/gpt-5",
			confirmLabel: "确认删除模型",
		});
		const lines = window.render(70);
		assert.ok(lines.length >= 10, `删除确认框高度应有充足留白，实际为 ${lines.length} 行`);
		assert.match(lines[0]!, /⚠ 删除模型 gpt-5/);
		assert.ok(styledTokens.includes("error"), "删除确认框应使用 error 警示色调");
		const rendered = lines.join("\n");
		assert.match(rendered, /demo\/gpt-5/);
		assert.ok(rendered.indexOf("确认删除模型") < rendered.indexOf("取消"), "确认删除项应排在第一项");
		assert.match(rendered, /Enter 确认删除.*Esc 取消/);
		window.handleInput("\x1b");
		assert.equal(await confirmed, false);

		// 普通选择弹窗（如上游模型列表）保持与整体一致的 borderMuted 外边框，不使用高亮外框。
		styledTokens.length = 0;
		const picker = window.choose("上游模型列表", [{ id: "gpt-5", label: "gpt-5" }], undefined, { searchable: true });
		window.render(70);
		assert.ok(styledTokens.includes("borderMuted"));
		assert.ok(!styledTokens.includes("borderAccent"));
		window.handleInput("\x1b");
		assert.equal(await picker, undefined);

		// 触发单行校验失败，继续输入后应立即清除旧红字。
		window.handleInput("\r");
		window.handleInput("\x15");
		window.handleInput("bad");
		window.handleInput("\r");
		assert.match(window.render(80).join("\n"), /必须以 https:\/\/ 开头/);
		window.handleInput("x");
		assert.doesNotMatch(window.render(80).join("\n"), /必须以 https:\/\/ 开头/);
		window.handleInput("\x1b");
		assert.equal(applied, "");
	} finally { window.dispose(); }
});

test("工作台组件：窄窗口删除确认保留完整对象标识，确认在首项且默认选中", { skip: !realRuntime }, async () => {
	const modelId = `${"model-segment-".repeat(8)}target`;
	const fullId = `provider/${modelId}`;
	const view: WorkbenchView = { page: { id: "models", title: "模型", rows: [], actions: [], back() {} } };
	const window = new ModelManagerWindow(tui, theme, () => view, () => {});
	try {
		const confirmed = window.confirm(`删除模型 ${modelId}`, "仅删除该模型，接入点与连接配置保留。", {
			subject: fullId,
			confirmLabel: "确认删除模型",
		});
		const lines = window.render(44);
		const body = lines.slice(1, -2).map((line) => line.slice(2, -2).trim()).join("");
		assert.ok(body.includes(fullId), "对象标识必须在正文中完整可读");
		assert.ok(!body.includes(`删除模型 ${modelId}`), "已有正文对象标识时不应把截断标题重复插进正文");
		window.handleInput("\x13"); // Ctrl+S 不应确认删除
		window.handleInput("\r");
		assert.equal(await confirmed, true);

		const cancelled = window.confirm("删除接入点配置", "连同删除其下全部 3 个模型，连接与认证配置一并移除。", {
			subject: "OpenAI 中转 (openai-relay)",
			confirmLabel: "确认删除接入点及 3 个模型",
			messageTone: "warning",
		});
		window.handleInput("\x1b[B"); // 切换到第二项“取消”
		assert.match(window.render(70).join("\n"), /Enter 取消操作/);
		window.handleInput("\r");
		assert.equal(await cancelled, false);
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
		const ctx = { cwd: agentDir, isProjectTrusted: () => true, modelRegistry: {
			async refresh() {
				if (failRegistry) throw new Error("fixture-registry-refresh-failure");
				return { aborted: false, errors: new Map() };
			},
			getError: () => undefined,
		}, ui: {
			notify() {}, async custom(factory: (...args: any[]) => ModelManagerWindow) { window = factory(tui, theme, {}, () => {}); },
		} } as any;
		await runWorkbench({ registerProvider() { throw new Error("fixture-provider-refresh-failure"); } } as any, ctx);
		const page = () => (window as unknown as { getView(): WorkbenchView }).getView().page;
		await page().actions.find((action) => action.key === "n")!.run();
		page().rows.find((row) => row.id === "providerId")!.edit!.apply("saved-provider");
		const rewrite = () => page().rows.find((row) => row.id === "codexPromptRewriteEnabled")!;
		assert.equal(rewrite().selected, "on");
		await rewrite().adjust!(-1);
		assert.equal(rewrite().selected, "off");
		await page().save!();
		assert.equal(page().id, "edit-provider:saved-provider");
		assert.equal(page().dirty, false);
		assert.ok(window!.render(100).join("\n").includes("registry"));
		page().rows.find((row) => row.id === "providerName")!.edit!.apply("Edited again");
		await page().save!();
		assert.equal(page().dirty, false);
		assert.equal(JSON.parse(await readFile(modelsPath, "utf8")).providers["saved-provider"].name, "Edited again");

		await page().back();
		assert.equal(page().id, "providers");
		assert.equal(window!.selectedRow(), "saved-provider");
		window!.handleInput("e");
		for (let attempt = 0; attempt < 100 && (window as any).running; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(page().id, "edit-provider:saved-provider");
		assert.equal(page().rows.find((row) => row.id === "providerName")!.edit!.value, "Edited again");
		assert.equal(rewrite().selected, "off", "重新打开接入后保留关闭选择");
		assert.equal(page().rows.find((row) => row.id === "clientHeaderProfile")!.selected, "recommended");
		page().rows.find((row) => row.id === "providerName")!.edit!.apply("Keep this draft");
		const concurrent = JSON.parse(await readFile(modelsPath, "utf8"));
		concurrent.providers["saved-provider"].baseUrl = "https://changed.test/v1";
		await writeFile(modelsPath, JSON.stringify(concurrent));
		await page().save!();
		assert.equal(page().dirty, true);
		assert.equal(page().rows.find((row) => row.id === "providerName")!.edit!.value, "Keep this draft");
		assert.match((window as any).notice.text, /目标配置已在其他地方更改/);
		assert.equal(await readFile(modelsPath, "utf8"), JSON.stringify(concurrent));
		await page().back();
		assert.equal(page().id, "providers");
		assert.equal(window!.selectedRow(), "saved-provider");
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
		saved.providers["saved-provider"].modelOverrides = { "old-model": { reasoning: false, maxTokens: 1000, headers: { "X-Test": "fixture-value" } } };
		await writeFile(modelsPath, JSON.stringify(saved));
		await page().back();
		await page().back();
		await page().rows.find((row) => row.id === "saved-provider")!.activate!();
		await page().rows.find((row) => row.id === "old-model")!.activate!();
		assert.match(page().warning ?? "", /modelOverrides.*reasoning.*maxTokens.*headers/);
		assert.doesNotMatch(page().warning ?? "", /X-Test|fixture-value/);
		page().rows.find((row) => row.id === "modelId")!.edit!.apply("renamed-model");
		failRegistry = false;
		await page().save!();
		assert.equal(page().id, "edit-model:saved-provider:renamed-model");
		assert.match(page().warning ?? "", /modelOverrides.*reasoning.*maxTokens.*headers/);
		assert.equal(page().dirty, false);
		assert.match((window as unknown as { notice?: { text: string } }).notice?.text ?? "", /fixture-provider-refresh-failure/);
		page().rows.find((row) => row.id === "modelName")!.edit!.apply("Edited model");
		await page().save!();
		assert.equal(page().dirty, false);
		const models = (await readState()).providers["saved-provider"]!.models;
		assert.equal(models.length, 1);
		assert.equal(models[0]!.id, "renamed-model");
		assert.equal(models[0]!.name, "Edited model");

		// 有未保存修改时返回直接默认丢弃，不弹二次确认框。
		page().rows.find((row) => row.id === "modelName")!.edit!.apply("Unsaved draft");
		assert.equal(page().dirty, true);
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
		const ctx = { cwd: agentDir, isProjectTrusted: () => true, mode: "tui", modelRegistry: { async refresh() { throw new Error("fixture-registry-refresh-failure"); } }, ui: {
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

		await page().back();
		await page().actions.find((action) => action.key === "p")!.run();
		const template = page().actions.find((action) => action.key === "t")!.run();
		window!.handleInput("\r");
		await template;
		assert.equal(page().dirty, true, "套用模板属于未保存修改");
		await page().rows.find((row) => row.id === "enabled")!.adjust!(1);
		assert.match(page().rows.find((row) => row.id === "previewResult")!.value!, /已停用/);
		await page().save!();
		assert.equal(page().dirty, false);
		await page().back();
		assert.equal(page().rows.length, 1);
		const toggle = () => page().actions.find((action) => action.key === "x")!.run();
		await toggle();
		const first = window!;
		await loaded.extensions[0]!.commands.get("model-manager")!.handler("", ctx);
		try {
			await page().actions.find((action) => action.key === "p")!.run();
			assert.match(page().rows[0]!.label, /^●/);
			const firstPage = (first as unknown as { getView(): WorkbenchView }).getView().page;
			await firstPage.actions.find((action) => action.key === "x")!.run();
			await assert.rejects(async () => toggle(), /其他地方更改/);
			await page().back();
			await page().actions.find((action) => action.key === "p")!.run();
			assert.match(page().rows[0]!.label, /^○/, "另一窗口停用后不能被旧画面反向启用");
		} finally {
			window!.dispose();
			window = first;
		}
		await page().actions.find((action) => action.key === "d")!.run();
		assert.deepEqual(page().rows, [], "从工作台确认删除时应以状态文档校验目标");
	} finally {
		window?.dispose();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(root, { recursive: true, force: true });
	}
});
