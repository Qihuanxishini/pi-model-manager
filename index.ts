// pi-model-manager 主入口
//
// factory 阶段（pi 会等待）读取配置并注册完整 provider，接入代理的请求级 dispatcher 按需创建。
// session_start 核对配置与注册状态，session_shutdown 幂等关闭代理 Agent。
// 启动期通知用 session_start 事件 + ctx.ui.notify（factory 期没有 ctx）。

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { formatUnknownError } from "./common.ts";
import { DEFAULT_UI_LANGUAGE, setUiLanguage, t } from "./i18n.ts";
import { readUiLanguage } from "./ui-language-settings.ts";
import { recoverPendingConfigurationTransaction, syncManagedThinkingMaps } from "./configuration-persistence.ts";
import { resetClaudeCodeMetadataSession } from "./claude-code-compat.ts";
import { closeProviderProxyAgents } from "./provider-proxy.ts";
import { registerAllFromState, registerCatalogFromState } from "./provider-registrar.ts";
import { createRequestPipeline } from "./request-pipeline.ts";
import { cleanRotationProgress, readRotationProgress } from "./session-rotation-store.ts";
import { nearRequestLimit } from "./session-rotation-settings.ts";
import { branchHandoffs, registerSessionHandoff } from "./session-handoff.ts";
import { readState } from "./state-store.ts";
import { rotationDetails, showRotationProgress } from "./tui/handoff-panel.ts";
import { runWorkbench } from "./tui/workbench.ts";

async function prepareConfiguration(): Promise<void> {
	await recoverPendingConfigurationTransaction();
	await syncManagedThinkingMaps();
}

async function rotationSummary(ctx: ExtensionCommandContext, ready: boolean) {
	const { handoffCount, atLeast } = branchHandoffs(ctx.sessionManager);
	const heading = t(atLeast ? "当前分支 · 已自动交接至少 {count} 次" : "当前分支 · 已自动交接 {count} 次", { count: handoffCount });
	const branch = { heading, handoffs: `${atLeast ? "≥" : ""}${handoffCount}` };
	const provider = ctx.model?.provider;
	if (!provider) return { ...branch, status: t("当前未选择模型。") };
	const sessionId = ctx.sessionManager.getSessionId();
	const rule = (await readState()).providers[provider]?.sessionRotation;
	if (!rule) return { ...branch, provider, status: t("自动交接未开启") };
	const [active] = readRotationProgress(sessionId, { provider, rule });
	const target = active?.target ?? (rule.mode === "fixed" ? rule.interval : `${rule.min}–${rule.max}`);
	const requests = `${active?.used ?? 0}/${target}`;
	const total = active?.total ?? 0;
	const due = active && (active.used >= active.target || nearRequestLimit(total, rule.requestLimit));
	return {
		...branch, provider, requests, status: t("已发请求 {requests}", { requests }),
		total: rule.requestLimit ? t("网关累计 {total}/{limit}", { total, limit: rule.requestLimit })
			: active && total !== active.used ? t("累计请求 {total}", { total }) : undefined,
		pending: due ? t(ready ? "交接已就绪，等待下一条消息" : "等待交接时机") : undefined,
	};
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
		startupErrors.push(t("读取或注册模型配置失败：{error}", { error: formatUnknownError(error) }));
	}

	const requestPipeline = createRequestPipeline();
	const rotationCommand = "model-manager-session-rotation";
	const handoff = registerSessionHandoff(pi, rotationCommand);
	pi.on("session_start", async (event, ctx) => {
		resetClaudeCodeMetadataSession();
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
			errors.push(t("读取或注册模型配置失败：{error}", { error: formatUnknownError(error) }));
		}
		for (const error of new Set(errors)) {
			ctx.ui.notify(`[pi-model-manager] ${error}`, "error");
		}
	});

	pi.on("before_provider_headers", async (event, ctx) => requestPipeline.transformHeaders(event.headers, ctx));
	pi.on("before_provider_request", async (event, ctx) => requestPipeline.transform(event.payload, ctx));
	pi.on("session_shutdown", async () => {
		await closeProviderProxyAgents();
	});

	pi.registerCommand("model-manager", {
		description: t("管理模型接入与请求配置"),
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify(t("/model-manager 需要 TUI 交互模式"), "error");
				return;
			}
			await runWorkbench(pi, ctx);
		},
	});

	pi.registerCommand(rotationCommand, {
		description: t("查看当前接入的请求进度和当前分支的交接次数"),
		handler: async (args, ctx) => {
			if (handoff && args === handoff.argument) return handoff.run(ctx);
			if (!ctx.hasUI) return;
			try {
				const summary = await rotationSummary(ctx, !!handoff?.isReady(ctx));
				if (ctx.mode === "tui") await showRotationProgress(ctx, summary);
				else ctx.ui.notify(`${summary.heading}\n${rotationDetails(summary).join(" · ")}`, "info");
			} catch (error) {
				ctx.ui.notify(t("无法读取交接进度：{error}", { error: formatUnknownError(error) }), "error");
			}
		},
	});

	pi.registerCommand("model-manager-session-rotation-clean", {
		description: t("清理 30 天前的交接记录；加 all 清理全部"),
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const all = args.trim() === "all";
			if (args.trim() && !all) {
				ctx.ui.notify(t("用法：/model-manager-session-rotation-clean [all]"), "error");
				return;
			}
			const title = all ? t("清理所有会话的交接记录，包括当前会话？") : t("清理其他会话中 30 天未更新的交接记录？");
			if (!await ctx.ui.confirm(title, t("正在请求的会话会跳过。清理后重新计数，不会删除聊天或配置。"))) return;
			try {
				const count = cleanRotationProgress(ctx.sessionManager.getSessionId(), all);
				ctx.ui.notify(t("已清理 {count} 条交接记录。", { count }), "info");
			} catch (error) {
				ctx.ui.notify(t("清理交接记录失败：{error}", { error: formatUnknownError(error) }), "error");
			}
		},
	});
}
