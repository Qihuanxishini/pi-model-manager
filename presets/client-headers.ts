// 客户端请求头：自动推荐、禁用、内置画像与自定义。
// ClaudeCode profile 的 body metadata 信号由 ../claude-code-compat.ts 在请求发送前补齐。
//
// [喵喵喵]: 内置值由私有抓包工具生成，公开插件不携带捕获能力 (2026-07-26)

import { cloneStringRecord, hasStringRecordEntries } from "../common.ts";
import { buildCodexClientHeaders } from "./codex-client-headers.ts";
import { t } from "../i18n.ts";
import type { ApiKind, ClientHeaderProfileId, StoredRequestHeaderProfile } from "../types.ts";
import { ANTIGRAVITY_CLI_CLIENT_HEADERS, CLAUDE_CODE_CLIENT_HEADERS, CODEX_CLI_CLIENT_HEADERS } from "./builtin-client-headers.ts";

export const RESERVED_REQUEST_HEADER_PROFILE_IDS = new Set(["claude-code", "codex-cli", "antigravity-cli", "claude-code-live", "codex-cli-live"]);

export function getClientHeaderProfileLabel(profile: ClientHeaderProfileId): string {
	if (profile === "recommended") return t("自动推荐");
	if (profile === "disabled") return t("不添加");
	if (profile === "custom") return t("自定义请求头");
	if (profile === "antigravity-cli") return "Antigravity CLI";
	return profile === "claude-code" ? "ClaudeCode" : "Codex";
}

/** 按大小写不敏感的字段名合并请求头，后者覆盖前者。 */
export function mergeModelRequestHeaders(
	nativeHeaders: Record<string, string> | undefined,
	profileHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
	const merged: Record<string, string> = {};
	for (const headers of [nativeHeaders, profileHeaders]) {
		for (const [name, value] of Object.entries(headers ?? {})) merged[name.toLowerCase()] = value;
	}
	return hasStringRecordEntries(merged) ? merged : undefined;
}

/** 按来源记录剥离仍与生成值一致的字段，保留用户改写的值。 */
export function stripManagedClientHeaders(
	storedHeaders: Record<string, string> | undefined,
	profileHeaders: Record<string, string> | undefined,
	shadowedHeaders?: Record<string, string>,
): Record<string, string> | undefined {
	const nativeHeaders = cloneStringRecord(storedHeaders);
	const generated = mergeModelRequestHeaders(undefined, profileHeaders);
	if (generated) {
		const shadowed = mergeModelRequestHeaders(undefined, shadowedHeaders);
		for (const [name, value] of Object.entries(nativeHeaders)) {
			const key = name.toLowerCase();
			if (generated[key] !== value) continue;
			// [喵喵喵]: 仅当原生文件还保留生成值时恢复；手改或删除该字段优先。
			if (shadowed && Object.hasOwn(shadowed, key)) nativeHeaders[name] = shadowed[key]!;
			else delete nativeHeaders[name];
		}
	}
	return hasStringRecordEntries(nativeHeaders) ? nativeHeaders : undefined;
}

export function resolveProviderCustomHeaders(
	selection: { requestHeaderProfileId?: string; customClientHeaders?: Record<string, string> },
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>,
): Record<string, string> {
	const profileId = selection.requestHeaderProfileId;
	return (profileId && requestHeaderProfiles[profileId]?.headers) || selection.customClientHeaders || {};
}

function getRecommendedClientHeaderProfile(api: ApiKind): ClientHeaderProfileId {
	if (api === "anthropic-messages") return "claude-code";
	if (api === "openai-completions" || api === "openai-responses") return "codex-cli";
	if (api === "google-generative-ai") return "antigravity-cli";
	return "disabled";
}

export function resolveClientHeaderProfile(profile: ClientHeaderProfileId, api: ApiKind): ClientHeaderProfileId {
	return profile === "recommended" ? getRecommendedClientHeaderProfile(api) : profile;
}

export function getClientHeadersForProfile(
	profile: ClientHeaderProfileId,
	api: ApiKind,
	customHeaders: Record<string, string>,
): Record<string, string> | undefined {
	const resolved = resolveClientHeaderProfile(profile, api);
	if (resolved === "disabled") return undefined;
	if (resolved === "claude-code") return cloneStringRecord(CLAUDE_CODE_CLIENT_HEADERS);
	if (resolved === "codex-cli") return buildCodexClientHeaders(CODEX_CLI_CLIENT_HEADERS);
	if (resolved === "antigravity-cli") return cloneStringRecord(ANTIGRAVITY_CLI_CLIENT_HEADERS);
	return hasStringRecordEntries(customHeaders) ? cloneStringRecord(customHeaders) : undefined;
}
export function getClientHeaderProfileDisplay(profile: ClientHeaderProfileId, api: ApiKind): string {
	const resolved = resolveClientHeaderProfile(profile, api);
	if (profile === "recommended") {
		return `${getClientHeaderProfileLabel("recommended")} → ${getClientHeaderProfileLabel(resolved)}`;
	}
	return getClientHeaderProfileLabel(profile);
}
