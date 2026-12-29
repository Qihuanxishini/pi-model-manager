import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as native from "@earendil-works/pi-tui";
import type { Component, EditorComponent, TUI } from "@earendil-works/pi-tui";
import { t } from "../i18n.ts";
import { plainTerminalText } from "./ui-helpers.ts";

export const summaryType = "pi-model-manager:handoff-summary";
const widget = "pi-model-manager:handoff";

export function registerSummaryRenderer(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(summaryType, (message, options, theme) => {
		const title = theme.fg("accent", theme.bold(`↳ ${t("上一会话的交接摘要")}`));
		const body = options.expanded && typeof message.content === "string"
			? `\n${message.content.split("\n").map(plainTerminalText).join("\n")}`
			: `  ${options.keyHint("app.tools.expand", t("展开摘要"))}`;
		return new native.Text(title + body, options.outputPad, 0);
	});
}

export function handoffCall() {
	return new native.Text(t("自动会话交接"), 0, 0);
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
