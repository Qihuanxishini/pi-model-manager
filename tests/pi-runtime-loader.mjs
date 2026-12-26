// 仅供真实宿主协议测试：适配 Pi 的打包发行形态，不参与生产模块解析。
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

let agentUrl;
let aiUrl;
let tuiUrl;
export async function initialize({ root }) {
	agentUrl = pathToFileURL(join(root, "dist/bundle/index.js")).href;
	tuiUrl = pathToFileURL(createRequire(join(root, "package.json")).resolve("@earendil-works/pi-tui")).href;
	const directory = join(root, "dist/bundle/chunks");
	// [喵喵喵]: lazyStream 与 uuidv7 分属不同分块；按 Pi 提供给扩展的实际导出测试。
	const virtual = (await readdir(directory)).find((name) => /^virtual-modules-.*\.js$/.test(name));
	if (!virtual) throw new Error("Cannot locate the installed Pi virtual modules");
	const source = `import { VIRTUAL_MODULES } from ${JSON.stringify(pathToFileURL(join(directory, virtual)).href)};
		export const { lazyStream, uuidv7, getSupportedThinkingLevels } = VIRTUAL_MODULES["@earendil-works/pi-ai"];`;
	aiUrl = `data:text/javascript,${encodeURIComponent(source)}`;
}

export async function resolve(specifier, context, nextResolve) {
	if (specifier === "@earendil-works/pi-coding-agent") return { url: agentUrl, shortCircuit: true };
	if (specifier === "@earendil-works/pi-ai") return { url: aiUrl, shortCircuit: true };
	if (specifier === "@earendil-works/pi-tui") return { url: tuiUrl, shortCircuit: true };
	return nextResolve(specifier, context);
}
