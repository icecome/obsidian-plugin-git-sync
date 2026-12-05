import * as path from 'path';
import * as fs from 'fs';
import { SafeExec, CancelToken, ProgressInfo } from './safeExec';
import {
	parseStatusZ,
	summarizeStatus,
	extractConflicts,
	parseAheadBehind,
	parseCommitLog,
	hasConflictMarkers,
	StatusEntry,
	ChangeStats,
	CommitEntry,
} from './statusParser';
import { t } from './i18n';

export type PullStrategy = 'merge' | 'rebase' | 'ff-only';

export interface PendingChange extends StatusEntry {
	/** 面向用户的状态文案 */
	statusText: string;
}

export interface RemoteTrackingState {
	hasUpstream: boolean;
	ahead: number;
	behind: number;
}

const DEFAULT_IGNORE_RULES = [
	'# Obsidian 工作区与缓存（高频变动，不建议纳入版本控制）',
	'.obsidian/workspace.json',
	'.obsidian/workspace-mobile.json',
	'.obsidian/cache',
	'.trash/',
	'.DS_Store',
	'Thumbs.db',
];

export class GitManager {
	private vaultPath: string;
	private gitPath: string;
	private envProvider?: () => NodeJS.ProcessEnv;

	constructor(vaultPath: string) {
		this.vaultPath = vaultPath;
		this.gitPath = path.join(vaultPath, '.git');
	}

	/** 注入环境变量（SSH 密钥、凭据辅助等），供所有 git 调用使用 */
	setEnvProvider(provider: () => NodeJS.ProcessEnv): void {
		this.envProvider = provider;
	}

	getRepoPath(): string {
		return this.vaultPath;
	}

	private env(): NodeJS.ProcessEnv | undefined {
		return this.envProvider ? this.envProvider() : undefined;
	}

	private run(args: string[], timeoutMs?: number) {
		return SafeExec.execGit(args, this.vaultPath, timeoutMs, this.env());
	}

	async isGitInstalled(): Promise<{ installed: boolean; version: string; message: string }> {
		try {
			const { stdout } = await this.run(['--version'], 10000);
			const versionMatch = stdout.match(/git version (\d+\.\d+\.\d+)/i);
			const version = versionMatch ? versionMatch[1] : stdout.trim();
			return { installed: true, version, message: `Git ${version}` };
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : '';
			if (/ENOENT|not found|not recognized|未安装/.test(message)) {
				return { installed: false, version: '', message: t('error.gitNotInstalled') };
			}
			return { installed: false, version: '', message: t('error.gitNotInstalled') };
		}
	}

	async isGitRepository(): Promise<boolean> {
		try {
			await this.run(['rev-parse', '--git-dir']);
			return true;
		} catch {
			return false;
		}
	}

	async initRepository(): Promise<void> {
		try {
			await this.run(['init']);
		} catch {
			throw new Error(t('notice.initFailed', { message: 'git init' }));
		}
		await this.ensureDefaultIgnoreRules();
	}

	/**
	 * 写入推荐默认忽略规则；已存在 .gitignore 时不覆盖，仅追加缺失项
	 */
	async ensureDefaultIgnoreRules(): Promise<{ added: string[]; existed: boolean }> {
		const ignorePath = path.join(this.vaultPath, '.gitignore');
		let existing = '';
		if (fs.existsSync(ignorePath)) {
			existing = fs.readFileSync(ignorePath, 'utf8');
		}

		const missing = DEFAULT_IGNORE_RULES.filter(rule => {
			if (rule.startsWith('#')) return false;
			const escaped = rule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			return !new RegExp(`(^|\\n)${escaped}(\\r?\\n|$)`, 'm').test(existing);
		});

		if (missing.length === 0) {
			return { added: [], existed: existing.length > 0 };
		}

		const block = [
			existing.trim().length > 0 ? '' : '',
			'# Obsidian 工作区与缓存（高频变动，不建议纳入版本控制）',
			...missing,
			'',
		].join('\n');

		fs.writeFileSync(ignorePath, existing.replace(/\s*$/, '') + '\n' + block, 'utf8');
		return { added: missing, existed: existing.length > 0 };
	}

	/**
	 * 追加自定义忽略路径
	 */
	async addIgnorePath(relativePath: string): Promise<void> {
		const ignorePath = path.join(this.vaultPath, '.gitignore');
		const normalized = relativePath.replace(/\\/g, '/').replace(/^\.?\//, '').trim();
		if (!normalized) throw new Error('empty path');

		let existing = '';
		if (fs.existsSync(ignorePath)) {
			existing = fs.readFileSync(ignorePath, 'utf8');
		}
		const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		if (new RegExp(`(^|\\n)${escaped}(\\r?\\n|$)`, 'm').test(existing)) {
			return;
		}
		const suffix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
		fs.writeFileSync(ignorePath, `${existing}${suffix}${normalized}\n`, 'utf8');
	}

	async readGitignore(): Promise<string> {
		const ignorePath = path.join(this.vaultPath, '.gitignore');
		return fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, 'utf8') : '';
	}

	async getStatusEntries(): Promise<StatusEntry[]> {
		try {
			const { stdout } = await this.run(['status', '--porcelain', '-z', '--untracked-files=all']);
			return parseStatusZ(stdout);
		} catch {
			return [];
		}
	}

	async hasChanges(): Promise<boolean> {
		const entries = await this.getStatusEntries();
		return entries.length > 0;
	}

	async getChangeStats(): Promise<ChangeStats> {
		const entries = await this.getStatusEntries();
		return summarizeStatus(entries);
	}

	async checkGitUserConfig(): Promise<{ configured: boolean; name: string; email: string; message: string }> {
		let name = '';
		let email = '';
		try {
			name = (await this.run(['config', 'user.name'])).stdout.trim();
		} catch {
			// 未配置
		}
		try {
			email = (await this.run(['config', 'user.email'])).stdout.trim();
		} catch {
			// 未配置
		}

		if (name && email) {
			return { configured: true, name, email, message: `Git: ${name} <${email}>` };
		}
		return { configured: false, name, email, message: t('error.noUserConfig') };
	}

	async setGitUserConfig(name: string, email: string, global: boolean = true): Promise<void> {
		if (!name || name.trim() === '') throw new Error(t('modal.user.needName'));
		if (!email || email.trim() === '') throw new Error(t('modal.user.needEmail'));
		if (!SafeExec.isValidEmail(email)) throw new Error(t('modal.user.badEmail'));

		const scope = global ? '--global' : '--local';
		await this.run(['config', scope, 'user.name', name]);
		await this.run(['config', scope, 'user.email', email]);
	}

	async addAll(): Promise<void> {
		try {
			await this.run(['add', '-A']);
		} catch (error: unknown) {
			throw this.wrapAddError(error);
		}
	}

	/**
	 * 暂存指定文件。
	 * 重命名条目需要同时暂存新路径与旧路径，且必须逐条执行（git 不接受同时传入的旧/新路径对）。
	 */
	async addFiles(files: string[], entries: PendingChange[] = []): Promise<void> {
		if (files.length === 0) return;

		const byPath = new Map<string, PendingChange>();
		for (const entry of entries) {
			byPath.set(entry.path, entry);
		}

		const failed: string[] = [];
		const errors: string[] = [];

		const stage = async (target: string) => {
			try {
				await this.run(['add', '-A', '--', target]);
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : '';
				// 旧路径在重命名后可能已不存在，单独再尝试一次普通 add 以触发删除记录
				try {
					await this.run(['add', '--', target]);
				} catch {
					failed.push(target);
					if (message && !errors.includes(message)) errors.push(message);
				}
			}
		};

		for (const file of files) {
			const entry = byPath.get(file);
			await stage(file);
			if (entry?.origPath && entry.origPath !== file) {
				await stage(entry.origPath);
			}
		}

		if (failed.length > 0) {
			const errorMsg = errors.length > 0 ? errors[0] : '';
			if (/Permission denied|permission/i.test(errorMsg)) {
				throw new Error(t('error.permission'));
			}
			if (/not a git repository/i.test(errorMsg)) {
				throw new Error(t('error.notRepo'));
			}
			if (/did not match any files/i.test(errorMsg)) {
				throw new Error(t('error.pathspec', { files: failed.slice(0, 5).join(', ') }));
			}
			throw new Error(t('error.addFailed', { message: errorMsg || failed.join(', ') }));
		}
	}

	private wrapAddError(error: unknown): Error {
		const message = error instanceof Error ? error.message : '';
		if (/Permission denied|permission/i.test(message)) return new Error(t('error.permission'));
		if (/not a git repository/i.test(message)) return new Error(t('error.notRepo'));
		return new Error(t('error.addFailed', { message }));
	}

	async commit(message: string): Promise<void> {
		if (!SafeExec.isValidCommitMessage(message)) {
			throw new Error(t('error.invalidCommit'));
		}
		try {
			await this.run(['commit', '-m', message]);
		} catch (error: unknown) {
			const message2 = error instanceof Error ? error.message : '';
			if (/Author identity unknown|Please tell me who you are|user\.name|user\.email/i.test(message2)) {
				throw new Error(t('error.noUserConfig'));
			}
			if (/nothing to commit|no changes added/i.test(message2)) {
				throw new Error(t('error.nothingToCommit'));
			}
			if (/pre-commit|hook/i.test(message2)) {
				throw new Error(t('error.hookFailed', { message: message2 }));
			}
			throw new Error(t('error.commitFailed', { message: message2 }));
		}
	}

	async addRemote(url: string): Promise<void> {
		if (!SafeExec.isValidGitUrl(url)) throw new Error(t('error.invalidUrl'));
		try {
			const { stdout } = await this.run(['remote']);
			if (stdout.split('\n').map(line => line.trim()).includes('origin')) {
				await this.run(['remote', 'set-url', 'origin', url]);
			} else {
				await this.run(['remote', 'add', 'origin', url]);
			}
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : '';
			throw new Error(t('settings.remoteFailed', { message }));
		}
	}

	async pull(
		branch: string,
		strategy: PullStrategy = 'merge',
		options: { onProgress?: (progress: ProgressInfo) => void; token?: CancelToken } = {}
	): Promise<void> {
		if (!SafeExec.isValidBranchName(branch)) throw new Error(t('error.invalidBranch'));

		const args = ['pull'];
		if (options.onProgress) args.push('--progress');
		if (strategy === 'rebase') {
			args.push('--rebase');
		} else if (strategy === 'ff-only') {
			args.push('--ff-only');
		} else {
			args.push('--no-rebase', '--allow-unrelated-histories');
		}
		args.push('origin', branch);

		try {
			if (options.onProgress) {
				await SafeExec.execGitWithProgress(args, {
					cwd: this.vaultPath,
					env: this.env(),
					timeoutMs: 600000,
					onProgress: options.onProgress,
					token: options.token,
				});
			} else {
				await this.run(args, 600000);
			}
		} catch (error: unknown) {
			throw this.translateGitError(error);
		}
	}

	async fetch(options: { token?: CancelToken } = {}): Promise<void> {
		try {
			await this.run(['fetch', '--prune', 'origin'], 600000);
		} catch (error: unknown) {
			if (options.token?.isCancelled) throw error;
			// fetch 失败不阻断主流程，交由后续 pull/push 报错
		}
	}

	async push(
		branch: string,
		options: { onProgress?: (progress: ProgressInfo) => void; token?: CancelToken } = {}
	): Promise<void> {
		if (!SafeExec.isValidBranchName(branch)) throw new Error(t('error.invalidBranch'));

		const args = ['push'];
		if (options.onProgress) args.push('--progress');
		args.push('origin', branch);

		try {
			if (options.onProgress) {
				await SafeExec.execGitWithProgress(args, {
					cwd: this.vaultPath,
					env: this.env(),
					timeoutMs: 600000,
					onProgress: options.onProgress,
					token: options.token,
				});
			} else {
				await this.run(args, 600000);
			}
		} catch (error: unknown) {
			throw this.translateGitError(error);
		}
	}

	/**
	 * 把底层 git 错误翻译为界面文案，同时保留原始输出供诊断使用。
	 */
	private translateGitError(error: unknown): Error {
		const raw = error instanceof Error ? error.message : String(error);
		const build = (localized: string): Error => {
			const wrapped = new Error(localized);
			(wrapped as Error & { rawMessage?: string }).rawMessage = raw;
			return wrapped;
		};

		if (/Permission denied|Authentication failed|403|401/i.test(raw)) {
			return build(t("error.authFailed"));
		}
		if (/repository not found|does not exist|404/i.test(raw)) {
			return build(t("error.repoNotFound"));
		}
		if (/Could not resolve host|Network is unreachable|Connection refused|timed out/i.test(raw)) {
			return build(t("error.network"));
		}
		if (/local changes would be overwritten|Please commit your changes|Please commit or stash/i.test(raw)) {
			return build(t("error.localChanges"));
		}
		if (/CONFLICT|Merge conflict/i.test(raw)) {
			return build(t("error.mergeConflict"));
		}
		if (/Updates were rejected|non-fast-forward|fetch first/i.test(raw)) {
			return build(t("error.pushRejected"));
		}
		if (/detached HEAD/i.test(raw)) {
			return build(t("error.detachedHead"));
		}
		return error instanceof Error ? error : new Error(raw);
	}

	async setUpstream(branch: string): Promise<void> {
		if (!SafeExec.isValidBranchName(branch)) throw new Error(t('error.invalidBranch'));
		try {
			await this.run(['push', '-u', 'origin', branch], 600000);
		} catch (error: unknown) {
			throw this.translateGitError(error);
		}
	}

	async setBranch(branch: string): Promise<void> {
		if (!SafeExec.isValidBranchName(branch)) throw new Error(t('error.invalidBranch'));
		const { stdout } = await this.run(['branch', '--list', branch]);
		if (stdout.trim()) {
			await this.run(['checkout', branch]);
		} else {
			await this.run(['checkout', '-b', branch]);
		}
	}

	async getCurrentBranch(): Promise<string> {
		try {
			const { stdout } = await this.run(['branch', '--show-current']);
			return stdout.trim();
		} catch {
			return '';
		}
	}

	async getRemoteUrl(): Promise<string> {
		try {
			const { stdout } = await this.run(['remote', 'get-url', 'origin']);
			return stdout.trim();
		} catch {
			return '';
		}
	}

	async hasRemote(): Promise<boolean> {
		try {
			const { stdout } = await this.run(['remote']);
			return stdout.trim().length > 0;
		} catch {
			return false;
		}
	}

	/**
	 * 领先/落后远程的状态
	 */
	async getRemoteTrackingState(branch: string): Promise<RemoteTrackingState> {
		const empty: RemoteTrackingState = { hasUpstream: false, ahead: 0, behind: 0 };
		if (!SafeExec.isValidBranchName(branch)) return empty;
		try {
			const { stdout } = await this.run(['rev-list', '--left-right', '--count', `HEAD...@{u}`]);
			const parsed = parseAheadBehind(stdout);
			return { hasUpstream: true, ahead: parsed.ahead, behind: parsed.behind };
		} catch {
			try {
				const { stdout } = await this.run(['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`]);
				const parsed = parseAheadBehind(stdout);
				return { hasUpstream: true, ahead: parsed.ahead, behind: parsed.behind };
			} catch {
				return empty;
			}
		}
	}

	async getRecentCommits(count: number = 5): Promise<CommitEntry[]> {
		const limit = count < 1 || count > 200 ? 5 : count;
		try {
			const { stdout } = await this.run([
				'log',
				'--format=%h%x1f%an%x1f%ci%x1f%s',
				'-n',
				limit.toString(),
			]);
			return parseCommitLog(stdout);
		} catch {
			return [];
		}
	}

	async getFileHistory(file: string, count: number = 30): Promise<CommitEntry[]> {
		const limit = count < 1 || count > 200 ? 30 : count;
		try {
			const { stdout } = await this.run([
				'log',
				'--format=%h%x1f%an%x1f%ci%x1f%s',
				'-n',
				limit.toString(),
				'--follow',
				'--',
				file,
			]);
			return parseCommitLog(stdout);
		} catch {
			return [];
		}
	}

	async getPendingChanges(): Promise<PendingChange[]> {
		const entries = await this.getStatusEntries();
		const { statusKeyToText } = await import('./i18n');
		return entries.map(entry => ({ ...entry, statusText: statusKeyToText(entry.statusKey) }));
	}

	/**
	 * 获取单个文件的差异文本
	 */
	async getFileDiff(file: string, entry?: StatusEntry): Promise<{ text: string; binary: boolean }> {
		const MAX_DIFF = 200000;

		const clamp = (text: string) => {
			const truncated = text.length > MAX_DIFF ? text.slice(0, MAX_DIFF) : text;
			return { text: truncated, binary: false };
		};

		const isUntracked = entry?.untracked ?? false;

		if (isUntracked) {
			try {
				const { stdout } = await this.run(['diff', '--no-index', '--no-color', '--', '/dev/null', file]);
				return clamp(stdout);
			} catch (error: unknown) {
				// git diff --no-index 在有差异时退出码为 1，此时 stdout 仍包含差异内容
				const withOut = error as { stdout?: string };
				if (withOut.stdout && withOut.stdout.length > 0) {
					return clamp(withOut.stdout);
				}
				return { text: '', binary: false };
			}
		}

		try {
			const staged = await this.run(['diff', '--cached', '--no-color', '--', file]);
			const worktree = await this.run(['diff', '--no-color', '--', file]);
			const combined = [staged.stdout, worktree.stdout].filter(part => part.trim().length > 0).join('\n');

			if (/Binary files|GIT binary patch/.test(combined)) {
				return { text: combined, binary: true };
			}
			return clamp(combined);
		} catch {
			return { text: '', binary: false };
		}
	}

	async getCommitDiff(hash: string): Promise<string> {
		if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error('invalid hash');
		const { stdout } = await this.run(['show', '--no-color', '--format=%h %s%n', hash]);
		return stdout;
	}

	/**
	 * 将文件还原到指定提交（先在调用方完成快照提交）
	 */
	async restoreFileFromCommit(file: string, hash: string): Promise<void> {
		if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error('invalid hash');
		await this.run(['checkout', hash, '--', file]);
	}

	/**
	 * 读取冲突文件的本地版本与远程版本（供并排对比）
	 */
	async getConflictVersions(file: string): Promise<{ local: string; remote: string; working: string }> {
		const readStage = async (stage: number): Promise<string> => {
			try {
				const { stdout } = await this.run(['show', `:${stage}:${file}`]);
				return stdout;
			} catch {
				return '';
			}
		};

		const [local, remote] = await Promise.all([readStage(2), readStage(3)]);

		let working = '';
		try {
			const absolute = path.join(this.vaultPath, file);
			working = fs.readFileSync(absolute, 'utf8');
		} catch {
			working = '';
		}

		return { local, remote, working };
	}

	/**
	 * 放弃本地更改：已跟踪文件还原，未跟踪文件删除
	 */
	async discardChanges(entries: StatusEntry[]): Promise<void> {
		const tracked = entries.filter(entry => !entry.untracked).map(entry => entry.path);
		const untracked = entries.filter(entry => entry.untracked).map(entry => entry.path);

		if (tracked.length > 0) {
			await this.run(['checkout', '--', ...tracked]);
		}
		if (untracked.length > 0) {
			await this.run(['clean', '-f', '--', ...untracked]);
		}
	}

	async resetStaged(): Promise<void> {
		try {
			await this.run(['reset', '-q']);
		} catch {
			// 空仓库（无 HEAD）时 reset 无意义，忽略
		}
	}

	async hasConflicts(): Promise<boolean> {
		const entries = await this.getStatusEntries();
		return entries.some(entry => entry.conflicted);
	}

	async getConflictedFiles(): Promise<Array<{ file: string; status: string; code: string }>> {
		const entries = await this.getStatusEntries();
		return extractConflicts(entries);
	}

	/**
	 * 读取冲突文件内容，判断是否仍有冲突标记
	 */
	async findFilesWithConflictMarkers(files: string[]): Promise<string[]> {
		const result: string[] = [];
		for (const file of files) {
			const absolute = path.join(this.vaultPath, file);
			try {
				const content = fs.readFileSync(absolute, 'utf8');
				if (hasConflictMarkers(content)) result.push(file);
			} catch {
				// 文件可能已被删除（DD 冲突），跳过
			}
		}
		return result;
	}

	async abortMerge(): Promise<void> {
		try {
			await this.run(['merge', '--abort']);
		} catch {
			try {
				await this.run(['rebase', '--abort']);
			} catch {
				throw new Error(t('notice.mergeAbortFailed', { message: 'abort' }));
			}
		}
	}

	async resolveConflict(file: string, resolution: 'ours' | 'theirs' | 'manual'): Promise<void> {
		try {
			if (resolution === 'ours') {
				await this.run(['checkout', '--ours', '--', file]);
				await this.run(['add', '--', file]);
			} else if (resolution === 'theirs') {
				await this.run(['checkout', '--theirs', '--', file]);
				await this.run(['add', '--', file]);
			} else {
				await this.run(['add', '--', file]);
			}
		} catch {
			throw new Error(t('error.resolveFailed', { file }));
		}
	}

	async completeMerge(message?: string): Promise<void> {
		const commitMessage = message || `Merge: resolve conflicts ${new Date().toLocaleString()}`;
		try {
			await this.run(['commit', '-m', commitMessage, '--no-verify']);
		} catch (error: unknown) {
			const text = error instanceof Error ? error.message : '';
			if (/nothing to commit|no changes added/i.test(text)) {
				throw new Error(t('error.nothingToCommit'));
			}
			throw new Error(t('error.completeMergeFailed'));
		}
	}

	async isInMergeState(): Promise<boolean> {
		try {
			return fs.existsSync(path.join(this.gitPath, 'MERGE_HEAD'));
		} catch {
			return false;
		}
	}

	async isInRebaseState(): Promise<boolean> {
		try {
			return (
				fs.existsSync(path.join(this.gitPath, 'rebase-merge')) ||
				fs.existsSync(path.join(this.gitPath, 'rebase-apply'))
			);
		} catch {
			return false;
		}
	}

	async isInCherryPickState(): Promise<boolean> {
		try {
			return fs.existsSync(path.join(this.gitPath, 'CHERRY_PICK_HEAD'));
		} catch {
			return false;
		}
	}

	async isDetachedHead(): Promise<boolean> {
		try {
			await this.run(['symbolic-ref', '-q', 'HEAD']);
			return false;
		} catch {
			return true;
		}
	}

	async getGitSpecialState(): Promise<{
		isMerge: boolean;
		isRebase: boolean;
		isCherryPick: boolean;
		isDetached: boolean;
		hasConflicts: boolean;
		message: string;
	}> {
		const [isMerge, isRebase, isCherryPick, isDetached, hasConflicts] = await Promise.all([
			this.isInMergeState(),
			this.isInRebaseState(),
			this.isInCherryPickState(),
			this.isDetachedHead(),
			this.hasConflicts(),
		]);

		const messages: string[] = [];
		if (isDetached) messages.push(t('error.detachedHead'));
		if (isRebase) messages.push('rebase');
		if (isMerge) messages.push('merge');
		if (isCherryPick) messages.push('cherry-pick');
		if (hasConflicts) messages.push(t('error.mergeConflict'));

		return { isMerge, isRebase, isCherryPick, isDetached, hasConflicts, message: messages.join('; ') };
	}

	/**
	 * 找出超过阈值的待提交文件（用于 LFS 提示）
	 */
	async findLargeFiles(thresholdBytes: number): Promise<Array<{ file: string; size: number }>> {
		const entries = await this.getStatusEntries();
		const result: Array<{ file: string; size: number }> = [];
		for (const entry of entries) {
			if (entry.statusKey === 'deleted') continue;
			const absolute = path.join(this.vaultPath, entry.path);
			try {
				const stat = fs.statSync(absolute);
				if (stat.isFile() && stat.size > thresholdBytes) {
					result.push({ file: entry.path, size: stat.size });
				}
			} catch {
				// 文件不存在（删除）或不可读
			}
		}
		return result;
	}

	async getStatus(): Promise<{
		isRepo: boolean;
		hasRemote: boolean;
		currentBranch: string;
		hasChanges: boolean;
		remoteUrl: string;
	}> {
		const isRepo = await this.isGitRepository();
		if (!isRepo) {
			return { isRepo: false, hasRemote: false, currentBranch: '', hasChanges: false, remoteUrl: '' };
		}

		const [hasRemote, currentBranch, hasChanges, remoteUrl] = await Promise.all([
			this.hasRemote(),
			this.getCurrentBranch(),
			this.hasChanges(),
			this.getRemoteUrl(),
		]);

		return { isRepo, hasRemote, currentBranch, hasChanges, remoteUrl };
	}
}
