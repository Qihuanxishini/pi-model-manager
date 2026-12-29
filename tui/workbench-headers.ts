import { parseStringRecordJson } from "../common.ts";
import { t } from "../i18n.ts";
import { ANTIGRAVITY_CLI_CLIENT_HEADERS, CLAUDE_CODE_CLIENT_HEADERS, CODEX_CLI_CLIENT_HEADERS } from "../presets/builtin-client-headers.ts";
import { validateRequestHeaders } from "../state-document.ts";
import type { RequestHeaderProfileDraft } from "../types.ts";
import { ui, type WorkbenchRow } from "./workbench-types.ts";

export const BUILTIN_HEADERS = {
	"claude-code": CLAUDE_CODE_CLIENT_HEADERS,
	"codex-cli": CODEX_CLI_CLIENT_HEADERS,
	"antigravity-cli": ANTIGRAVITY_CLI_CLIENT_HEADERS,
};
export const NEW_HEADER_ROW = "header:new";
const rowId = (name: string) => `header:field:${name}`;

function checkedHeaders(headers: Record<string, string>): Record<string, string> {
	const errors = validateRequestHeaders(headers);
	if (errors.length) throw new Error(errors.join("\n"));
	return headers;
}

export function headerJsonField(draft: RequestHeaderProfileDraft): WorkbenchRow {
	return {
		id: "headers-json", label: "Headers JSON",
		edit: {
			value: JSON.stringify(draft.headers, null, 2), multiline: true,
			apply: (source) => { draft.headers = checkedHeaders(parseStringRecordJson(source, "Headers")); },
		},
	};
}

export function headerFields(draft: RequestHeaderProfileDraft, select: (id: string) => void): WorkbenchRow[] {
	const fields: WorkbenchRow[] = [
		{ id: "profileName", label: ui("方案名称", "Profile name"), value: draft.profileName,
			edit: { value: draft.profileName, apply: (value) => {
				if (!value.trim()) throw new Error(t("请求头名称不能为空"));
				draft.profileName = value.trim();
			} } },
		{ id: "profileId", label: ui("方案 ID", "Profile ID"), value: draft.profileId,
			description: ui("自动生成，可修改；接入通过此 ID 引用方案。", "Generated automatically; editable. Providers reference this ID."),
			edit: { value: draft.profileId, apply: (value) => {
				if (!value.trim()) throw new Error(t("请求头 ID 不能为空"));
				if (!/^[A-Za-z0-9._-]+$/.test(value.trim())) throw new Error(t("请求头 ID 只能包含字母、数字、点、下划线和连字符"));
				draft.profileId = value.trim();
			} } },
	];
	const entries = Object.entries(draft.headers);
	for (const [index, [name, value]] of entries.entries()) {
		fields.push({
			id: rowId(name), label: name, value, group: index === 0 ? ui("请求头名称 / 值", "Header name / value") : undefined,
			description: `${name}: ${value}\n${ui("Enter 编辑值 · Tab 切换名称和值", "Enter edits value · Tab switches name/value")}`,
			pair: {
				name, value, initial: "value",
				apply: (newName, newValue) => {
					newName = newName.trim();
					if (entries.some(([existing]) => existing !== name && existing.toLowerCase() === newName.toLowerCase())) {
						throw new Error(ui("请求头名称已存在：", "Header name already exists: ") + newName);
					}
					draft.headers = checkedHeaders(Object.fromEntries(entries.map(([key, current]) => key === name ? [newName, newValue] : [key, current])));
					select(rowId(newName));
				},
			},
			actions: [{ key: "d", label: ui("删除字段", "Delete field"), run: () => {
				delete draft.headers[name];
				select(entries[index + 1] ? rowId(entries[index + 1]![0]) : entries[index - 1] ? rowId(entries[index - 1]![0]) : NEW_HEADER_ROW);
			} }],
		});
	}
	fields.push({
		id: NEW_HEADER_ROW, label: ui("+ 添加请求头", "+ Add header"), value: ui("名称 / 值", "Name / value"),
		group: entries.length ? undefined : ui("请求头名称 / 值", "Header name / value"),
		description: ui("自由填写请求头名称和值；API key 请放在接入的认证配置中。", "Enter a custom header name and value. Keep API keys in the provider credentials."),
		pair: {
			name: "", value: "", initial: "name",
			apply: (name, value) => {
				name = name.trim();
				if (Object.keys(draft.headers).some((existing) => existing.toLowerCase() === name.toLowerCase())) {
					throw new Error(ui("请求头名称已存在：", "Header name already exists: ") + name);
				}
				draft.headers = checkedHeaders(Object.fromEntries([...Object.entries(draft.headers), [name, value]]));
				select(rowId(name));
			},
		},
	});
	return fields;
}
