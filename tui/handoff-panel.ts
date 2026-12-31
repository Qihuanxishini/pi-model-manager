import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import * as native from "@earendil-works/pi-tui";
import type { Component, EditorComponent, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { isObjectRecord } from "../common.ts";
import { t, type MessageKey } from "../i18n.ts";
import { plainTerminalText } from "./ui-helpers.ts";

export const summaryType = "pi-model-manager:handoff-summary";
const widget = "pi-model-manager:handoff";
export const handoffLabels = {
	goal: "原始目标与范围",
	constraints: "要求、禁令与已批准决策",
	completed: "已完成动作与结果",
	remaining: "未完成任务与阻塞",
	subagents: "子代理状态",
	next: "下一步已授权操作",
} as const satisfies Record<string, MessageKey>;
const previewFields = new Map<string, MessageKey>(Object.entries(handoffLabels));
const PREVIEW_BODY_LINES = 10;
const MESSAGE_BODY_LINES = 18;
const expandedMessageState = new WeakMap<object, { expanded: boolean; hostExpanded: boolean }>();

type ToolRenderContext = {
	lastComponent?: Component;
	outputPad?: number;
};

function safeSummaryText(value: string): string {
	return value.split(/\r?\n/).map(plainTerminalText).join("\n");
}

type Section = { label?: MessageKey; value: string };

function summaryFromArgs(args: unknown): Section[] {
	if (!isObjectRecord(args)) return [];
	// [喵喵喵]: 预览按实际流入顺序追加，否则后写入的字段可能一直藏在视口上方。
	return Object.entries(args).flatMap(([key, value]) => {
		const label = previewFields.get(key);
		return label && typeof value === "string" && value.trim() ? [{ label, value }] : [];
	});
}

function textContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.filter((item): item is { type: "text"; text: string } => isObjectRecord(item)
		&& item.type === "text" && typeof item.text === "string").map((item) => item.text).join("\n");
}

function summaryFromMessage(content: unknown): string {
	const source = textContent(content);
	const separator = source.indexOf("\n\n");
	const summary = separator >= 0 ? source.slice(separator + 2) : source;
	return summary.trim();
}

function sidePadding(width: number, outputPad: number): number {
	return Math.min(Math.max(0, outputPad), Math.max(0, Math.floor((width - 4) / 2)));
}

function frameTop(theme: Theme, width: number, title: string, position: string, section?: MessageKey): string {
	const label = native.truncateToWidth(title, width - 4, "…");
	const space = width - native.visibleWidth(label) - 4;
	const hint = position && native.visibleWidth(position) + 5 <= space ? ` ${position} ─` : "";
	const room = space - native.visibleWidth(hint);
	const context = section ? ` · ${t(section)}` : "";
	const subtitle = native.visibleWidth(context) + 2 <= room ? context : "";
	const gap = room - native.visibleWidth(subtitle);
	return theme.fg("borderMuted", "╭─ ") + theme.fg("accent", theme.bold(label)) + theme.fg("muted", subtitle)
		+ theme.fg("borderMuted", gap ? ` ${"─".repeat(gap - 1)}` : "") + theme.fg("muted", hint) + theme.fg("borderMuted", "╮");
}

function centeredDivider(label: string, width: number): string {
	if (width < 1) return "";
	const remaining = width - native.visibleWidth(label);
	if (remaining <= 0) return native.truncateToWidth(label, width, "…");
	const left = Math.floor(remaining / 2);
	return `${"─".repeat(left)}${label}${"─".repeat(remaining - left)}`;
}

type RotationSummary = {
	heading: string;
	handoffs: string;
	provider?: string;
	status: string;
	requests?: string;
	total?: string;
	pending?: string;
};

export function rotationDetails({ provider, status, total, pending }: RotationSummary): string[] {
	return [[provider, status].filter(Boolean).join(" · "), total, pending].filter((line): line is string => !!line);
}

export async function showRotationProgress(ctx: ExtensionContext, summary: RotationSummary): Promise<void> {
	const seconds = 5;
	const { heading, provider, status, requests, handoffs, total, pending } = summary;
	const lines = [heading, ...rotationDetails(summary)].map(plainTerminalText);
	const width = Math.min(60, Math.max(44, ...lines.map((line) => native.visibleWidth(line) + 4)));
	await ctx.ui.custom<void>((tui, theme, _keys, done) => {
		const target = focused(tui);
		let closed = false;
		// [喵喵喵]: Pi 重置界面时只调用 dispose，不会替命令结束 custom 的等待。
		const close = () => {
			if (closed) return;
			closed = true;
			clearTimeout(timer);
			unsubscribe();
			done();
		};
		const unsubscribe = ctx.ui.onTerminalInput((data) => {
			if (native.isKeyRelease(data)) return;
			const key = native.parseKey(data);
			if (!key && data.startsWith("\x1b") && !data.startsWith("\x1b[200~")) return;
			// [喵喵喵]: 读取进度时焦点可能已切到选择框，右键粘贴也可能绕过终端监听。
			const consume = isEditor(target) && focused(tui) === target
				&& (key === native.Key.escape || (key === native.Key.enter && !textOf(target)));
			close();
			return { consume };
		});
		const timer = setTimeout(close, seconds * 1000);
		return {
			invalidate() {},
			dispose: close,
			render(columns) {
				const height = tui.terminal.rows;
				const inner = Math.max(2, columns - 4);
				const wrapped = lines.map((line) => native.wrapTextWithAnsi(line, inner));
				if (columns < 6 || wrapped.flat().length + 2 > height) {
					const primary = requests && native.visibleWidth(status) > columns ? requests : status;
					return [theme.bold(primary), pending, t("交接 {count} 次", { count: handoffs }), total, provider && plainTerminalText(provider)]
						.filter((line): line is string => !!line).slice(0, height)
						.map((line) => native.truncateToWidth(line, columns, "…", true));
				}
				const edge = theme.fg("borderMuted", "│");
				const rows = wrapped.flatMap((parts, index) => parts.map((part) => {
					const text = native.truncateToWidth(part, inner, "…", true);
					return `${edge} ${index === 1 ? theme.bold(text) : text} ${edge}`;
				}));
				const hint = ` ${t("Esc / Enter 关闭")} `;
				const label = native.visibleWidth(hint) <= columns - 2 ? hint : " Esc ";
				const footer = centeredDivider(theme.fg("muted", label), columns - 2);
				return [
					frameTop(theme, columns, `↻ ${t("交接进度")}`, t("{seconds} 秒后关闭", { seconds })),
					...rows,
					theme.fg("borderMuted", `╰${footer}╯`),
				];
			},
		};
	}, { overlay: true, overlayOptions: { anchor: "center", width, maxHeight: "100%", nonCapturing: true } });
}

class SummaryViewport {
	private sections: (Section & { body: native.Text })[] = [];
	private scrollTop = 0;
	private maxScroll = 0;

	setSections(sections: Section[]): void {
		this.sections = sections.map(({ label, value }, index) => {
			const previous = this.sections[index];
			if (previous && previous.label === label && previous.value === value) return previous;
			return { label, value, body: new native.Text(safeSummaryText(value.trim()), 0, 0) };
		});
	}

	invalidate(): void {
		for (const section of this.sections) section.body.invalidate();
	}

	reset(): void {
		this.scrollTop = this.maxScroll = 0;
	}

	render(width: number, outputPad: number, theme: Theme, title: string, limit: number): string[] {
		if (width < 4) {
			this.reset();
			return [native.truncateToWidth(title, width, "…")];
		}
		const side = " ".repeat(sidePadding(width, outputPad));
		const boxWidth = width - side.length * 2;
		const inset = boxWidth >= 6 ? " " : "";
		const columns = boxWidth - 2 - inset.length * 2;
		const parts: { lines: readonly string[]; section?: MessageKey }[] = [];
		for (const { label, body } of this.sections) {
			if (label) parts.push({ lines: native.wrapTextWithAnsi(t(label), columns).map((line) => theme.fg("accent", line)) });
			parts.push({ lines: body.render(columns), section: label });
		}
		if (!parts.length) parts.push({ lines: [theme.fg("muted", t("摘要正在生成中"))] });

		const total = parts.reduce((sum, part) => sum + part.lines.length, 0);
		const following = this.scrollTop === this.maxScroll;
		this.maxScroll = Math.max(0, total - limit);
		this.scrollTop = following ? this.maxScroll : Math.min(this.scrollTop, this.maxScroll);
		const end = Math.min(total, this.scrollTop + limit);
		const mode = this.scrollTop === this.maxScroll ? "↕" : t("回看");
		const position = this.maxScroll ? `${mode} ${this.scrollTop + 1}–${end}/${total}` : "";
		const lines: string[] = [];
		const edge = theme.fg("borderMuted", "│");
		let start = 0;
		let context: MessageKey | undefined;
		for (const { lines: part, section } of parts) {
			if (start <= this.scrollTop && this.scrollTop < start + part.length) context = section;
			for (let i = Math.max(0, this.scrollTop - start); i < part.length && start + i < end; i++) {
				const line = native.truncateToWidth(part[i], columns, "…", true);
				lines.push(`${edge}${inset}${line}${inset}${edge}`);
			}
			start += part.length;
		}
		lines.unshift(frameTop(theme, boxWidth, title, position, context));
		lines.push(theme.fg("borderMuted", `╰${"─".repeat(boxWidth - 2)}╯`));
		return lines.map((line) => side + line + side);
	}

	handleMouse(event: TuiMouseEvent): { handled: true; render: true } | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return;
		// [喵喵喵]: 只按上一帧的实际折行范围滚动；到边界不消费事件，让 Pi 继续滚动会话。
		const next = Math.max(0, Math.min(this.maxScroll, this.scrollTop + Math.trunc(event.wheelDelta)));
		if (next === this.scrollTop) return;
		this.scrollTop = next;
		return { handled: true, render: true };
	}
}

class HandoffSummaryPreview implements Component {
	private readonly viewport = new SummaryViewport();
	private theme: Theme;
	private outputPad: number;

	constructor(args: unknown, theme: Theme, outputPad = 1) {
		this.theme = theme;
		this.outputPad = outputPad;
		this.viewport.setSections(summaryFromArgs(args));
	}

	setArgs(args: unknown, theme: Theme, outputPad: number): void {
		this.theme = theme;
		this.outputPad = outputPad;
		this.viewport.setSections(summaryFromArgs(args));
	}

	invalidate(): void {
		this.viewport.invalidate();
	}

	render(width: number): readonly string[] {
		return this.viewport.render(width, this.outputPad, this.theme, t("交接摘要"), PREVIEW_BODY_LINES);
	}

	handleMouse(event: TuiMouseEvent) {
		return this.viewport.handleMouse(event);
	}
}

class HandoffSummaryMessage implements Component {
	private readonly viewport = new SummaryViewport();
	private readonly theme: Theme;
	private readonly outputPad: number;
	private readonly onExpandedChange?: (expanded: boolean) => void;
	private expanded: boolean;

	constructor(content: unknown, expanded: boolean, outputPad: number, theme: Theme, onExpandedChange?: (expanded: boolean) => void) {
		const value = summaryFromMessage(content);
		this.viewport.setSections(value ? [{ value }] : []);
		this.expanded = expanded;
		this.outputPad = outputPad;
		this.theme = theme;
		this.onExpandedChange = onExpandedChange;
	}

	invalidate(): void {
		this.viewport.invalidate();
	}

	render(width: number): readonly string[] {
		if (this.expanded) {
			return this.viewport.render(width, this.outputPad, this.theme, `▾ ${t("上一会话的交接摘要")}`, MESSAGE_BODY_LINES);
		}
		const side = " ".repeat(sidePadding(width, this.outputPad));
		const label = this.theme.fg("accent", this.theme.bold(` ▸ ${t("上下文摘要")} `));
		return [side + this.theme.fg("borderMuted", centeredDivider(label, width - side.length * 2)) + side];
	}

	handleMouse(event: TuiMouseEvent): { handled: true; render?: boolean } | undefined {
		if (event.type === "wheel" && this.expanded) return this.viewport.handleMouse(event);
		if (event.type !== "click" || event.button !== "left") return undefined;
		this.expanded = !this.expanded;
		this.onExpandedChange?.(this.expanded);
		this.viewport.reset();
		return { handled: true };
	}
}

export function handoffCall(args: unknown, theme: Theme, context: ToolRenderContext): Component {
	if (context.lastComponent instanceof HandoffSummaryPreview) {
		context.lastComponent.setArgs(args, theme, context.outputPad ?? 1);
		return context.lastComponent;
	}
	return new HandoffSummaryPreview(args, theme, context.outputPad ?? 1);
}

export function registerSummaryRenderer(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(summaryType, (message, options, theme) => {
		const key = message as object;
		const state = expandedMessageState.get(key);
		// [喵喵喵]: 识别宿主 setExpanded 的外部变更；同值重建则保留点击状态。
		const expanded = state && state.hostExpanded !== options.expanded ? options.expanded : state?.expanded ?? options.expanded;
		expandedMessageState.set(key, { expanded, hostExpanded: options.expanded });
		return new HandoffSummaryMessage(message.content, expanded, options.outputPad, theme,
			(next) => expandedMessageState.set(key, { expanded: next, hostExpanded: options.expanded }));
	});
}

export function handoffResult(error?: string) {
	return new native.Text(error ? plainTerminalText(error) : t("交接摘要已就绪"), 0, 0);
}

function focused(tui: TUI): Component | undefined {
	if ("getFocusedComponent" in tui && typeof tui.getFocusedComponent === "function") return tui.getFocusedComponent() ?? undefined;
}

function isEditor(component: Component | undefined): component is EditorComponent {
	return !!component && "getText" in component && "setText" in component && "onSubmit" in component
		&& ("getExpandedText" in component || "addToHistory" in component) && !!component.handleInput;
}

function textOf(editor: EditorComponent): string {
	return editor.getExpandedText?.() ?? editor.getText();
}

function statusLine(theme: Theme, width: number, progress: string, stage: string, count: number): string {
	const title = `↻ ${t("自动会话交接")} ${progress}`.trimEnd();
	const short = `↻ ${progress}`.trimEnd();
	const hints = `Enter ${t("暂存")}  Esc ${t("取消")}`;
	const details = `${t("已暂存 {count} 条", { count })}  ${hints}`;
	const label = native.visibleWidth(`${title}  ${stage}  ${details}`) <= width ? title : short;
	const buffer = `Enter ${t("暂存")} (${count})`;
	const right = [details, `${buffer}  Esc ${t("取消")}`].find((text) => native.visibleWidth(`${label}  ${stage}  ${text}`) <= width)
		?? `${buffer} Esc`;
	const available = width - native.visibleWidth(label) - native.visibleWidth(right) - 4;
	const current = native.truncateToWidth(stage, available, "…", true);
	return theme.fg("accent", theme.bold(label)) + `  ${current}  ` + theme.fg("muted", right);
}

export class HandoffPanel {
	readonly messages: string[] = [];
	cancelled = false;
	private stage = t("正在生成交接摘要");
	private atBoundary = false;
	private switching = false;
	private commandHeld = false;
	private editor?: EditorComponent;
	private cancelReady?: () => void;
	private selector?: Component;
	private tui?: TUI;
	private unsubscribe?: () => void;

	constructor(ctx: ExtensionContext, progress: string) {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget(widget, (tui, theme) => {
			this.tui = tui;
			const target = focused(tui);
			if (isEditor(target)) this.editor = target;
			// [喵喵喵]: Pi 重绑时会先清掉 ui.onTerminalInput。仅在本次交接期间监听稳定的终端，切换成功或退出时主动解绑。
			this.unsubscribe = tui.addInputListener((data) => this.input(tui, data));
			return {
				invalidate() {},
				render: (width) => {
					if (this.cancelReady) {
						const hint = theme.fg("accent", `↻ ${t("交接已就绪，等待下一条消息")}`) + theme.fg("muted", `  Esc ${t("取消")}`);
						return [native.truncateToWidth(hint, width, "…")];
					}
					const stage = this.selector ? t("等待子代理确认接管") : this.stage;
					const lines = [statusLine(theme, width, progress, stage, this.messages.length)];
					if (this.commandHeld) lines.push(theme.fg("warning", t("命令还在输入框里，请在交接完成后执行。")));
					if (this.selector && this.editor?.getText()) lines.push(`> ${plainTerminalText(this.editor.getText())}`);
					return lines.map((line) => native.truncateToWidth(line, width, "…"));
				},
			};
		});
	}

	buffer(text: string) {
		this.messages.push(text);
		this.tui?.requestRender();
	}

	waitForInput(cancel: () => void) {
		this.cancelReady = cancel;
		this.tui?.requestRender();
	}

	preparing() {
		this.atBoundary = false;
		this.stage = t("正在生成交接摘要");
		this.tui?.requestRender();
	}
	boundary(stage: string, switching = false) {
		this.cancelReady = undefined;
		this.atBoundary = true;
		this.stage = stage;
		this.switching = switching;
		const target = this.tui && focused(this.tui);
		if (isEditor(target)) this.editor = target;
		this.tui?.requestRender();
	}

	subagentPrompt(open: boolean) {
		if (!this.switching || !this.tui) return;
		this.selector = open ? focused(this.tui) : undefined;
		this.tui.requestRender();
	}

	private input(tui: TUI, data: string) {
		if (native.isKeyRelease(data) || tui.hasOverlay()) return;
		if (this.cancelReady) {
			if (isEditor(focused(tui)) && native.matchesKey(data, native.Key.escape)) {
				this.cancelReady();
				return { consume: true };
			}
			return;
		}
		if (!this.atBoundary) return;
		const target = focused(tui);
		const selecting = !!this.selector && target === this.selector;
		const editor = selecting ? this.editor : target;
		if (!isEditor(editor) || (!this.switching && editor !== this.editor)) return;
		const kb = native.getKeybindings();
		if (native.matchesKey(data, native.Key.escape)) {
			this.cancelled = true;
			if (!selecting) return { consume: true };
			return;
		}
		this.commandHeld = false;
		if (kb.matches(data, "tui.input.submit") || kb.matches(data, "app.message.followUp")) {
			const text = textOf(editor).trim();
			if (!text) return;
			if (text.startsWith("!") || text.startsWith("/")) {
				this.commandHeld = true;
				tui.requestRender();
			} else {
				editor.addToHistory?.(text);
				editor.setText("");
				this.buffer(text);
			}
			return { consume: true };
		}
		// [喵喵喵]: 只在 pi-subagents 的交接选择框中借用原编辑器。上下键、空回车和 Esc 仍交给选择框。
		if (!selecting) return;
		const printable = /^[^\x00-\x1f\x7f-\x9f]+$/.test(data) || native.decodePrintableKey(data) !== undefined;
		if (printable || data.startsWith("\x1b[200~")
			|| [native.Key.backspace, native.Key.delete, native.Key.left, native.Key.right, native.Key.home, native.Key.end].some((key) => native.matchesKey(data, key))
			|| kb.matches(data, "tui.input.newLine")) {
			editor.handleInput(data);
			tui.requestRender();
			return { consume: true };
		}
	}

	close(ctx?: ExtensionContext) {
		this.cancelReady = undefined;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.tui = undefined;
		this.editor = undefined;
		this.selector = undefined;
		if (ctx?.mode === "tui") ctx.ui.setWidget(widget, undefined);
	}

	restore(ctx: ExtensionContext) {
		if (!this.messages.length) return;
		const draft = ctx.ui.getEditorText();
		ctx.ui.setEditorText([...this.messages, ...(draft ? [draft] : [])].join("\n\n"));
		ctx.ui.notify(t("已将 {count} 条暂存消息放回输入框，尚未发送。", { count: this.messages.length }), "warning");
	}
}
