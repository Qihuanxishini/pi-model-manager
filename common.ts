// 通用小工具：JSON 解析、字符串处理、错误格式化、克隆。
// 与 pi-model-add/common.ts 等价；后续 step 不再依赖旧插件。

import { t } from "./i18n.ts";
import type { NativeModelOptions } from "./types.ts";

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function stripJsonNoise(source: string): string {
	return source
		.replace(/^\uFEFF/, "")
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match.startsWith('"') ? match : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? (match.startsWith('"') ? match : ""));
}

export function trimOrFallback(value: string | undefined, fallback: string): string {
	const trimmed = value?.trim();
	return trimmed ? trimmed : fallback;
}

export function formatUnknownError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function cloneStringRecord(record: Record<string, string> | undefined): Record<string, string> {
	return { ...(record ?? {}) };
}

export function hasStringRecordEntries(record: Record<string, string> | undefined): boolean {
	return record !== undefined && Object.keys(record).length > 0;
}

export function parseStringRecordJson(source: string, label: string): Record<string, string> {
	const parsed = JSON.parse(stripJsonNoise(source));
	if (!isObjectRecord(parsed)) throw new Error(t("{label} JSON 必须是对象", { label }));
	const entries: [string, string][] = [];
	const names = new Set<string>();
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== "string") throw new Error(t("{label} {key} 的值必须是字符串", { label, key }));
		const trimmedKey = key.trim();
		if (names.has(trimmedKey)) throw new Error(t("{label} 名称重复：{key}", { label, key: trimmedKey }));
		names.add(trimmedKey);
		entries.push([trimmedKey, value]);
	}
	return Object.fromEntries(entries);
}

/** 只复制由 Pi 消费、表单不编辑的原生模型选项，不展开插件元数据。 */
export function copyNativeModelOptions(model?: NativeModelOptions): NativeModelOptions {
	const options: NativeModelOptions = {};
	if (isObjectRecord(model?.inputLimits)) options.inputLimits = cloneJson(model.inputLimits);
	if (isObjectRecord(model?.promptCache)) options.promptCache = cloneJson(model.promptCache);
	if (isObjectRecord(model?.samplingParams)) options.samplingParams = cloneJson(model.samplingParams);
	if (isObjectRecord(model?.samplingParamsByThinkingLevel)) {
		options.samplingParamsByThinkingLevel = cloneJson(model.samplingParamsByThinkingLevel);
	}
	return options;
}

export function stringifyJson(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

export function cloneJson<T>(value: T): T {
	return value === undefined ? value : JSON.parse(JSON.stringify(value));
}
