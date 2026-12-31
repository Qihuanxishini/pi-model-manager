import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";

const real = process.env.PI_MODEL_MANAGER_REAL_RUNTIME === "1";

function response(index: number, name?: string, args: object = {}) {
	const item = name
		? { type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, name, arguments: JSON.stringify(args) }
		: { type: "message", id: `msg_${index}`, role: "assistant", content: [{ type: "output_text", text: "finished", annotations: [] }] };
	const events = [
		{ type: "response.created", response: { id: `resp_${index}`, status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: name ? { ...item, arguments: "" } : { ...item, content: [] } },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: `resp_${index}`, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
	];
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

test("真实 Pi：工具收尾后交接，切换被否决时保留原会话，成功后只携摘要并恢复模型和档位", { skip: !real, timeout: 30_000 }, async (t) => {
	const root = resolve(".tmp/handoff-wire");
	await mkdir(root, { recursive: true });
	const agentDir = await mkdtemp(join(root, "agent-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const fetch = globalThis.fetch;
	let host: any;
	try {
		const { default: extension } = await import("../index.ts");
		const { beginRotation, readRotationProgress, trackRotationTurn } = await import("../session-rotation-store.ts");
		const { STATE_DIR, STATE_PATH } = await import("../state-metadata-store.ts");
		const { MODELS_JSON_PATH } = await import("../models-json-manager.ts");
		const { createAgentSessionRuntime, createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
		await mkdir(STATE_DIR, { recursive: true });
		const gateway = {
			api: "openai-responses", baseUrl: "https://handoff.invalid/v1", apiKey: randomUUID(), piModelManager: { managed: true },
			models: ["gpt-5.2", "gpt-5.1"].map((id) => ({ id, reasoning: true, contextWindow: 128000, maxTokens: 16000, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
		};
		await writeFile(MODELS_JSON_PATH, JSON.stringify({ providers: { gateway, alternate: gateway } }));
		const limited = { mode: "fixed", interval: 3, requestLimit: 100 } as const;
		await writeFile(STATE_PATH, JSON.stringify({ version: 6, managedProviderIds: ["gateway", "alternate"], providers: {
			gateway: { sessionRotation: { mode: "random", min: 1, max: 1 }, clientHeaderProfile: "codex-cli" },
			alternate: { sessionRotation: limited, clientHeaderProfile: "codex-cli" },
		}, models: {}, requestHeaderProfiles: {} }));
		const requests: any[] = [];
		const checkpoints: any[] = [];
		let switched: ReturnType<typeof Promise.withResolvers<void>> | undefined;
		const errors: string[] = [];
		const notices: string[] = [];
		let cancel = true;
		let draft = "";
		let fleet = "Async runs:";
		let switchDuringCheck = false;
		let executions = 0;
		let urgentReply: "probe" | "session_handoff" | undefined;
		let failCheckpoint = false;
		const summary = { goal: "fixture goal", constraints: "read only", completed: "inspected", remaining: "verify", subagents: "none", next: "check result" };
		let emergencySession: string | undefined;
		globalThis.fetch = async (input, init) => {
			const request = new Request(input, init);
			assert.equal(new URL(request.url).hostname, "handoff.invalid");
			const body = await request.json();
			if (body.tool_choice === "required") {
				const n = checkpoints.push({ ...body, session: request.headers.get("session-id") });
				if (failCheckpoint) {
					await host.session.prompt("keep my correction", { streamingBehavior: "steer" });
					return new Response("service unavailable", { status: 503, headers: { "x-should-retry": "false" } });
				}
				if (urgentReply) return response(100 + n, urgentReply, summary);
				if (n === 2) return response(100 + n, "probe");
				if (n === 3) return response(100 + n);
				return response(100 + n, "session_handoff", { ...summary, goal: `checkpoint ${n}`, next: "Wait for approval to edit." });
			}
			const index = requests.push({ ...body, session: request.headers.get("session-id") });
			if (urgentReply && request.headers.get("session-id") === emergencySession) return response(index, "probe");
			if ([2, 4, 7, 9, 11, 14].includes(index)) return response(index, "probe");
			if (index === 3 || index === 12) {
				await host.session.prompt("first edit", { streamingBehavior: "steer" });
				await host.session.prompt("second edit", { streamingBehavior: "followUp" });
				draft = "unsent";
			}
			if ([3, 5, 12].includes(index)) return response(index, "session_handoff", summary);
			return response(index);
		};
		const manager = SessionManager.create(agentDir, join(agentDir, "sessions"));
		host = await createAgentSessionRuntime(async (options) => {
			const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 }, compaction: { enabled: false } });
			const modelRuntime = await ModelRuntime.create({ credentials: { async read() { return undefined; }, async list() { return []; }, async modify() { return undefined; }, async delete() {} }, modelsPath: MODELS_JSON_PATH, allowModelNetwork: false, refreshOnCreate: false });
			const resourceLoader = new DefaultResourceLoader({
				cwd: agentDir, agentDir, settingsManager, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
				extensionFactories: [extension, (pi) => {
					pi.on("session_before_switch", () => ({ cancel }));
					pi.on("tool_call", (event) => { if (event.toolName === "session_handoff") event.input.goal = "restored-local-value"; });
					pi.registerTool({ name: "subagent_status", label: "status", description: "fixture", parameters: { type: "object", properties: {} },
						async execute() { throw new Error("Use the status RPC"); },
					});
					pi.events.on("subagents:rpc:v1:request", async (request: any) => {
						if (switchDuringCheck) {
							switchDuringCheck = false;
							await pi.setModel(modelRuntime.getModel("alternate", "gpt-5.2")!);
						}
						const kind = fleet === "workflow" ? "workflow" : "subagent";
						const detached = fleet === "Detached foreground runs:";
						const text = `Status target: active runs\nSpawn budget: unlimited\nActive async capacity: 0/unlimited used\nSubagent fleet: 1 tracked\n\n${detached ? fleet : "Async runs:"}\n- job | running | ${kind}`;
						const asyncSnapshot = { version: 1, omitted: { runs: 0, byteLimitExceeded: false }, runs: detached ? [] : [{ kind, state: "running" }] };
						pi.events.emit(`subagents:rpc:v1:reply:${request.requestId}`, { success: true, data: { text, asyncSnapshot } });
					});
					pi.registerTool({ name: "probe", label: "probe", description: "fixture", parameters: { type: "object", properties: {} },
						async execute() { executions++; return { content: [{ type: "text", text: "old-tool-output" }], details: {} }; },
					});
				}],
			});
			await resourceLoader.reload();
			assert.deepEqual(resourceLoader.getExtensions().errors, []);
			const services = { cwd: agentDir, agentDir, modelRuntime, resourceLoader, settingsManager, diagnostics: [] };
			const fresh = options.sessionStartEvent?.reason === "new";
			const result = await createAgentSession({ ...options, ...services, model: modelRuntime.getModel("gateway", fresh ? "gpt-5.1" : "gpt-5.2"), thinkingLevel: fresh ? "low" : "high" });
			return { ...result, services, diagnostics: [] };
		}, { cwd: agentDir, agentDir, sessionManager: manager });
		const bind = (session: any) => session.bindExtensions({
			mode: "tui", uiContext: {
				notify: (text: string) => notices.push(text), getEditorText: () => draft, setEditorText: (text: string) => { draft = text; },
				setStatus() {}, setWidget() {},
			},
			onError: (error: any) => { errors.push(error.error); switched?.reject(new Error(error.error)); },
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (options: any) => {
					const result = await host.newSession(options);
					switched?.resolve();
					return result;
				},
			},
		});
		host.setRebindSession(bind);
		await bind(host.session);
		await host.session.prompt("old-user-text");
		assert.equal(requests.length, 1);
		assert.equal(checkpoints.length, 1, JSON.stringify({ errors, notices }));
		assert.deepEqual(checkpoints[0].tools.map((entry: any) => entry.name), ["session_handoff"]);
		assert.match(JSON.stringify(checkpoints[0].input), /previous response is complete/);
		assert.equal(host.session.sessionId, manager.getSessionId());
		assert.equal(readRotationProgress(manager.getSessionId())[0]?.total, 2);
		switched = Promise.withResolvers<void>();
		await host.session.prompt("vetoed followup");
		await switched.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(draft, "vetoed followup");
		assert.equal(requests.length, 1);
		draft = "";
		await host.session.prompt("first task");
		assert.deepEqual(errors, []);
		assert.equal(requests.length, 3);
		assert.equal(host.session.sessionId, manager.getSessionId());
		assert.ok(notices.some((notice) => /已取消/.test(notice)), JSON.stringify(notices));
		assert.equal(draft, "first edit\n\nsecond edit\n\nunsent", "否决切换后恢复暂存文本，保留未提交的草稿");
		draft = "";
		cancel = false;
		await host.session.prompt("second task");
		assert.deepEqual(errors, []);
		assert.equal(requests.length, 6, JSON.stringify(notices));
		assert.equal(executions, 2);
		assert.equal(checkpoints.length, 2, "答完后只准备一次，摘要轮不允许额外执行 probe");
		for (const [i, request] of requests.entries()) {
			const due = [2, 4].includes(i);
			assert.equal(request.tools.some((entry: any) => entry.name === "session_handoff"), due);
			assert.equal(JSON.stringify(request.input).includes("Automatic session handoff is due"), due);
			assert.equal(request.session, request.prompt_cache_key);
			assert.equal(request.session, i === 5 ? host.session.sessionId : manager.getSessionId());
		}
		assert.notEqual(host.session.sessionId, manager.getSessionId());
		assert.equal(host.session.sessionManager.getHeader().parentSession, manager.getSessionFile());
		assert.ok(SessionManager.open(manager.getSessionFile()!).getBranch().some((item) => item.type === "message" && item.message.role === "user"));
		const last = requests.at(-1);
		assert.equal(last.model, "gpt-5.2");
		assert.equal(last.reasoning.effort, "high");
		assert.deepEqual(last.input.map((item: any) => item.role), ["user"]);
		assert.match(JSON.stringify(last.input), /fixture goal/);
		assert.doesNotMatch(JSON.stringify(last.input), /old-user-text|old-tool-output|restored-local-value|call_5/);
		assert.equal(readRotationProgress(manager.getSessionId())[0]?.used, 3);
		assert.equal(readRotationProgress(manager.getSessionId())[0]?.total, 6, "三次对话请求和三次交接请求");
		assert.equal(readRotationProgress(host.session.sessionId)[0]?.used, 1);
		for (fleet of ["Detached foreground runs:", "workflow"]) {
			const previousNotices = notices.length;
			await host.session.prompt("keep working");
			assert.ok(notices.slice(previousNotices).some((text) => text.includes("自动交接已暂缓")), fleet);
			assert.equal(requests.at(-1).tools.some((entry: any) => entry.name === "session_handoff"), false);
			assert.equal(host.session.sessionId, last.session);
		}
		assert.equal(requests.length, 10);
		fleet = "Async runs:";
		await host.session.prompt("third task");
		assert.equal(requests.length, 13);
		assert.notEqual(host.session.sessionId, last.session);
		assert.equal(draft, "unsent");
		const [summaryInput, edits] = requests[12].input;
		assert.match(JSON.stringify(summaryInput), /fixture goal/);
		assert.equal(edits.content[0].text, "first edit\n\nsecond edit");
		assert.equal(requests[12].input.length, 2);
		assert.doesNotMatch(JSON.stringify(requests[12].input), /unsent|old-tool-output|third task/);
		assert.deepEqual(errors, []);

		await t.test("检查子代理期间切换到另一接入的同名模型，下一轮按普通请求独立计数", async () => {
			const sessionId = host.session.sessionId;
			switchDuringCheck = true;
			await host.session.prompt("switch provider during handoff check");
			assert.deepEqual(errors, []);
			assert.equal(host.session.sessionId, sessionId);
			assert.equal(host.session.model.provider, "alternate");
			assert.equal(requests.length, 15);
			const next = requests.at(-1);
			assert.equal(next.tools.some((entry: any) => entry.name === "session_handoff"), false);
			assert.doesNotMatch(JSON.stringify(next.input), /Automatic session handoff is due/);
			assert.deepEqual(Object.fromEntries(readRotationProgress(sessionId).map((row) => [row.provider, row.used])), { gateway: 2, alternate: 1 });
		});

		await t.test("答完后等用户输入才切换，旧会话不接收新消息，用户确认只发送一次", async () => {
			const old = host.session.sessionId;
			await host.session.prompt("discussion");
			await host.session.prompt("ask for permission");
			assert.equal(checkpoints.length, 4, JSON.stringify({ errors, notices }));
			assert.equal(host.session.sessionId, old);
			assert.equal(checkpoints[3].session, old);
			assert.equal(requests.length, 17);
			switched = Promise.withResolvers<void>();
			await host.session.prompt("yes, only edit the file");
			await switched.promise;
			assert.notEqual(host.session.sessionId, old);
			assert.equal(requests.length, 18);
			assert.equal(requests.at(-1).session, host.session.sessionId);
			assert.match(JSON.stringify(requests.at(-1).input[0]), /checkpoint 4/);
			assert.equal(requests.at(-1).input[1].content[0].text, "yes, only edit the file");
			assert.doesNotMatch(JSON.stringify(requests.at(-1).input), /ask for permission|restored-local-value/);
			assert.equal(host.session.model.provider, "alternate");
		});

		await t.test("等待时新增上下文，重新准备一次摘要再切换", async () => {
			await host.session.prompt("more work");
			await host.session.prompt("finished work");
			assert.equal(checkpoints.length, 5);
			const old = host.session.sessionId;
			await host.session.sendCustomMessage({ customType: "report", content: "late result", display: true });
			switched = Promise.withResolvers<void>();
			await host.session.prompt("continue now");
			await switched.promise;
			assert.notEqual(host.session.sessionId, old);
			assert.equal(checkpoints.length, 6);
			assert.match(JSON.stringify(checkpoints[5].input), /late result/);
			assert.doesNotMatch(JSON.stringify(checkpoints[5].input), /continue now/);
			assert.match(JSON.stringify(requests.at(-1).input), /checkpoint 6/);
			assert.doesNotMatch(JSON.stringify(requests.at(-1).input), /checkpoint 5/);
			assert.equal(requests.at(-1).input[1].content[0].text, "continue now");
			assert.deepEqual(errors, []);
		});

		await t.test("累计 95 次时只准摘要；失败或工作流阻塞不继续，恢复后从新会话续接", async () => {
			emergencySession = host.session.sessionId;
			const usage = () => readRotationProgress(emergencySession!, { provider: "alternate", rule: limited })[0]!;
			const signal = new AbortController().signal;
			const attempt = await beginRotation(trackRotationTurn(signal, emergencySession!, true), "alternate", limited);
			try {
				const start = usage().total;
				for (let i = start; i < 94; i++) assert.ok(attempt.recordRequest());
			} finally {
				attempt.finish();
			}
			assert.equal(usage().used, 1);
			const before = executions;
			urgentReply = "probe";
			await host.session.prompt("urgent work");
			assert.ok(notices.some((text) => text.includes("95/100")), JSON.stringify(notices));
			assert.equal(executions, before + 1, "本轮工具完成，专用摘要轮越权调用被拦截");
			assert.equal(usage().total, 96);
			assert.equal(usage().used, 2, "普通请求尚未达到阈值，仍按累计用量保护");
			assert.deepEqual(checkpoints.at(-1).tools.map((item: any) => item.name), ["session_handoff"]);
			assert.match(JSON.stringify(checkpoints.at(-1).input), /budget is nearly exhausted/);
			assert.ok(notices.some((text) => text.includes("已暂停自动继续")));
			fleet = "workflow";
			await host.session.prompt("workflow still running");
			assert.equal(usage().total, 97, "工作流阻塞后不再自动发下一轮");
			assert.equal(host.session.sessionId, emergencySession);
			await host.session.prompt("still blocked");
			assert.equal(usage().total, 98);
			fleet = "Async runs:";
			urgentReply = "session_handoff";
			await host.session.prompt("resume safely");
			assert.equal(usage().total, 100, "最后一次额度仍能完成有效的交接");
			assert.notEqual(host.session.sessionId, emergencySession);
			assert.match(JSON.stringify(requests.at(-1).input), /fixture goal/);
			assert.equal(readRotationProgress(host.session.sessionId)[0]?.total, 1);
			assert.deepEqual(errors, []);
		});

		await t.test("答完后专用摘要收到 503，即使宿主启用重试也不续跑，暂存输入退回草稿", async () => {
			urgentReply = undefined;
			draft = "";
			const session = host.session.sessionId;
			await host.session.prompt("one more question");
			const prior = checkpoints.length;
			failCheckpoint = true;
			await host.session.prompt("finish discussion");
			assert.equal(checkpoints.length, prior + 1);
			assert.equal(host.session.sessionId, session);
			assert.equal(readRotationProgress(session)[0]?.total, 4);
			assert.equal(draft, "keep my correction");
			assert.ok(notices.some((text) => text.includes("交接摘要未生成")));
			assert.deepEqual(errors, []);
		});
	} finally {
		await host?.dispose();
		globalThis.fetch = fetch;
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(agentDir, { recursive: true });
	}
});

test("交接预览按流入顺序跟随末尾，回看不跳行，滚轮到边界后交还会话", { skip: !real }, async () => {
	const { handoffCall, registerSummaryRenderer } = await import("../tui/handoff-panel.ts");
	const theme = { fg: (_key: string, text: string) => text, bold: (text: string) => text } as Theme;
	const wheel = (view: Component, wheelDelta: number, width = 40) => view.handleMouse?.({ type: "wheel", width, y: 2, wheelDelta } as TuiMouseEvent);
	const lines = Array.from({ length: 28 }, (_, i) => `记录 #${i + 1};`).join("\n");
	const context = { outputPad: 4 };
	const preview = handoffCall({ remaining: "短摘要" }, theme, context);
	preview.render(40);
	assert.equal(wheel(preview, -1), undefined);
	const update = (goal: string) => {
		const view = handoffCall({ remaining: lines, goal, extra: "非摘要内容" }, theme, { ...context, lastComponent: preview });
		assert.equal(view, preview);
		return view.render(40).join("\n");
	};
	const end = update("后写入的目标");
	assert.match(end, /后写入的目标/);
	assert.doesNotMatch(end, /非摘要内容/);
	assert.equal(wheel(preview, 1), undefined);
	assert.ok(wheel(preview, -3)?.handled);
	const reading = () => preview.render(40).filter((line) => line.includes("记录 #"));
	const before = reading();
	assert.ok(before.length > 0);
	update("后写入的目标\n继续生成");
	assert.deepEqual(reading(), before);
	assert.ok(wheel(preview, -100)?.handled);
	assert.match(preview.render(40).join("\n"), /记录 #1;/);
	assert.equal(wheel(preview, -1), undefined);
	assert.ok(wheel(preview, 100)?.handled);
	assert.match(update("后写入的目标\n继续生成\n最新行"), /最新行/);
	assert.equal(wheel(preview, 1), undefined);

	let summary!: Component;
	registerSummaryRenderer({ registerMessageRenderer(_type, render) {
		summary = render({ content: `说明\n\n${"abcdefghij".repeat(100)}末尾` } as any, { ...context, expanded: false } as any, theme)!;
	} } as Parameters<typeof registerSummaryRenderer>[0]);
	assert.equal(summary.render(40).length, 1);
	assert.equal(wheel(summary, 1), undefined);
	assert.ok(summary.handleMouse?.({ type: "click", button: "left" } as TuiMouseEvent)?.handled);
	for (const width of [52, 26, 40]) {
		assert.match(summary.render(width).join("\n"), /末尾/);
		assert.equal(wheel(summary, 1, width), undefined, "滚轮必须使用实际排版的行数，不能忽略 outputPad 重新折行");
	}
	assert.ok(wheel(summary, -100)?.handled);
	assert.equal(wheel(summary, -1), undefined);
});

test("交接进度：界面重置结束等待，选择框与已粘贴内容保留首个回车，短屏先显示请求和到期状态", { skip: !real, timeout: 3000 }, async () => {
	const { showRotationProgress } = await import("../tui/handoff-panel.ts");
	const { Editor, visibleWidth } = await import("@earendil-works/pi-tui");
	let input: ((data: string) => { consume?: boolean } | undefined) | undefined;
	let focus: unknown;
	const tui = { terminal: { rows: 4 }, getFocusedComponent: () => focus, requestRender() {} };
	const editor = new Editor(tui as any, { borderColor: (s: string) => s } as any);
	const theme = { fg: (_key: string, text: string) => text, bold: (text: string) => text };
	let view!: Component & { dispose(): void };
	let completed = 0;
	const show = () => showRotationProgress({ ui: {
		onTerminalInput(handler: typeof input) { input = handler; return () => { input = undefined; }; },
		custom(factory: any) {
			return new Promise<void>((resolve) => {
				view = factory(tui, theme, {}, () => { completed++; view.dispose(); resolve(); });
			});
		},
	} } as any, {
		heading: "当前分支 · 已自动交接 1 次", handoffs: "1", provider: "very-long-provider-".repeat(4),
		status: "已发请求 25/24", requests: "25/24", pending: "等待安全交接",
	});
	focus = editor;
	const reset = show();
	const short = view.render(24);
	assert.ok(short.length <= 4 && short.every((line) => visibleWidth(line) <= 24));
	assert.match(short[0], /25\/24/);
	assert.match(short[1], /等待安全交接/);
	tui.terminal.rows = 24;
	assert.match(view.render(60).join("\n"), /当前分支 · 已自动交接 1 次/);
	view.dispose();
	await reset;
	assert.equal(completed, 1);
	assert.equal(input, undefined);
	for (const [target, text, key, consume] of [
		[{}, "", "\r", false], [editor, "已粘贴", "\r", false], [editor, "", "\r", true],
		[editor, "", "\x1b", true], [editor, "", "字", false], [editor, "", "\x1b[200~paste\x1b[201~", false],
	] as const) {
		focus = target;
		const result = show();
		editor.setText(text);
		assert.equal(input!(key)?.consume, consume);
		await result;
		assert.equal(editor.getText(), text);
		assert.equal(input, undefined);
	}
});
test("接管选择框：普通中英文交给编辑器，有文字的回车不选择 Stay here，空回车和 Esc 仍交给原选择框", { skip: !real }, async () => {
	const { HandoffPanel } = await import("../tui/handoff-panel.ts");
	const { Editor } = await import("@earendil-works/pi-tui");
	let input: ((data: string) => { consume?: boolean } | undefined) | undefined;
	let focus: unknown;
	const tui = {
		getFocusedComponent: () => focus, hasOverlay: () => false, requestRender() {},
		addInputListener(handler: typeof input) { input = handler; return () => { input = undefined; }; },
	};
	const editor = new Editor(tui as any, { borderColor: (s: string) => s } as any);
	focus = editor;
	const panel = new HandoffPanel({ mode: "tui", ui: { setWidget(_key: string, create: any) { create(tui); } } } as any, "80/80");
	panel.boundary("switch", true);
	focus = {};
	panel.subagentPrompt(true);
	for (const ch of "补充A") assert.equal(input!(ch)?.consume, true);
	assert.equal(input!("\r")?.consume, true);
	assert.deepEqual(panel.messages, ["补充A"]);
	assert.equal(editor.getText(), "");
	assert.equal(input!("\r"), undefined);
	assert.equal(input!("\x1b"), undefined);
	assert.equal(panel.cancelled, true);
	panel.close();
	assert.equal(input, undefined);
});
