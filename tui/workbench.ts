import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getBuiltinProviderIds } from "../builtin-model-catalog.ts";
import { formatUnknownError, getModelFullId } from "../common.ts";
import { getUiLanguage, setUiLanguage, t } from "../i18n.ts";
import { writeUiLanguage } from "../ui-language-settings.ts";
import { isApiKind } from "../model-api.ts";
import { deleteModelConfiguration, deleteProviderConfiguration, saveModelConfiguration, saveProviderConfiguration } from "../model-mutations.ts";
import { deleteRequestHeaderProfileConfiguration, saveRequestHeaderProfileConfiguration } from "../header-profile-mutations.ts";
import { deletePromptRewriteRuleConfiguration, movePromptRewriteRuleConfiguration, savePromptRewriteRuleConfiguration } from "../prompt-rewrite-mutations.ts";
import { builtinPromptRewriteTemplates, checkPromptRewritePattern } from "../prompt-rewrite.ts";
import { getClientHeaderProfileLabel, resolveClientHeaderProfile, resolveProviderCustomHeaders } from "../presets/client-headers.ts";
import {
	createModelDraftForStoredProvider, createModelDraftFromStoredModel, createProviderDraft, createProviderDraftFromStored,
	createRequestHeaderProfileDraft, createRequestHeaderProfileDraftFromStored, getProviderDisplayName,
	validateProviderDraft, validateModelDraft, validateRequestHeaderProfileDraft,
	assertProviderDeletionAllowed, createPromptRewriteRuleDraft, validatePromptRewriteRuleDraft,
} from "../state-document.ts";
import { readConfigurationSnapshot, readState } from "../state-store.ts";
import type { BuiltInClientHeaderProfileId, ConfigurationChangeResult, PromptRewriteRule, StateDocument, ModelDraft, RequestHeaderProfileDraft } from "../types.ts";
import { BUILTIN_HEADERS, NEW_HEADER_ROW } from "./workbench-headers.ts";
import { buildBuiltinHeaderPage, buildEditPage, buildHeadersPage, buildModelsPage, buildProvidersPage, type WorkbenchEdit } from "./workbench-pages.ts";
import { buildPromptRulesPage, DEFAULT_PROMPT_PREVIEW_TEXT } from "./workbench-prompt-rules.ts";
import { ModelManagerWindow } from "./workbench-window.ts";
import { ui, type WorkbenchPage, type WorkbenchView } from "./workbench-types.ts";
import { fetchModelIds } from "./model-list-fetch.ts";
import { sortModelIdsForSearch } from "./model-search.ts";

class WorkbenchController {
	window!: ModelManagerWindow;
	private section: "providers" | "models" | "headers" | "prompts" = "providers";
	private providerId = "";
	private edit?: WorkbenchEdit;
	private builtinHeader?: BuiltInClientHeaderProfileId;
	private profileUsage = new Map<string, string[]>();
	private pi: ExtensionAPI;
	private ctx: ExtensionCommandContext;
	private state: StateDocument;
	private builtins: ReadonlySet<string>;
	private listViewCache?: { state: StateDocument; key: string; view: WorkbenchView };
	private discoveredModels = new Map<string, { signature: string; modelIds: string[] }>();

	constructor(pi: ExtensionAPI, ctx: ExtensionCommandContext, state: StateDocument, builtins: ReadonlySet<string>) {
		this.pi = pi; this.ctx = ctx; this.state = state; this.builtins = builtins;
		this.countProfileUsage();
	}

	private countProfileUsage(): void {
		this.profileUsage.clear();
		for (const [providerId, provider] of Object.entries(this.state.providers)) {
			if (!provider.managed) continue;
			const ids = new Set<string>();
			if (provider.requestHeaderProfileId) ids.add(provider.requestHeaderProfileId);
			for (const model of provider.models.length ? provider.models : [provider]) {
				const profile = resolveClientHeaderProfile(provider.clientHeaderProfile, model.api ?? provider.api);
				if (Object.hasOwn(BUILTIN_HEADERS, profile)) ids.add(`builtin:${profile}`);
			}
			for (const id of ids) {
				const providers = this.profileUsage.get(id) ?? [];
				providers.push(providerId);
				this.profileUsage.set(id, providers);
			}
		}
	}

	private markBaseline(): void { if (this.edit) this.edit.baseline = JSON.stringify(this.edit.draft); }

	private async refreshState() {
		const snapshot = await readConfigurationSnapshot();
		this.state = snapshot.document;
		this.countProfileUsage();
		if (this.section === "models" && !this.state.providers[this.providerId]) this.section = "providers";
		return snapshot;
	}

	private async leave(action: () => void | Promise<void>): Promise<void> {
		if (this.window.disposed) return;
		await this.refreshState();
		this.edit = undefined;
		await action();
	}

	private async selectProvider(id: string) {
		await this.refreshState();
		const provider = this.state.providers[id];
		if (!provider) throw new Error(t("接入配置已不存在：{providerId}", { providerId: id }));
		this.providerId = id;
		return provider;
	}

	private async enterProvider(id: string): Promise<void> {
		await this.selectProvider(id);
		this.section = "models";
		this.window.focusContent();
	}

	private async openProvider(id = this.providerId): Promise<void> {
		const provider = await this.selectProvider(id);
		this.edit = { kind: "provider", draft: createProviderDraftFromStored(id, provider), originalId: id, baseline: "", keyVisible: false };
		this.markBaseline();
		this.window.focusContent();
	}

	private createProvider(): void {
		const draft = createProviderDraft(); draft.providerName = "";
		this.edit = { kind: "provider", draft, baseline: "", keyVisible: false };
		this.markBaseline();
		this.window.focusContent("providerId");
	}

	private async openModel(id?: string): Promise<void> {
		await this.leave(async () => {
			const provider = this.state.providers[this.providerId];
			if (!provider) throw new Error(t("接入配置已不存在：{providerId}", { providerId: this.providerId }));
			const model = provider.models.find((model) => model.id === id);
			if (id && !model) throw new Error(t("模型不存在：{fullId}", { fullId: getModelFullId(this.providerId, id) }));
			const draft = model ? createModelDraftFromStoredModel(this.providerId, provider, model) : createModelDraftForStoredProvider(this.providerId, provider);
			this.section = "models";
			this.edit = { kind: "model", draft, originalId: model?.id, baseline: "" };
			this.markBaseline(); this.window.focusContent("modelId");
			if (!model) await this.discover(draft);
		});
	}

	private openHeader(id?: string): void {
		const profile = id ? this.state.requestHeaderProfiles[id] : undefined;
		if (id && !profile) throw new Error(ui("请求头已不存在：", "Header profile no longer exists: ") + id);
		this.edit = { kind: "header", draft: profile ? createRequestHeaderProfileDraftFromStored(id!, profile) : createRequestHeaderProfileDraft(Object.keys(this.state.requestHeaderProfiles)), originalId: profile ? id : undefined, baseline: "" };
		this.markBaseline(); this.window.focusContent("profileName");
		if (!profile) this.window.editRow(this.view().page.rows.find((row) => row.id === "profileName"));
	}

	private openPromptRule(id?: string, templateRule?: Omit<PromptRewriteRule, "id" | "providerIds">): void {
		const rules = this.state.promptRewriteRules ?? [];
		const stored = id ? rules.find((rule) => rule.id === id) : undefined;
		if (id && !stored) throw new Error(t("提示词规则不存在：{id}", { id }));
		const draft = stored ? { ...stored, providerIds: [...stored.providerIds] } : createPromptRewriteRuleDraft(rules);
		this.edit = { kind: "promptRule", draft, originalId: stored?.id, baseline: JSON.stringify(draft), previewText: DEFAULT_PROMPT_PREVIEW_TEXT };
		if (templateRule) Object.assign(draft, templateRule);
		this.window.focusContent("name");
	}

	private async promptRuleTemplate(): Promise<void> {
		const templates = builtinPromptRewriteTemplates();
		const result = await this.window.choose(ui("提示词规则模板", "Prompt rule templates"), templates.map((item) => ({ id: item.key, label: item.label, description: item.description })), undefined);
		if (!result || this.window.disposed) return;
		const template = templates.find((item) => item.key === result.id);
		if (template) this.openPromptRule(undefined, { ...template.rule, name: template.label });
	}

	private async togglePromptRule(id: string): Promise<void> {
		const baseline = this.state;
		const rule = baseline.promptRewriteRules?.find((item) => item.id === id);
		if (!rule) throw new Error(t("提示词规则不存在：{id}", { id }));
		this.applyChange(await this.window.wait(ui("正在保存…", "Saving…"), () => savePromptRewriteRuleConfiguration(this.ctx, { ...rule, enabled: !rule.enabled }, id, baseline)));
		this.window.selectRow("prompt-rules", id);
	}

	private async movePromptRule(id: string, delta: -1 | 1): Promise<void> {
		const baseline = this.state;
		this.applyChange(await this.window.wait(ui("正在调整顺序…", "Reordering…"), () => movePromptRewriteRuleConfiguration(this.ctx, id, delta, baseline)));
		this.window.selectRow("prompt-rules", id);
	}

	private async removePromptRule(id: string): Promise<void> {
		const confirmed = await this.refreshState();
		const rule = (this.state.promptRewriteRules ?? []).find((item) => item.id === id);
		if (!rule) return;
		if (!await this.window.confirm(ui("删除提示词规则", "Delete prompt rule"), ui("仅删除该规则，接入与其它规则不受影响。", "Only this rule is removed; providers and other rules are unaffected."), {
			subject: rule.name,
			confirmLabel: ui("确认删除规则", "Delete rule"),
			messageTone: "muted",
		})) return;
		this.applyChange(await this.window.wait(ui("正在删除…", "Deleting…"), () => deletePromptRewriteRuleConfiguration(this.ctx, id, confirmed.document)));
	}
	private async discover(draft: ModelDraft, forceRefresh = false): Promise<void> {
		const { api } = draft;
		if (!isApiKind(api)) {
			this.window.notify(ui("该协议不支持拉取模型列表，请手动填写模型 ID。", "Model discovery is unavailable for this API. Enter the model ID manually."), true);
			return;
		}
		const customClientHeaders = draft.clientHeaderProfile === "custom"
			? resolveProviderCustomHeaders(draft, this.state.requestHeaderProfiles)
			: {};
		const signature = JSON.stringify([
			api, draft.baseUrl, draft.apiKey, draft.authHeader,
			draft.providerManaged, draft.providerHeaders, draft.modelHeaders, draft.modelOverrideHeaders,
			draft.clientHeaderProfile, draft.requestHeaderProfileId ?? "", customClientHeaders,
			draft.httpProxyEnabled, draft.httpProxyUrl,
		]);
		let refresh = forceRefresh;
		while (!this.window.disposed) {
			const cached = !refresh ? this.discoveredModels.get(draft.providerId) : undefined;
			let modelIds = cached?.signature === signature ? cached.modelIds : undefined;
			if (!modelIds) {
				const controller = new AbortController();
				const outcome = await this.window.wait(ui("正在拉取模型列表…", "Fetching models…"), () => fetchModelIds({
					...draft,
					api,
					customClientHeaders,
				}, controller.signal), () => controller.abort());
				if (this.window.disposed || outcome.status === "cancelled") return;
				if (outcome.status === "failed") { this.window.notify(t("拉取失败：{error}", { error: outcome.message }), true); return; }
				if (!outcome.modelIds.length) { this.window.notify(t("接入点返回空列表")); return; }
				modelIds = outcome.modelIds;
				this.discoveredModels.set(draft.providerId, { signature, modelIds });
			}
			const existingIds = new Set((this.state.providers[draft.providerId]?.models ?? []).map((model) => model.id));
			const options = modelIds.map((id) => existingIds.has(id)
				? { id, label: id, badge: ui("已添加", "Added"), tone: "muted" as const }
				: { id, label: id });
			const initial = draft.modelId || modelIds.find((id) => !existingIds.has(id)) || modelIds[0];
			const result = await this.window.choose(t("接入点模型列表"), options, initial, {
				searchable: true,
				rank: sortModelIdsForSearch,
				allowSave: true,
				allowRefresh: true,
			});
			if (!result || this.window.disposed) return;
			if (result.refresh) { refresh = true; continue; }
			draft.modelId = result.id.trim();
			if (result.save) await this.save();
			return;
		}
	}

	private copyBuiltinHeader(id: BuiltInClientHeaderProfileId): void {
		const draft = createRequestHeaderProfileDraft(Object.keys(this.state.requestHeaderProfiles));
		this.edit = { kind: "header", draft, baseline: JSON.stringify(draft) };
		draft.profileName = getClientHeaderProfileLabel(id);
		draft.headers = { ...BUILTIN_HEADERS[id] };
		this.builtinHeader = undefined;
		this.window.focusContent("profileName");
	}

	private async template(draft: RequestHeaderProfileDraft): Promise<void> {
		const result = await this.window.choose(t("快速模板"), [
			{ id: "codex-cli", label: "Codex", description: t("OpenAI 兼容端点使用的 Codex Rust CLI 请求头。") },
			{ id: "claude-code", label: "ClaudeCode", description: t("Anthropic 兼容端点常用的 ClaudeCode 请求头。") },
			{ id: "antigravity-cli", label: "Antigravity CLI", description: ui("Gemini 接入默认使用的 Antigravity CLI 身份请求头。", "Default Antigravity CLI identity headers for Gemini providers.") },
			{ id: "empty", label: t("清空"), description: t("清空当前请求头，重新手动填写。") },
		], undefined, { allowSave: true });
		if (!result || this.window.disposed) return;
		draft.headers = { ...(result.id === "empty" ? {} : BUILTIN_HEADERS[result.id as BuiltInClientHeaderProfileId]) };
		if (result.save) await this.save();
	}

	private validate(errors: string[], field: string): boolean {
		if (!errors.length) return true;
		this.window.focusContent(field);
		this.window.notify(errors.join(" · "), true);
		return false;
	}

	private applyChange(result: ConfigurationChangeResult, saved = false): void {
		this.state = result.document;
		this.countProfileUsage();
		if (this.section === "models" && !this.state.providers[this.providerId]) this.section = "providers";
		const summary = saved ? [result.warnings.length ? ui("已保存，但有警告", "Saved with warnings") : ui("已保存", "Saved"), ...result.warnings].join("\n") : undefined;
		this.window.notify([...result.messages, ...result.warnings].join("\n"), result.warnings.length > 0, summary);
	}
	private async save(): Promise<void> {
		const edit = this.edit;
		if (!edit || this.window.disposed) return;
		// [喵喵喵]: 编辑期间 state 保持为打开表单或上次提交的版本；预校验读到的 latest 不得替换它。
		const baseline = this.state;
		const previousPageId = this.view().page.id;
		try {
			const latest = await readState();
			if (this.window.disposed) return;
			if (edit.kind === "provider") {
				const errors = validateProviderDraft(edit.draft, latest, this.builtins, edit.originalId);
				const field = errors[0] === t("最少请求次数不能大于最多请求次数") ? "sessionRotation.max"
					: errors[0] === t("网关请求上限必须大于交接阈值或随机区间上限") ? "sessionRotation.requestLimit" : "providerId";
				if (!this.validate(errors, field)) return;
				this.applyChange(await this.window.wait(ui("正在保存…", "Saving…"), () => saveProviderConfiguration(this.pi, this.ctx, edit.draft, edit.originalId, baseline)), true);
				edit.originalId = edit.draft.providerId;
				this.providerId = edit.draft.providerId;
				edit.draft.codexPromptRewriteEnabled = this.state.providers[this.providerId]!.codexPromptRewriteEnabled;
				this.window.selectRow("providers", this.providerId);
			} else if (edit.kind === "model") {
				if (!this.validate(validateModelDraft(edit.draft, latest, edit.originalId), "modelId")) return;
				this.applyChange(await this.window.wait(ui("正在保存…", "Saving…"), () => saveModelConfiguration(this.pi, this.ctx, edit.draft, edit.originalId, baseline)), true);
				edit.originalId = edit.draft.modelId.trim();
				edit.draft.modelId = edit.originalId;
				this.window.selectRow(`models:${this.providerId}`, edit.originalId);
			} else if (edit.kind === "promptRule") {
				const errors = validatePromptRewriteRuleDraft(edit.draft, latest);
				if (errors.length) {
					const { name, matchMode, pattern } = edit.draft;
					this.validate(errors, !name.trim() ? "name" : checkPromptRewritePattern(matchMode, pattern).error ? "pattern" : "providerIds");
					return;
				}
				const result = await this.window.wait(ui("正在保存…", "Saving…"), () => savePromptRewriteRuleConfiguration(this.ctx, edit.draft, edit.originalId, baseline));
				this.applyChange(result, true);
				edit.originalId = result.savedRuleId;
				edit.draft.id = result.savedRuleId;
				this.window.selectRow("prompt-rules", result.savedRuleId);
			} else {
				if (!this.validate(validateRequestHeaderProfileDraft(edit.draft, latest, edit.originalId), NEW_HEADER_ROW)) return;
				this.applyChange(await this.window.wait(ui("正在保存…", "Saving…"), () => saveRequestHeaderProfileConfiguration(this.pi, this.ctx, edit.draft, edit.originalId, baseline)), true);
				edit.originalId = edit.draft.profileId.trim();
				edit.draft.profileId = edit.originalId;
				this.window.selectRow("headers", edit.originalId);
			}
			this.markBaseline();
			this.window.preservePageState(previousPageId);
		} catch (error) { this.window.notify(t("保存失败：{error}", { error: formatUnknownError(error) }), true); }
	}

	private async removeProvider(id: string): Promise<void> {
		const confirmed = await this.refreshState();
		const provider = this.state.providers[id];
		if (!provider) return;
		assertProviderDeletionAllowed(confirmed.document, id);
		const displayName = getProviderDisplayName(id, provider);
		const modelCount = provider.models.length + (provider.nonChatModelCount ?? 0);
		const subject = displayName === id ? id : `${displayName} (${id})`;
		const message = provider.nonChatModelCount
			? ui(`共删除 ${modelCount} 个模型（含列表外的 ${provider.nonChatModelCount} 个非对话模型），并移除连接与认证配置。`,
				`Deletes all ${modelCount} models, including ${provider.nonChatModelCount} non-chat models not listed here, along with connection and auth settings.`)
			: modelCount > 0
				? t("连同删除其下全部 {count} 个模型，连接与认证配置一并移除。", { count: modelCount })
				: t("仅移除该接入点及连接配置（其下暂无模型）。");
		const confirmLabel = modelCount > 0
			? t("确认删除接入点及 {count} 个模型", { count: modelCount })
			: t("确认删除接入点配置");
		if (!await this.window.confirm(t("删除接入点配置"), message, { subject, confirmLabel, messageTone: modelCount > 0 ? "warning" : "muted" })) return;
		this.applyChange(await this.window.wait(ui("正在删除…", "Deleting…"), () => deleteProviderConfiguration(this.pi, this.ctx, id, confirmed)));
	}

	private async removeModel(id: string): Promise<void> {
		const providerId = this.providerId;
		const confirmed = await this.refreshState();
		const provider = this.state.providers[providerId];
		const fullId = getModelFullId(providerId, id);
		if (!provider?.models.some((model) => model.id === id)) throw new Error(t("模型不存在：{fullId}", { fullId }));
		const message = provider.modelOverrides && Object.hasOwn(provider.modelOverrides, id)
			? ui("仅删除模型。保留接入和模型自带的 modelOverrides；重新添加同名模型前需要先处理覆盖配置。", "Only the model is deleted. The provider and the model's own modelOverrides are kept. Resolve the override before reusing this ID.")
			: t("仅删除该模型，接入点与连接配置保留。");
		if (!await this.window.confirm(t("删除模型 {modelId}", { modelId: id }), message, {
			subject: fullId,
			confirmLabel: t("确认删除模型"),
			messageTone: "muted",
		})) return;
		this.applyChange(await this.window.wait(ui("正在删除…", "Deleting…"), () => deleteModelConfiguration(this.pi, this.ctx, providerId, id, confirmed)));
	}

	private async removeHeader(id: string): Promise<void> {
		const confirmed = await this.refreshState();
		const profile = this.state.requestHeaderProfiles[id];
		if (!profile) throw new Error(ui("请求头已不存在：", "Header profile no longer exists: ") + id);
		const providers = this.profileUsage.get(id) ?? [];
		const subject = profile.name && profile.name !== id ? `${profile.name} (${id})` : id;
		const message = providers.length > 0
			? `${t("{count} 个接入点将改回“自动推荐”：", { count: providers.length })}\n${providers.join(" · ")}`
			: t("当前没有接入点使用该配置。");
		if (!await this.window.confirm(t("删除请求头配置"), message, {
			subject,
			confirmLabel: t("确认删除请求头配置"),
			messageTone: providers.length > 0 ? "warning" : "muted",
		})) return;
		this.applyChange(await this.window.wait(ui("正在删除…", "Deleting…"), () => deleteRequestHeaderProfileConfiguration(this.pi, this.ctx, id, confirmed.document)));
	}

	private async back(): Promise<void> {
		if (this.builtinHeader) { this.builtinHeader = undefined; this.window.focusContent(); }
		else if (this.edit) {
			this.edit = undefined;
			this.window.focusContent();
			try { await this.refreshState(); }
			catch (error) {
				this.window.notify(ui("已离开编辑页；配置读取失败，列表暂显示上次读取的内容：", "Left the editor; configuration reload failed, showing the last loaded list: ") + formatUnknownError(error), true);
			}
		}
		else if (this.section !== "providers") { this.section = "providers"; this.window.focusContent(); }
		else this.window.close();
	}

	private async language(): Promise<void> {
		const result = await this.window.choose("语言 / Language", [{ id: "zh-CN", label: "简体中文" }, { id: "en", label: "English" }], getUiLanguage());
		const value = result?.id;
		if ((value !== "zh-CN" && value !== "en") || value === getUiLanguage()) return;
		await writeUiLanguage(value); setUiLanguage(value);
	}

	private listPage(): WorkbenchPage {
		const back = () => this.back();
		const builtin = this.builtinHeader;
		if (builtin) return buildBuiltinHeaderPage(builtin, back, () => this.copyBuiltinHeader(builtin));
		if (this.section === "models") {
			return buildModelsPage(this.state, this.providerId, {
				back, open: (id) => this.openModel(id), editProvider: () => this.openProvider(),
				removeSelected: () => this.removeModel(this.window.selectedRow()!),
			});
		}
		if (this.section === "headers") {
			return buildHeadersPage(this.state, this.profileUsage, {
				back, open: (id) => this.openHeader(id), remove: (id) => this.removeHeader(id),
				openBuiltin: (id) => { this.builtinHeader = id; this.window.focusContent(); },
			});
		}
		if (this.section === "prompts") {
			return buildPromptRulesPage(this.state, {
				back, selectedId: () => this.window.selectedRow(),
				create: () => this.openPromptRule(), edit: (id) => this.openPromptRule(id),
				toggle: (id) => this.togglePromptRule(id), remove: (id) => this.removePromptRule(id),
				move: (id, delta) => this.movePromptRule(id, delta), template: () => this.promptRuleTemplate(),
			});
		}
		return buildProvidersPage(this.state, this.builtins, {
			back, enter: (id) => this.enterProvider(id), create: () => this.createProvider(),
			editSelected: () => this.openProvider(this.window.selectedRow()!),
			removeSelected: () => this.removeProvider(this.window.selectedRow()!),
			headers: () => { this.section = "headers"; this.window.focusContent(); },
			promptRules: async () => { await this.refreshState(); this.section = "prompts"; this.window.focusContent(); },
			language: () => this.language(),
		});
	}

	view(): WorkbenchView {
		if (this.edit && !this.builtinHeader) {
			const page = buildEditPage(this.edit, this.state, this.profileUsage, {
				back: () => this.back(), save: () => this.save(), addModel: () => this.openModel(),
				discover: (draft) => this.discover(draft, true), template: (draft) => this.template(draft),
				focus: (id) => this.window.focusContent(id), editRow: (row) => this.window.editRow(row),
				showPreview: async (title, content) => { await this.window.choose(title, [{ id: "close", label: ui("关闭", "Close") }], "close", { message: content }); },
			});
			return { page };
		}
		const key = JSON.stringify([this.section, this.providerId, this.builtinHeader, getUiLanguage()]);
		if (this.listViewCache?.state === this.state && this.listViewCache.key === key) return this.listViewCache.view;
		const view = { page: this.listPage() };
		this.listViewCache = { state: this.state, key, view };
		return view;
	}
}

export async function runWorkbench(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	const [state, builtins] = await Promise.all([readState(), getBuiltinProviderIds()]);
	await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		const controller = new WorkbenchController(pi, ctx, state, builtins);
		const window = new ModelManagerWindow(tui, theme, () => controller.view(), () => done());
		controller.window = window;
		return window;
	}, {
		overlay: true,
		overlayOptions: { anchor: "center", width: 128, maxHeight: "100%", margin: { top: 1, bottom: 1, left: 2, right: 2 } },
	});
}
