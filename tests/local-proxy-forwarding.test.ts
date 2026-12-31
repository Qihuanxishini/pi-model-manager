import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { fetch as undiciFetch, getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from "undici";
import { closeProviderProxyAgents, createProviderProxyFetch } from "../provider-proxy.ts";

type ProxyServer = {
	url: string;
	requests: string[];
	server: http.Server;
	close(): Promise<void>;
};

async function startProxy(handler: (request: http.IncomingMessage, response: http.ServerResponse) => void): Promise<ProxyServer> {
	const requests: string[] = [];
	const server = http.createServer((request, response) => {
		requests.push(request.url ?? "");
		handler(request, response);
	});
	server.listen(0, "127.0.0.1");
	await new Promise<void>((resolve) => server.once("listening", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		requests,
		server,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		},
	};
}

test("请求级 ProxyAgent 覆盖全局代理；自定义 fetch 转交 dispatcher 后仍经过接入代理", async () => {
	const globalProxy = await startProxy((_request, response) => response.end("global proxy"));
	const providerProxy = await startProxy((_request, response) => response.end("provider proxy"));
	const originalDispatcher = getGlobalDispatcher();
	const globalAgent = new ProxyAgent({ uri: globalProxy.url, proxyTunnel: false });
	setGlobalDispatcher(globalAgent);
	try {
		assert.equal(await (await undiciFetch("http://gateway.invalid/global")).text(), "global proxy");
		assert.equal(globalProxy.requests.length, 1);

		const direct = createProviderProxyFetch(providerProxy.url);
		assert.equal(await (await direct("http://gateway.invalid/selected")).text(), "provider proxy");
		assert.equal(providerProxy.requests.length, 1);
		assert.equal(globalProxy.requests.length, 1, "显式 dispatcher 不得经过宿主全局代理");

		const customFetch: typeof fetch = (input, init) => {
			assert.ok((init as RequestInit & { dispatcher?: unknown }).dispatcher);
			new Request(input, init);
			return globalThis.fetch(input, init);
		};
		const custom = createProviderProxyFetch(providerProxy.url, customFetch);
		assert.equal(await (await custom("http://gateway.invalid/custom")).text(), "provider proxy");
		assert.equal(providerProxy.requests.length, 2);
		assert.equal(globalProxy.requests.length, 1, "自定义 fetch 必须把 dispatcher 传给最终发送层");
	} finally {
		setGlobalDispatcher(originalDispatcher);
		await closeProviderProxyAgents();
		await globalAgent.close();
		await Promise.all([globalProxy.close(), providerProxy.close()]);
	}
});

test("带 Location 的同源与跨域重定向均返回 502，且不会跟随", async () => {
	let location = "/next";
	const proxy = await startProxy((_request, response) => {
		response.writeHead(302, { location });
		response.end();
	});
	try {
		const fetchThroughProxy = createProviderProxyFetch(proxy.url);
		for (const redirect of ["/same-origin", "https://elsewhere.invalid/next"]) {
			location = redirect;
			const before = proxy.requests.length;
			const response = await fetchThroughProxy("http://gateway.invalid/v1/models");
			assert.equal(response.status, 502);
			assert.equal(response.headers.get("location"), null);
			assert.match(await response.text(), /重定向|redirect/i);
			assert.equal(proxy.requests.length, before + 1, "重定向不能产生第二次代理或直连请求");
		}
	} finally {
		await closeProviderProxyAgents();
		await proxy.close();
	}
});

test("独立代理操作关闭后可重建；无效代理地址的错误不暴露凭据", async () => {
	const proxy = await startProxy((_request, response) => response.end("ok"));
	try {
		const first = createProviderProxyFetch(proxy.url);
		assert.equal(await (await first("http://gateway.invalid/one")).text(), "ok");
		await first.close();
		const second = createProviderProxyFetch(proxy.url);
		assert.equal(await (await second("http://gateway.invalid/two")).text(), "ok");
		assert.equal(proxy.requests.length, 2);
		assert.throws(() => createProviderProxyFetch("http://alice:secret@/"), (error: unknown) => {
			assert.doesNotMatch(String(error), /alice|secret/);
			return true;
		});
	} finally {
		await closeProviderProxyAgents();
		await proxy.close();
	}
});
