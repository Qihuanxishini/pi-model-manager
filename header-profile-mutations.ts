// header-profile-mutations.ts
//
// 自定义请求头 profile 的事务层：集中处理 state/models.json 持久化和 runtime provider 刷新。

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { persistManagedConfiguration } from "./configuration-persistence.ts";
import { t } from "./i18n.ts";
import { formatUnknownError } from "./common.ts";
import { reconcileProvider } from "./provider-registrar.ts";
import { deleteRequestHeaderProfileFromDocument, findRequestHeaderProfileProviders, upsertRequestHeaderProfileInDocument, validateRequestHeaderProfileDraft } from "./state-document.ts";
import type { ConfigurationChangeResult, RequestHeaderProfileDraft, StateDocument } from "./types.ts";

function findProfileProviderIds(document: StateDocument, profileIds: string[]): string[] {
	return [...new Set(profileIds.flatMap((id) => findRequestHeaderProfileProviders(document, id)))];
}

async function refreshProfileProviders(pi: ExtensionAPI, document: StateDocument, providerIds: string[]): Promise<string[]> {
	const warnings: string[] = [];
	for (const providerId of providerIds) {
		const provider = document.providers[providerId];
		if (!provider) continue;
		try {
			await reconcileProvider(pi, providerId, provider, document.requestHeaderProfiles);
		} catch (error) {
			warnings.push(`${providerId}: ${formatUnknownError(error)}`);
		}
	}
	return warnings;
}

export async function saveRequestHeaderProfileConfiguration(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	draft: RequestHeaderProfileDraft,
	oldProfileId: string | undefined,
): Promise<ConfigurationChangeResult> {
	const profileId = draft.profileId.trim();
	let affectedProviderIds: string[] = [];
	const result = await persistManagedConfiguration(ctx, (latest) => {
		if (oldProfileId && !latest.requestHeaderProfiles[oldProfileId]) {
			throw new Error(t("请求头不存在：{profileId}", { profileId: oldProfileId }));
		}
		const errors = validateRequestHeaderProfileDraft(draft, latest, oldProfileId);
		if (errors.length > 0) throw new Error(errors.join("\n"));
		affectedProviderIds = findProfileProviderIds(latest, [profileId, ...(oldProfileId ? [oldProfileId] : [])]);
		return {
			document: upsertRequestHeaderProfileInDocument(latest, oldProfileId, draft),
			changedProviderIds: affectedProviderIds,
			removedProviderIds: [],
		};
	});
	result.warnings.push(...await refreshProfileProviders(pi, result.document, affectedProviderIds));
	return { ...result, messages: [t("已保存请求头 {profileId}", { profileId })] };
}

export async function deleteRequestHeaderProfileConfiguration(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	profileId: string,
): Promise<ConfigurationChangeResult> {
	let affectedProviderIds: string[] = [];
	const result = await persistManagedConfiguration(ctx, (latest) => {
		affectedProviderIds = findProfileProviderIds(latest, [profileId]);
		return {
			document: deleteRequestHeaderProfileFromDocument(latest, profileId),
			changedProviderIds: affectedProviderIds,
			removedProviderIds: [],
		};
	});
	result.warnings.push(...await refreshProfileProviders(pi, result.document, affectedProviderIds));
	return { ...result, messages: [t("已删除请求头 {profileId}", { profileId })] };
}
