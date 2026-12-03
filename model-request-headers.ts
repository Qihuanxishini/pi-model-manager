import { getClientHeadersForProfile, mergeModelRequestHeaders, resolveClientHeaderProfile, resolveProviderCustomHeaders } from "./presets/client-headers.ts";
import { buildCodexClientHeaders } from "./presets/codex-client-headers.ts";
import type { ApiKind, StoredModel, StoredProvider, StoredRequestHeaderProfile } from "./types.ts";

type HeaderProvider = Pick<StoredProvider, "api" | "managed" | "headers" | "clientHeaderProfile" | "requestHeaderProfileId" | "customClientHeaders">;
type HeaderModel = Pick<StoredModel, "api" | "headers">;
type HeaderProfiles = Record<string, StoredRequestHeaderProfile>;

export function resolveManagedModelApi(value: string | undefined, fallback: ApiKind): ApiKind {
	if (value === "openai-completions" || value === "openai-responses"
		|| value === "anthropic-messages" || value === "google-generative-ai") return value;
	return fallback;
}

export function buildModelRequestHeaders(
	provider: HeaderProvider,
	model: HeaderModel,
	profiles: HeaderProfiles,
): Record<string, string> | undefined {
	if (!provider.managed) return model.headers ? { ...model.headers } : undefined;
	const api = resolveManagedModelApi(model.api, provider.api);
	const profile = resolveClientHeaderProfile(provider.clientHeaderProfile, api);
	const custom = profile === "custom" ? resolveProviderCustomHeaders(provider, profiles) : {};
	const headers = getClientHeadersForProfile(provider.clientHeaderProfile, api, custom) ?? {};
	const explicit = mergeModelRequestHeaders(provider.headers, model.headers) ?? {};
	if (profile === "codex-cli") return buildCodexClientHeaders(headers, explicit);
	return profile === "custom" ? mergeModelRequestHeaders(explicit, headers) : mergeModelRequestHeaders(headers, explicit);
}

/** 在宿主头钩子阶段补充内置身份，保留已解析的用户值和其它扩展的删除标记。 */
export function applyBuiltinRequestHeaders(headers: Record<string, string | null>, provider: HeaderProvider, api: ApiKind): void {
	const profile = resolveClientHeaderProfile(provider.clientHeaderProfile, api);
	if (!provider.managed || profile === "disabled" || profile === "custom") return;
	const current = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
	let builtin = getClientHeadersForProfile(profile, api, {})!;
	if (profile === "codex-cli" && typeof current["user-agent"] === "string") {
		builtin = buildCodexClientHeaders(builtin, { "user-agent": current["user-agent"] });
	}
	for (const [name, value] of Object.entries(builtin)) {
		if (!Object.hasOwn(current, name.toLowerCase())) headers[name] = value;
	}
}
/** 内置身份只在运行时计算；磁盘只保留模型显式头与用户选择的自定义方案。 */
export function buildPersistedModelHeaders(provider: HeaderProvider, model: HeaderModel, profiles: HeaderProfiles): Record<string, string> | undefined {
	if (!provider.managed) return model.headers ? { ...model.headers } : undefined;
	return mergeModelRequestHeaders(model.headers, getGeneratedCustomHeaders(provider, profiles));
}

/** 自定义方案的派生副本仍记录来源，确保更新或删除方案时不遗留旧值。 */
export function getGeneratedCustomHeaders(provider: HeaderProvider, profiles: HeaderProfiles): Record<string, string> | undefined {
	return provider.managed && provider.clientHeaderProfile === "custom"
		? mergeModelRequestHeaders(undefined, resolveProviderCustomHeaders(provider, profiles)) ?? {}
		: undefined;
}
