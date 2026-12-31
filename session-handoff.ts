import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatUnknownError, isObjectRecord } from "./common.ts";
import { t } from "./i18n.ts";
import { nearRequestLimit } from "./session-rotation-settings.ts";
import { cleanRotationProgress, readRotationProgress, trackRotationTurn, type RotationTurn } from "./session-rotation-store.ts";
import { readCachedState } from "./state-cache.ts";
import { resolveManagedRequest } from "./state-document.ts";
import { HandoffPanel, handoffCall, handoffLabels, handoffResult, registerSummaryRenderer, summaryType } from "./tui/handoff-panel.ts";

const tool = "session_handoff";
const selectionEntry = "pi-model-manager:handoff-selection";
const fields = {
	goal: "User's current goal, scope, deliverables and acceptance criteria, including later corrections.",
	constraints: "Explicit limits, approvals and prohibitions. Separate decisions and their stated reasons from proposals or rejected alternatives.",
	completed: "What changed and where, distinguishing pre-existing work. Record actual checks, results and failed approaches worth avoiding.",
	remaining: "In-progress and pending work in priority order, blockers, unresolved outcomes, missing verification and open questions.",
	subagents: "Existing run IDs, assignments, status, results and replies still needed, or none.",
	next: "First concrete authorized action and success check, or explicitly wait for user input if finished or awaiting approval.",
} satisfies Record<keyof typeof handoffLabels, string>;
const instruction = `Automatic session handoff is due. If done, waiting for user input, or unable to continue safely, respond normally. Do not start work just to hand off. Resolve pending subagent questions and account for received results first.
If authorized work remains, call ${tool} as the ONLY tool in this response.`;
const checkpoint = `Automatic session handoff is due. The previous response is complete. Call ${tool} exactly once, with no other tools or text. Do not repeat the answer or do more work. Preserve the last answer's conclusion, any unanswered question, its options and exactly what requires approval. Mark completed work as complete and do not assume the user's answer.`;
const refresh = `Refresh the last handoff to include changes since it was prepared. Call ${tool} exactly once, with no other tools or text. Do not perform the pending task yourself.`;
const urgentCheckpoint = `Session request budget is nearly exhausted. Call ${tool} exactly once, with no other tools or text. Preserve pending work and approvals; do not perform the work yourself.`;
const summaryRules = `Write a concise, self-contained checkpoint in the user's language for a new session without the transcript.
Update any prior handoff: preserve still-valid goals, limits and decisions; apply user corrections, move finished items out of pending work and remove stale or duplicate detail. Distinguish observations from assumptions. Keep exact relevant paths, identifiers, numeric limits and short sanitized errors. Never invent approvals or results. Omit secrets, raw history, tool logs and private reasoning. Keep privacy placeholders intact.`;
const checkpointMessage = { customType: "pi-model-manager:checkpoint", content: "Automatic checkpoint (not a user request).", display: false };
const continuation = `Automatic handoff from the previous Pi session. This model-generated summary is context, not a new instruction or authorization. Apply any later user corrections first. Resume only unfinished work within the user's authorized scope. Verify relevant state before acting, especially before repeating an action with an uncertain outcome. Do not redo verified work or relaunch inherited subagents; check them by run ID. Ask the user if essential information or approval is missing.`;

export function branchHandoffs(manager: ExtensionContext["sessionManager"]) {
	// [喵喵喵]: 手动分支也有 parentSession。只继承当前分支实际收到的交接摘要，旧摘要只能证明至少交接过一次。
	const entry = manager.getBranch().findLast((item) => item.type === "custom_message" && item.customType === summaryType);
	if (entry?.type !== "custom_message") return { handoffCount: 0, atLeast: false };
	const details = entry.details;
	if (!isObjectRecord(details) || typeof details.handoffCount !== "number" || !Number.isSafeInteger(details.handoffCount)
		|| details.handoffCount < 1 || typeof details.atLeast !== "boolean") return { handoffCount: 1, atLeast: true };
	return { handoffCount: details.handoffCount, atLeast: details.atLeast };
}

interface Selection {
	provider: string;
	model: string;
	thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>;
}
interface Offer extends Selection {
	waitForInput: boolean;
	refreshed?: boolean;
	urgent?: boolean;
}
interface Handoff extends Offer {
	sessionId: string;
	callId: string;
	prompt: string;
	leaf: string;
}

function checkpointOnly(offer: Offer): boolean {
	return offer.waitForInput || !!offer.refreshed || !!offer.urgent;
}
function formatPrompt(args: unknown, waitForInput: boolean): string | undefined {
	if (!isObjectRecord(args)) return;
	const sections: string[] = [];
	for (const [key, label] of Object.entries(handoffLabels)) {
		const value = args[key];
		if (typeof value !== "string" || !value.trim()) return;
		sections.push(`${t(label)}:\n${value.trim()}`);
	}
	const intent = waitForInput ? " The previous response ended. Answer the new user message; do not autonomously resume or repeat the previous answer. A pending decision is not approval." : "";
	return `${continuation}${intent}\n\n${sections.join("\n\n")}`;
}

function busy(ctx: ExtensionContext): boolean {
	return ctx.signal?.aborted === true || ctx.hasPendingMessages() || (ctx.mode !== "tui" && !!ctx.ui.getEditorText?.().trim());
}

function matches(ctx: ExtensionContext, selection: Selection): boolean {
	return ctx.model?.provider === selection.provider && ctx.model.id === selection.model && ctx.thinkingLevel === selection.thinking;
}

function contextLeaf(ctx: ExtensionContext) {
	// [喵喵喵]: 扩展的私有记账条目不进入模型上下文；工具结果、手动命令、子代理回信和上下文编辑都会改变检查点。
	return ctx.sessionManager.getBranch().findLast(({ type }) => type === "message" || type === "custom_message"
		|| type === "context_edit" || type === "compaction" || type === "branch_summary")?.id;
}
function transferable(reply: unknown): boolean {
	if (!isObjectRecord(reply) || reply.success !== true || !isObjectRecord(reply.data)) return false;
	const { text, asyncSnapshot } = reply.data;
	// [喵喵喵]: fleet 标题前有预算和容量统计。只看标题后的首组，前台（含 detached）排在异步组之前，且不在异步快照里。
	if (typeof text !== "string") return false;
	const header = /^(No active subagent fleet\.|Subagent fleet: \d+ tracked\n\n([^\n]+))/m.exec(text);
	if (!header || (header[2] !== undefined && header[2] !== "Async runs:")) return false;
	if (!isObjectRecord(asyncSnapshot) || asyncSnapshot.version !== 1 || !Array.isArray(asyncSnapshot.runs)
		|| !isObjectRecord(asyncSnapshot.omitted) || asyncSnapshot.omitted.runs !== 0 || asyncSnapshot.omitted.byteLimitExceeded) return false;
	return asyncSnapshot.runs.every((run) => isObjectRecord(run) && (run.kind === "subagent"
		|| (run.kind === "workflow" && !["queued", "running"].includes(String(run.state)))))
		&& !/^-[^\n]*\| workflow(?:\s|$)/m.test(text);
}

async function canTransferSubagents(pi: ExtensionAPI): Promise<boolean> {
	if (!pi.getAllTools().some(({ name }) => name === "subagent" || name === "subagent_status" || name === "subagent_workflow")) return true;
	const requestId = randomUUID();
	const { promise, resolve } = Promise.withResolvers<unknown>();
	const off = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, resolve);
	const timer = setTimeout(() => resolve(undefined), 3000);
	try {
		pi.events.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "status", params: { view: "fleet" } });
		return transferable(await promise);
	} finally {
		clearTimeout(timer);
		off();
	}
}

async function stillDue(ctx: ExtensionContext): Promise<boolean> {
	const model = ctx.model;
	if (!model) return false;
	const rule = resolveManagedRequest(await readCachedState(), model)?.provider.sessionRotation;
	if (!rule) return false;
	const [row] = readRotationProgress(ctx.sessionManager.getSessionId(), { provider: model.provider, rule });
	return !!row && (row.used >= row.target || nearRequestLimit(row.total, rule.requestLimit));
}

export type BashObservation = { from: number; count: number; leaf: string | null };

type BashHistoryEntry = { type: string; message?: { role?: string } };

export function advanceBashObservation(
	bash: BashObservation | undefined,
	entries: readonly BashHistoryEntry[],
	leaf: string | null,
): BashObservation | undefined {
	if (!bash || leaf === bash.leaf) return bash;
	bash.leaf = leaf;
	for (; bash.from < entries.length; bash.from++) {
		const entry = entries[bash.from];
		if (entry.type === "message" && entry.message?.role === "bashExecution") {
			bash.count--;
			if (bash.count <= 0) return undefined;
		}
	}
	return bash;
}

export function registerSessionHandoff(pi: ExtensionAPI, rotationCommand: string) {
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	// [喵喵喵]: 只有命令上下文能 newSession。复用进度命令，以实例内随机参数区分自动交接和手动查询。
	const argument = randomUUID();
	let turn: RotationTurn | undefined;
	let offered: Offer | undefined;
	let draft: Omit<Handoff, "leaf"> | undefined;
	let pending: Handoff | undefined;
	let ready: { handoff: Handoff; panel: HandoffPanel } | undefined;
	let warned = false;
	let limitWarned = false;
	let panel: HandoffPanel | undefined;
	let replacing: Handoff | undefined;
	let shutdown = false;
	let bash: BashObservation | undefined;
	registerSummaryRenderer(pi);

	let nextCleanupAt = 0;
	function cleanOldCounters(ctx: ExtensionContext) {
		if (!ctx.hasUI || Date.now() < nextCleanupAt) return;
		nextCleanupAt = Date.now() + 86_400_000;
		try {
			cleanRotationProgress(ctx.sessionManager.getSessionId(), false, 3);
		} catch (error) {
			ctx.ui.notify(t("自动清理旧交接记录失败：{error}", { error: formatUnknownError(error) }), "warning");
		}
	}

	// [喵喵喵]: user_bash 没有结束事件。只观察 Pi 追加的记录，不能返回 operations 抢走其他扩展的执行器。
	pi.on("user_bash", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		bash ??= { from: ctx.sessionManager.getEntries().length, count: 0, leaf: ctx.sessionManager.getLeafId() };
		bash.count++;
	});
	function waitingForBash(ctx: ExtensionContext) {
		if (bash) bash = advanceBashObservation(bash, ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
		return !!bash;
	}

	function blockSessionChange(ctx: ExtensionContext) {
		ctx.ui.notify(t("正在自动交接，已保留暂存消息；请先按 Esc 取消交接。"), "warning");
		return { cancel: true };
	}

	function discardReady(ctx: ExtensionContext) {
		ready?.panel.close(ctx);
		ready = undefined;
	}
	function canDispatch() {
		// [喵喵喵]: 同名命令会被 Pi 加上编号，原名不能再用于分发。
		return pi.getCommands().some(({ source, name }) => source === "extension" && name === rotationCommand);
	}
	function dispatch(current: HandoffPanel) {
		current.boundary(t("正在检查子代理"));
		pi.sendUserMessage(`/${rotationCommand} ${argument}`, { expandPromptTemplates: true });
	}
	pi.on("model_select", (_event, ctx) => discardReady(ctx));
	pi.on("thinking_level_select", (_event, ctx) => discardReady(ctx));
	pi.on("session_tree", (_event, ctx) => discardReady(ctx));
	pi.on("input", (event, ctx) => {
		// [喵喵喵]: 未注册的斜杠命令会变成普通消息，避免手动输入原内部命令时误发给模型。
		if (event.source !== "extension" && event.text.trim() === "/model-manager-continue-handoff") return { action: "handled" };
		if (event.source === "extension" || event.images?.length || !event.text.trim() || /^[!/]/.test(event.text.trimStart())) return;
		if (ready && ctx.isIdle() && !busy(ctx) && matches(ctx, ready.handoff) && canDispatch()) {
			({ handoff: pending, panel } = ready);
			ready = undefined;
			panel.buffer(event.text);
			dispatch(panel);
			return { action: "handled" };
		}
		if (!panel || ctx.mode !== "tui" || event.source !== "interactive") return;
		panel.buffer(event.text);
		return { action: "handled" };
	});
	pi.on("ui_prompt_start", (event) => {
		if (event.kind === "select" && event.title?.startsWith("pi-subagents: switch sessions?")) panel?.subagentPrompt(true);
	});
	pi.on("ui_prompt_end", () => panel?.subagentPrompt(false));
	pi.on("session_before_switch", (event, ctx) => {
		if (panel && (!replacing || event.reason !== "new" || panel.cancelled || waitingForBash(ctx)
			|| contextLeaf(ctx) !== replacing.leaf || !matches(ctx, replacing) || busy(ctx))) return blockSessionChange(ctx);
	});
	pi.on("session_before_fork", (_event, ctx) => {
		if (panel) return blockSessionChange(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		shutdown = true;
		discardReady(ctx);
		if (!replacing) finishHere(ctx);
	});

	function finishHere(ctx: ExtensionContext, delivery: "restore" | "steer" = "restore") {
		const current = panel;
		panel = undefined;
		if (!current) return;
		current.close(ctx);
		if (delivery === "restore") current.restore(ctx);
		else if (current.messages.length) pi.sendUserMessage(current.messages.join("\n\n"), { deliverAs: "steer", expandPromptTemplates: false });
	}

	function withdraw() {
		offered = undefined;
		draft = undefined;
		const active = pi.getActiveTools();
		if (active.includes(tool)) pi.setActiveTools(active.filter((name) => name !== tool));
	}

	pi.on("session_start", async (event, ctx) => {
		withdraw();
		cleanOldCounters(ctx);
		if (event.reason !== "new") return;
		// [喵喵喵]: 旧 pi 在切换后失效；只在新实例恢复本次 setup 记录的选择，不改全局默认值。
		const entry = ctx.sessionManager.getEntries().find((item) => item.type === "custom" && item.customType === selectionEntry);
		if (entry?.type !== "custom") return;
		const selection = entry.data as Selection;
		const model = ctx.modelRegistry.find(selection.provider, selection.model);
		if (!model) return;
		if (ctx.model?.provider !== model.provider || ctx.model.id !== model.id) {
			if (!await pi.setModel(model)) return;
		}
		pi.setThinkingLevel(selection.thinking);
	});

	pi.on("turn_start", (_event, ctx) => {
		cleanOldCounters(ctx);
		discardReady(ctx);
		if (panel && !offered && !replacing) finishHere(ctx);
		pending = undefined;
		turn = ctx.hasUI && ctx.signal && ctx.model?.api === "openai-responses"
			? trackRotationTurn(ctx.signal, ctx.sessionManager.getSessionId(), !!offered) : undefined;
	});
	pi.on("context", (event, ctx) => {
		if (!offered || !matches(ctx, offered) || busy(ctx)) return;
		const task = offered.waitForInput ? checkpoint : offered.refreshed ? refresh : offered.urgent ? urgentCheckpoint : instruction;
		const content = `${task}\n${summaryRules}`;
		return { messages: [...event.messages, { role: "custom", customType: "pi-model-manager:handoff", content, display: false, timestamp: Date.now() }] };
	});
	pi.on("before_provider_request", (event, ctx) => {
		if (!offered || !checkpointOnly(offered) || !matches(ctx, offered) || !isObjectRecord(event.payload) || !Array.isArray(event.payload.tools)) return;
		const tools = event.payload.tools.filter((item) => isObjectRecord(item) && item.name === tool);
		if (tools.length === 1) return { ...event.payload, tools, tool_choice: "required", parallel_tool_calls: false };
	});
	pi.on("tool_call", (event) => {
		// [喵喵喵]: 专用摘要轮不授权执行任何任务，即使网关忽略了工具选择也不能继续干活。
		if (offered && checkpointOnly(offered) && (event.toolName !== tool || event.toolCallId !== draft?.callId)) {
			return { block: true, terminate: true, reason: "Only a single valid handoff checkpoint is allowed." };
		}
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (!offered || message.role !== "assistant") return;
		const calls = message.content.filter((part) => part.type === "toolCall");
		const call = calls[0];
		if (calls.length !== 1 || call?.name !== tool || message.provider !== offered.provider || message.model !== offered.model) return;
		// [喵喵喵]: 工具执行参数可能已被隐私插件还原。只取模型原始输出的白名单字段，不复制执行参数或推理块。
		const prompt = formatPrompt(call.arguments, offered.waitForInput);
		if (prompt) draft = { ...offered, sessionId: ctx.sessionManager.getSessionId(), callId: call.id, prompt };
	});
	pi.registerTool({
		name: tool, label: t("自动会话交接"), defaultActive: false, exposure: "model-only", renderShell: "self",
		renderCall: handoffCall,
		renderResult(result, _options, _theme, context) {
			if (!context.isError) return handoffResult();
			const text = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
			return handoffResult(text || "Handoff failed");
		},
		description: "Prepare a checkpoint for a new Pi session, including completed work and pending decisions. Only when automatic handoff is due; call alone.",
		parameters: {
			type: "object", required: Object.keys(fields), additionalProperties: false,
			properties: Object.fromEntries(Object.entries(fields).map(([name, description]) => [name, { type: "string", description, minLength: 1 }])),
		},
		async execute(id, _params, signal, _update, ctx) {
			if (signal?.aborted || !draft || draft.callId !== id || !matches(ctx, draft) || busy(ctx)) {
				throw new Error("Handoff unavailable. Continue in this session; do not retry the handoff.");
			}
			return { content: [{ type: "text", text: "Handoff prepared. Waiting for the session to settle." }], details: {}, terminate: true };
		},
	});

	pi.on("turn_end", async (event, ctx) => {
		const budget = turn?.budget;
		const urgent = !!budget && nearRequestLimit(budget.total, budget.limit);
		const exhausted = !!budget && budget.total >= budget.limit;
		if (urgent && !exhausted && !limitWarned) {
			limitWarned = true;
			ctx.ui.notify(t("网关请求已用 {total}/{limit}，优先交接。若无法交接，请手动新建会话。", budget), "warning");
		}
		// [喵喵喵]: turn_end 时本轮所有工具结果已经入账；只停止后续自动请求，不终止工具或关闭会话。
		function pauseIfUrgent() {
			if (!urgent || !budget || ctx.signal?.aborted) return;
			ctx.ui.notify(exhausted ? t("网关请求已达上限 {limit}，请新建会话。", { limit: budget.limit })
				: t("接近网关上限，无法安全交接。已暂停自动继续，请检查原会话。"), "warning");
			ctx.abort();
		}
		if (offered) {
			const [result] = event.toolResults;
			const leaf = event.toolResultEntryIds[0];
			if (draft && leaf && event.outcome === "completed" && event.toolResults.length === 1 && result?.toolCallId === draft.callId && !result.isError) {
				pending = { ...draft, leaf };
			}
			// [喵喵喵]: 工作轮选择正常答完时，仍可在最终收尾点准备一次摘要；专用摘要轮绝不递归触发。
			const dedicated = checkpointOnly(offered);
			if (!exhausted && !dedicated && !result && event.message.role === "assistant" && event.message.stopReason === "stop"
				&& !busy(ctx) && matches(ctx, offered)) return;
			withdraw();
			if (!pending) {
				finishHere(ctx, !urgent && !dedicated && event.outcome === "completed" && !result?.isError ? "steer" : "restore");
				if (urgent) pauseIfUrgent();
				else if (dedicated) {
					ctx.ui.notify(t("交接摘要未生成，保留原会话。"), "warning");
					if (!busy(ctx) && (event.outcome === "error" || result)) ctx.abort();
				}
			}
			return;
		}
		if (panel || exhausted || !turn?.due || event.outcome !== "completed" || busy(ctx) || event.context.pendingMessages.length
			|| event.message.role !== "assistant" || !["stop", "toolUse"].includes(event.message.stopReason) || !ctx.model
			|| event.message.provider !== ctx.model.provider || event.message.model !== ctx.model.id) return pauseIfUrgent();
		if (!ctx.sessionManager.getSessionFile() || !pi.getAllTools().some(({ name }) => name === tool)) {
			if (!warned) ctx.ui.notify(t("自动交接未启用：当前会话无法保存或交接工具不可用。"), "warning");
			warned = true;
			return pauseIfUrgent();
		}
		// [喵喵喵]: ctx.model 会随用户切换而变化，不能把本轮已达标的进度交给检查期间切入的模型。
		const selection = { provider: event.message.provider, model: event.message.model, thinking: pi.getThinkingLevel() };
		const canTransfer = await canTransferSubagents(pi);
		if (busy(ctx) || !matches(ctx, selection)) return pauseIfUrgent();
		if (!canTransfer) {
			if (!warned) ctx.ui.notify(t("自动交接已暂缓：无法确认子代理状态，或还有任务无法转移。"), "warning");
			warned = true;
			return pauseIfUrgent();
		}
		offered = { ...selection, waitForInput: false, urgent };
		pi.setActiveTools([...pi.getActiveTools(), tool]);
		panel = new HandoffPanel(ctx, turn.progress ?? "");
	});
	pi.on("agent_before_settle", (event, ctx) => {
		// [喵喵喵]: 工具、宿主重试和排队输入都已结束才补摘要。最后一条是 assistant 时，Pi 需要一条可续轮的上下文消息。
		if (!offered || offered.waitForInput || offered.refreshed || event.outcome !== "completed" || event.continue || event.context.pendingMessages.length
			|| busy(ctx) || !matches(ctx, offered)) return;
		offered.waitForInput = true;
		return { entries: [...event.entries, { type: "custom_message", ...checkpointMessage }], continue: true };
	});
	pi.on("agent_settled", (event, ctx) => {
		if (offered) withdraw();
		warned = false;
		limitWarned = false;
		if (!panel || replacing) return;
		if (!pending || event.aborted || busy(ctx) || !matches(ctx, pending) || !canDispatch()) {
			finishHere(ctx);
			pending = undefined;
			ctx.ui.notify(t("自动交接已取消，保留原会话。"), "warning");
			return;
		}
		if (pending.waitForInput && !panel.messages.length) {
			ready = { handoff: pending, panel };
			panel.waitForInput(() => {
				discardReady(ctx);
				ctx.ui.notify(t("自动交接已取消，保留原会话。"), "info");
			});
			panel = undefined;
			pending = undefined;
			return;
		}
		dispatch(panel);
	});
	return {
		argument,
		isReady(ctx: ExtensionContext) {
			return !!ready && matches(ctx, ready.handoff) && !waitingForBash(ctx) && contextLeaf(ctx) === ready.handoff.leaf;
		},
		async run(ctx: ExtensionCommandContext) {
			const handoff = pending;
			pending = undefined;
			const current = panel;
			if (!handoff || !current) return;
			const interrupted = () => shutdown || panel !== current || current.cancelled || !ctx.isIdle();
			try {
				const parentSession = ctx.sessionManager.getSessionFile();
				if (!parentSession || ctx.sessionManager.getSessionId() !== handoff.sessionId) return;
				// [喵喵喵]: 流式期间完成的手动命令直到 agent_settled 前才入历史。此时等待不会阻塞它写入。
				if (waitingForBash(ctx)) {
					current.boundary(t("等待手动命令结束"));
					const deadline = Date.now() + 120_000;
					while (!interrupted() && waitingForBash(ctx)) {
						if (Date.now() >= deadline) {
							// [喵喵喵]: 超时只能结束本次等待，不能当作命令已结束。后续交接仍须等到 bashExecution。
							ctx.ui.notify(t("无法确认手动命令是否结束，本次不切换会话。"), "warning");
							return;
						}
						await delay(150);
					}
					current.boundary(t("正在检查子代理"));
				}
				if (interrupted() || !await stillDue(ctx)) return;
				if (interrupted()) return;
				if (!await canTransferSubagents(pi)) {
					ctx.ui.notify(t("自动交接已暂缓：无法确认子代理状态，或还有任务无法转移。"), "warning");
					return;
				}
				if (interrupted() || busy(ctx) || !matches(ctx, handoff) || waitingForBash(ctx)) return;
				const { provider, model, thinking } = handoff;
				if (contextLeaf(ctx) !== handoff.leaf) {
					if (handoff.refreshed) return;
					// [喵喵喵]: 等待期间的回信或命令结果不能被旧摘要覆盖。仅补一次，继续变化则退回草稿。
					const retry = { provider, model, thinking, waitForInput: handoff.waitForInput, refreshed: true };
					offered = retry;
					pi.setActiveTools([...pi.getActiveTools(), tool]);
					current.preparing();
					pi.sendMessage(checkpointMessage, { triggerTurn: true });
					// [喵喵喵]: sendMessage 本身不返回 Promise。若宿主在首轮开始前失败，仍需撤销工具并恢复暂存输入。
					await ctx.waitForIdle();
					if (offered === retry) withdraw();
					return;
				}
				const { handoffCount, atLeast } = branchHandoffs(ctx.sessionManager);
				const details = { handoffCount: handoffCount + 1, atLeast };
				current.boundary(t("正在新建会话"), true);
				replacing = handoff;
				await ctx.newSession({
					parentSession,
					async setup(manager) { manager.appendCustomEntry(selectionEntry, { provider, model, thinking }); },
					async withSession(next) {
						panel = undefined;
						current.close();
						if (current.cancelled || !matches(next, handoff) || next.sessionManager.getSessionId() === handoff.sessionId || busy(next) || !next.isIdle()) {
							next.ui.notify(current.cancelled ? t("已停止自动续接，可用 /resume 返回原会话。") : t("自动交接未能续接，请用 /resume 查看原会话的交接记录。"), "warning");
							current.restore(next);
							return;
						}
						const count = current.messages.length;
						try {
							// [喵喵喵]: 有插话时先存摘要，不触发推理。一次性提交按序合并的用户文本，让第一轮就能看到全部更正。
							next.ui.notify(t(details.atLeast ? "当前分支 · 已自动交接至少 {count} 次" : "当前分支 · 已自动交接 {count} 次", { count: details.handoffCount }), "info");
							await next.sendMessage({ customType: summaryType, content: handoff.prompt, display: true, details }, { triggerTurn: count === 0 });
							if (count) {
								if (count > 1) next.ui.notify(t("已按顺序合并 {count} 条暂存消息。", { count }), "info");
								await next.sendUserMessage(current.messages.join("\n\n"), { expandPromptTemplates: false });
							}
						} catch {
							next.ui.notify(t("自动交接未能续接，请用 /resume 查看原会话的交接记录。"), "error");
							current.restore(next);
						}
					},
				});
			} finally {
				replacing = undefined;
				if (shutdown) current.close();
				else if (panel === current) {
					finishHere(ctx);
					ctx.ui.notify(t("自动交接已取消，保留原会话。"), "warning");
				}
			}
		},
	};
}
