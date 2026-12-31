// prompt-rewrite-mutations.ts
//
// 提示词改写规则复用配置事务，不主动变更接入或模型。

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { assertTargetUnchanged, persistManagedConfiguration } from "./configuration-persistence.ts";
import { t } from "./i18n.ts";
import {
	deletePromptRewriteRuleFromDocument,
	movePromptRewriteRuleInDocument,
	upsertPromptRewriteRuleInDocument,
	validatePromptRewriteRuleDraft,
} from "./state-document.ts";
import type { ConfigurationChangeResult, PromptRewriteRule, StateDocument } from "./types.ts";

export async function savePromptRewriteRuleConfiguration(
	ctx: Pick<ExtensionCommandContext, "modelRegistry">,
	draft: PromptRewriteRule,
	originalId: string | undefined,
	baseline: StateDocument,
): Promise<ConfigurationChangeResult & { savedRuleId: string }> {
	const result = await persistManagedConfiguration(ctx, (latest) => {
		if (originalId && !latest.promptRewriteRules?.some((rule) => rule.id === originalId)) {
			throw new Error(t("提示词规则不存在：{id}", { id: originalId }));
		}
		if (originalId) {
			assertTargetUnchanged(
				baseline.promptRewriteRules?.find((rule) => rule.id === originalId),
				latest.promptRewriteRules?.find((rule) => rule.id === originalId),
			);
		}
		const errors = validatePromptRewriteRuleDraft(draft, latest);
		if (errors.length) throw new Error(errors.join("\n"));
		return {
			document: upsertPromptRewriteRuleInDocument(latest, originalId, draft),
			changedProviderIds: [], removedProviderIds: [],
		};
	});
	// [喵喵喵]: 新规则总是追加到列表尾部；并发新建时，锁内分配的 ID 可能与草稿不同。
	const savedRuleId = originalId ?? result.document.promptRewriteRules!.at(-1)!.id;
	return { ...result, savedRuleId, messages: [t("已保存提示词规则 {name}", { name: draft.name.trim() })] };
}

export async function deletePromptRewriteRuleConfiguration(
	ctx: Pick<ExtensionCommandContext, "modelRegistry">,
	ruleId: string,
	confirmed: StateDocument,
): Promise<ConfigurationChangeResult> {
	let deletedName = "";
	const result = await persistManagedConfiguration(ctx, (latest) => {
		const latestRule = latest.promptRewriteRules?.find((rule) => rule.id === ruleId);
		assertTargetUnchanged(
			confirmed.promptRewriteRules?.find((rule) => rule.id === ruleId),
			latestRule,
		);
		deletedName = latestRule?.name ?? ruleId;
		return {
			document: deletePromptRewriteRuleFromDocument(latest, ruleId),
			changedProviderIds: [],
			removedProviderIds: [],
		};
	});
	return { ...result, messages: [t("已删除提示词规则 {name}", { name: deletedName })] };
}

export async function movePromptRewriteRuleConfiguration(
	ctx: Pick<ExtensionCommandContext, "modelRegistry">,
	ruleId: string,
	delta: -1 | 1,
	baseline: StateDocument,
): Promise<ConfigurationChangeResult> {
	const order = (baseline.promptRewriteRules ?? []).map((rule) => rule.id);
	const index = order.indexOf(ruleId);
	if (index < 0) throw new Error(t("提示词规则不存在：{id}", { id: ruleId }));
	if (index + delta < 0) throw new Error(t("已是第一条规则，无法上移。"));
	if (index + delta >= order.length) throw new Error(t("已是最后一条规则，无法下移。"));
	const result = await persistManagedConfiguration(ctx, (latest) => {
		assertTargetUnchanged(order, latest.promptRewriteRules?.map((rule) => rule.id));
		return {
			document: movePromptRewriteRuleInDocument(latest, ruleId, delta),
			changedProviderIds: [], removedProviderIds: [],
		};
	});
	return { ...result, messages: [t("已调整提示词规则顺序")] };
}
