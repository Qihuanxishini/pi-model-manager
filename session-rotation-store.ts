import { createHash, randomInt, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { formatUnknownError } from "./common.ts";
import { t } from "./i18n.ts";
import { nearRequestLimit, rotationKey } from "./session-rotation-settings.ts";
import { STATE_DIR } from "./state-metadata-store.ts";
import type { SessionRotation } from "./types.ts";

const databasePath = join(STATE_DIR, "session-rotation.sqlite");

interface Progress {
	provider: string;
	scope: string;
	rule: string;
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
	if (!sqlite) throw new Error(t("自动会话交接需要 Node.js 内置 SQLite"));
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

export interface RotationTurn {
	sessionId: string;
	due: boolean;
	summary?: boolean;
	progress?: string;
	budget?: { total: number; limit: number };
}

// [喵喵喵]: 只认 Pi 主循环本轮的信号和会话；交接摘要单计入累计请求，预热和子代理不领用主轮计数。
const turns = new WeakMap<AbortSignal, RotationTurn>();

export function trackRotationTurn(signal: AbortSignal, sessionId: string, summary = false): RotationTurn {
	const turn = { sessionId, due: false, summary };
	turns.set(signal, turn);
	return turn;
}

export function takeRotationTurn(signal: AbortSignal | undefined, sessionId: string): RotationTurn | undefined {
	if (!signal) return;
	const turn = turns.get(signal);
	if (turn?.sessionId !== sessionId) return;
	turns.delete(signal);
	return turn;
}

export interface RotationAttempt {
	recordRequest(): boolean;
	finish(): void;
}

function reserve(db: DatabaseSync, turn: RotationTurn, provider: string, rule: SessionRotation): RotationAttempt | undefined {
	const session = sessionKey(turn.sessionId);
	const policy = rotationKey(rule);
	const scope = rule.scope ?? "";
	db.exec("BEGIN IMMEDIATE");
	releaseExitedProcesses(db);
	const current = db.prepare("SELECT * FROM progress WHERE session = ? AND provider = ?").get(session, provider) as unknown as Progress | undefined;
	const pending = Number(db.prepare("SELECT count(*) AS n FROM pending WHERE session = ? AND provider = ?").get(session, provider)!.n);
	const changed = !current || current.scope !== scope || current.rule !== policy;
	// [喵喵喵]: 仅切换计数规则需要等旧请求结束；超过阈值也不能在同一会话内换号。
	if (pending && changed) return undefined;
	if (changed) {
		const target = rule.mode === "fixed" ? rule.interval : randomInt(rule.min, rule.max + 1);
		db.prepare(`INSERT OR REPLACE INTO progress (session, provider, scope, rule, used, target, total, updated)
			VALUES (?, ?, ?, ?, 0, ?, 0, ?)`).run(session, provider, scope, policy, target, Date.now());
	}
	const token = randomUUID();
	db.prepare("INSERT INTO pending VALUES (?, ?, ?, ?)").run(session, provider, token, process.pid);
	db.exec("COMMIT");
	const limit = rule.requestLimit;
	if (limit !== undefined) turn.budget = { total: changed ? 0 : current.total, limit };
	let closed = false;
	return {
		recordRequest() {
			// [喵喵喵]: 同一会话可以在两个进程里打开。重试也在发送前原子检查上限并计数，未获额度不发请求。
			if (closed) return false;
			return withDatabase((db) => {
				const row = db.prepare(`UPDATE progress SET used = used + ?, total = total + 1, updated = ?
					WHERE session = ? AND provider = ? AND total < ? RETURNING used, target, total`)
					.get(turn.summary ? 0 : 1, Date.now(), session, provider, limit ?? Number.MAX_SAFE_INTEGER);
				if (!row) {
					if (turn.budget) turn.budget.total = turn.budget.limit;
					return false;
				}
				if (turn.budget) turn.budget.total = Number(row.total);
				turn.due = Number(row.used) >= Number(row.target) || nearRequestLimit(Number(row.total), limit);
				if (turn.due) turn.progress = `${row.used}/${row.target}`;
				return true;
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

export async function beginRotation(turn: RotationTurn, provider: string, rule: SessionRotation, signal?: AbortSignal): Promise<RotationAttempt> {
	while (true) {
		signal?.throwIfAborted();
		try {
			const attempt = withDatabase((db) => reserve(db, turn, provider, rule));
			if (attempt) return attempt;
		} catch (error) {
			throw new Error(t("无法读取交接进度：{error}", { error: formatUnknownError(error) }));
		}
		await delay(100, undefined, { signal });
	}
}

export function readRotationProgress(sessionId: string, active?: { provider: string; rule: SessionRotation }): Progress[] {
	if (!existsSync(databasePath)) return [];
	const session = sessionKey(sessionId);
	const query = "SELECT * FROM progress WHERE session = ?";
	return withDatabase((db) => (active
		? db.prepare(`${query} AND provider = ? AND scope = ? AND rule = ?`).all(session, active.provider, active.rule.scope ?? "", rotationKey(active.rule))
		: db.prepare(query).all(session)) as unknown as Progress[]);
}

export function cleanRotationProgress(sessionId: string, all: boolean, retentionDays = 30): number {
	if (!existsSync(databasePath)) return 0;
	return withDatabase((db) => {
		db.exec("BEGIN IMMEDIATE");
		releaseExitedProcesses(db);
		const deleted = db.prepare(`DELETE FROM progress WHERE (? OR (session <> ? AND updated < ?))
			AND NOT EXISTS (SELECT 1 FROM pending WHERE pending.session = progress.session AND pending.provider = progress.provider)`)
			.run(Number(all), sessionKey(sessionId), Date.now() - retentionDays * 86_400_000);
		db.exec("COMMIT");
		return Number(deleted.changes);
	});
}
