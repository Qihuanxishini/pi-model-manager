import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import * as native from "@earendil-works/pi-tui";
import type { Component, EditorComponent, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { isObjectRecord } from "../common.ts";
import { t } from "../i18n.ts";
import { plainTerminalText } from "./ui-helpers.ts";

export const summaryType = "pi-model-manager:handoff-summary";
const widget = "pi-model-manager:handoff";
const previewFields = [
	{ key: "goal", label: "原始目标与范围" },
	{ key: "constraints", label: "要求、禁令与已批准决策" },
	{ key: "completed", label: "已完成动作与结果" },
	{ key: "remaining", label: "未完成任务与阻塞" },
	{ key: "subagents", label: "子代理状态" },
	{ key: "next", label: "下一步已获授权动作" },
] as const;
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

function summaryFromArgs(args: unknown): string {
	if (!isObjectRecord(args)) return t("摘要正在生成中");
	const sections = previewFields.flatMap(({ key, label }) => {
		const value = args[key];
		return typeof value === "string" && value.trim()
			? [`${t(label)}\n${safeSummaryText(value.trim())}`]
			: [];
	});
	return sections.join("\n\n") || t("摘要正在生成中");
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
	return safeSummaryText(summary.trim()) || t("摘要正在生成中");
}

function fillLine(text: string, width: number, fill = " "): string {
	const clipped = native.truncateToWidth(text, Math.max(0, width), "…");
	return clipped + fill.repeat(Math.max(0, width - native.visibleWidth(clipped)));
}

function frameTop(title: string, width: number): string {
	if (width < 3) return native.truncateToWidth(title, width, "…");
	return `┌${fillLine(`─ ${title} `, width - 2, "─")}┐`;
}

function frameBody(text: string, width: number): string {
	if (width < 3) return native.truncateToWidth(text, width, "…");
	return `│${fillLine(text, width - 2)}│`;
}

function frameBottom(width: number): string {
	if (width < 3) return "─".repeat(Math.max(0, width));
	return `└${"─".repeat(width - 2)}┘`;
}

function outerPad(lines: readonly string[], width: number, padding: number): string[] {
	const side = Math.min(Math.max(0, padding), Math.floor(Math.max(0, width - 1) / 2));
	const contentWidth = Math.max(1, width - side * 2);
	return lines.map((line) => `${" ".repeat(side)}${fillLine(line, contentWidth)}${" ".repeat(Math.max(0, width - side - contentWidth))}`);
}

function centeredDivider(label: string, width: number): string {
	if (width < 1) return "";
	const remaining = width - native.visibleWidth(label);
	if (remaining <= 0) return native.truncateToWidth(label, width, "…");
	const left = Math.floor(remaining / 2);
	return `${"─".repeat(left)}${label}${"─".repeat(remaining - left)}`;
}

function nextScrollTop(current: number, delta: number, max: number): number {
	return Math.max(0, Math.min(max, current + Math.trunc(delta)));
}

class HandoffSummaryPreview implements Component {
	private summary = "";
	private readonly body = new native.Text("", 0, 0);
	private theme: Theme;
	private outputPad: number;
	private scrollTop = 0;
	private followingEnd = true;

	constructor(args: unknown, theme: Theme, outputPad = 1) {
		this.theme = theme;
		this.outputPad = outputPad;
		this.setArgs(args, theme, outputPad);
	}

	setArgs(args: unknown, theme: Theme, outputPad = this.outputPad): void {
		const next = summaryFromArgs(args);
		this.theme = theme;
		this.outputPad = outputPad;
		if (next === this.summary) return;
		this.summary = next;
		this.body.setText(next);
		if (this.followingEnd) this.scrollTop = Number.MAX_SAFE_INTEGER;
	}

	invalidate(): void {
		this.body.invalidate();
	}

	render(width: number): readonly string[] {
		const totalWidth = Math.max(1, Math.floor(width));
		const side = Math.min(Math.max(0, this.outputPad), Math.floor(Math.max(0, totalWidth - 1) / 2));
		const boxWidth = Math.max(1, totalWidth - side * 2);
		if (boxWidth < 3) return outerPad([this.theme.fg("muted", t("正在生成上下文交接文档"))], totalWidth, side);
		const bodyWidth = Math.max(1, boxWidth - 2);
		const allLines = [...this.body.render(bodyWidth)];
		const visibleLines = Math.min(PREVIEW_BODY_LINES, Math.max(1, allLines.length));
		const maxScroll = Math.max(0, allLines.length - visibleLines);
		this.scrollTop = this.followingEnd ? maxScroll : Math.min(this.scrollTop, maxScroll);
		const status = allLines.length > visibleLines ? this.theme.fg("dim", " · ↕") : "";
		const title = this.theme.fg("accent", this.theme.bold(t("正在生成上下文交接文档"))) + status;
		const lines = [frameTop(title, boxWidth)];
		for (const line of allLines.slice(this.scrollTop, this.scrollTop + visibleLines)) lines.push(frameBody(line, boxWidth));
		lines.push(frameBottom(boxWidth));
		return outerPad(lines.map((line, index) => index === 0 ? this.theme.fg("muted", line) : index === lines.length - 1 ? this.theme.fg("muted", line) : line), totalWidth, side);
	}

	handleMouse(event: TuiMouseEvent): { handled: true; render?: boolean } | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		const allLines = this.body.render(Math.max(1, event.width - 2));
		const visibleLines = Math.min(PREVIEW_BODY_LINES, Math.max(1, allLines.length));
		const maxScroll = Math.max(0, allLines.length - visibleLines);
		const next = nextScrollTop(this.scrollTop === Number.MAX_SAFE_INTEGER ? maxScroll : this.scrollTop, event.wheelDelta, maxScroll);
		const moved = next !== (this.scrollTop === Number.MAX_SAFE_INTEGER ? maxScroll : this.scrollTop);
		this.scrollTop = next;
		this.followingEnd = next === maxScroll;
		return { handled: true, render: moved };
	}
}

class HandoffSummaryMessage implements Component {
	private readonly body: native.Text;
	private readonly theme: Theme;
	private readonly outputPad: number;
	private readonly onExpandedChange?: (expanded: boolean) => void;
	private expanded: boolean;
	private scrollTop = Number.MAX_SAFE_INTEGER;
	private followingEnd = true;

	constructor(content: unknown, expanded: boolean, outputPad: number, theme: Theme, onExpandedChange?: (expanded: boolean) => void) {
		this.body = new native.Text(summaryFromMessage(content), 0, 0);
		this.expanded = expanded;
		this.outputPad = outputPad;
		this.theme = theme;
		this.onExpandedChange = onExpandedChange;
	}

	invalidate(): void {
		this.body.invalidate();
	}

	render(width: number): readonly string[] {
		const totalWidth = Math.max(1, Math.floor(width));
		const side = Math.min(Math.max(0, this.outputPad), Math.floor(Math.max(0, totalWidth - 1) / 2));
		const contentWidth = Math.max(1, totalWidth - side * 2);
		const arrow = this.expanded ? "︿" : "﹀";
		const label = this.theme.fg("accent", this.theme.bold(` ${t("上下文摘要")} ${arrow} `));
		const lines = [this.theme.fg("muted", centeredDivider(label, contentWidth))];
		if (this.expanded && contentWidth >= 3) {
			const bodyWidth = Math.max(1, contentWidth - 2);
			const allLines = [...this.body.render(bodyWidth)];
			const visibleLines = Math.min(MESSAGE_BODY_LINES, Math.max(1, allLines.length));
			const maxScroll = Math.max(0, allLines.length - visibleLines);
			this.scrollTop = this.followingEnd ? maxScroll : Math.min(this.scrollTop, maxScroll);
			lines.push(this.theme.fg("muted", frameTop(this.theme.fg("accent", this.theme.bold(t("上一会话的交接摘要"))), contentWidth)));
			for (const line of allLines.slice(this.scrollTop, this.scrollTop + visibleLines)) lines.push(frameBody(this.theme.fg("dim", line), contentWidth));
			lines.push(this.theme.fg("muted", frameBottom(contentWidth)));
		}
		return outerPad(lines, totalWidth, side);
	}

	handleMouse(event: TuiMouseEvent): { handled: true; render?: boolean } | undefined {
		if (event.type === "wheel" && this.expanded && event.wheelDelta) {
			const allLines = this.body.render(Math.max(1, event.width - 2));
			const visibleLines = Math.min(MESSAGE_BODY_LINES, Math.max(1, allLines.length));
			const maxScroll = Math.max(0, allLines.length - visibleLines);
			const next = nextScrollTop(this.scrollTop === Number.MAX_SAFE_INTEGER ? maxScroll : this.scrollTop, event.wheelDelta, maxScroll);
			const moved = next !== (this.scrollTop === Number.MAX_SAFE_INTEGER ? maxScroll : this.scrollTop);
			this.scrollTop = next;
			this.followingEnd = next === maxScroll;
			return { handled: true, render: moved };
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		this.expanded = !this.expanded;
		this.onExpandedChange?.(this.expanded);
		this.followingEnd = true;
		this.scrollTop = Number.MAX_SAFE_INTEGER;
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

export class HandoffPanel {
	readonly messages: string[] = [];
	cancelled = false;
	private stage = t("正在整理交接摘要");
	private atBoundary = false;
	private switching = false;
	private commandHeld = false;
	private editor?: EditorComponent;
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
					const stage = this.selector ? t("等待子代理接管选择") : this.stage;
					const lines = [
						theme.fg("accent", theme.bold(`↻ ${t("自动会话交接")} ${progress}`)) + ` · ${stage}`,
						theme.fg("muted", t("已暂存 {count} 条 · Enter 暂存至新会话 · Esc 取消交接", { count: this.messages.length })),
					];
					if (this.commandHeld) lines.push(theme.fg("warning", t("命令仍在输入框，请在交接后执行。")));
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

	boundary(stage: string, switching = false) {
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
		if (!this.atBoundary || native.isKeyRelease(data) || tui.hasOverlay()) return;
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
