import { tmpdir } from "node:os";
import { join } from "node:path";

export const CONFIG_DIR_NAME = ".pi";

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(tmpdir(), `pi-model-manager-stub-${process.pid}`);
}

export class ModelRuntime {
	private configs = new Map<string, any>();
	static async create(): Promise<ModelRuntime> { return new ModelRuntime(); }
	registerProvider(id: string, config: any): void { this.configs.set(id, config); }
	getModels(providerId?: string): any[] {
		return [...this.configs].filter(([id]) => !providerId || id === providerId).flatMap(([id, config]) =>
			(config.models ?? []).map((model: any) => ({ ...model, provider: id, api: model.api ?? config.api, baseUrl: model.baseUrl ?? config.baseUrl })));
	}
	getModel(providerId: string, modelId: string): any { return this.getModels(providerId).find((model) => model.id === modelId); }
	getProviders(): any[] { return [...this.configs.keys()].map((id) => this.getProvider(id)); }
	getProvider(id: string): any {
		const config = this.configs.get(id);
		if (!config) return undefined;
		return {
			id, name: config.name,
			getModels: () => this.getModels(id),
			auth: {},
			stream() { throw new Error("协议请求必须使用真实 Pi 测试加载器"); },
			streamSimple() { throw new Error("协议请求必须使用真实 Pi 测试加载器"); },
		};
	}
	async getAuth(model: any): Promise<any> {
		const config = this.configs.get(model.provider);
		return { auth: { apiKey: config.apiKey, headers: config.headers } };
	}
}

export async function resolveModelScopeWithDiagnostics(patterns: string[], runtime: ModelRuntime) {
	// [喵喵喵]: 桩只处理精确 ID；完整匹配规则由真实 Pi 的 wire 测试覆盖。
	const matches = runtime.getModels().filter((model) => patterns.includes(`${model.provider}/${model.id}`));
	return { scopedModels: matches.map((model) => ({ model })), diagnostics: [] };
}

export class ModelRegistry {
	constructor(_runtime: unknown) {}
}

export class SettingsManager {
	static create(): never {
		throw new Error("当前测试不应访问 SettingsManager");
	}
}

export class BorderedLoader {
	signal = new AbortController().signal;
	onAbort?: () => void;
	constructor(_tui: unknown, _theme: unknown, _text: string, _options?: unknown) {}
}
