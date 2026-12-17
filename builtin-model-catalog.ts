// Pi 内置模型目录与隔离运行时。

import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ApiKind } from "./types.ts";

interface BuiltinProviderDefaults {
	api?: ApiKind;
	baseUrl?: string;
}

interface BuiltinCatalogModel {
	provider: string;
	api: string;
	baseUrl: string;
}

interface BuiltinCatalog {
	models: readonly BuiltinCatalogModel[];
	providerIds: ReadonlySet<string>;
}

const SUPPORTED_API_KINDS = new Set<ApiKind>([
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
]);

const emptyCredentialStore = {
	async read() { return undefined; },
	async list() { return []; },
	async modify() { return undefined; },
	async delete() {},
};

/** 不读写用户认证和模型文件，不联网刷新目录。 */
export function createIsolatedModelRuntime({ refreshOnCreate = false, signal }: { refreshOnCreate?: boolean; signal?: AbortSignal } = {}): Promise<ModelRuntime> {
	return ModelRuntime.create({ credentials: emptyCredentialStore, modelsPath: null, allowModelNetwork: false, refreshOnCreate, signal });
}

let builtinCatalogPromise: Promise<BuiltinCatalog> | undefined;

function getBuiltinCatalog(): Promise<BuiltinCatalog> {
	builtinCatalogPromise ??= createIsolatedModelRuntime({ refreshOnCreate: true }).then((runtime) => ({
		models: runtime.getModels().map((model) => ({
			provider: String(model.provider),
			api: String(model.api),
			baseUrl: model.baseUrl,
		})),
		// [喵喵喵]: 聊天目录不包含仅提供生图或分类器的接入；保护 ID 必须取完整接入目录。
		providerIds: new Set(runtime.getProviders().map((provider) => provider.id)),
	}));

	return builtinCatalogPromise;
}

export async function getBuiltinProviderIds(): Promise<ReadonlySet<string>> {
	return (await getBuiltinCatalog()).providerIds;
}

export async function isBuiltinProviderId(providerId: string): Promise<boolean> {
	return (await getBuiltinProviderIds()).has(providerId);
}

function asSupportedApiKind(value: string | undefined): ApiKind | undefined {
	return value && SUPPORTED_API_KINDS.has(value as ApiKind)
		? (value as ApiKind)
		: undefined;
}

export async function getBuiltinProviderDefaults(
	providerId: string,
): Promise<BuiltinProviderDefaults | undefined> {
	const firstModel = (await getBuiltinCatalog()).models.find(
		(model) => model.provider === providerId,
	);
	if (!firstModel) return undefined;

	return {
		api: asSupportedApiKind(firstModel.api),
		baseUrl: firstModel.baseUrl,
	};
}
