import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { closeProviderProxyAgents, createProviderProxyFetch } from "../provider-proxy.ts";

test("请求取消和会话关闭都会结束在途代理请求", { timeout: 5_000 }, async () => {
	const arrivals = Array.from({ length: 2 }, () => Promise.withResolvers<void>());
	let requestCount = 0;
	const server = http.createServer(() => {
		arrivals[requestCount]?.resolve();
		requestCount++;
	});
	server.listen(0, "127.0.0.1");
	await new Promise<void>((resolve) => server.once("listening", resolve));
	const proxyUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	try {
		const controller = new AbortController();
		const cancelledFetch = createProviderProxyFetch(proxyUrl, globalThis.fetch, controller.signal);
		const cancelled = cancelledFetch("http://gateway.invalid/cancel", { signal: controller.signal });
		const cancelledResult = assert.rejects(cancelled);
		await arrivals[0]!.promise;
		controller.abort();
		await cancelledResult;

		const inFlightController = new AbortController();
		const inFlightFetch = createProviderProxyFetch(proxyUrl, globalThis.fetch, inFlightController.signal);
		const inFlight = inFlightFetch("http://gateway.invalid/shutdown", { signal: inFlightController.signal });
		const inFlightResult = assert.rejects(inFlight);
		await arrivals[1]!.promise;
		await closeProviderProxyAgents();
		await inFlightResult;
	} finally {
		await closeProviderProxyAgents();
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
	}
});

for (const stage of ["CONNECT", "TLS"]) {
	test(`HTTPS 等待 ${stage} 时取消仅断开本次连接，会话关闭再释放其余连接`, { timeout: 8_000 }, async () => {
		const server = http.createServer();
		const sockets = new Set<import("node:stream").Duplex>();
		server.on("connect", (_req, socket) => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			// [喵喵喵]: 升级后的 socket 可能半关闭；消费数据并回送 FIN，才能从代理端观察真实断开。
			socket.once("end", () => socket.end());
			socket.resume();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const proxyUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const signal = AbortSignal.timeout(3_000);
		async function start() {
			const controller = new AbortController();
			const send = createProviderProxyFetch(proxyUrl, globalThis.fetch, controller.signal);
			const arrived = once(server, "connect", { signal });
			const rejected = assert.rejects(send("https://gateway.invalid/v1/models", { signal: controller.signal }));
			const [req, socket] = await arrived;
			assert.equal(req.url, "gateway.invalid:443");
			if (stage === "TLS") {
				const handshake = once(socket, "data", { signal });
				socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				await handshake;
			}
			return { controller, rejected, socket };
		}
		try {
			const first = await start();
			const second = await start();
			const disconnected = once(first.socket, "close", { signal });
			first.controller.abort();
			await Promise.all([first.rejected, disconnected]);
			assert.ok(!second.socket.readableEnded && !second.socket.destroyed);
			const shutdown = once(second.socket, "close", { signal });
			await Promise.all([closeProviderProxyAgents(), second.rejected, shutdown]);
		} finally {
			for (const socket of sockets) socket.destroy();
			await closeProviderProxyAgents();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
}
