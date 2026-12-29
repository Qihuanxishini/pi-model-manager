import { createHmac, randomBytes } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getBuiltinProviderIds } from "./builtin-model-catalog.ts";
import { isObjectRecord } from "./common.ts";
import { isApiKind } from "./model-api.ts";
import {
	deleteModelConfiguration, deleteProviderConfiguration, saveModelConfiguration, saveProviderConfiguration,
} from "./model-mutations.ts";
import { validateRequestBaseUrl } from "./runtime-base-url.ts";
import {
	createModelDraftForStoredProvider, createModelDraftFromStoredModel, createProviderDraft,
	createProviderDraftFromStored, validateModelDraft, validateProviderDraft,
} from "./state-document.ts";
import { readConfigurationSnapshot, type ConfigurationSnapshot } from "./state-store.ts";
import type { ConfigurationChangeResult, ModelInputKind } from "./types.ts";

const REQUEST = "pi-model-manager:desktop:v1:request";
const RESPONSE = "pi-model-manager:desktop:v1:response";
type RecordValue = Record<string, unknown>;
class InvalidRequest extends Error {}

function check(condition: unknown): asserts condition {
	if (!condition) throw new InvalidRequest();
}
function fields(value: unknown, allowed: string[]): asserts value is RecordValue {
	check(isObjectRecord(value) && Object.getPrototypeOf(value) === Object.prototype
		&& Object.keys(value).every((key) => allowed.includes(key)));
}
function text(value: unknown, max = 512, optional = false): string {
	check(typeof value === "string" && (optional || value.length > 0) && value.length <= max
		&& value === value.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(value));
	return value;
}
function id(value: unknown, provider = false): string {
	const name = text(value);
	check(!Object.hasOwn(Object.prototype, name) && (!provider || /^[A-Za-z0-9._-]{1,48}$/.test(name)));
	return name;
}
function positive(value: unknown): number {
	check(typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000);
	return value;
}
function credential(input: unknown, previous: string | undefined): string {
	fields(input, ["action", "value"]);
	if (input.action === "environment") {
		const name = text(input.value, 256);
		check(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
		return "${" + name + "}";
	}
	if (input.action === "key") {
		const value = text(input.value, 8192);
		// Pi interprets leading ! as a command and $ as a template, never accept either as a literal key.
		check(/^[\x21-\x7e]+$/.test(value) && !value.startsWith("!") && !value.includes("$"));
		return value;
	}
	check(!Object.hasOwn(input, "value"));
	if (input.action === "clear") return "";
	check(input.action === "keep" && previous !== undefined);
	return previous;
}

async function publicProviders({ document }: ConfigurationSnapshot) {
	const builtins = await getBuiltinProviderIds();
	return Object.entries(document.providers).map(([providerId, stored]) => {
		const draft = createProviderDraftFromStored(providerId, stored);
		let baseUrl = draft.baseUrl;
		try { validateRequestBaseUrl(baseUrl); } catch { baseUrl = ""; }
		return {
			id: providerId, name: draft.providerName, api: draft.api, baseUrl, authHeader: draft.authHeader,
			managed: stored.managed, editable: !builtins.has(providerId) && !!baseUrl,
			credentialConfigured: !!stored.apiKey, nonChatModelCount: stored.nonChatModelCount ?? 0,
			models: stored.models.map((model) => ({
				id: model.id, name: model.name ?? "", input: model.input, reasoning: model.reasoning,
				contextWindow: model.contextWindow, maxTokens: model.maxTokens,
			})),
		};
	});
}

async function mutate(pi: ExtensionAPI, ctx: ExtensionContext, input: RecordValue, snapshot: ConfigurationSnapshot,
	builtins: ReadonlySet<string>): Promise<ConfigurationChangeResult> {
	const { document } = snapshot;
	const common = ["action", "revision"];
	if (input.action === "saveProvider") {
		fields(input, [...common, "provider", "oldProviderId", "credential", "confirmedDestination"]);
		const { provider } = input;
		fields(provider, ["id", "name", "api", "baseUrl", "authHeader"]);
		check(isApiKind(provider.api) && typeof provider.authHeader === "boolean");
		const old = input.oldProviderId === undefined ? undefined : id(input.oldProviderId, true);
		const previous = old && document.providers[old];
		check(!old || (previous && !builtins.has(old)));
		const draft = old && previous ? createProviderDraftFromStored(old, previous) : createProviderDraft(provider.api);
		const baseUrl = text(provider.baseUrl, 8192);
		if (previous && baseUrl !== draft.baseUrl) check(input.confirmedDestination === baseUrl);
		else check(input.confirmedDestination === undefined);
		draft.providerId = id(provider.id, true);
		draft.providerName = text(provider.name, 512, true);
		draft.api = provider.api;
		draft.authHeader = provider.authHeader;
		draft.baseUrl = baseUrl;
		draft.apiKey = credential(input.credential, previous ? draft.apiKey : undefined);
		check(!validateProviderDraft(draft, document, builtins, old).length);
		return saveProviderConfiguration(pi, ctx, draft, old, document);
	}
	const providerId = id(input.providerId, true);
	const stored = document.providers[providerId];
	check(stored && !builtins.has(providerId));
	if (input.action === "saveModel") {
		fields(input, [...common, "providerId", "oldModelId", "model"]);
		const { model } = input;
		fields(model, ["id", "name", "input", "reasoning", "contextWindow", "maxTokens"]);
		check(Array.isArray(model.input) && model.input.length >= 1 && model.input.length <= 2
			&& model.input.every((item) => item === "text" || item === "image")
			&& new Set(model.input).size === model.input.length && typeof model.reasoning === "boolean");
		const old = input.oldModelId === undefined ? undefined : id(input.oldModelId);
		const previous = stored.models.find((m) => m.id === old);
		check(!old || previous);
		const draft = previous ? createModelDraftFromStoredModel(providerId, stored, previous)
			: createModelDraftForStoredProvider(providerId, stored);
		draft.modelId = id(model.id);
		draft.modelName = text(model.name, 512, true);
		draft.inputKinds = model.input as ModelInputKind[];
		draft.reasoningMode = model.reasoning ? "enabled" : "disabled";
		draft.contextWindow = positive(model.contextWindow);
		draft.maxTokens = positive(model.maxTokens);
		check(!validateModelDraft(draft, document, old).length);
		return saveModelConfiguration(pi, ctx, draft, old, document);
	}
	check(input.confirmed === true);
	if (input.action === "deleteProvider") {
		fields(input, [...common, "providerId", "confirmed"]);
		return deleteProviderConfiguration(pi, ctx, providerId, snapshot);
	}
	fields(input, [...common, "providerId", "modelId", "confirmed"]);
	const modelId = id(input.modelId);
	check(input.action === "deleteModel" && stored.models.some((m) => m.id === modelId));
	return deleteModelConfiguration(pi, ctx, providerId, modelId, snapshot);
}

export function registerDesktopApi(pi: ExtensionAPI, current: () => ExtensionContext | undefined): void {
	// Include hidden native fields in optimistic concurrency checks without publishing a stable secret fingerprint.
	const salt = randomBytes(32);
	const revision = (snapshot: ConfigurationSnapshot) => createHmac("sha256", salt).update(JSON.stringify(snapshot)).digest("hex");
	let writing = false;
	pi.events.on(REQUEST, async (raw) => {
		if (!isObjectRecord(raw) || typeof raw.requestId !== "string" || !/^[\w-]{1,100}$/.test(raw.requestId)) return;
		const { requestId, sessionId } = raw;
		if (typeof sessionId !== "string" || !sessionId.length || sessionId.length > 512) return;
		const reply = (body: RecordValue) => pi.events.emit(RESPONSE, { version: 1, requestId, sessionId, ...body });
		const fail = (code: string) => reply({ ok: false, code });
		let locked = false, committed = false;
		try {
			fields(raw, ["version", "requestId", "sessionId", "input"]);
			const { input } = raw;
			check(raw.version === 1 && isObjectRecord(input));
			const ctx = current();
			const available = () => ctx && ctx === current() && ctx.mode === "tui" && ctx.hasUI && ctx.isProjectTrusted()
				&& ctx.sessionManager.getSessionId() === sessionId && process.env.PI_SUBAGENT_CHILD !== "1";
			if (!ctx || !available()) return fail("unavailable");
			if (input.action === "read") fields(input, ["action"]);
			else {
				check(typeof input.revision === "string" && /^[a-f0-9]{64}$/.test(input.revision));
				if (writing || !ctx.isIdle()) return fail("busy");
				writing = locked = true;
			}
			let snapshot = await readConfigurationSnapshot();
			let warning = false;
			if (locked) {
				if (revision(snapshot) !== input.revision) return fail("conflict");
				const builtins = await getBuiltinProviderIds();
				if (!available() || !ctx.isIdle()) return fail("busy");
				try {
					const result = await mutate(pi, ctx, input, snapshot, builtins);
					committed = true;
					warning = result.warnings.length > 0;
				} catch (error) {
					if (!(error instanceof InvalidRequest) && revision(await readConfigurationSnapshot()) !== input.revision) return fail("conflict");
					throw error;
				}
				snapshot = await readConfigurationSnapshot();
			}
			const providers = await publicProviders(snapshot);
			if (!available()) return fail(committed ? "committed" : "unavailable");
			reply({ ok: true, revision: revision(snapshot), providers, warning });
		} catch (error) {
			// Never forward registry/validation errors, native documents, headers, credentials or raw warnings.
			fail(committed ? "committed" : error instanceof InvalidRequest ? "invalid" : "failed");
		} finally {
			if (locked) writing = false;
		}
	});
}
