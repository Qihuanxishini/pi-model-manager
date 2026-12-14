import type { Theme } from "@earendil-works/pi-coding-agent";
import { getUiLanguage } from "../i18n.ts";

export function ui(zh: string, en: string): string {
	return getUiLanguage() === "en" ? en : zh;
}

export type ChoiceTone = "danger" | "muted";
export type PickerTone = "default" | "warning" | "danger";

export interface Choice {
	id: string;
	label: string;
	badge?: string;
	tone?: ChoiceTone;
	description?: string;
}

export interface ChoiceResult {
	id: string;
	save: boolean;
	refresh?: boolean;
}

export interface WorkbenchRow {
	id: string;
	label: string;
	value?: string;
	group?: string;
	description?: string;
	searchText?: string;
	format?: (width: number, theme: Theme) => string;
	activate?: () => void | Promise<void>;
	adjust?: (direction: -1 | 1) => void | Promise<void>;
	actions?: WorkbenchAction[];
	pair?: {
		name: string;
		value: string;
		initial: "name" | "value";
		apply: (name: string, value: string) => void;
	};
	options?: Choice[];
	selected?: string;
	select?: (id: string) => void | Promise<void>;
	edit?: {
		value: string;
		multiline?: boolean;
		secret?: boolean;
		apply: (value: string) => void;
	};
}

export interface WorkbenchAction {
	label: string;
	key: string;
	requiresSelection?: boolean;
	run: () => void | Promise<void>;
}

export interface WorkbenchPage {
	id: string;
	title: string;
	summary?: string;
	warning?: string;
	details?: string;
	dirty?: boolean;
	enterLabel?: string;
	rows: WorkbenchRow[];
	tableHeader?: (width: number) => string;
	searchable?: boolean;
	empty?: string;
	actions: WorkbenchAction[];
	save?: () => void | Promise<void>;
	back: () => void | Promise<void>;
}

export interface WorkbenchView {
	page: WorkbenchPage;
}
