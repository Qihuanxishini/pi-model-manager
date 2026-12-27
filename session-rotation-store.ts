import { createHash, randomInt, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import * as ai from "@earendil-works/pi-ai";
import { formatUnknownError } from "./common.ts";
import { t } from "./i18n.ts";
import { rotationKey } from "./session-rotation-settings.ts";
import { STATE_DIR } from "./state-metadata-store.ts";
import type { SessionRotation } from "./types.ts";

const databasePath = join(STATE_DIR, "session-rotation.sqlite");

interface Progress {
	provider: string;
	scope: string;
	rule: string;
	remote: string | null;
	used: number;
	target: number;
	total: number;
}

function sessionKey(id: string): string {
	return createHash("sha256").update(id).digest("hex");
}

function withDatabase<T>(operation: (db: DatabaseSync) => T): T {
	// [喵喵喵]: 只有启用轮换的请求才创建数据库；普通启动不加载 SQLite，也不持有常驻连接。
	const sqlite = process.getBuiltinModule("node:sqlite");
	if (!sqlite) throw new Error(t("会话 ID 轮换需要 Node.js 内置 SQLite"));
	if (!existsSync(databasePath)) {
		mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
		closeSync(openSync(databasePath, "a", 0o600));
	}
	const db = new sqlite.DatabaseSync(databasePath);
	try {
		db.exec(`PRAGMA busy_timeout = 3000;
			PRAGMA auto_vacuum = FULL;
			CREATE TABLE IF NOT EXISTS progress (
				session TEXT, provider TEXT, scope TEXT NOT NULL, rule TEXT NOT NULL, remote TEXT,
				used INTEGER NOT NULL, target INTEGER NOT NULL, total INTEGER NOT NULL, updated INTEGER NOT NULL,
				PRIMARY KEY (session, provider)
			) WITHOUT ROWID;
			CREATE TABLE IF NOT EXISTS pending (
				session TEXT, provider TEXT, token TEXT, pid INTEGER NOT NULL,
				PRIMARY KEY (session, provider, token)
			) WITHOUT ROWID;`);
		return operation(db);
	} finally {
		// [喵喵喵]: 关闭连接会回滚未提交的事务，绝不跨网络等待持有写锁。
		db.close();
	}
}

function releaseExitedProcesses(db: DatabaseSync): void {
	for (const { pid } of db.prepare("SELECT DISTINCT pid FROM pending WHERE pid <> ?").all(process.pid)) {
		try {
			process.kill(Number(pid), 0);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ESRCH") db.prepare("DELETE FROM pending WHERE pid = ?").run(pid);
			else if (code !== "EPERM") throw error;
		}
	}
}

export interface RotationAttempt {
	sessionId: string;
	recordRequest(): void;
	finish(): void;
}

function reserve(db: DatabaseSync, sessionId: string, provider: string, rule: SessionRotation): RotationAttempt | undefined {
	const session = sessionKey(sessionId);
	const policy = rotationKey(rule);
	const scope = rule.scope ?? "";
	db.exec("BEGIN IMMEDIATE");
	releaseExitedProcesses(db);
	const current = db.prepare("SELECT * FROM progress WHERE session = ? AND provider = ?").get(session, provider) as unknown as Progress | undefined;
	const pending = Number(db.prepare("SELECT count(*) AS n FROM pending WHERE session = ? AND provider = ?").get(session, provider)!.n);
	const first = !current || current.scope !== scope;
	const changed = first || current.rule !== policy;
	// [喵喵喵]: 在途请求按一次待发出调用预留名额，避免两个窗口抢占最后名额或在旧请求收尾前提前轮换。
	if (pending && (changed || current.used + pending >= current.target)) return undefined;
	let remote = current?.remote;
	if (changed || current.used >= current.target) {
		remote = first ? null : ai.uuidv7();
		const target = rule.mode === "fixed" ? rule.interval : randomInt(rule.min, rule.max + 1);
		db.prepare(`INSERT OR REPLACE INTO progress (session, provider, scope, rule, remote, used, target, total, updated)
			VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`).run(session, provider, scope, policy, remote, target, changed ? 0 : current.total, Date.now());
	}
	const token = randomUUID();
	db.prepare("INSERT INTO pending VALUES (?, ?, ?, ?)").run(session, provider, token, process.pid);
	db.exec("COMMIT");
	let closed = false;
	return {
		sessionId: remote ?? sessionId,
		recordRequest() {
			// [喵喵喵]: 占位存续期间本行不会被轮换或清理，实际发出一次 HTTP 请求就加一次消耗。
			if (closed) return;
			withDatabase((db) => {
				db.prepare("UPDATE progress SET used = used + 1, total = total + 1, updated = ? WHERE session = ? AND provider = ?")
					.run(Date.now(), session, provider);
			});
		},
		finish() {
			if (closed) return;
			closed = true;
			withDatabase((db) => {
				db.prepare("DELETE FROM pending WHERE session = ? AND provider = ? AND token = ?").run(session, provider, token);
			});
		},
	};
}

export async function beginRotation(sessionId: string, provider: string, rule: SessionRotation, signal?: AbortSignal): Promise<RotationAttempt> {
	while (true) {
		signal?.throwIfAborted();
		try {
			const attempt = withDatabase((db) => reserve(db, sessionId, provider, rule));
			if (attempt) return attempt;
		} catch (error) {
			throw new Error(t("无法读取轮换进度：{error}", { error: formatUnknownError(error) }));
		}
		await delay(100, undefined, { signal });
	}
}

export function readRotationProgress(sessionId: string): Progress[] {
	if (!existsSync(databasePath)) return [];
	return withDatabase((db) => db.prepare("SELECT * FROM progress WHERE session = ?").all(sessionKey(sessionId)) as unknown as Progress[]);
}

export function cleanRotationProgress(sessionId: string, all: boolean): number {
	if (!existsSync(databasePath)) return 0;
	return withDatabase((db) => {
		db.exec("BEGIN IMMEDIATE");
		releaseExitedProcesses(db);
		const deleted = db.prepare(`DELETE FROM progress WHERE (? OR (session <> ? AND updated < ?))
			AND NOT EXISTS (SELECT 1 FROM pending WHERE pending.session = progress.session AND pending.provider = progress.provider)`)
			.run(Number(all), sessionKey(sessionId), Date.now() - 30 * 86400000);
		db.exec("COMMIT");
		return Number(deleted.changes);
	});
}
