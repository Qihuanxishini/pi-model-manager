import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

// [喵喵喵]: 工作台与插件入口均静态加载依赖；此检查覆盖命令实际使用的模块。
const agentDir = join(tmpdir(), `pi-model-manager-integrity-${process.pid}`);
process.env.PI_CODING_AGENT_DIR = agentDir;

test("TUI 入口模块可被解析加载（防语法回归）", async () => {
	await import("../tui/workbench.ts");
});

test("插件入口与其完整依赖图可被解析加载（防语法回归）", async () => {
	await import("../index.ts");
});
