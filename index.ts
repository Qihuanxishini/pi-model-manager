// pi-model-manager 主入口
//
// factory 阶段（pi 会等待）读取配置并注册完整 provider，本地代理按请求启动。
// session_start 核对配置与注册状态，session_shutdown 幂等关闭代理服务。
// 启动期通知用 session_start 事件 + ctx.ui.notify（factory 期没有 ctx）。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerDesktopApi } from "./desktop.ts";
import { formatUnknownError } from "./common.ts";
import { DEFAULT_UI_LANGUAGE, setUiLanguage, t } from "./i18n.ts";
import { readUiLanguage } from "./ui-language-settings.ts";
import { recoverPendingConfigurationTransaction, syncManagedThinkingMaps } from "./configuration-persistence.ts";
import { resetClaudeCodeMetadataSession } from "./claude-code-compat.ts";
import { closeLocalProxyServer } from "./local-proxy-service.ts";
import { registerAllFromState, registerCatalogFromState } from "./provider-registrar.ts";
import { createRequestPipeline } from "./request-pipeline.ts";
import { rotationKey } from "./session-rotation-settings.ts";
import { cleanRotationProgress, readRotationProgress } from "./session-rotation-store.ts";
import { registerSessionHandoff } from "./session-handoff.ts";
import { readState } from "./state-store.ts";
import { runWorkbench } from "./tui/workbench.ts";

async function prepareConfiguration(): Promise<void> {
	await recoverPendingConfigurationTransaction();
	await syncManagedThinkingMaps();
}

async function rotationSummary(sessionId: string, currentProvider?: string): Promise<string> {
	const { providers } = await readState();
	const progress = new Map(readRotationProgress(sessionId).map((row) => [row.provider, row]));
	const lines: string[] = [];
	for (const [id, provider] of Object.entries(providers)) {
		const rule = provider.sessionRotation;
		if (!rule) continue;
		const saved = progress.get(id);
		const active = saved?.scope === (rule.scope ?? "") && saved.rule === rotationKey(rule) ? saved : undefined;
		const target = active?.target ?? (rule.mode === "fixed" ? rule.interval : `${rule.min}–${rule.max}`);
		const line = t("{provider} · 本轮调用 {used}/{target} · 累计 {total}", {
			provider: id, used: active?.used ?? 0, target, total: active?.total ?? 0,
		}) + (active && active.used >= active.target ? ` · ${t("等待安全交接")}` : "");
		if (id === currentProvider) lines.unshift(`› ${line}`);
		else lines.push(line);
	}
	return lines.join("\n") || t("还没有接入开启自动会话交接。");
}

export default async function modelManagerExtension(pi: ExtensionAPI): Promise<void> {
	const startupErrors: string[] = [];
	setUiLanguage(DEFAULT_UI_LANGUAGE);
	try {
		setUiLanguage(await readUiLanguage());
	} catch (error) {
		startupErrors.push(t("读取语言设置失败，已使用简体中文：{error}", { error: formatUnknownError(error) }));
	}

	let configurationBlocked = false;
	try {
		await prepareConfiguration();
		for (const warning of await registerCatalogFromState(pi, await readState())) {
			startupErrors.push(t("注册模型目录失败：{warning}", { warning }));
		}
	} catch (error) {
		configurationBlocked = true;
		startupErrors.push(t("读取/注册模型配置失败：{error}", { error: formatUnknownError(error) }));
	}

	const requestPipeline = createRequestPipeline();
	let desktopContext: ExtensionContext | undefined;
	registerDesktopApi(pi, () => desktopContext);
	pi.on("session_start", async (event, ctx) => {
		desktopContext = undefined;
		resetClaudeCodeMetadataSession();
		requestPipeline.beginActivity();
		const errors = event.reason === "startup" ? startupErrors.splice(0) : [];
		try {
			if (configurationBlocked) {
				await prepareConfiguration();
				configurationBlocked = false;
			}
			const currentState = await readState();
			for (const warning of await registerAllFromState(pi, currentState, ctx)) {
				errors.push(t("激活模型接入失败：{warning}", { warning }));
			}
		} catch (error) {
			configurationBlocked = true;
			errors.push(t("读取/注册模型配置失败：{error}", { error: formatUnknownError(error) }));
		}
		if (!configurationBlocked) desktopContext = ctx;
		for (const error of new Set(errors)) {
			ctx.ui.notify(`[pi-model-manager] ${error}`, "error");
		}
	});

	pi.on("before_provider_headers", async (event, ctx) => requestPipeline.transformHeaders(event.headers, ctx));
	pi.on("before_provider_request", async (event, ctx) => requestPipeline.transform(event.payload, ctx));
	pi.on("before_agent_start", () => requestPipeline.beginActivity());
	pi.on("agent_before_settle", (event, ctx) => requestPipeline.recover(event, ctx));
	pi.on("turn_end", (event, ctx) => requestPipeline.observeResult(event, ctx));
	pi.on("agent_settled", (event, ctx) => requestPipeline.finishActivity(event.aborted, ctx));
	pi.on("session_shutdown", async () => {
		desktopContext = undefined;
		await closeLocalProxyServer();
	});
	const rotationCommand = "model-manager-session-rotation";
	const handoff = registerSessionHandoff(pi, rotationCommand);

	pi.registerCommand("model-manager", {
		description: t("模型接入与请求配置 / Model and provider settings"),
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify(t("/model-manager 需要 TUI 交互模式"), "error");
				return;
			}
			await runWorkbench(pi, ctx);
		},
	});

	pi.registerCommand(rotationCommand, {
		description: t("查看当前会话各接入的已发请求次数"),
		handler: async (args, ctx) => {
			if (handoff && args === handoff.argument) return handoff.run(ctx);
			if (!ctx.hasUI) return;
			try {
				ctx.ui.notify(await rotationSummary(ctx.sessionManager.getSessionId(), ctx.model?.provider), "info");
			} catch (error) {
				ctx.ui.notify(t("无法读取轮换进度：{error}", { error: formatUnknownError(error) }), "error");
			}
		},
	});

	pi.registerCommand("model-manager-session-rotation-clean", {
		description: t("清理 30 天前的轮换记录，加 all 清理全部"),
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const all = args.trim() === "all";
			if (args.trim() && !all) {
				ctx.ui.notify(t("用法：/model-manager-session-rotation-clean [all]"), "error");
				return;
			}
			const title = all ? t("清理所有会话的轮换记录，包括当前会话？") : t("清理其他会话中 30 天未更新的轮换记录？");
			if (!await ctx.ui.confirm(title, t("跳过正在请求的记录。清理后重新计数，不删除聊天或配置。"))) return;
			try {
				const count = cleanRotationProgress(ctx.sessionManager.getSessionId(), all);
				ctx.ui.notify(t("已清理 {count} 条轮换记录。", { count }), "info");
			} catch (error) {
				ctx.ui.notify(t("清理轮换记录失败：{error}", { error: formatUnknownError(error) }), "error");
			}
		},
	});
}
