import assert from "node:assert/strict";
import test from "node:test";

import { advanceBashObservation, type BashObservation } from "../session-handoff.ts";

test("bash 观察状态只消费新叶子的 bashExecution 记录", () => {
	const first: BashObservation = { from: 0, count: 2, leaf: "leaf-1" };
	const entries = [
		{ type: "message", message: { role: "bashExecution" } },
		{ type: "message", message: { role: "assistant" } },
	] as const;

	assert.equal(advanceBashObservation(first, entries, "leaf-1"), first);
	const pending = advanceBashObservation(first, entries, "leaf-2");
	assert.equal(pending, first);
	assert.equal(first.count, 1);
	assert.equal(first.from, entries.length);

	const completed = advanceBashObservation(first, [
		...entries,
		{ type: "message", message: { role: "bashExecution" } },
	], "leaf-3");
	assert.equal(completed, undefined);
});

test("没有运行中的手动命令时，历史记录不会重新触发等待", () => {
	assert.equal(advanceBashObservation(undefined, [], "leaf-next"), undefined);
});
