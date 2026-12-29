// 小型配置文件的稳定读取与强内容签名。

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { getErrorCode } from "./common.ts";
import { t } from "./i18n.ts";

export interface FileSignature {
	exists: boolean;
	mtimeMs: number;
	ctimeMs: number;
	size: number;
	ino: number;
}

interface StableTextFileSnapshot {
	source: string | undefined;
	contentHash: string;
}

const MISSING_FILE_SIGNATURE: FileSignature = { exists: false, mtimeMs: 0, ctimeMs: 0, size: -1, ino: 0 };

export function hashTextContent(source: string | undefined): string {
	const hash = createHash("sha256");
	hash.update(source === undefined ? "missing\0" : "present\0");
	if (source !== undefined) hash.update(source);
	return hash.digest("hex");
}

export async function readFileSignature(path: string): Promise<FileSignature> {
	try {
		const stats = await stat(path);
		return { exists: true, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, size: stats.size, ino: stats.ino };
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") return MISSING_FILE_SIGNATURE;
		throw error;
	}
}

export function sameFileSignature(left: FileSignature, right: FileSignature): boolean {
	return left.exists === right.exists
		&& left.mtimeMs === right.mtimeMs
		&& left.ctimeMs === right.ctimeMs
		&& left.size === right.size
		&& left.ino === right.ino;
}

/** 读取窗口内文件签名变化时重试，避免返回不稳定的内容。 */
export async function readStableTextFileSnapshot(path: string): Promise<StableTextFileSnapshot> {
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const before = await readFileSignature(path);
		if (!before.exists) {
			const after = await readFileSignature(path);
			if (sameFileSignature(before, after)) {
				return { source: undefined, contentHash: hashTextContent(undefined) };
			}
			continue;
		}

		let source: string;
		try {
			source = await readFile(path, "utf8");
		} catch (error) {
			if (getErrorCode(error) === "ENOENT") continue;
			throw error;
		}
		const after = await readFileSignature(path);
		if (sameFileSignature(before, after)) {
			return { source, contentHash: hashTextContent(source) };
		}
	}
	throw new Error(t("{path} 在读取期间持续变化；请停止其它写入后重试。", { path }));
}
