// 通用小工具：JSON 解析、字符串处理、错误格式化、克隆。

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

export function getModelFullId(providerId: string, modelId: string): string {
	return `${providerId}/${modelId}`;
}

export function getErrorCode(error: unknown): string | undefined {
	return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

export function formatUnknownError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function copyStringRecord(value: unknown): Record<string, string> | undefined {
	if (!isObjectRecord(value)) return undefined;
	const record: Record<string, string> = {};
	for (const [key, item] of Object.entries(value)) {
		if (typeof item === "string") record[key] = item;
	}
	return Object.keys(record).length > 0 ? record : undefined;
}

export function cloneStringRecord(record: Record<string, string> | undefined): Record<string, string> {
	return { ...(record ?? {}) };
}

export function hasStringRecordEntries(record: Record<string, string> | undefined): boolean {
	return record !== undefined && Object.keys(record).length > 0;
}

export function parseStringRecordJson(source: string, label: string): Record<string, string> {
	const json = stripJsonNoise(source);
	const parsed = JSON.parse(json);
	if (!isObjectRecord(parsed)) throw new Error(t("{label} JSON 必须是对象", { label }));
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== "string") throw new Error(t("{label} {key} 的值必须是字符串", { label, key }));
	}
	// [喵喵喵]: JSON.parse 会合并同名键。按原文逐个读取字符串，跳过值，并解码键中的 Unicode 转义。
	const entries = new Map<string, string>();
	for (const [, token, colon] of json.matchAll(/("(?:\\.|[^"\\])*")\s*(:)?/g)) {
		if (!colon) continue;
		const key: string = JSON.parse(token!);
		const trimmed = key.trim();
		if (entries.has(trimmed)) throw new Error(t("{label} 名称重复：{key}", { label, key: trimmed }));
		entries.set(trimmed, parsed[key] as string);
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
