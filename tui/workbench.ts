import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getBuiltinProviderIds } from "../builtin-model-catalog.ts";
import { formatUnknownError, isObjectRecord } from "../common.ts";
import { getUiLanguage, setUiLanguage, t } from "../i18n.ts";
import { writeUiLanguage } from "../ui-language-settings.ts";
import { deleteModelConfiguration, deleteProviderConfiguration, saveModelConfiguration, saveProviderConfiguration } from "../model-mutations.ts";
import { deleteRequestHeaderProfileConfiguration, saveRequestHeaderProfileConfiguration } from "../header-profile-mutations.ts";
import { ANTIGRAVITY_CLI_CLIENT_HEADERS, CODEX_CLI_CLIENT_HEADERS, CLAUDE_CODE_CLIENT_HEADERS } from "../presets/builtin-client-headers.ts";
import { getClientHeaderProfileLabel, resolveClientHeaderProfile, resolveProviderCustomHeaders } from "../presets/client-headers.ts";
import { redactUrlForDisplay } from "../sensitive-redaction.ts";
import { createModelDraftForStoredProvider, createModelDraftFromStoredModel, createProviderDraft, createProviderDraftFromStored, createRequestHeaderProfileDraft, createRequestHeaderProfileDraftFromStored, getProviderChangeWarnings, getProviderDisplayName, getAuthStatusText, validateProviderDraft, validateModelDraft, validateRequestHeaderProfileDraft } from "../state-document.ts";
import { readConfigurationSnapshot, readState } from "../state-store.ts";
import type { BuiltInClientHeaderProfileId, ConfigurationChangeResult, StateDocument, ProviderDraft, ModelDraft, RequestHeaderProfileDraft } from "../types.ts";
import { modelFields, providerFields } from "./workbench-fields.ts";
import { headerFields, headerJsonField, NEW_HEADER_ROW } from "./workbench-headers.ts";
import { ModelManagerWindow } from "./workbench-window.ts";
import { ui, type WorkbenchPage, type WorkbenchView } from "./workbench-types.ts";
import { formatApiShort, formatModelListHeader, formatModelListRow, formatModelSummaryLine, formatProviderListHeader, formatProviderListRow, formatProviderSummaryLine, formatProviderEndpointLine, getModelColumnWidths, formatHeaderProfileListHeader, formatHeaderProfileListRow } from "./ui-helpers.ts";
import { fetchModelIds } from "./model-list-fetch.ts";
import { sortModelIdsForSearch } from "./model-search.ts";

const BUILTIN_HEADERS = { "claude-code": CLAUDE_CODE_CLIENT_HEADERS, "codex-cli": CODEX_CLI_CLIENT_HEADERS, "antigravity-cli": ANTIGRAVITY_CLI_CLIENT_HEADERS };

type Edit =
	| { kind: "provider"; draft: ProviderDraft; originalId?: string; baseline: string; keyVisible: boolean }
	| { kind: "model"; draft: ModelDraft; originalId?: string; baseline: string }
	| { kind: "header"; draft: RequestHeaderProfileDraft; originalId?: string; baseline: string };

class WorkbenchController {
	window!: ModelManagerWindow;
	private section: "providers" | "models" | "headers" = "providers";
	private providerId = "";
	private edit?: Edit;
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
				const profile = resolveClientHeaderProfile(provider.clientHeaderProfile, (model.api ?? provider.api) as ProviderDraft["api"]);
				if (Object.hasOwn(BUILTIN_HEADERS, profile)) ids.add(`builtin:${profile}`);
			}
			for (const id of ids) {
				const providers = this.profileUsage.get(id) ?? [];
				providers.push(providerId);
				this.profileUsage.set(id, providers);
			}
		}
	}
	private providerIds(): string[] { return Object.keys(this.state.providers).filter((id) => !this.builtins.has(id)).sort((a, b) => a.localeCompare(b)); }
	private dirty(): boolean { return !!this.edit && JSON.stringify(this.edit.draft) !== this.edit.baseline; }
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
			if (id && !model) throw new Error(t("模型不存在：{fullId}", { fullId: `${this.providerId}/${id}` }));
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

	private async discover(draft: ModelDraft, forceRefresh = false): Promise<void> {
		const customClientHeaders = draft.clientHeaderProfile === "custom"
			? resolveProviderCustomHeaders(draft, this.state.requestHeaderProfiles)
			: {};
		const signature = JSON.stringify([
			draft.api, draft.baseUrl, draft.apiKey, draft.authHeader,
			draft.providerManaged, draft.providerHeaders, draft.modelHeaders,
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
					customClientHeaders,
				}, controller.signal), () => controller.abort());
				if (this.window.disposed || outcome.status === "cancelled") return;
				if (outcome.status === "failed") { this.window.notify(t("拉取失败：{error}", { error: outcome.message }), true); return; }
				if (!outcome.modelIds.length) { this.window.notify(t("上游返回空列表")); return; }
				modelIds = outcome.modelIds;
				this.discoveredModels.set(draft.providerId, { signature, modelIds });
			}
			const existingIds = new Set((this.state.providers[draft.providerId]?.models ?? []).map((model) => model.id));
			const options = modelIds.map((id) => existingIds.has(id)
				? { id, label: id, badge: ui("已添加", "Added"), tone: "muted" as const }
				: { id, label: id });
			const initial = draft.modelId || modelIds.find((id) => !existingIds.has(id)) || modelIds[0];
			const result = await this.window.choose(t("上游模型列表"), options, initial, {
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

	private builtinHeaderPage(id: BuiltInClientHeaderProfileId): WorkbenchPage {
		const page = this.basePage();
		page.id = `builtin-header:${id}`;
		page.title = `${getClientHeaderProfileLabel(id)} · ${ui("内置 · 只读", "Built-in · Read-only")}`;
		page.summary = ui("直接使用插件定义，随插件更新；按 C 复制后自定义。", "Uses plugin definitions and follows updates; press C to customize a copy.");
		page.searchable = true;
		page.rows = Object.entries(BUILTIN_HEADERS[id]).map(([name, value]) => ({ id: name, label: name, value, description: `${name}\n${value}` }));
		page.actions = [{ key: "c", label: ui("复制为自定义", "Copy to custom"), run: () => this.copyBuiltinHeader(id) }];
		return page;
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
				if (!this.validate(errors, errors[0] === t("最少请求次数不能大于最多请求次数") ? "sessionRotation.max" : "providerId")) return;
				this.applyChange(await this.window.wait(ui("正在保存…", "Saving…"), () => saveProviderConfiguration(this.pi, this.ctx, edit.draft, edit.originalId, baseline)), true);
				edit.originalId = edit.draft.providerId;
				this.providerId = edit.draft.providerId;
				this.window.selectRow("providers", this.providerId);
			} else if (edit.kind === "model") {
				if (!this.validate(validateModelDraft(edit.draft, latest, edit.originalId), "modelId")) return;
				this.applyChange(await this.window.wait(ui("正在保存…", "Saving…"), () => saveModelConfiguration(this.pi, this.ctx, edit.draft, edit.originalId, baseline)), true);
				edit.originalId = edit.draft.modelId.trim();
				edit.draft.modelId = edit.originalId;
				this.window.selectRow(`models:${this.providerId}`, edit.originalId);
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
		if (!provider?.models.some((model) => model.id === id)) throw new Error(t("模型不存在：{fullId}", { fullId: `${providerId}/${id}` }));
		const message = provider.modelOverrides && Object.hasOwn(provider.modelOverrides, id)
			? ui("仅删除模型。保留接入和 modelOverrides；重新添加同名模型前需要先处理覆盖配置。", "Only the model is deleted. The provider and modelOverrides are kept. Resolve the override before reusing this ID.")
			: t("仅删除该模型，接入点与连接配置保留。");
		if (!await this.window.confirm(t("删除模型 {modelId}", { modelId: id }), message, {
			subject: `${providerId}/${id}`,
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
			: t("当前没有接入点使用该方案。");
		if (!await this.window.confirm(t("删除请求头方案"), message, {
			subject,
			confirmLabel: t("确认删除请求头方案"),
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

	private basePage(): WorkbenchPage {
		return { id: this.section, title: "", rows: [], actions: [], back: () => this.back() };
	}

	private editPage(edit: Edit): WorkbenchPage {
		const page = this.basePage();
		page.id = `edit-${edit.kind}:${edit.kind === "model" ? `${this.providerId}:` : ""}${edit.originalId ?? "+"}`;
		page.dirty = this.dirty();
		page.save = () => this.save();
		if (edit.kind === "provider") {
			page.title = edit.originalId ? `${edit.draft.providerId} / ${ui("接入设置", "Connection")}` : t("新建接入");
			page.rows = providerFields(edit.draft, edit.originalId === undefined, this.state.requestHeaderProfiles, () => { edit.draft.apiKey = ""; }, { visible: edit.keyVisible, toggle: () => { edit.keyVisible = !edit.keyVisible; } });
			page.summary = ui("接入可单独保存，不要求配置模型。", "Save the connection independently; no model is required.");
			page.warning = edit.originalId ? getProviderChangeWarnings(this.state.providers[edit.originalId], edit.draft).join("\n") || undefined : undefined;
			if (edit.originalId) page.actions = [{ key: "a", label: t("添加模型"), run: () => this.openModel() }];
		} else if (edit.kind === "model") {
			page.title = `${this.providerId} / ${edit.draft.modelId || t("添加模型")}`;
			page.rows = modelFields(edit.draft, () => this.discover(edit.draft, true));
			const override = edit.originalId && this.state.providers[this.providerId]?.modelOverrides?.[edit.originalId];
			if (isObjectRecord(override)) {
				const fields = ["reasoning", "maxTokens", "contextWindow", "name", "input", "compat", "thinkingLevelMap", "inputLimits", "cost", "promptCache", "samplingParams", "samplingParamsByThinkingLevel"]
					.filter((key) => override[key] != null);
				if (fields.length) page.warning = ui("原生 modelOverrides 优先生效：", "Native modelOverrides take precedence: ") + fields.join(", ");
			}
			page.summary = !edit.draft.providerManaged && edit.draft.api === "openai-responses" ? t("Fast mode 需要先接管该接入；请先保存接入配置。") : `${formatApiShort(edit.draft.api)} · ${ui("保存不切换当前模型", "Saving keeps the current model")}`;
		} else {
			page.title = `${t("请求头管理")} / ${edit.draft.profileName || t("自定义请求头")}`;
			page.rows = headerFields(edit.draft, (id) => this.window.focusContent(id));
			const providers = this.profileUsage.get(edit.originalId ?? "") ?? [];
			page.summary = ui(`使用接入：${providers.length}`, `Used by ${providers.length} providers`) + (providers.length ? ` · ${providers.join(" · ")}` : "");
			page.actions = [
				{ key: "a", label: ui("添加字段", "Add field"), run: () => { this.window.focusContent(NEW_HEADER_ROW); this.window.editRow(this.view().page.rows.find((row) => row.id === NEW_HEADER_ROW)); } },
				{ key: "t", label: ui("模板", "Template"), run: () => this.template(edit.draft) },
				{ key: "j", label: "JSON", run: () => this.window.editRow(headerJsonField(edit.draft)) },
			];
		}
		return page;
	}

	private providersPage(): WorkbenchPage {
		const page = this.basePage();
		const ids = this.providerIds();
		const modelCount = ids.reduce((count, id) => count + this.state.providers[id]!.models.length, 0);
		page.title = `${t("接入")} (${ids.length}) · ${modelCount} ${t("模型")}`;
		page.enterLabel = t("进入");
		page.searchable = true;
		page.empty = ui("暂无接入 · 按 N 新建", "No providers · Press N to create one");
		page.tableHeader = formatProviderListHeader;
		page.rows = ids.map((id) => {
			const provider = this.state.providers[id]!;
			return { id, label: id, searchText: `${id} ${provider.name ?? ""} ${formatApiShort(provider.api)} ${redactUrlForDisplay(provider.baseUrl)}`,
				format: (width, theme) => formatProviderListRow(id, provider, width, theme),
				description: `${formatProviderEndpointLine(provider)}\n${id} · ${getProviderDisplayName(id, provider)} · ${formatProviderSummaryLine(provider, this.state.requestHeaderProfiles)}\n${t("认证")}: ${getAuthStatusText(provider.apiKey)}`, activate: () => this.enterProvider(id) };
		});
		page.actions = [
			{ key: "n", label: t("新建接入"), run: () => this.createProvider() },
			{ key: "e", label: t("编辑接入"), requiresSelection: true, run: () => this.openProvider(this.window.selectedRow()!) },
			{ key: "d", label: t("删除"), requiresSelection: true, run: () => this.removeProvider(this.window.selectedRow()!) },
			{ key: "h", label: t("请求头"), run: () => { this.section = "headers"; this.window.focusContent(); } },
			{ key: "l", label: ui("语言", "Language"), run: () => this.language() },
		];
		return page;
	}

	private modelsPage(): WorkbenchPage {
		const page = this.basePage();
		const provider = this.state.providers[this.providerId]!;
		const columns = getModelColumnWidths(provider.models);
		page.id = `models:${this.providerId}`;
		page.title = `${this.providerId} / ${ui("模型", "Models")}`;
		page.enterLabel = t("编辑模型");
		page.summary = formatProviderSummaryLine(provider, this.state.requestHeaderProfiles);
		page.rows = [...provider.models].sort((a, b) => a.id.localeCompare(b.id)).map((model) => ({
			id: model.id, label: model.id, searchText: `${model.id} ${model.name ?? ""}`,
			description: `${model.id}${model.name ? ` · ${model.name}` : ""}\n${formatModelSummaryLine(provider, model)}`,
			format: (width, theme) => formatModelListRow(provider, model, width, { ...columns, theme }), activate: () => this.openModel(model.id),
		}));
		page.tableHeader = (width) => formatModelListHeader(provider, width, columns);
		page.searchable = true;
		page.empty = provider.nonChatModelCount
			? ui("暂无对话模型 · 按 A 添加", "No chat models yet · Press A to add")
			: ui("接入已保留，暂无模型 · 按 A 添加", "Connection kept, no models yet · Press A to add");
		page.actions = [
			{ key: "a", label: t("添加模型"), run: () => this.openModel() },
			{ key: "e", label: t("编辑接入"), run: () => this.openProvider() },
			{ key: "d", label: t("删除"), requiresSelection: true, run: () => this.removeModel(this.window.selectedRow()!) },
		];
		return page;
	}

	private headersPage(): WorkbenchPage {
		const page = this.basePage();
		const profiles = Object.entries(this.state.requestHeaderProfiles).sort(([, a], [, b]) => a.name.localeCompare(b.name));
		page.title = `${t("请求头管理")} · ${Object.keys(BUILTIN_HEADERS).length} ${ui("内置", "built-in")} · ${profiles.length} ${ui("自定义", "custom")}`;
		page.enterLabel = ui("查看 / 编辑", "Open");
		page.searchable = true;
		page.empty = ui("暂无自定义请求头 · 按 N 新建", "No custom profiles · Press N to create one");
		page.tableHeader = formatHeaderProfileListHeader;
		page.rows = (Object.keys(BUILTIN_HEADERS) as BuiltInClientHeaderProfileId[]).map((id) => {
			const profile = { name: `${getClientHeaderProfileLabel(id)} · ${ui("内置", "Built-in")}`, headers: BUILTIN_HEADERS[id] };
			const providers = this.profileUsage.get(`builtin:${id}`) ?? [];
			return {
				id: `builtin:${id}`, label: profile.name, searchText: `${id} ${profile.name} ${Object.keys(profile.headers).join(" ")}`,
				format: (width: number) => formatHeaderProfileListRow(id, profile, providers.length, width),
				description: `${ui("随插件更新 · 只读", "Follows plugin updates · Read-only")}\n${profile.headers["user-agent"]}\n${ui("使用接入", "Used by")}: ${providers.join(" · ") || ui("无", "None")}`,
				activate: () => { this.builtinHeader = id; this.window.focusContent(); },
			};
		});
		page.rows.push(...profiles.map(([id, profile]) => {
			const providers = this.profileUsage.get(id) ?? [];
			return {
				id, label: profile.name, searchText: `${id} ${profile.name} ${Object.keys(profile.headers).join(" ")}`,
				format: (width: number) => formatHeaderProfileListRow(id, profile, providers.length, width),
				description: `${id} · ${profile.name}\n${ui("使用接入", "Used by")}: ${providers.join(" · ") || ui("无", "None")}\n${Object.keys(profile.headers).join(", ")}`,
				activate: () => this.openHeader(id),
				actions: [{ key: "d", label: t("删除"), run: () => this.removeHeader(id) }],
			};
		}));
		page.actions = [{ key: "n", label: t("新建自定义"), run: () => this.openHeader() }];
		return page;
	}

	view(): WorkbenchView {
		if (this.edit && !this.builtinHeader) return { page: this.editPage(this.edit) };
		const key = JSON.stringify([this.section, this.providerId, this.builtinHeader, getUiLanguage()]);
		if (this.listViewCache?.state === this.state && this.listViewCache.key === key) return this.listViewCache.view;
		const view = { page: this.builtinHeader ? this.builtinHeaderPage(this.builtinHeader) : this.section === "models" ? this.modelsPage() : this.section === "headers" ? this.headersPage() : this.providersPage() };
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
