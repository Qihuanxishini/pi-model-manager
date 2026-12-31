// 模型列表响应的资源与终端安全边界。

import { isObjectRecord } from "../common.ts";
import { t } from "../i18n.ts";
import type { ApiKind } from "../types.ts";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_COUNT = 5_000;
const MAX_MODEL_ID_LENGTH = 256;
const UNSAFE_TERMINAL_TEXT_PATTERN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

export function waitWithSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason instanceof Error ? signal.reason : new Error(t("模型发现已取消")));
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
		operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

function validateModelId(id: string): string {
	if (!id || id.length > MAX_MODEL_ID_LENGTH) {
		throw new Error(t("接入点模型 ID 长度必须为 1-{maxLength} 个字符", { maxLength: MAX_MODEL_ID_LENGTH }));
	}
	if (UNSAFE_TERMINAL_TEXT_PATTERN.test(id)) {
		throw new Error(t("接入点模型 ID 包含控制字符或终端转义序列，已拒绝显示"));
	}
	return id;
}

export function nextModelPageCursor(envelope: unknown, api: ApiKind): string | undefined {
	if (!isObjectRecord(envelope)) return undefined;
	let cursor: unknown;
	if (api === "google-generative-ai") {
		cursor = envelope.nextPageToken;
		if (cursor == null || cursor === "") return undefined;
	} else if (api === "anthropic-messages" && envelope.has_more === true) {
		cursor = envelope.last_id;
	} else return undefined;
	if (typeof cursor !== "string" || !cursor.trim() || cursor.length > 4096 || UNSAFE_TERMINAL_TEXT_PATTERN.test(cursor)) {
		throw new Error(t("模型列表分页标记无效，无法获取完整列表"));
	}
	return cursor;
}

export function extractValidatedModelIds(envelope: unknown, api: ApiKind, pagination?: { count: number }): string[] {
	const rawModels = isObjectRecord(envelope) ? envelope[api === "google-generative-ai" ? "models" : "data"] : undefined;
	if (!Array.isArray(rawModels)) {
		if (pagination) throw new Error(t("分页响应缺少模型列表，无法获取完整列表"));
		return [];
	}
	const count = (pagination?.count ?? 0) + rawModels.length;
	if (pagination) pagination.count = count;
	if (count > MAX_MODEL_COUNT) {
		throw new Error(t("接入点返回 {count} 个模型，超过上限 {maxCount}", { count, maxCount: MAX_MODEL_COUNT }));
	}
	const ids = new Set<string>();
	for (const model of rawModels) {
		if (!isObjectRecord(model)) continue;
		const rawId = api === "google-generative-ai" ? model.name : model.id;
		if (typeof rawId !== "string") continue;
		const id = api === "google-generative-ai" ? rawId.replace(/^models\//, "") : rawId;
		ids.add(validateModelId(id));
	}
	return pagination ? [...ids] : [...ids].sort((left, right) => left.localeCompare(right));
}

export async function readBoundedResponseText(response: Response, signal: AbortSignal, budget = { bytes: 0 }): Promise<string> {
	const declaredLength = Number.parseInt(response.headers.get("content-length") ?? "", 10);
	if (Number.isFinite(declaredLength) && declaredLength + budget.bytes > MAX_RESPONSE_BYTES) {
		if (response.body) await waitWithSignal(response.body.cancel("response too large"), signal).catch(() => {});
		throw new Error(t("模型列表响应体超过 {maxBytes} 字节上限", { maxBytes: MAX_RESPONSE_BYTES }));
	}
	if (!response.body) {
		const text = await waitWithSignal(response.text(), signal);
		budget.bytes += Buffer.byteLength(text, "utf8");
		if (budget.bytes > MAX_RESPONSE_BYTES) throw new Error(t("模型列表响应体超过 {maxBytes} 字节上限", { maxBytes: MAX_RESPONSE_BYTES }));
		return text;
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (true) {
			const chunk = await waitWithSignal(reader.read(), signal);
			if (chunk.done) break;
			budget.bytes += chunk.value.byteLength;
			if (budget.bytes > MAX_RESPONSE_BYTES) {
				await waitWithSignal(reader.cancel("response too large"), signal);
				throw new Error(t("模型列表响应体超过 {maxBytes} 字节上限", { maxBytes: MAX_RESPONSE_BYTES }));
			}
			text += decoder.decode(chunk.value, { stream: true });
		}
		text += decoder.decode();
		return text;
	} finally {
		reader.releaseLock();
	}
}
