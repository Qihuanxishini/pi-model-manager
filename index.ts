// pi-model-manager 主入口
//
// factory 阶段（pi 会等待）读取配置并注册完整 provider，本地代理按请求启动。
// session_start 核对配置与注册状态，session_shutdown 幂等关闭代理服务。
// 启动期通知用 session_start 事件 + ctx.ui.notify（factory 期没有 ctx）。

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatUnknownError } from "./common.ts";
import { DEFAULT_UI_LANGUAGE, setUiLanguage, t } from "./i18n.ts";
import { readUiLanguage } from "./ui-language-settings.ts";
import { recoverPendingConfigurationTransaction, syncManagedThinkingMaps } from "./configuration-persistence.ts";
import { resetClaudeCodeMetadataSession } from "./claude-code-compat.ts";
import { closeLocalProxyServer } from "./local-proxy-service.ts";
import { registerAllFromState, registerCatalogFromState } from "./provider-registrar.ts";
import { createRequestPipeline } from "./request-pipeline.ts";
import { readState } from "./state-store.ts";
import { runWorkbench } from "./tui/workbench.ts";

async function prepareConfiguration(): Promise<void> {
	await recoverPendingConfigurationTransaction();
	await syncManagedThinkingMaps();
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
	pi.on("session_start", async (event, ctx) => {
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
		await closeLocalProxyServer();
	});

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
}
