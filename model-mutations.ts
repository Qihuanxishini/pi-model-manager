// model-mutations.ts
//
// /model-manager 的模型配置事务层。这里集中处理 models.json/state.json 持久化、
// Pi runtime provider 注册同步、enabledModels 同步和模型救援；TUI 只负责收集用户意图。

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { formatUnknownError, getModelFullId } from "./common.ts";
import { isBuiltinProviderId } from "./builtin-model-catalog.ts";
import { t } from "./i18n.ts";
import {
	assertTargetUnchanged,
	persistManagedConfiguration,
	persistModelConfiguration,
	persistModelDeletionConfiguration,
	persistModelRenameConfiguration,
	persistProviderRenameConfiguration,
} from "./configuration-persistence.ts";
import {
	createNativeModelRuntime,
	enableModelForNextPiStart,
	removeModelFromNextPiStart,
	removeProviderFromNextPiStart,
	replaceProviderInEnabledModelsForNextPiStart,
	verifyNativeModelAvailable,
} from "./models-json-sync.ts";
import { reconcileProvider, unregisterManagedProvider } from "./provider-registrar.ts";
import { withModelRescue, type RescueNotice } from "./rescue.ts";
import { deleteModelFromDocument, deleteProviderFromDocument, upsertModelInDocument, upsertProviderInDocument, validateModelDraft, validateProviderDraft } from "./state-document.ts";
import type { ConfigurationChangeResult, ModelDraft, ProviderDraft, StateDocument } from "./types.ts";
import { isChatModelEntry, type ModelsJsonDocument } from "./models-json-manager.ts";
import type { ConfigurationSnapshot } from "./state-store.ts";

function modelTarget(state: StateDocument, providerId: string, modelId: string | undefined) {
	const provider = state.providers[providerId];
	if (!provider) return undefined;
	// [喵喵喵]: 模型草稿依赖连接参数，但兄弟模型及其覆盖项不参与本次操作。
	const { models, modelOverrides, nonChatModelCount: _, ...connection } = provider;
	return { connection, model: models.find((model) => model.id === modelId), override: modelId && modelOverrides?.[modelId] };
}

function nativeModelEntries(native: ModelsJsonDocument, providerId: string, modelId: string) {
	return native.providers[providerId]?.models?.filter((model) => isChatModelEntry(model) && model.id === modelId);
}

async function assertProviderIsEditable(providerId: string): Promise<void> {
	if (await isBuiltinProviderId(providerId)) {
		throw new Error(t("内置接入 {providerId} 不允许通过 /model-manager 编辑或删除。", { providerId }));
	}
}

function formatEnableNote(mode: "all-enabled" | "updated" | "unchanged", scope?: "global" | "project"): string {
	if (mode === "all-enabled") return t("当前未限制 enabledModels，重启后默认可选");
	if (mode === "updated") return scope === "project" ? t("已写入项目 enabledModels") : t("已写入全局 enabledModels");
	return t("已在 enabledModels 中");
}

async function synchronizeModelAvailability(
	ctx: ExtensionCommandContext,
	result: ConfigurationChangeResult,
	providerId: string,
	modelId: string,
	replacedFullId?: string,
): Promise<void> {
	const fullId = getModelFullId(providerId, modelId);
	try {
		const runtime = await createNativeModelRuntime();
		const enableOutcome = await enableModelForNextPiStart(ctx.cwd, fullId, runtime, replacedFullId);
		const verification = await verifyNativeModelAvailable(ctx, providerId, modelId, runtime);
		const enableNote = formatEnableNote(enableOutcome.mode, enableOutcome.scope);
		if (verification.ok) {
			result.messages[0] = t("{messagePrefix} {fullId}（{availability}）", { messagePrefix: t("已保存并启用模型"), fullId, availability: enableNote });
		} else {
			result.warnings.push(t("已保存模型 {fullId}，但启用校验有警告：\n- {warnings}", { fullId, warnings: verification.warnings.join("\n- ") }));
		}
	} catch (error) {
		result.warnings.push(t("已保存模型 {fullId}，但启用同步/校验失败：{error}", { fullId, error: formatUnknownError(error) }));
	}
}

async function finishConfigurationChange(
	result: ConfigurationChangeResult,
	activate: () => Promise<RescueNotice | void>,
): Promise<ConfigurationChangeResult> {
	// [喵喵喵]: 落盘后只报告同步警告，不能再让调用方把已提交对象当作未保存的新草稿。
	try {
		const rescue = await activate();
		if (rescue) (rescue.level === "warning" ? result.warnings : result.messages).push(rescue.message);
	} catch (error) {
		result.warnings.push(t("配置已保存，但后续同步失败：{error}。可执行 /reload 重试。", { error: formatUnknownError(error) }));
	}
	return result;
}

export async function saveProviderConfiguration(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	draft: ProviderDraft,
	oldProviderId: string | undefined,
	baseline: StateDocument,
): Promise<ConfigurationChangeResult> {
	await assertProviderIsEditable(draft.providerId);
	if (oldProviderId) await assertProviderIsEditable(oldProviderId);
	const prepare = (latest: StateDocument) => {
		if (oldProviderId && !latest.providers[oldProviderId]) {
			throw new Error(t("接入配置已不存在：{providerId}", { providerId: oldProviderId }));
		}
		// [喵喵喵]: UI 校验之后可能有其它进程保存；必须在锁内针对最新状态重验创建和重命名前提。
		const errors = validateProviderDraft(draft, latest, new Set(), oldProviderId);
		if (errors.length > 0) throw new Error(errors.join("\n"));
		if (oldProviderId) assertTargetUnchanged(baseline.providers[oldProviderId], latest.providers[oldProviderId]);
		if (draft.clientHeaderProfile === "custom" && draft.requestHeaderProfileId) {
			assertTargetUnchanged(baseline.requestHeaderProfiles[draft.requestHeaderProfileId], latest.requestHeaderProfiles[draft.requestHeaderProfileId]);
		}
		const document = upsertProviderInDocument(latest, oldProviderId, draft);
		const rotation = document.providers[draft.providerId]?.sessionRotation;
		// [喵喵喵]: 关闭再开启或接入 ID 被复用时，不认领旧进度；普通保存不重置。
		if (rotation && (oldProviderId !== draft.providerId || !latest.providers[oldProviderId]?.sessionRotation)) {
			rotation.scope = randomUUID();
		}
		return { document, changedProviderIds: [draft.providerId], removedProviderIds: [] };
	};
	const commit = oldProviderId && oldProviderId !== draft.providerId
		? await persistProviderRenameConfiguration(ctx, prepare, oldProviderId, draft.providerId)
		: await persistManagedConfiguration(ctx, prepare);
	const result: ConfigurationChangeResult = { ...commit, messages: [t("已保存接入 {providerId}", { providerId: draft.providerId })] };
	return finishConfigurationChange(result, async () => {
		const nextState = result.document;
		const stored = nextState.providers[draft.providerId]!;
		const renamedCurrentModelId = oldProviderId && oldProviderId !== draft.providerId
			&& ctx.model?.provider === oldProviderId && stored.models.some((model) => model.id === ctx.model?.id)
			? ctx.model.id : undefined;
		await reconcileProvider(pi, draft.providerId, stored, nextState.requestHeaderProfiles);
		if (oldProviderId && oldProviderId !== draft.providerId) unregisterManagedProvider(pi, oldProviderId);
		if (oldProviderId && oldProviderId !== draft.providerId) {
			try {
				const outcome = await replaceProviderInEnabledModelsForNextPiStart(ctx.cwd, oldProviderId, draft.providerId);
				if (outcome.mode === "updated") result.messages.push(outcome.scope === "project"
					? t("已同步项目 enabledModels 中的接入重命名") : t("已同步全局 enabledModels 中的接入重命名"));
			} catch (error) {
				result.warnings.push(t("接入已保存，但 enabledModels 同步失败：{error}", { error: formatUnknownError(error) }));
			}
			return withModelRescue(ctx, pi, { providerId: oldProviderId }, {
				reason: t("接入 {oldProviderId} 已重命名为 {providerId}", { oldProviderId, providerId: draft.providerId }),
				preferred: renamedCurrentModelId ? { providerId: draft.providerId, modelId: renamedCurrentModelId } : undefined,
			});
		}
	});
}

export async function saveModelConfiguration(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	draft: ModelDraft,
	replacedModelId: string | undefined,
	baseline: StateDocument,
): Promise<ConfigurationChangeResult> {
	await assertProviderIsEditable(draft.providerId);
	const newModelId = draft.modelId.trim();
	const prepare = (latest: StateDocument) => {
		if (replacedModelId && !latest.providers[draft.providerId]?.models.some((model) => model.id === replacedModelId)) {
			throw new Error(t("模型不存在：{fullId}", { fullId: getModelFullId(draft.providerId, replacedModelId) }));
		}
		const errors = validateModelDraft(draft, latest, replacedModelId);
		if (errors.length > 0) throw new Error(errors.join("\n"));
		assertTargetUnchanged(modelTarget(baseline, draft.providerId, replacedModelId), modelTarget(latest, draft.providerId, replacedModelId));
		const document = upsertModelInDocument(latest, draft, { replacedModelId });
		return { document, changedProviderIds: [draft.providerId], removedProviderIds: [] };
	};
	const oldFullId = replacedModelId && replacedModelId !== newModelId
		? getModelFullId(draft.providerId, replacedModelId)
		: undefined;
	const commit = oldFullId && replacedModelId
		? await persistModelRenameConfiguration(ctx, prepare, draft.providerId, replacedModelId, newModelId)
		: await persistModelConfiguration(ctx, prepare, draft.providerId, newModelId);
	const result: ConfigurationChangeResult = { ...commit, messages: [t("已保存模型 {fullId}", { fullId: getModelFullId(draft.providerId, newModelId) })] };
	return finishConfigurationChange(result, async () => {
		const nextState = result.document;
		await reconcileProvider(pi, draft.providerId, nextState.providers[draft.providerId]!, nextState.requestHeaderProfiles);
		const newFullId = getModelFullId(draft.providerId, newModelId);
		await synchronizeModelAvailability(ctx, result, draft.providerId, newModelId, oldFullId);
		if (oldFullId && replacedModelId) return withModelRescue(ctx, pi, { providerId: draft.providerId, modelId: replacedModelId }, {
			reason: t("模型 {oldFullId} 已重命名为 {newFullId}", { oldFullId, newFullId }),
			preferred: { providerId: draft.providerId, modelId: newModelId },
		});
	});
}

export async function deleteProviderConfiguration(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	providerId: string,
	confirmed: ConfigurationSnapshot,
): Promise<ConfigurationChangeResult> {
	await assertProviderIsEditable(providerId);
	const commit = await persistManagedConfiguration(ctx, (latest, native) => {
		// [喵喵喵]: 删除会连同工作台未展示的模型和原生扩展字段一起移除，也要核对原始节点。
		assertTargetUnchanged(confirmed.native.providers[providerId], native.providers[providerId]);
		assertTargetUnchanged(confirmed.document.providers[providerId], latest.providers[providerId]);
		return { document: deleteProviderFromDocument(latest, providerId), changedProviderIds: [], removedProviderIds: [providerId] };
	});
	const result: ConfigurationChangeResult = { ...commit, messages: [t("已删除接入 {providerId}", { providerId })] };
	return finishConfigurationChange(result, async () => {
		try { await removeProviderFromNextPiStart(ctx.cwd, providerId); }
		catch (error) { result.warnings.push(t("接入已删除，但 enabledModels 清理失败：{error}", { error: formatUnknownError(error) })); }
		unregisterManagedProvider(pi, providerId);
		return withModelRescue(ctx, pi, { providerId }, { reason: t("接入 {providerId} 已删除", { providerId }) });
	});
}

export async function deleteModelConfiguration(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	providerId: string,
	modelId: string,
	confirmed: ConfigurationSnapshot,
): Promise<ConfigurationChangeResult> {
	await assertProviderIsEditable(providerId);
	const fullId = getModelFullId(providerId, modelId);
	const commit = await persistModelDeletionConfiguration(ctx, (latest, native) => {
		assertTargetUnchanged(nativeModelEntries(confirmed.native, providerId, modelId), nativeModelEntries(native, providerId, modelId));
		assertTargetUnchanged(modelTarget(confirmed.document, providerId, modelId), modelTarget(latest, providerId, modelId));
		const document = deleteModelFromDocument(latest, providerId, modelId);
		return {
			document,
			changedProviderIds: [providerId],
			removedProviderIds: [],
		};
	}, providerId, modelId);
	const result: ConfigurationChangeResult = { ...commit, messages: [t("已删除模型 {fullId}", { fullId })] };
	return finishConfigurationChange(result, async () => {
		const nextState = result.document;
		const stored = nextState.providers[providerId];
		try { await removeModelFromNextPiStart(ctx.cwd, fullId); }
		catch (error) { result.warnings.push(t("模型已删除，但 enabledModels 清理失败：{error}", { error: formatUnknownError(error) })); }
		if (stored) await reconcileProvider(pi, providerId, stored, nextState.requestHeaderProfiles);
		return withModelRescue(ctx, pi, { providerId, modelId }, { reason: t("模型 {fullId} 已删除", { fullId }) });
	});
}
