import type { Theme } from "@earendil-works/pi-coding-agent";
import * as native from "@earendil-works/pi-tui";
import type { Component, Focusable, TUI } from "@earendil-works/pi-tui";
import { formatUnknownError } from "../common.ts";
import { plainTerminalText as plain } from "./ui-helpers.ts";
import { ui, type Choice, type ChoiceResult, type WorkbenchRow, type WorkbenchView } from "./workbench-types.ts";

interface ListState { selected: string; query: string; offset: number }
interface Picker {
	title: string;
	options: Choice[];
	selected: string;
	query: string;
	searching: boolean;
	searchable: boolean;
	allowSave: boolean;
	allowRefresh: boolean;
	message?: string;
	shortcuts?: string[];
	subject?: string;
	messageTone?: "warning" | "muted";
	confirmMode?: boolean;
	rank?: (ids: string[], query: string) => string[];
	messageOffset: number;
	messageHeight: number;
	cache?: { query: string; options: Choice[] };
	resolve: (result: ChoiceResult | undefined) => void;
}

interface ConfirmOptions {
	subject?: string;
	confirmLabel?: string;
	messageTone?: Picker["messageTone"];
}
interface Editing {
	row: WorkbenchRow;
	component: native.Input | native.Editor;
	multiline: boolean;
	pair?: { name: native.Input; value: native.Input };
	error?: string;
}

function fit(text: string, width: number): string {
	const line = native.truncateToWidth(text, Math.max(0, width), "…");
	return line + " ".repeat(Math.max(0, width - native.visibleWidth(line)));
}

function matches(data: string, key: string): boolean { return native.matchesKey(data, key as native.KeyId); }

function wrapShortcuts(items: string[], width: number): string[] {
	const lines: string[] = [];
	let line = "";
	for (const item of items) {
		const next = line ? `${line}  ${item}` : item;
		if (line && native.visibleWidth(next) > width) {
			lines.push(line);
			line = item;
		} else line = next;
	}
	if (line) lines.push(line);
	return lines;
}
function rowDescription(row: WorkbenchRow | undefined): string | undefined {
	return [row?.description, row?.options?.find((option) => option.id === row.selected)?.description].filter(Boolean).join("\n") || undefined;
}

export class ModelManagerWindow implements Component, Focusable {
	focused = false;
	private lists = new Map<string, ListState>();
	private searching = false;
	private searchInput = new native.Input();
	private editing?: Editing;
	private picker?: Picker;
	private pickerInput = new native.Input();
	private busy?: { label: string; abort?: () => void };
	private running = false;
	private closed = false;
	private bodyHeight = 12;
	private pageSize = 1;
	private pickerPageSize = 1;
	private tooSmall = false;
	private notice?: { text: string; error: boolean; summary?: string };

	private tui: TUI;
	private theme: Theme;
	private getView: () => WorkbenchView;
	private done: () => void;

	constructor(tui: TUI, theme: Theme, getView: () => WorkbenchView, done: () => void) {
		this.tui = tui; this.theme = theme; this.getView = getView; this.done = done;
	}

	get disposed(): boolean { return this.closed; }
	invalidate(): void { this.editing?.component.invalidate(); }
	refresh(): void { if (!this.closed) this.tui.requestRender(); }
	notify(text: string, error = false, summary?: string): void {
		this.notice = { text: this.notice ? `${this.notice.text}\n${text}` : text, error: error || !!this.notice?.error, summary: this.notice ? undefined : summary };
		this.refresh();
	}
	focusContent(id?: string): void {
		this.searching = false;
		if (id) this.state(this.getView().page.id).selected = id;
		this.refresh();
	}
	selectRow(pageId: string, id: string): void { this.state(pageId).selected = id; }
	selectedRow(): string | undefined { return this.currentRows(this.getView()).selected?.id; }
	preservePageState(previousId: string): void {
		const nextId = this.getView().page.id;
		const state = this.lists.get(previousId);
		if (state && nextId !== previousId) { this.lists.set(nextId, state); this.lists.delete(previousId); }
	}

	close(): void { if (this.closed) return; this.dispose(); this.done(); }
	dispose(): void {
		this.closed = true;
		this.busy?.abort?.();
		this.picker?.resolve(undefined);
		this.picker = undefined;
		this.editing = undefined;
		this.lists.clear();
	}

	async choose(
		title: string,
		options: Choice[],
		selected?: string,
		settings: Partial<Pick<Picker, "message" | "shortcuts" | "subject" | "messageTone" | "confirmMode" | "searchable" | "rank" | "allowSave" | "allowRefresh">> = {},
	): Promise<ChoiceResult | undefined> {
		if (this.closed) return undefined;
		return new Promise((resolve) => {
			const searchable = Boolean(settings.searchable);
			this.pickerInput = searchable
				? new native.Input({ prompt: "/ ", placeholder: ui("输入关键词搜索…", "Type to search…"), placeholderStyle: (text) => this.theme.fg("muted", text) })
				: new native.Input();
			this.picker = { title, options, selected: selected ?? options[0]?.id ?? "", query: "", searching: searchable, searchable, allowSave: false, allowRefresh: false, messageOffset: 0, messageHeight: 1, ...settings, resolve };
			this.refresh();
		});
	}

	async confirm(title: string, message: string, options: ConfirmOptions = {}): Promise<boolean> {
		// [喵喵喵]: 确认项固定放第一项并默认选中，便于按 D 后直接回车删除；Esc 或下移可取消。
		const result = await this.choose(title, [
			{ id: "confirm", label: options.confirmLabel ?? ui("确认删除", "Confirm delete"), tone: "danger" },
			{ id: "cancel", label: ui("取消", "Cancel"), tone: "muted" },
		], "confirm", {
			message,
			subject: options.subject,
			messageTone: options.messageTone ?? "muted",
			confirmMode: true,
		});
		return result?.id === "confirm";
	}

	async wait<T>(label: string, operation: () => Promise<T>, abort?: () => void): Promise<T> {
		this.busy = { label, abort }; this.refresh();
		try { return await operation(); }
		finally { this.busy = undefined; this.refresh(); }
	}

	private state(id: string): ListState {
		let state = this.lists.get(id);
		if (!state) { state = { selected: "", query: "", offset: 0 }; this.lists.set(id, state); }
		return state;
	}

	private filtered(rows: WorkbenchRow[], query: string): WorkbenchRow[] {
		const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
		return terms.length ? rows.filter((row) => terms.every((term) => (row.searchText ?? `${row.label} ${row.value ?? ""}`).toLowerCase().includes(term))) : rows;
	}

	private currentRows(view: WorkbenchView) {
		const state = this.state(view.page.id);
		const rows = this.filtered(view.page.rows, state.query);
		if (!rows.some((row) => row.id === state.selected)) state.selected = rows[0]?.id ?? "";
		return { state, rows, selected: rows.find((row) => row.id === state.selected) };
	}

	private run(action: () => void | Promise<void>): void {
		if (this.running || this.closed) return;
		this.running = true;
		this.notice = undefined;
		Promise.resolve().then(action).catch((error) => this.notify(formatUnknownError(error), true)).finally(() => { this.running = false; this.refresh(); });
	}

	private move(data: string, index: number, count: number): number | undefined {
		let next: number;
		const pageSize = this.picker ? this.pickerPageSize : this.pageSize;
		if (matches(data, "up")) next = index - 1;
		else if (matches(data, "down")) next = index + 1;
		else if (matches(data, "pageUp")) next = index - pageSize;
		else if (matches(data, "pageDown")) next = index + pageSize;
		else if (matches(data, "home")) next = 0;
		else if (matches(data, "end")) next = count - 1;
		else return undefined;
		return Math.max(0, Math.min(count - 1, next));
	}

	editRow(row: WorkbenchRow | undefined): void {
		if (!row) return;
		this.notice = undefined;
		if (row.pair) {
			const name = new native.Input(); name.setValue(row.pair.name);
			const value = new native.Input(); value.setValue(row.pair.value);
			this.editing = { row, component: row.pair.initial === "name" ? name : value, multiline: false, pair: { name, value } };
		} else if (row.edit) {
			const multiline = !!row.edit.multiline;
			const component = multiline ? new native.Editor(this.tui, {
				borderColor: (s) => this.theme.fg("borderMuted", s),
				selectList: { selectedPrefix: (s) => this.theme.fg("accent", s), selectedText: (s) => this.theme.fg("accent", s), description: (s) => this.theme.fg("muted", s), scrollInfo: (s) => this.theme.fg("dim", s), noMatch: (s) => this.theme.fg("warning", s) },
			}, { paddingX: 0 }) : new native.Input();
			if (component instanceof native.Editor) { component.setText(row.edit.value); component.disableSubmit = true; }
			else component.setValue(row.edit.value);
			this.editing = { row, component, multiline };
		} else if (row.options && row.select) this.run(async () => {
			const result = await this.choose(row.label, row.options!, row.selected, { searchable: row.options!.length > 6, allowSave: !!this.getView().page.save });
			if (!result || this.closed) return;
			await row.select!(result.id);
			if (result.save && !this.closed) await this.getView().page.save?.();
		});
		else if (row.activate) this.run(row.activate);
	}

	private hasPendingInput(): boolean {
		if (!this.editing) return false;
		const { component, row, pair } = this.editing;
		if (pair) return pair.name.getValue() !== row.pair!.name || pair.value.getValue() !== row.pair!.value;
		const value = component instanceof native.Editor ? component.getExpandedText() : component.getValue();
		return value !== row.edit!.value;
	}

	private finishEdit(): boolean {
		const editing = this.editing;
		if (!editing) return true;
		const { component, row, pair } = editing;
		try {
			if (pair) row.pair!.apply(pair.name.getValue(), pair.value.getValue());
			else row.edit!.apply(component instanceof native.Editor ? component.getExpandedText() : component.getValue());
			this.editing = undefined;
			return true;
		} catch (error) { editing.error = formatUnknownError(error); return false; }
	}

	handleInput(data: string): void {
		if (this.closed) return;
		try { this.handle(data); }
		catch (error) { this.notify(formatUnknownError(error), true); }
		this.refresh();
	}

	private handle(data: string): void {
		if (matches(data, "ctrl+c")) data = "\x1b";
		if (this.tooSmall && !matches(data, "escape")) return;
		if (this.picker) { this.handlePicker(data); return; }
		if (this.busy) { if (matches(data, "escape")) this.busy.abort?.(); return; }
		if (this.running) return;
		const view = this.getView();
		if (this.editing) {
			if (matches(data, "escape")) { this.editing = undefined; return; }
			if (matches(data, "ctrl+s")) { if (this.finishEdit() && view.page.save) this.run(view.page.save); return; }
			const pair = this.editing.pair;
			if (pair && (matches(data, "tab") || matches(data, "shift+tab") || matches(data, "enter") && this.editing.component === pair.name)) {
				this.editing.component = this.editing.component === pair.name ? pair.value : pair.name;
				this.editing.error = undefined;
				return;
			}
			if (matches(data, this.editing.multiline ? "ctrl+enter" : "enter") || (!this.editing.multiline && matches(data, "tab"))) { this.finishEdit(); return; }
			if (this.editing.multiline && matches(data, "enter")) this.editing.component.handleInput("\x1b[13;2u");
			else this.editing.component.handleInput(data);
			this.editing.error = undefined;
			return;
		}
		const list = this.currentRows(view);
		if (this.searching) {
			if (matches(data, "tab") || matches(data, "shift+tab")) { this.searching = false; return; }
			if (matches(data, "escape")) { this.searching = false; list.state.query = ""; return; }
			if (matches(data, "enter")) { this.searching = false; this.editRow(list.selected); return; }
			const next = matches(data, "up") || matches(data, "down") || matches(data, "pageUp") || matches(data, "pageDown") ? this.move(data, list.rows.findIndex((r) => r.id === list.state.selected), list.rows.length) : undefined;
			if (next !== undefined) list.state.selected = list.rows[next]?.id ?? "";
			else { this.searchInput.handleInput(data); list.state.query = this.searchInput.getValue(); }
			return;
		}
		if (matches(data, "ctrl+s")) { if (view.page.save) this.run(view.page.save); return; }
		if (matches(data, "escape")) {
			if (list.state.query) list.state.query = "";
			else this.run(view.page.back);
			return;
		}
		if (matches(data, "?") || matches(data, "shift+/")) {
			const message = [this.notice?.text, view.page.warning, rowDescription(list.selected), view.page.summary].filter(Boolean).join("\n");
			const shortcuts = this.hints(view, list).map(([key, label]) => plain(`${key} ${label}`));
			this.run(async () => { await this.choose(ui("详细信息", "Details"), [{ id: "back", label: ui("返回", "Back") }], "back", { message, shortcuts }); });
			return;
		}
		const action = [...(list.selected?.actions ?? []), ...view.page.actions].find((action) => matches(data, action.key) || matches(data, `shift+${action.key}`));
		if (action) {
			if (!action.requiresSelection || list.selected) this.run(action.run);
			return;
		}
		if ((matches(data, "/") || matches(data, "tab") && !!list.state.query) && view.page.searchable) {
			this.searching = true; this.searchInput.setValue(list.state.query); return;
		}
		const next = this.move(data, list.rows.findIndex((r) => r.id === list.state.selected), list.rows.length);
		if (next !== undefined) {
			list.state.selected = list.rows[next]?.id ?? "";
			this.notice = undefined;
		} else if (matches(data, "enter")) this.editRow(list.selected);
		else if (matches(data, "left") || matches(data, "right")) {
			const adjust = list.selected?.adjust;
			if (adjust) this.run(() => adjust(matches(data, "left") ? -1 : 1));
		}
	}

	private pickerOptions(picker: Picker): Choice[] {
		if (picker.cache?.query === picker.query) return picker.cache.options;
		let options: Choice[];
		if (picker.rank) {
			const lookup = new Map(picker.options.map((option) => [option.id, option]));
			options = picker.rank([...lookup.keys()], picker.query).map((id) => lookup.get(id)!);
		} else options = picker.options.filter((option) => `${option.label} ${option.description ?? ""}`.toLowerCase().includes(picker.query.toLowerCase()));
		picker.cache = { query: picker.query, options };
		return options;
	}

	private handlePicker(data: string): void {
		const picker = this.picker!;
		const finish = (result?: ChoiceResult) => { this.picker = undefined; picker.resolve(result); };
		const options = this.pickerOptions(picker);
		if (!options.some((option) => option.id === picker.selected)) picker.selected = options[0]?.id ?? "";
		if (matches(data, "escape")) {
			if (picker.query) { picker.query = ""; this.pickerInput.setValue(""); }
			else finish();
			return;
		}
		if ((picker.message || picker.subject || picker.shortcuts) && (matches(data, "pageUp") || matches(data, "pageDown"))) {
			picker.messageOffset = Math.max(0, picker.messageOffset + (matches(data, "pageUp") ? -1 : 1) * picker.messageHeight);
			return;
		}
		if (matches(data, "enter") || matches(data, "ctrl+s")) {
			const save = matches(data, "ctrl+s");
			if ((!save || picker.allowSave) && options.some((option) => option.id === picker.selected)) finish({ id: picker.selected, save });
			return;
		}
		if (picker.allowRefresh && matches(data, "ctrl+r")) { finish({ id: "", save: false, refresh: true }); return; }
		if (picker.searchable && matches(data, "tab")) { picker.searching = !picker.searching; this.pickerInput.setValue(picker.query); return; }
		if (picker.searchable && !picker.searching && matches(data, "/")) { picker.searching = true; this.pickerInput.setValue(picker.query); return; }
		const cursorKey = matches(data, "home") || matches(data, "end");
		const next = picker.searching && cursorKey ? undefined : this.move(data, options.findIndex((option) => option.id === picker.selected), options.length);
		if (next !== undefined) picker.selected = options[next]?.id ?? "";
		else if (picker.searching) {
			this.pickerInput.handleInput(data);
			const nextQuery = this.pickerInput.getValue();
			if (nextQuery !== picker.query) {
				picker.query = nextQuery;
				// [喵喵喵]: 搜索词变化后立即把高亮对齐到排名第 1 的匹配项，避免旧选中项留在下方导致回车误选。
				picker.selected = this.pickerOptions(picker)[0]?.id ?? "";
			}
		}
	}

	private listLines(view: WorkbenchView, list: ReturnType<ModelManagerWindow["currentRows"]>, width: number, height: number): string[] {
		const { rows, state } = list;
		const lines: string[] = [];
		if ((state.query || this.searching) && height > 1) {
			this.searchInput.focused = this.focused && this.searching;
			lines.push(this.searching ? this.searchInput.render(width)[0]! : this.theme.fg("muted", `/ ${plain(state.query)}`));
		}
		if (view.page.tableHeader && height - lines.length > 2 && (rows.length || view.page.id !== "providers")) {
			lines.push(this.theme.bold(this.theme.fg(view.page.id === "providers" ? "muted" : "text", view.page.tableHeader(width))));
		}
		const items: ({ row: WorkbenchRow; id: string } | { group: string; id?: undefined })[] = [];
		let group: string | undefined;
		for (const row of rows) {
			if (row.group && row.group !== group) {
				group = row.group;
				if (height >= 12) items.push({ group });
			}
			items.push({ row, id: row.id });
		}
		let capacity = Math.max(1, height - lines.length);
		const scrolling = items.length > capacity;
		if (scrolling && capacity > 2) capacity--;
		const selectedLine = Math.max(0, items.findIndex((item) => item.id === state.selected));
		state.offset = Math.max(0, Math.min(state.offset, Math.max(0, items.length - capacity)));
		if (selectedLine < state.offset) state.offset = selectedLine;
		if (selectedLine >= state.offset + capacity) state.offset = selectedLine - capacity + 1;
		const visible = items.slice(state.offset, state.offset + capacity);
		const labelWidth = Math.min(26, Math.max(8, Math.floor((width - 3) * 0.38)));
		for (const item of visible) {
			if ("group" in item) { lines.push(this.theme.bold(this.theme.fg("accent", `  ${plain(item.group)}`))); continue; }
			const row = item.row;
			const selected = row.id === state.selected;
			let content: string;
			if (this.editing && !this.editing.multiline && this.editing.row.id === row.id) {
				const pair = this.editing.pair;
				if (pair) {
					pair.name.focused = this.focused && this.editing.component === pair.name;
					pair.value.focused = this.focused && this.editing.component === pair.value;
					content = `${fit(pair.name.render(labelWidth)[0] ?? "", labelWidth)} ${pair.value.render(Math.max(1, width - labelWidth - 3))[0] ?? ""}`;
				} else content = `${this.theme.fg("text", fit(plain(row.label), labelWidth))} ${this.editingLines(Math.max(1, width - labelWidth - 3), 1)[0] ?? ""}`;
			} else if (row.format) content = this.theme.fg("text", row.format(Math.max(1, width - 2), this.theme));
			else if (row.value !== undefined && view.page.save) {
				content = `${this.theme.fg("text", fit(plain(row.label), labelWidth))} ${this.theme.fg("text", `${row.adjust ? "‹ " : ""}${plain(row.value)}${row.adjust ? " ›" : ""}`)}`;
			} else if (row.value !== undefined) {
				const valueWidth = Math.min(native.visibleWidth(plain(row.value)), Math.floor((width - 4) / 2));
				content = this.theme.fg("text", fit(plain(row.label), width - valueWidth - 4)) + "  " + this.theme.fg("muted", fit(plain(row.value), valueWidth));
			} else content = this.theme.fg("text", plain(row.label));
			let text = fit((selected ? this.theme.fg("accent", "› ") : "  ") + content, width);
			if (selected) text = this.theme.bg("selectedBg", this.theme.bold(text));
			lines.push(text);
		}
		this.pageSize = Math.max(1, visible.filter((item) => item.id).length);
		if (!rows.length) lines.push(this.theme.fg("muted", state.query ? ui("没有匹配项", "No matches") : view.page.empty ?? ui("暂无条目", "No entries")));
		if (scrolling && height - lines.length > 0) lines.push(this.theme.fg("dim", `${rows.findIndex((row) => row.id === state.selected) + 1}/${rows.length}  PgUp/PgDn`));
		return lines.slice(0, height);
	}

	private formatChoiceLine(option: Choice, selected: boolean, width: number): string {
		const label = plain(option.label);
		const badge = option.badge ? plain(option.badge) : undefined;
		const badgeWidth = badge ? native.visibleWidth(badge) + 2 : 0;
		const contentWidth = Math.max(1, width - 2);
		const labelText = badge && contentWidth > badgeWidth + 4
			? fit(label, contentWidth - badgeWidth) + "  " + this.theme.fg("muted", badge)
			: label;
		const prefix = selected ? "› " : "  ";
		if (selected) {
			const color = option.tone === "danger" ? "error" : "accent";
			return this.theme.bg("selectedBg", this.theme.bold(this.theme.fg(color, fit(`${prefix}${labelText}`, width))));
		}
		if (option.tone === "danger") return this.theme.fg("error", fit(`${prefix}${labelText}`, width));
		if (option.tone === "muted") return this.theme.fg("muted", fit(`${prefix}${labelText}`, width));
		return this.theme.fg("text", fit(`${prefix}${labelText}`, width));
	}

	private pickerMessageLines(picker: Picker, width: number): string[] {
		const safeWidth = Math.max(1, width);
		const lines: string[] = [];
		const paintBody = (line: string) => picker.messageTone ? this.theme.fg(picker.messageTone, line) : line;
		if (picker.subject) {
			for (const raw of picker.subject.split("\n")) {
				for (const wrapped of native.wrapTextWithAnsi(plain(raw), safeWidth)) lines.push(this.theme.bold(this.theme.fg("text", wrapped)));
			}
			if (picker.message) {
				for (const raw of picker.message.split("\n")) {
					for (const wrapped of native.wrapTextWithAnsi(plain(raw), safeWidth)) lines.push(paintBody(wrapped));
				}
			}
			return lines;
		}
		const messageText = picker.message && native.visibleWidth(plain(picker.title)) > safeWidth - 3 ? `${picker.title}\n${picker.message}` : picker.message;
		for (const raw of messageText ? messageText.split("\n") : []) {
			for (const wrapped of native.wrapTextWithAnsi(plain(raw), safeWidth)) lines.push(paintBody(wrapped));
		}
		if (picker.shortcuts) lines.push(...wrapShortcuts(picker.shortcuts, safeWidth));
		return lines;
	}

	private pickerLines(width: number, height: number, message: readonly string[]): string[] {
		const picker = this.picker!;
		const options = this.pickerOptions(picker);
		if (!options.some((option) => option.id === picker.selected)) picker.selected = options[0]?.id ?? "";
		const selected = Math.max(0, options.findIndex((option) => option.id === picker.selected));
		const lines: string[] = [];
		const minOptionSlots = Math.min(Math.max(options.length, 1), 3);
		const topPad = !picker.searchable && message.length > 0 && height >= message.length + minOptionSlots + 4;
		if (topPad) lines.push("");
		if (message.length && height - lines.length > 2) {
			const reserveSpacer = height - lines.length > message.length + minOptionSlots + 1 ? 1 : 0;
			picker.messageHeight = Math.max(1, height - lines.length - minOptionSlots - 1 - reserveSpacer);
			picker.messageOffset = Math.min(picker.messageOffset, Math.max(0, message.length - picker.messageHeight));
			lines.push(...message.slice(picker.messageOffset, picker.messageOffset + picker.messageHeight));
			if (message.length > picker.messageHeight) lines.push(this.theme.fg("dim", `${picker.messageOffset + 1}–${Math.min(message.length, picker.messageOffset + picker.messageHeight)}/${message.length}  PgUp/PgDn`));
			if (height - lines.length > minOptionSlots) lines.push("");
		}
		if (picker.searchable && height - lines.length > 1) {
			this.pickerInput.focused = this.focused && picker.searching;
			lines.push(picker.searching ? this.pickerInput.render(width)[0]! : this.theme.fg("muted", `/ ${plain(picker.query) || ui("搜索", "Search")}`));
		}
		const description = options[selected]?.description;
		const descriptionLines = description && !message.length && height - lines.length > 5 ? native.wrapTextWithAnsi(plain(description), width).slice(0, 2) : [];
		const counter = options.length > height - lines.length - descriptionLines.length && height - lines.length > 2;
		const capacity = Math.max(1, height - lines.length - descriptionLines.length - (counter ? 1 : 0));
		this.pickerPageSize = capacity;
		const start = Math.max(0, Math.min(selected - capacity + 1, options.length - capacity));
		lines.push(...options.slice(start, start + capacity).map((option) => this.formatChoiceLine(option, option.id === picker.selected, width)));
		if (!options.length) lines.push(this.theme.fg("muted", ui("没有匹配项", "No matches")));
		if (counter) lines.push(this.theme.fg("dim", `${selected + 1}/${options.length}  PgUp/PgDn`));
		lines.push(...descriptionLines.map((line) => this.theme.fg("muted", line)));
		return lines;
	}

	private editingLines(width: number, height: number): string[] {
		const editing = this.editing!;
		editing.component.focused = this.focused;
		let lines = editing.component.render(width);
		if (editing.row.edit?.secret) {
			// [喵喵喵]: 保留原生 Input 的 ANSI/IME 光标控制，只遮罩文本，不另造一套编辑行为。
			lines = lines.map((line) => line.split(/(\x1b(?:\]|_)[^\x07]*?(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~])/).map((part) => part.startsWith("\x1b") ? part : part.replace(/[^\s]+/gu, (text) => "•".repeat(native.visibleWidth(text)))).join(""));
		}
		const available = Math.max(1, height);
		if (lines.length > available) {
			const cursor = lines.findIndex((line) => line.includes(native.CURSOR_MARKER));
			const start = Math.max(0, Math.min(cursor - Math.floor(available / 2), lines.length - available));
			lines = lines.slice(start, start + available);
		}
		return [...lines];
	}

	private hints(view: WorkbenchView, list = this.currentRows(view), scrollableMessage = false): [string, string][] {
		if (this.editing) return [[this.editing.multiline ? "Ctrl+Enter" : "Enter", ui("完成编辑", "Apply input")], ...(this.editing.pair ? [["Tab", ui("名称/值", "Name/value")] as [string, string]] : []), ...(view.page.save ? [["Ctrl+S", ui("保存", "Save")] as [string, string]] : []), ["Esc", ui("取消编辑", "Cancel field")]];
		if (this.picker) {
			if (this.picker.confirmMode) {
				const enterLabel = this.picker.selected === "cancel" ? ui("取消操作", "Cancel") : ui("确认删除", "Confirm delete");
				return [
					["Enter", enterLabel],
					["↑↓", ui("切换", "Switch")],
					...(scrollableMessage ? [["PgUp/PgDn", ui("阅读", "Read")] as [string, string]] : []),
					["Esc", ui("取消", "Cancel")],
				];
			}
			return [
				["↑↓", ui("选择", "Select")],
				["Enter", ui("确认", "Confirm")],
				...(this.picker.allowSave ? [["Ctrl+S", ui("保存", "Save")] as [string, string]] : []),
				...(this.picker.allowRefresh ? [["Ctrl+R", ui("刷新", "Refresh")] as [string, string]] : []),
				...(scrollableMessage ? [["PgUp/PgDn", ui("阅读", "Read")] as [string, string]] : !this.picker.message && this.picker.searchable ? [...(!this.picker.searching ? [["/", ui("搜索", "Search")] as [string, string]] : []), ["Tab", ui("列表/输入", "List/input")] as [string, string]] : []),
				["Esc", this.picker.query ? ui("清空搜索", "Clear search") : ui("返回", "Back")],
			];
		}
		if (this.busy) return this.busy.abort ? [["Esc", ui("取消", "Cancel")]] : [];
		if (this.searching) return [["↑↓", ui("选择", "Select")], ["Enter", ui("进入", "Open")], ["Tab", ui("回列表", "List")], ["Esc", ui("清空搜索", "Clear search")]];
		if (view.page.id === "providers") {
			const hints: [string, string][] = [];
			if (list.selected) hints.push(["↑↓", ui("选择", "Select")], ["Enter", view.page.enterLabel ?? ui("进入", "Open")]);
			for (const action of view.page.actions) {
				if (list.selected || !action.requiresSelection) hints.push([action.key.toUpperCase(), action.label]);
			}
			if (view.page.rows.length) hints.push(["/", ui("搜索", "Search")]);
			hints.push(["?", ui("详情", "Details")], ["Esc", list.state.query ? ui("清空搜索", "Clear search") : ui("退出", "Exit")]);
			return hints;
		}
		const backLabel = list.state.query ? ui("清空搜索", "Clear search") : view.page.dirty ? ui("放弃并返回", "Discard & back") : ui("返回", "Back");
		return [["↑↓", ui("选择", "Select")], ["Enter", view.page.enterLabel ?? ui("编辑", "Edit")], ...(list.selected?.adjust ? [["←→", ui("切换", "Adjust")] as [string, string]] : []), ...(view.page.save ? [["Ctrl+S", ui("保存", "Save")] as [string, string]] : []), ...[...(list.selected?.actions ?? []), ...view.page.actions].map((action): [string, string] => [action.key.toUpperCase(), action.label]), ...(view.page.searchable ? [["/", ui("搜索", "Search")] as [string, string]] : []), ["Esc", backLabel], ["?", ui("详情", "Details")]];
	}

	private providerShortcuts(hints: [string, string][], width: number): string[] {
		// [喵喵喵]: 仅收起底栏提示，详情仍从完整的操作列表生成。按键和标签不拆行。
		let visible = hints;
		for (const hide of [["D", "L"], ["H"], ["↑↓"], ["E"], ["/"], ["N"], ["Enter"]]) {
			if (native.visibleWidth(visible.map((hint) => hint.join(" ")).join("  ")) <= width) break;
			visible = visible.filter(([key]) => !hide.includes(key));
		}
		const items = visible.map(([key, label]) => {
			const text = key === "?" && visible.length < hints.length ? ui("更多", "More") : label;
			return `${this.theme.bold(this.theme.fg(key === "D" ? "error" : "accent", key))} ${this.theme.fg("muted", text)}`;
		});
		return wrapShortcuts(items, width);
	}
	render(width: number): string[] {
		const view = this.getView();
		const height = Math.max(1, Math.min(32, this.tui.terminal.rows - 2));
		this.tooSmall = width < 24 || height < 8;
		if (this.tooSmall) return [native.truncateToWidth(ui("终端窗口太小，请放大 · Esc 返回", "Enlarge terminal · Esc back"), width)];
		const inner = width - 4;
		const confirming = this.picker?.confirmMode;
		const home = !this.picker && !this.busy && view.page.id === "providers";
		const titlePrefix = confirming ? "⚠ " : "";
		const title = `${titlePrefix}${plain(this.picker?.title ?? `${ui("模型管理", "Model manager")} / ${view.page.title}${this.editing?.multiline ? ` / ${this.editing.row.label}` : ""}`)}`;
		const dirty = !this.picker && (view.page.dirty || this.hasPendingInput()) ? this.theme.fg("warning", ui("  ● 未保存", "  ● Unsaved")) : "";
		const meta = !this.picker && view.page.titleMeta ? `   ${plain(view.page.titleMeta)}` : "";
		const heading = this.theme.bold(this.theme.fg(confirming ? "error" : "accent", native.truncateToWidth(` ${title}`, width - 3 - native.visibleWidth(dirty))))
			+ (meta && native.visibleWidth(` ${title}${meta}${dirty}`) <= width - 3 ? this.theme.fg("muted", meta) : "") + dirty + " ";
		const borderColor = confirming ? "error" : "borderMuted";
		const border = (text: string) => this.theme.fg(borderColor, text);
		const lines = [border("╭") + heading + border("─".repeat(Math.max(0, width - 2 - native.visibleWidth(heading)))) + border("╮")];
		const frame = (line: string) => border("│ ") + fit(line, inner) + border(" │");
		const list = this.currentRows(view);
		const message = this.picker ? this.pickerMessageLines(this.picker, inner) : [];
		const hints = this.hints(view, list, message.length > 3);
		const items = () => hints.map(([key, label]) => `${this.theme.bold(this.theme.fg("accent", key))} ${this.theme.fg(home ? "muted" : "text", label)}`);
		let footer = home ? this.searching ? wrapShortcuts(items(), inner) : this.providerShortcuts(hints, inner)
			: native.wrapTextWithAnsi(items().join("  "), inner);
		if (footer.length > Math.max(2, Math.floor(height / 3))) footer = native.wrapTextWithAnsi(this.theme.bold(this.theme.fg("accent", hints.map(([key]) => key).join("  "))), inner);
		const selected = list.selected;
		const description = this.editing?.error ?? this.notice?.summary ?? this.notice?.text ?? view.page.warning ?? selected?.preview?.(inner) ?? rowDescription(selected) ?? view.page.summary;
		const detailLimit = height >= 16 ? 2 : this.notice || this.editing?.error || view.page.warning || (home && height >= 10) ? 1 : 0;
		const detail = !this.picker && !this.busy && description ? description.split("\n").flatMap((line) => native.wrapTextWithAnsi(plain(line), inner)).slice(0, detailLimit) : [];
		this.bodyHeight = Math.max(1, height - 3 - footer.length - detail.length);
		let body: string[];
		if (this.picker) body = this.pickerLines(inner, this.bodyHeight, message);
		else if (this.busy) body = ["", this.theme.fg("accent", this.busy.label)];
		else if (this.editing?.multiline) body = this.editingLines(inner, this.bodyHeight);
		else body = this.listLines(view, list, inner, this.bodyHeight);
		const minBodyHeight = this.picker
			? Math.min(this.bodyHeight, message.length ? 7 : 8)
			: this.busy ? Math.min(this.bodyHeight, 5) : Math.min(this.bodyHeight, home ? body.length + 1 : 8);
		const visibleBody = body.slice(0, this.bodyHeight);
		while (visibleBody.length < minBodyHeight) visibleBody.push("");
		for (const line of visibleBody) lines.push(frame(line));
		lines.push(border(`├${"─".repeat(width - 2)}┤`));
		const detailColor = this.editing?.error || this.notice?.error ? "error" : this.notice ? "success" : view.page.warning ? "warning" : home ? "muted" : "text";
		for (const line of detail) lines.push(frame(this.theme.fg(detailColor, line)));
		for (const line of footer) lines.push(frame(line));
		lines.push(border(`╰${"─".repeat(width - 2)}╯`));
		return lines;
	}
}
