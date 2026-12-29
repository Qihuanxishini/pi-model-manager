export const API_KINDS = [
	"openai-responses",
	"openai-completions",
	"anthropic-messages",
	"google-generative-ai",
] as const;

export type ApiKind = (typeof API_KINDS)[number];

export function isApiKind(value: unknown): value is ApiKind {
	return API_KINDS.some((api) => api === value);
}

export function supportsFastMode(providerManaged: boolean, api: string): boolean {
	return providerManaged && api === "openai-responses";
}
