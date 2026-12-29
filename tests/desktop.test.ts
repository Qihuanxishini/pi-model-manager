import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const root = await mkdtemp(join(tmpdir(), "model-manager-desktop-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const cwd = join(root, "project");
await Promise.all([mkdir(process.env.PI_CODING_AGENT_DIR), mkdir(cwd)]);
after(() => rm(root, { recursive: true, force: true }));
const { registerDesktopApi } = await import("../desktop.ts");
const { readConfigurationSnapshot } = await import("../state-store.ts");

test("desktop: scoped, redacted provider/model transactions and conflict rejection", async () => {
	let trusted = true, idle = true;
	const ctx = { cwd, isIdle: () => idle, isProjectTrusted: () => trusted, mode: "tui", hasUI: true,
		sessionManager: { getSessionId: () => "fixture" },
		modelRegistry: { refresh: async () => ({ errors: new Map() }), getError: () => undefined, find: () => undefined } };
	let receive: (raw: unknown) => Promise<void>;
	let response: any;
	const marker = randomUUID();
	const pi = { registerProvider() {}, unregisterProvider() {}, events: {
		on(channel: string, handler: typeof receive) {
			assert.equal(channel, "pi-model-manager:desktop:v1:request");
			receive = handler;
		},
		emit(channel: string, raw: any) {
			assert.equal(channel, "pi-model-manager:desktop:v1:response");
			assert.ok(!JSON.stringify(raw).includes(marker));
			assert.ok(!/apiKey|headers|FIXTURE_KEY/i.test(JSON.stringify(raw)));
			response = raw;
		},
	} };
	registerDesktopApi(pi as any, () => ctx as any);
	let revision = "";
	async function request(input: object, code?: string, sessionId = "fixture") {
		const requestId = randomUUID();
		response = undefined;
		await receive({ version: 1, requestId, sessionId, input });
		assert.equal(response.requestId, requestId);
		assert.equal(response.sessionId, sessionId);
		assert.equal(response.code, code);
		assert.equal(response.ok, !code);
		if (!code) revision = response.revision;
		return response.providers;
	}
	trusted = false;
	await request({ action: "read" }, "unavailable");
	trusted = true;
	await request({ action: "read" }, "unavailable", "stale");
	await request({ action: "read", extra: true }, "invalid");
	assert.deepEqual(await request({ action: "read" }), []);
	const provider = { id: "fixture", name: "Example", baseUrl: "https://fixture.invalid/v1", api: "openai-responses", authHeader: true };
	const create = { action: "saveProvider", revision, provider, credential: { action: "key", value: marker } };
	idle = false;
	await request(create, "busy");
	idle = true;
	await request({ ...create, credential: { action: "key", value: "!invalid" } }, "invalid");
	await request({ ...create, credential: { action: "keep" } }, "invalid");
	await request({ ...create, provider: { ...provider, headers: {} } }, "invalid");
	assert.equal((await request(create))[0].credentialConfigured, true);
	await request(create, "conflict");
	const edit = { ...create, revision, oldProviderId: provider.id, provider: { ...provider, baseUrl: "https://new.invalid" }, credential: { action: "keep" } };
	await request(edit, "invalid");
	await request({ ...edit, confirmedDestination: edit.provider.baseUrl });
	const stored = async () => (await readConfigurationSnapshot()).document.providers.fixture!;
	assert.ok((await stored()).apiKey === marker);
	await request({ ...edit, revision, credential: { action: "environment", value: "FIXTURE_KEY" } });
	assert.ok((await stored()).apiKey === "${FIXTURE_KEY}");
	await request({ ...edit, revision, credential: { action: "clear" } });
	assert.equal((await stored()).apiKey, undefined);
	const model = { id: "demo", name: "Basic", input: ["text"], reasoning: false, contextWindow: 8192, maxTokens: 1024 };
	const add = { action: "saveModel", revision, providerId: provider.id, model };
	await request({ ...add, model: { ...model, maxTokens: 0 } }, "invalid");
	assert.deepEqual((await request(add))[0].models, [model]);
	const renamed = { ...model, id: "updated", reasoning: true };
	assert.deepEqual((await request({ ...add, revision, oldModelId: model.id, model: renamed }))[0].models, [renamed]);
	const remove = { action: "deleteModel", revision, providerId: provider.id, modelId: renamed.id };
	await request(remove, "invalid");
	assert.deepEqual((await request({ ...remove, confirmed: true }))[0].models, []);
	assert.deepEqual(await request({ action: "deleteProvider", providerId: provider.id, confirmed: true, revision }), []);
});
