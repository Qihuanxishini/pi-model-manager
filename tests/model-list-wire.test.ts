import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import test from "node:test";
import { fetchModelIds, type FetchModelIdsParams } from "../tui/model-list-fetch.ts";
import { closeProviderProxyAgents } from "../provider-proxy.ts";
import { createModelDraftFromStoredModel } from "../state-document.ts";
import type { ApiKind, StoredProvider } from "../types.ts";

const realRuntime = process.env.PI_MODEL_MANAGER_REAL_RUNTIME === "1";

test("真实 Pi：模型发现优先解析当前模型的 modelOverrides.headers，不污染同接入其它模型", { skip: !realRuntime }, async (t) => {
	const api = "openai-responses";
	const provider: StoredProvider = {
		name: "Discovery", api, baseUrl: "https://gateway.invalid/v1", apiKey: "fixture-only", managed: true,
		headers: { "X-Route": "default" }, clientHeaderProfile: "custom", customClientHeaders: { "x-route": "profile" },
		models: ["first", "second"].map((id) => ({ id, headers: { "x-route": "basic" }, reasoning: false, input: ["text"],
			contextWindow: 8192, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
		modelOverrides: { first: { headers: { "X-Route": "specific", "x-zone": "${PI_MODEL_MANAGER_TEST_ZONE}" } } },
	};
	const captured: Headers[] = [];
	t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
		captured.push(new Headers(init.headers));
		return Response.json({ data: [{ id: "first" }] });
	});
	const previous = process.env.PI_MODEL_MANAGER_TEST_ZONE;
	process.env.PI_MODEL_MANAGER_TEST_ZONE = "resolved-zone";
	try {
		for (const managed of [true, false]) for (const model of provider.models) {
			const draft = createModelDraftFromStoredModel("fixture", { ...provider, managed }, model);
			assert.equal((await fetchModelIds({ ...draft, api })).status, "loaded");
		}
		assert.deepEqual(captured.map((headers) => [headers.get("x-route"), headers.get("x-zone")]), [
			["specific", "resolved-zone"], ["profile", null], ["specific", "resolved-zone"], ["basic", null],
		]);
	} finally {
		if (previous === undefined) delete process.env.PI_MODEL_MANAGER_TEST_ZONE;
		else process.env.PI_MODEL_MANAGER_TEST_ZONE = previous;
	}
});

test("真实 Pi：四协议发现保留端点和显式头，失败不猜地址，取消可传递", { skip: !realRuntime, timeout: 20_000 }, async () => {
	const captured: { url: string; headers: Record<string, unknown> }[] = [];
	let api: ApiKind = "anthropic-messages";
	let status = 200;
	let holdResponse = false;
	let oversized = false;
	let errorBody: string | undefined;
	let onRequest = () => {};
	let pageBodies: unknown[] | undefined;
	const server = createServer((req, res) => {
		const headers = { ...req.headers };
		const url = String(headers["x-test-target-url"] ?? req.url);
		for (const name of ["x-test-target-url", "host", "connection", "proxy-connection", "content-length", "transfer-encoding", "sec-fetch-mode"]) delete headers[name];
		captured.push({ url, headers });
		onRequest();
		if (oversized) {
			res.writeHead(200, { "content-type": "application/json", "content-length": String(2 * 1024 * 1024 + 1) });
			res.once("close", () => server.emit("oversized-response-closed"));
			res.flushHeaders();
			return;
		}
		if (holdResponse) return;
		res.writeHead(status, { "content-type": "application/json" });
		if (pageBodies) { res.end(JSON.stringify(pageBodies.shift())); return; }
		res.end(errorBody ?? JSON.stringify(status === 200
			? api === "google-generative-ai" ? { models: [{ name: "models/test-model" }] } : { data: [{ id: "test-model" }] }
			: { error: "fixture error fake-gateway-key" }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const localUrl = `http://127.0.0.1:${(server.address() as any).port}`;
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		if ((init as (RequestInit & { dispatcher?: unknown }) | undefined)?.dispatcher) return originalFetch(input, init);
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.hostname === "127.0.0.1") return originalFetch(request);
		assert.equal(url.hostname, "gateway.invalid");
		const local = new Request(`${localUrl}${url.pathname}${url.search}`, request);
		local.headers.set("x-test-target-url", request.url);
		return originalFetch(local);
	};
	const params: FetchModelIdsParams = {
		providerId: "discovery-fixture", api, baseUrl: "http://gateway.invalid/tenant/xxx", apiKey: "fake-gateway-key", authHeader: true,
		providerHeaders: { "X-Provider-Route": "provider-route", "X-Header-Priority": "provider-value" },
		modelHeaders: { "X-Model-Route": "model-route", "x-header-priority": "model-value" },
		clientHeaderProfile: "custom", customClientHeaders: { "Anthropic-Version": "2023-06-01", "ANTHROPIC-BETA": "custom-beta", "User-Agent": "list-fixture", "X-Header-Priority": "profile-value" },
		httpProxyEnabled: false, httpProxyUrl: localUrl,
	};
	const previousRoute = process.env.PI_MODEL_MANAGER_FIXTURE_ROUTE;
	process.env.PI_MODEL_MANAGER_FIXTURE_ROUTE = "resolved-route";
	params.modelHeaders!["X-Dynamic-Route"] = "${PI_MODEL_MANAGER_FIXTURE_ROUTE}";
	try {
		for (api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as ApiKind[]) {
			const results: unknown[] = [];
			for (const enabled of [false, true]) {
				const outcome = await fetchModelIds({ ...params, api, httpProxyEnabled: enabled });
				assert.deepEqual(outcome, { status: "loaded", modelIds: ["test-model"] }, `${api}, proxy=${enabled}`);
				results.push(captured.at(-1));
			}
			assert.deepEqual(results[1], results[0]);
			const request = captured.at(-1)!;
			assert.equal(request.url, "http://gateway.invalid/tenant/xxx/models");
			assert.equal(request.headers["user-agent"], "list-fixture");
			assert.equal(request.headers["anthropic-beta"], "custom-beta");
			assert.equal(request.headers["x-provider-route"], "provider-route");
			assert.equal(request.headers["x-model-route"], "model-route");
			assert.equal(request.headers["x-header-priority"], "profile-value");
			assert.equal(request.headers["x-dynamic-route"], "resolved-route", "不能用未解析配置覆盖 Pi 的解析结果");
			assert.equal(request.headers.authorization, `Bearer ${params.apiKey}`);
			if (api === "anthropic-messages") assert.equal(request.headers["x-api-key"], "fake-gateway-key");
			if (api === "google-generative-ai") assert.equal(request.headers["x-goog-api-key"], "fake-gateway-key");
		}
		const cursor = "abc+/=&?# tenant";
		for (api of ["anthropic-messages", "google-generative-ai"] as const) {
			const google = api === "google-generative-ai";
			for (const enabled of [false, true]) {
				pageBodies = google ? [
					{ models: [{ name: "models/z" }], nextPageToken: cursor },
					{ models: [{ name: "models/a" }, { name: "models/z" }] },
				] : [
					{ data: [{ id: "z" }], has_more: true, last_id: cursor },
					{ data: [{ id: "a" }, { id: "z" }], has_more: false, last_id: "z" },
				];
				const before = captured.length;
				const outcome = await fetchModelIds({ ...params, api, httpProxyEnabled: enabled });
				assert.deepEqual(outcome, { status: "loaded", modelIds: ["a", "z"] });
				assert.equal(captured.length, before + 2);
				const [first, second] = captured.slice(before);
				const expected = new URL(first!.url);
				expected.searchParams.set(google ? "pageToken" : "after_id", cursor);
				assert.equal(second!.url, expected.href);
				assert.deepEqual(second!.headers, first!.headers);
			}
		}
		const firstPage = { data: [{ id: "one" }], has_more: true, last_id: "one" };
		for (const [lastPage, reason] of [
			[firstPage, /标记重复/],
			[{ data: [], has_more: true }, /标记无效/],
			[{ error: "not a list" }, /缺少模型列表/],
			[{ data: Array(5000).fill({ id: "one" }) }, /超过上限/],
			[{ data: [], extra: "x".repeat(2 * 1024 * 1024 - 50) }, /响应体超过/],
		] as const) {
			pageBodies = [firstPage, lastPage];
			const outcome = await fetchModelIds(params);
			assert.equal(outcome.status, "failed");
			if (outcome.status === "failed") assert.match(outcome.message, reason);
			assert.equal(pageBodies.length, 0);
		}
		pageBodies = undefined;
		api = "anthropic-messages";
		for (status of [401, 404, 429, 503]) {
			const before = captured.length;
			const outcome = await fetchModelIds(params);
			assert.equal(captured.length, before + 1, "每个错误只请求配置的列表端点一次");
			assert.equal(outcome.status, "failed");
			if (outcome.status === "failed") {
				assert.ok(outcome.message.includes(`HTTP ${status}`));
				assert.ok(!outcome.message.includes("fake-gateway-key"));
				if (status === 404) assert.match(outcome.message, /手动/);
			}
		}
		errorBody = "x".repeat(230) + params.apiKey + " fixture suffix";
		const redacted = await fetchModelIds(params);
		assert.equal(redacted.status, "failed");
		if (redacted.status === "failed") {
			assert.ok(!redacted.message.includes(params.apiKey.slice(0, 10)), "截断不能暴露密钥前缀");
			assert.ok(redacted.message.includes("REDACTED"));
		}
		errorBody = undefined;
		const beforeInvalid = captured.length;
		for (const suffix of ["?tenant=a", "#fragment"]) {
			assert.equal((await fetchModelIds({ ...params, baseUrl: params.baseUrl + suffix })).status, "failed");
		}
		assert.equal(captured.length, beforeInvalid);
		oversized = true;
		const upstreamClosed = once(server, "oversized-response-closed", { signal: AbortSignal.timeout(5000) });
		const rejected = await fetchModelIds({ ...params, httpProxyEnabled: true });
		assert.equal(rejected.status, "failed");
		if (rejected.status === "failed") assert.match(rejected.message, /响应体超过/);
		await upstreamClosed;
		oversized = false;
		holdResponse = true;
		const received = Promise.withResolvers<void>();
		onRequest = received.resolve;
		const controller = new AbortController();
		const pending = fetchModelIds({ ...params, httpProxyEnabled: true }, controller.signal);
		await received.promise;
		controller.abort();
		assert.deepEqual(await pending, { status: "cancelled" });
	} finally {
		if (previousRoute === undefined) delete process.env.PI_MODEL_MANAGER_FIXTURE_ROUTE;
		else process.env.PI_MODEL_MANAGER_FIXTURE_ROUTE = previousRoute;
		globalThis.fetch = originalFetch;
		await closeProviderProxyAgents();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("真实 Pi：默认网络与接入代理下的模型发现都不跟随重定向", { skip: !realRuntime, timeout: 10_000 }, async () => {
	let targetRequests = 0;
	const target = createServer((_req, res) => { targetRequests++; res.end('{"data":[]}'); });
	target.listen(0, "127.0.0.1");
	await once(target, "listening");
	const targetUrl = `http://127.0.0.1:${(target.address() as any).port}/models`;
	let status = 302;
	const sourceHeaders: Record<string, unknown>[] = [];
	const source = createServer((req, res) => {
		sourceHeaders.push({ ...req.headers });
		res.writeHead(status, { location: targetUrl });
		res.end("fixture redirect");
	});
	source.listen(0, "127.0.0.1");
	await once(source, "listening");
	try {
		for (const api of ["anthropic-messages", "google-generative-ai"] as ApiKind[]) {
			for (const httpProxyEnabled of [false, true]) for (status of [301, 302, 303, 307, 308]) {
				const result = await fetchModelIds({ providerId: "redirect-fixture", api,
					baseUrl: `http://127.0.0.1:${(source.address() as any).port}/v1`, apiKey: "fixture-only-key",
					clientHeaderProfile: "disabled", customClientHeaders: {}, httpProxyEnabled, httpProxyUrl: `http://127.0.0.1:${(source.address() as AddressInfo).port}`,
				});
				assert.equal(result.status, "failed");
				if (result.status === "failed") assert.match(result.message, new RegExp(`HTTP ${httpProxyEnabled ? 502 : status}`));
				assert.equal(sourceHeaders.at(-1)![api === "anthropic-messages" ? "x-api-key" : "x-goog-api-key"], "fixture-only-key");
				assert.equal(targetRequests, 0, "重定向目标不得收到任何请求");
			}
		}
	} finally {
		await closeProviderProxyAgents();
		for (const server of [source, target]) {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}
});
