/**
 * git status --porcelain -z 解析
 * 独立为纯函数模块，便于单元测试与多处复用
 *
 * -z 输出格式（NUL 分隔）：
 *   普通条目:  "XY <path>\0"
 *   重命名:    "R  <新路径>\0<旧路径>\0"   （注意：-z 下先新后旧，与不带 -z 的 "旧 -> 新" 相反）
 *   复制:      "C  <新路径>\0<旧路径>\0"
 */

export interface StatusEntry {
	/** 两字符状态码，如 " M"、"??"、"UU" */
	status: string;
	/** 暂存区状态 */
	indexStatus: string;
	/** 工作区状态 */
	workTreeStatus: string;
	/** 当前路径（重命名/复制时为新路径） */
	path: string;
	/** 重命名/复制前的旧路径 */
	origPath?: string;
	/** 是否未跟踪 */
	untracked: boolean;
	/** 是否冲突 */
	conflicted: boolean;
	/** 面向用户的状态文案 key */
	statusKey: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'conflict' | 'changed';
}

const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export function isConflictStatus(status: string): boolean {
	return CONFLICT_CODES.has(status);
}

function toStatusKey(status: string, untracked: boolean, conflicted: boolean): StatusEntry['statusKey'] {
	if (conflicted) return 'conflict';
	if (untracked) return 'untracked';

	const code = status.replace(/ /g, '');
	if (code.includes('R')) return 'renamed';
	if (code.includes('C')) return 'copied';
	if (code.includes('D')) return 'deleted';
	if (code.includes('A')) return 'added';
	if (code.includes('M') || code.includes('T')) return 'modified';
	return 'changed';
}

/**
 * 解析 -z 输出。入参为 git 命令原始 stdout。
 */
export function parseStatusZ(stdout: string): StatusEntry[] {
	const entries: StatusEntry[] = [];
	if (!stdout) return entries;

	const tokens = stdout.split('\0');
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token || token.length < 3) continue;

		const status = token.substring(0, 2);
		const path = token.substring(2).trimStart();
		if (!path) continue;

		const indexStatus = status.charAt(0);
		const workTreeStatus = status.charAt(1);
		const untracked = status === '??';
		const conflicted = isConflictStatus(status);

		let origPath: string | undefined;
		if ((indexStatus === 'R' || indexStatus === 'C') && i + 1 < tokens.length) {
			const next = tokens[++i];
			if (next) origPath = next;
		}

		entries.push({
			status,
			indexStatus,
			workTreeStatus,
			path,
			origPath,
			untracked,
			conflicted,
			statusKey: toStatusKey(status, untracked, conflicted),
		});
	}

	return entries;
}

export interface ChangeStats {
	added: number;
	modified: number;
	deleted: number;
	renamed: number;
	untracked: number;
	conflicted: number;
	total: number;
}

export function summarizeStatus(entries: StatusEntry[]): ChangeStats {
	const stats: ChangeStats = {
		added: 0,
		modified: 0,
		deleted: 0,
		renamed: 0,
		untracked: 0,
		conflicted: 0,
		total: entries.length,
	};

	for (const entry of entries) {
		if (entry.conflicted) {
			stats.conflicted++;
			continue;
		}
		if (entry.untracked) {
			stats.untracked++;
			stats.added++;
			continue;
		}
		switch (entry.statusKey) {
			case 'renamed':
				stats.renamed++;
				break;
			case 'copied':
				stats.added++;
				break;
			case 'added':
				stats.added++;
				break;
			case 'deleted':
				stats.deleted++;
				break;
			case 'modified':
				stats.modified++;
				break;
			default:
				stats.modified++;
		}
	}

	return stats;
}

export function extractConflicts(entries: StatusEntry[]): Array<{ file: string; status: string; code: string }> {
	return entries
		.filter(entry => entry.conflicted)
		.map(entry => ({ file: entry.path, status: describeConflict(entry.status), code: entry.status }));
}

/** 冲突状态文案 key，供 i18n 映射 */
export function conflictKey(code: string): string {
	const map: Record<string, string> = {
		UU: 'conflict.bothModified',
		AA: 'conflict.bothAdded',
		DD: 'conflict.bothDeleted',
		AU: 'conflict.localAddedRemoteModified',
		UA: 'conflict.localModifiedRemoteAdded',
		DU: 'conflict.localDeletedRemoteModified',
		UD: 'conflict.localModifiedRemoteDeleted',
	};
	return map[code] || 'conflict.generic';
}

function describeConflict(code: string): string {
	const map: Record<string, string> = {
		UU: '双方修改',
		AA: '双方添加',
		DD: '双方删除',
		AU: '本地添加/远程修改',
		UA: '本地修改/远程添加',
		DU: '本地删除/远程修改',
		UD: '本地修改/远程删除',
	};
	return map[code] || '冲突';
}

/** 解析 `git rev-list --left-right --count HEAD...@{u}` 输出： "ahead\tbehind" */
export function parseAheadBehind(stdout: string): { ahead: number; behind: number } {
	const trimmed = (stdout || '').trim();
	if (!trimmed) return { ahead: 0, behind: 0 };
	const parts = trimmed.split(/\s+/);
	const ahead = Number.parseInt(parts[0] ?? '0', 10);
	const behind = Number.parseInt(parts[1] ?? '0', 10);
	return {
		ahead: Number.isFinite(ahead) ? ahead : 0,
		behind: Number.isFinite(behind) ? behind : 0,
	};
}

export interface CommitEntry {
	hash: string;
	author: string;
	date: string;
	subject: string;
}

/** 解析 `git log --format=%h%x1f%an%x1f%ci%x1f%s` 输出 */
export function parseCommitLog(stdout: string): CommitEntry[] {
	if (!stdout) return [];
	return stdout
		.split('\n')
		.filter(line => line.trim().length > 0)
		.map(line => {
			const [hash = '', author = '', date = '', subject = ''] = line.split('\x1f');
			return { hash, author, date, subject };
		})
		.filter(commit => commit.hash.length > 0);
}

/** 判断文件内容是否仍残留冲突标记 */
export function hasConflictMarkers(content: string): boolean {
	if (!content) return false;
	const hasStart = /^<{7}(\s|$)/m.test(content);
	const hasSep = /^={7}$/m.test(content);
	const hasEnd = /^>{7}(\s|$)/m.test(content);
	return hasStart && hasSep && hasEnd;
}
