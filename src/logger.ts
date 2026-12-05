import * as fs from 'fs';
import * as path from 'path';

export interface LogEntry {
	time: string;
	operation: string;
	status: 'success' | 'failure' | 'cancelled';
	durationMs?: number;
	detail?: string;
}

const MAX_ENTRIES = 200;

/**
 * 轻量操作日志：内存环形缓冲 + 落盘到插件目录，供故障排查与诊断包导出。
 */
export class OperationLog {
	private entries: LogEntry[] = [];
	private filePath: string;

	constructor(pluginDir: string) {
		this.filePath = path.join(pluginDir, 'git-sync-log.json');
		this.load();
	}

	private load(): void {
		try {
			if (!fs.existsSync(this.filePath)) return;
			const raw = fs.readFileSync(this.filePath, 'utf8');
			const parsed = JSON.parse(raw) as LogEntry[];
			if (Array.isArray(parsed)) {
				this.entries = parsed.slice(-MAX_ENTRIES);
			}
		} catch {
			this.entries = [];
		}
	}

	private persist(): void {
		try {
			fs.writeFileSync(this.filePath, JSON.stringify(this.entries.slice(-MAX_ENTRIES), null, 2), 'utf8');
		} catch {
			// 日志写入失败不影响主流程
		}
	}

	add(operation: string, status: LogEntry['status'], detail?: string, durationMs?: number): void {
		this.entries.push({
			time: new Date().toISOString(),
			operation,
			status,
			durationMs,
			detail: detail ? detail.slice(0, 500) : undefined,
		});
		if (this.entries.length > MAX_ENTRIES) {
			this.entries = this.entries.slice(-MAX_ENTRIES);
		}
		this.persist();
	}

	list(count: number = 20): LogEntry[] {
		return this.entries.slice(-count).reverse();
	}

	lastFailure(): LogEntry | null {
		for (let i = this.entries.length - 1; i >= 0; i--) {
			if (this.entries[i].status === 'failure') return this.entries[i];
		}
		return null;
	}

	clear(): void {
		this.entries = [];
		this.persist();
	}

	exportPath(): string {
		return this.filePath;
	}
}
