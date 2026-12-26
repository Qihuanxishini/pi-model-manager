// pi-model-manager 类型定义。
// 命名约定：
//   Stored*  → models.json 与 state.json metadata 合成后的运行时视图
//   *Draft   → TUI 编辑器中可变中间态
//   *Outcome → 异步流程结果联合类型

import type { Api, Model } from "@earendil-works/pi-ai";

// ========== 基础枚举 ==========

export type ApiKind = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export type ModelInputKind = "text" | "image";
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;
export type ReasoningMode = "enabled" | "disabled";
export type AnthropicThinkingProtocol = "adaptive" | "legacy";
export type OpenAIChatCompatibilityMode = "standard" | "compatible";
export type BuiltInClientHeaderProfileId = "claude-code" | "codex-cli" | "antigravity-cli";
export type ClientHeaderProfileId = "recommended" | "disabled" | BuiltInClientHeaderProfileId | "custom";
export type CompatSettings = Record<string, unknown>;
export type OpenAIServiceTier = "priority" | "ultrafast";
export type SessionRotation = (
	| { mode: "fixed"; interval: number }
	| { mode: "random"; min: number; max: number }
) & { scope?: string };
export interface SessionRotationDraft {
	mode: "off" | SessionRotation["mode"];
	interval: number;
	min: number;
	max: number;
}

export const DEFAULT_PROVIDER_HTTP_PROXY_URL = "http://127.0.0.1:7890";

// ========== 持久配置合成 schema ==========

export interface TokenCostTier {
	inputTokensAbove: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface TokenCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	imageOutput?: number;
	tiers?: TokenCostTier[];
}

export interface StoredRequestHeaderProfile {
	name: string;
	headers: Record<string, string>;
}

export type NativeModelOptions = Pick<Model<Api>,
	"inputLimits" | "promptCache" | "samplingParams" | "samplingParamsByThinkingLevel"
>;

export interface StoredModel extends NativeModelOptions {
	id: string;
	/** 保留显式模型级配置；即使当前值与 provider 相同，也不能丢失其独立来源。 */
	api?: string;
	baseUrl?: string;
	/** 用户显式模型请求头，不含插件生成的内置身份头。 */
	headers?: Record<string, string>;
	name?: string;
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	input: ModelInputKind[];
	contextWindow: number;
	maxTokens: number;
	cost: TokenCost;
	openAIServiceTier?: OpenAIServiceTier;
	compat?: CompatSettings;
}

export interface StoredProvider {
	name: string;
	api: ApiKind;
	baseUrl: string;
	/** 运行时所有权，未接管的原生 Provider 不由插件生成请求头或动态注册。 */
	managed: boolean;
	/** 可省略；认证也可由 auth.json、/login 或 CLI --api-key 提供。 */
	apiKey?: string;
	/** models.json 中不由 TUI 编辑、但必须跨保存和重命名保真的原生字段。 */
	headers?: Record<string, string>;
	compat?: CompatSettings;
	modelOverrides?: Record<string, unknown>;
	authHeader?: boolean;
	clientHeaderProfile: ClientHeaderProfileId;
	requestHeaderProfileId?: string;
	customClientHeaders?: Record<string, string>;
	httpProxyEnabled?: boolean;
	httpProxyUrl?: string;
	/** 仅在跨资源、item ID 或加密状态错误后剥离旧 item ID 并重试一次，完整保留推理内容。 */
	openAIResponsesAutoRecoveryEnabled?: boolean;
	sessionRotation?: SessionRotation;
	models: StoredModel[];
	/** [喵喵喵]: 仅用于接入级提示，非对话模型的原始定义始终留在 models.json。 */
	nonChatModelCount?: number;
}

export interface StateDocument {
	version: 2;
	providers: Record<string, StoredProvider>;
	/** state.json 中明确由插件创建或接管的 Provider ID。 */
	managedProviderIds: string[];
	requestHeaderProfiles: Record<string, StoredRequestHeaderProfile>;
}

// ========== TUI draft（可变中间态） ==========

export interface ProviderDraft {
	providerId: string;
	providerName: string;
	api: ApiKind;
	/** Chat Completions 系统提示词兼容模式；standard 保持 Pi 默认判断。 */
	openAIChatCompatibilityMode?: OpenAIChatCompatibilityMode;
	openAIResponsesAutoRecoveryEnabled?: boolean;
	sessionRotation?: SessionRotationDraft;
	baseUrl: string;
	apiKey: string;
	authHeader: boolean;
	clientHeaderProfile: ClientHeaderProfileId;
	requestHeaderProfileId?: string;
	customClientHeaders: Record<string, string>;
	httpProxyEnabled: boolean;
	httpProxyUrl: string;
}

export interface ModelDraft {
	providerId: string;
	providerManaged: boolean;
	/** 模型发现沿用的原生头，不作为表单可编辑字段。 */
	providerHeaders?: Record<string, string>;
	modelHeaders?: Record<string, string>;
	api: ApiKind;
	baseUrl: string;
	apiKey: string;
	authHeader: boolean;
	clientHeaderProfile: ClientHeaderProfileId;
	requestHeaderProfileId?: string;
	customClientHeaders: Record<string, string>;
	httpProxyEnabled: boolean;
	httpProxyUrl: string;
	modelId: string;
	modelName: string;
	inputKinds: ModelInputKind[];
	reasoningMode: ReasoningMode;
	anthropicThinkingProtocol?: AnthropicThinkingProtocol;
	contextWindow: number;
	maxTokens: number;
	openAIServiceTier?: OpenAIServiceTier;
}

export interface RequestHeaderProfileDraft {
	profileId: string;
	profileName: string;
	headers: Record<string, string>;
}

// ========== 异步流程结果 ==========

export interface ConfigurationChangeResult {
	document: StateDocument;
	messages: string[];
	warnings: string[];
}

export type ModelListFetchOutcome =
	| { status: "loaded"; modelIds: string[] }
	| { status: "failed"; message: string }
	| { status: "cancelled" };

// ========== 常量 ==========

export const ZERO_COST: TokenCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
