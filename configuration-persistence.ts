// 模型管理保存边界：锁内重读最新 models.json/state.json，目标化应用 mutation，
// 再以可恢复事务写入两个文件。registry 刷新在释放文件锁后执行。

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { unlink } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteText, SECURE_FILE_MODE } from "./atomic-write.ts";
import { formatUnknownError, isObjectRecord, stringifyJson } from "./common.ts";
import { withConfigurationLock } from "./configuration-lock.ts";
import { hashTextContent, readFileSignature, readStableTextFileSnapshot } from "./file-snapshot.ts";
import { t } from "./i18n.ts";
import {
	MODELS_JSON_PATH,
	readModelsJsonSnapshot,
	renameModelInDoc,
	renameProviderInDoc,
	type ModelsJsonDocument,
} from "./models-json-manager.ts";
import {
	buildModelsDocumentWithSynchronizedModel,
	buildModelsDocumentWithoutModel,
	buildSynchronizedModelsDocument,
	normalizeManagedThinkingMaps,
} from "./models-json-sync.ts";
import { invalidateStateCache } from "./state-cache.ts";
import {
	CONFIGURATION_TRANSACTION_PATH,
	STATE_PATH,
	readMetadataStateSnapshot,
	buildMetadataState,
} from "./state-metadata-store.ts";
import { buildStateDocumentFromModelsJson, tryReadStateSnapshot } from "./state-store.ts";
import type { StateDocument } from "./types.ts";

type RegistryRefreshContext = Pick<ExtensionContext, "modelRegistry">;

interface PreparedConfigurationChange {
	document: StateDocument;
	changedProviderIds: string[];
	removedProviderIds: string[];
}

export type PrepareConfigurationChange = (latest: StateDocument, native: ModelsJsonDocument) => PreparedConfigurationChange;

export function assertTargetUnchanged(expected: unknown, current: unknown): void {
	if (!isDeepStrictEqual(expected, current)) {
		throw new Error(t("目标配置已在其他地方更改，操作已取消。请重新打开后核对。"));
	}
}

export interface ConfigurationCommitResult {
	document: StateDocument;
	warnings: string[];
}

interface FileTransition {
	oldSource: string | null;
	oldHash: string;
	targetSource: string;
	targetHash: string;
}

interface ConfigurationTransactionJournal {
	version: 1;
	createdAt: string;
	modelsJson: FileTransition;
	metadataState: FileTransition;
}

const TRANSACTION_PATH = CONFIGURATION_TRANSACTION_PATH;

function getErrorCode(error: unknown): string | undefined {
	return error instanceof Error && "code" in error
		? String((error as NodeJS.ErrnoException).code)
		: undefined;
}

function createTransition(oldSource: string | undefined, targetSource: string): FileTransition {
	return {
		oldSource: oldSource ?? null,
		oldHash: hashTextContent(oldSource),
		targetSource,
		targetHash: hashTextContent(targetSource),
	};
}

function readTransition(raw: unknown, path: string): FileTransition {
	if (!isObjectRecord(raw)) throw new Error(t("{path} 必须是对象", { path }));
	const oldSource = raw.oldSource;
	const oldHash = raw.oldHash;
	const targetSource = raw.targetSource;
	const targetHash = raw.targetHash;
	if (oldSource !== null && typeof oldSource !== "string") throw new Error(t("{path}.oldSource 必须是字符串或 null", { path }));
	if (typeof oldHash !== "string" || typeof targetSource !== "string" || typeof targetHash !== "string") {
		throw new Error(t("{path} 缺少有效内容或签名", { path }));
	}
	const normalizedOldSource = oldSource === null ? undefined : oldSource;
	if (hashTextContent(normalizedOldSource) !== oldHash || hashTextContent(targetSource) !== targetHash) {
		throw new Error(t("{path} 内容签名校验失败", { path }));
	}
	return { oldSource, oldHash, targetSource, targetHash };
}

function parseTransactionJournal(source: string): ConfigurationTransactionJournal {
	const raw = JSON.parse(source);
	if (!isObjectRecord(raw) || raw.version !== 1 || typeof raw.createdAt !== "string") {
		throw new Error(t("事务意图文件格式无效"));
	}
	return {
		version: 1,
		createdAt: raw.createdAt,
		modelsJson: readTransition(raw.modelsJson, "modelsJson"),
		metadataState: readTransition(raw.metadataState, "metadataState"),
	};
}

async function removeTransactionJournal(): Promise<void> {
	try {
		await unlink(TRANSACTION_PATH);
	} catch (error) {
		if (getErrorCode(error) !== "ENOENT") throw error;
	}
}

async function classifyTransition(path: string, transition: FileTransition): Promise<"old" | "target"> {
	const current = await readStableTextFileSnapshot(path);
	if (current.contentHash === transition.targetHash) return "target";
	if (current.contentHash === transition.oldHash) return "old";
	throw new Error(t("{path} 的当前内容既不是事务旧版本，也不是目标版本；已保留 {transactionPath}，不会覆盖外部修改。", { path, transactionPath: TRANSACTION_PATH }));
}

async function finishTransition(path: string, transition: FileTransition, status: "old" | "target"): Promise<void> {
	if (status === "old") await atomicWriteText(path, transition.targetSource, SECURE_FILE_MODE);
	const completed = await readStableTextFileSnapshot(path);
	if (completed.contentHash !== transition.targetHash) {
		throw new Error(t("{path} 写入后内容签名不匹配；已保留 {transactionPath} 供恢复。", { path, transactionPath: TRANSACTION_PATH }));
	}
}

async function recoverPendingConfigurationTransactionInsideLock(): Promise<boolean> {
	const journalSnapshot = await readStableTextFileSnapshot(TRANSACTION_PATH);
	if (journalSnapshot.source === undefined) return false;
	let journal: ConfigurationTransactionJournal;
	try {
		journal = parseTransactionJournal(journalSnapshot.source);
	} catch (error) {
		throw new Error(t("无法解析未完成事务 {transactionPath}：{error}", { transactionPath: TRANSACTION_PATH, error: formatUnknownError(error) }));
	}

	// 先同时判定两端，任何一端存在外部修改时都不继续写另一端。
	const [modelsStatus, metadataStatus] = await Promise.all([
		classifyTransition(MODELS_JSON_PATH, journal.modelsJson),
		classifyTransition(STATE_PATH, journal.metadataState),
	]);
	await finishTransition(MODELS_JSON_PATH, journal.modelsJson, modelsStatus);
	await finishTransition(STATE_PATH, journal.metadataState, metadataStatus);
	await removeTransactionJournal();
	invalidateStateCache();
	return true;
}

export async function recoverPendingConfigurationTransaction(): Promise<boolean> {
	// [喵喵喵]: 无意图文件时不取写锁；后续读配置仍检查事务与双文件签名，不能把此处当作一致性凭证。
	if (!(await readFileSignature(TRANSACTION_PATH)).exists) return false;
	return withConfigurationLock(recoverPendingConfigurationTransactionInsideLock);
}

async function assertSnapshotStillCurrent(path: string, expectedHash: string): Promise<void> {
	const current = await readStableTextFileSnapshot(path);
	if (current.contentHash !== expectedHash) {
		throw new Error(t("{path} 已被其它进程或编辑器修改；已取消本次保存，请重新打开 /model-manager 后重试。", { path }));
	}
}

async function writeConfigurationTransaction(
	modelsSnapshot: Awaited<ReturnType<typeof readModelsJsonSnapshot>>,
	metadataSnapshot: Awaited<ReturnType<typeof readMetadataStateSnapshot>>,
	modelsTarget: string,
	metadataTarget: string,
): Promise<void> {
	const journal: ConfigurationTransactionJournal = {
		version: 1,
		createdAt: new Date().toISOString(),
		modelsJson: createTransition(modelsSnapshot.source, modelsTarget),
		metadataState: createTransition(metadataSnapshot.source, metadataTarget),
	};

	await Promise.all([
		assertSnapshotStillCurrent(MODELS_JSON_PATH, modelsSnapshot.contentHash),
		assertSnapshotStillCurrent(STATE_PATH, metadataSnapshot.contentHash),
	]);
	await atomicWriteText(TRANSACTION_PATH, stringifyJson(journal), SECURE_FILE_MODE);

	try {
		const modelsStatus = await classifyTransition(MODELS_JSON_PATH, journal.modelsJson);
		await finishTransition(MODELS_JSON_PATH, journal.modelsJson, modelsStatus);
		const metadataStatus = await classifyTransition(STATE_PATH, journal.metadataState);
		await finishTransition(STATE_PATH, journal.metadataState, metadataStatus);
		await removeTransactionJournal();
	} catch (error) {
		throw new Error(t("配置事务未完成：{error}。下次启动或保存会尝试恢复。", { error: formatUnknownError(error) }));
	}
}

type ModelsDocumentMutation = (
	source: ModelsJsonDocument,
	change: PreparedConfigurationChange,
) => ModelsJsonDocument;

async function persistConfigurationInsideLock(
	prepare: PrepareConfigurationChange,
	mutateModels: ModelsDocumentMutation,
	isModelRewritten: (providerId: string, modelId: string, change: PreparedConfigurationChange) => boolean
		= (providerId, _modelId, change) => change.changedProviderIds.includes(providerId),
): Promise<StateDocument> {
	await recoverPendingConfigurationTransactionInsideLock();
	const [modelsSnapshot, metadataSnapshot] = await Promise.all([
		readModelsJsonSnapshot(),
		readMetadataStateSnapshot(),
	]);
	const latest = await buildStateDocumentFromModelsJson(modelsSnapshot.document, metadataSnapshot.metadata);
	const existingProviderIds = new Set(Object.keys(latest.providers));
	const change = prepare(latest, modelsSnapshot.document);
	// [喵喵喵]: 原生扩展可只保存覆盖项而不列 models；目录过滤掉的节点仍占用 ID，不允许新建时覆盖。
	for (const providerId of change.changedProviderIds) {
		if (!existingProviderIds.has(providerId) && Object.hasOwn(modelsSnapshot.document.providers, providerId)) {
			throw new Error(t("models.json 中已存在接入：{providerId}", { providerId }));
		}
	}
	const nextModels = normalizeManagedThinkingMaps(mutateModels(modelsSnapshot.document, change), change.document);
	const modelsTarget = nextModels === modelsSnapshot.document && modelsSnapshot.source !== undefined
		? modelsSnapshot.source
		: stringifyJson(nextModels);
	const nextMetadata = buildMetadataState(change.document, {
		previous: metadataSnapshot.metadata,
		models: nextModels,
		isModelRewritten: (providerId, modelId) => isModelRewritten(providerId, modelId, change),
	});
	// [喵喵喵]: 连续保存以本次实际写入的规范化结果为基准，不能用未归一化的草稿，也不能解锁后再读。
	const committed = await buildStateDocumentFromModelsJson(nextModels, nextMetadata);
	await writeConfigurationTransaction(modelsSnapshot, metadataSnapshot, modelsTarget, stringifyJson(nextMetadata));
	return committed;
}

/** 注册前同步受管模型的思考档位，不重写地址或私有元数据。 */
export async function syncManagedThinkingMaps(): Promise<boolean> {
	const snapshot = await tryReadStateSnapshot();
	if (snapshot) {
		const state = await buildStateDocumentFromModelsJson(snapshot.models.document, snapshot.metadata.metadata);
		if (normalizeManagedThinkingMaps(snapshot.models.document, state) === snapshot.models.document) return false;
	}
	return withConfigurationLock(async () => {
		await recoverPendingConfigurationTransactionInsideLock();
		// [喵喵喵]: 锁外快照只用于免写判断，等待锁期间配置可能已变化。
		const [models, metadata] = await Promise.all([readModelsJsonSnapshot(), readMetadataStateSnapshot()]);
		if (metadata.source === undefined) return false;
		const state = await buildStateDocumentFromModelsJson(models.document, metadata.metadata);
		const next = normalizeManagedThinkingMaps(models.document, state);
		if (next === models.document) return false;
		await writeConfigurationTransaction(models, metadata, stringifyJson(next), metadata.source);
		invalidateStateCache();
		return true;
	});
}

async function refreshRegistryAfterPersistence(
	ctx: RegistryRefreshContext,
	persist: () => Promise<StateDocument>,
): Promise<ConfigurationCommitResult> {
	let document: StateDocument;
	try {
		document = await withConfigurationLock(persist);
		invalidateStateCache();
	} catch (error) {
		throw new Error(t("models.json/state.json 未完整保存：{error}", { error: formatUnknownError(error) }));
	}
	const warnings: string[] = [];
	try {
		const result = await ctx.modelRegistry.refresh({ allowNetwork: false });
		const errors = [...result.errors.values()].map(formatUnknownError);
		const loadError = ctx.modelRegistry.getError();
		if (loadError) errors.push(loadError);
		if (result.aborted) errors.push(t("模型目录刷新已取消"));
		if (errors.length) throw new Error([...new Set(errors)].join("; "));
	} catch (error) {
		warnings.push(t("models.json/state.json 已写入，但当前会话 registry 重载失败：{error}。可执行 /reload 重试。", { error: formatUnknownError(error) }));
	}
	return { document, warnings };
}

export async function persistManagedConfiguration(
	ctx: RegistryRefreshContext,
	prepare: PrepareConfigurationChange,
): Promise<ConfigurationCommitResult> {
	return refreshRegistryAfterPersistence(ctx, () => persistConfigurationInsideLock(
		prepare,
		(source, change) => buildSynchronizedModelsDocument(
			change.document,
			source,
			change.removedProviderIds,
			change.changedProviderIds,
		),
	));
}

export async function persistProviderRenameConfiguration(
	ctx: RegistryRefreshContext,
	prepare: PrepareConfigurationChange,
	oldProviderId: string,
	newProviderId: string,
): Promise<ConfigurationCommitResult> {
	return refreshRegistryAfterPersistence(ctx, () => persistConfigurationInsideLock(
		prepare,
		(source, change) => buildSynchronizedModelsDocument(
			change.document,
			renameProviderInDoc(source, oldProviderId, newProviderId),
			change.removedProviderIds,
			change.changedProviderIds,
		),
	));
}

export async function persistModelConfiguration(
	ctx: RegistryRefreshContext,
	prepare: PrepareConfigurationChange,
	providerId: string,
	modelId: string,
): Promise<ConfigurationCommitResult> {
	return refreshRegistryAfterPersistence(ctx, () => persistConfigurationInsideLock(
		prepare,
		(source, change) => buildModelsDocumentWithSynchronizedModel(
			change.document,
			source,
			providerId,
			modelId,
		),
		(candidateProviderId, candidateModelId) => candidateProviderId === providerId && candidateModelId === modelId,
	));
}

export async function persistModelRenameConfiguration(
	ctx: RegistryRefreshContext,
	prepare: PrepareConfigurationChange,
	providerId: string,
	oldModelId: string,
	newModelId: string,
): Promise<ConfigurationCommitResult> {
	return refreshRegistryAfterPersistence(ctx, () => persistConfigurationInsideLock(
		prepare,
		(source, change) => buildModelsDocumentWithSynchronizedModel(
			change.document,
			renameModelInDoc(source, providerId, oldModelId, newModelId),
			providerId,
			newModelId,
			oldModelId,
		),
		(candidateProviderId, candidateModelId) => candidateProviderId === providerId && candidateModelId === newModelId,
	));
}

export async function persistModelDeletionConfiguration(
	ctx: RegistryRefreshContext,
	prepare: PrepareConfigurationChange,
	providerId: string,
	modelId: string,
): Promise<ConfigurationCommitResult> {
	return refreshRegistryAfterPersistence(ctx, () => persistConfigurationInsideLock(
		prepare,
		(source, change) => buildModelsDocumentWithoutModel(change.document, source, providerId, modelId),
		() => false,
	));
}
