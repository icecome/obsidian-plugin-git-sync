import { Notice } from 'obsidian';
import * as path from 'path';
import * as fs from 'fs';
import { SafeExec } from './safeExec';

export class GitManager {
	private vaultPath: string;
	private gitPath: string;

	constructor(vaultPath: string) {
		this.vaultPath = vaultPath;
		this.gitPath = path.join(vaultPath, '.git');
	}

	/**
	 * 检查 vault 是否是 git 仓库
	 */
	async isGitRepository(): Promise<boolean> {
		try {
			await SafeExec.execGit(['rev-parse', '--git-dir'], this.vaultPath);
			return true;
		} catch (error) {
			return false;
		}
	}

	/**
	 * 初始化 git 仓库
	 */
	async initRepository(): Promise<void> {
		try {
			await SafeExec.execGit(['init'], this.vaultPath);
			new Notice('Git 仓库初始化成功');
		} catch (error) {
			console.error('Git init error:', error);
			throw new Error('初始化 Git 仓库失败');
		}
	}

	/**
	 * 检查是否有未提交的更改
	 */
	async hasChanges(): Promise<boolean> {
		try {
			const { stdout } = await SafeExec.execGit(['status', '--porcelain'], this.vaultPath);
			return stdout.trim().length > 0;
		} catch (error) {
			console.error('Git status error:', error);
			return false;
		}
	}

	/**
	 * 获取未提交更改的统计
	 * Git status --porcelain 格式说明:
	 * XY PATH
	 * X 是暂存区状态, Y 是工作区状态
	 * ?? = 未跟踪文件
	 * A  = 新增到暂存区
	 * M  = 修改
	 * D  = 删除
	 */
	async getChangeStats(): Promise<{ added: number; modified: number; deleted: number }> {
		try {
			const { stdout } = await SafeExec.execGit(['status', '--porcelain'], this.vaultPath);
			const lines = stdout.trim().split('\n').filter((line: string) => line.length > 0);
			
			let added = 0;
			let modified = 0;
			let deleted = 0;

			for (const line of lines) {
				const indexStatus = line.charAt(0);
				const workTreeStatus = line.charAt(1);
				
				if (indexStatus === '?' && workTreeStatus === '?') {
					added++;
				} else if (indexStatus === 'A' || workTreeStatus === 'A') {
					added++;
				} else if (indexStatus === 'D' || workTreeStatus === 'D') {
					deleted++;
				} else if (indexStatus === 'M' || workTreeStatus === 'M') {
					modified++;
				} else if (indexStatus === 'R' || workTreeStatus === 'R') {
					modified++;
				} else if (indexStatus === 'C' || workTreeStatus === 'C') {
					modified++;
				}
			}

			return { added, modified, deleted };
		} catch (error) {
			return { added: 0, modified: 0, deleted: 0 };
		}
	}

	/**
	 * 添加所有文件到暂存区
	 */
	async addAll(): Promise<void> {
		try {
			await SafeExec.execGit(['add', '-A'], this.vaultPath);
		} catch (error) {
			console.error('Git add error:', error);
			throw new Error('添加文件到暂存区失败');
		}
	}

	/**
	 * 提交更改
	 */
	async commit(message: string): Promise<void> {
		// 验证提交信息
		if (!SafeExec.isValidCommitMessage(message)) {
			throw new Error('提交信息无效或包含非法字符');
		}

		try {
			await SafeExec.execGit(['commit', '-m', message], this.vaultPath);
		} catch (error) {
			console.error('Git commit error:', error);
			throw new Error('提交更改失败');
		}
	}

	/**
	 * 添加远程仓库
	 */
	async addRemote(url: string): Promise<void> {
		// 验证 URL
		if (!SafeExec.isValidGitUrl(url)) {
			throw new Error('无效的 Git URL 格式');
		}

		try {
			// 检查是否已有远程仓库
			const { stdout } = await SafeExec.execGit(['remote'], this.vaultPath);
			if (stdout.includes('origin')) {
				await SafeExec.execGit(['remote', 'remove', 'origin'], this.vaultPath);
			}
			await SafeExec.execGit(['remote', 'add', 'origin', url], this.vaultPath);
		} catch (error) {
			console.error('Git remote error:', error);
			throw new Error('添加远程仓库失败');
		}
	}

	/**
	 * 拉取远程更改
	 * 设置 10 分钟超时，防止大仓库拉取时超时
	 */
	async pull(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			// 使用 --allow-unrelated-histories 允许合并不相关的历史
			// 设置 10 分钟超时（600000 毫秒）
			await SafeExec.execGit(
				['pull', 'origin', branch, '--allow-unrelated-histories'], 
				this.vaultPath,
				600000
			);
		} catch (error: any) {
			console.error('Git pull error:', error);
			// 提取详细的错误信息（已脱敏）
			const errorMessage = error.stderr || error.message || '';
			throw new Error(`拉取失败: ${errorMessage}`);
		}
	}

	/**
	 * 拉取远程更改（带进度回调）
	 * 用于实时显示拉取进度
	 */
	async pullWithProgress(
		branch: string, 
		onProgress: (progress: { percent: number; current: number; total: number; speed: string }) => void
	): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			// 使用 --progress 强制显示进度，使用 --allow-unrelated-histories 允许合并不相关的历史
			await SafeExec.execGitWithProgress(
				['pull', '--progress', 'origin', branch, '--allow-unrelated-histories'], 
				this.vaultPath,
				onProgress,
				600000
			);
		} catch (error: any) {
			console.error('Git pull error:', error);
			const errorMessage = error.message || '';
			throw new Error(`拉取失败: ${errorMessage}`);
		}
	}

	/**
	 * 获取详细的拉取错误信息
	 */
	async getPullErrorDetails(branch: string): Promise<string> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			return '无效的分支名称';
		}

		try {
			await SafeExec.execGit(['pull', 'origin', branch], this.vaultPath);
			return '';
		} catch (error: any) {
			return error.stderr || error.message || '未知错误';
		}
	}

	/**
	 * 推送到远程仓库
	 * 设置 10 分钟超时
	 */
	async push(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			// 设置 10 分钟超时（600000 毫秒）
			await SafeExec.execGit(
				['push', 'origin', branch], 
				this.vaultPath,
				600000
			);
		} catch (error) {
			console.error('Git push error:', error);
			throw new Error('推送到远程仓库失败');
		}
	}

	/**
	 * 设置上游分支
	 */
	async setUpstream(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			await SafeExec.execGit(['push', '-u', 'origin', branch], this.vaultPath);
		} catch (error) {
			console.error('Git set upstream error:', error);
			throw new Error('设置上游分支失败');
		}
	}

	/**
	 * 设置当前分支（如果不存在则创建）
	 */
	async setBranch(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			// 检查分支是否存在
			const { stdout } = await SafeExec.execGit(['branch', '--list', branch], this.vaultPath);
			
			if (stdout.trim()) {
				// 分支存在，切换到该分支
				await SafeExec.execGit(['checkout', branch], this.vaultPath);
			} else {
				// 分支不存在，创建并切换
				await SafeExec.execGit(['checkout', '-b', branch], this.vaultPath);
			}
		} catch (error) {
			console.error('Git set branch error:', error);
			throw new Error('设置分支失败');
		}
	}

	/**
	 * 获取当前分支
	 */
	async getCurrentBranch(): Promise<string> {
		try {
			const { stdout } = await SafeExec.execGit(['branch', '--show-current'], this.vaultPath);
			return stdout.trim();
		} catch (error) {
			return 'main';
		}
	}

	/**
	 * 创建并切换到分支
	 */
	async createBranch(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			await SafeExec.execGit(['checkout', '-b', branch], this.vaultPath);
		} catch (error) {
			console.error('Git create branch error:', error);
			throw new Error('创建分支失败');
		}
	}

	/**
	 * 切换到分支
	 */
	async checkoutBranch(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			await SafeExec.execGit(['checkout', branch], this.vaultPath);
		} catch (error) {
			console.error('Git checkout error:', error);
			throw new Error('切换分支失败');
		}
	}

	/**
	 * 获取远程仓库 URL
	 */
	async getRemoteUrl(): Promise<string> {
		try {
			const { stdout } = await SafeExec.execGit(['remote', 'get-url', 'origin'], this.vaultPath);
			return stdout.trim();
		} catch (error) {
			return '';
		}
	}

	/**
	 * 获取最近的提交历史
	 */
	async getRecentCommits(count: number = 5): Promise<Array<{ hash: string; message: string; date: string }>> {
		// 验证数量
		if (count < 1 || count > 100) {
			count = 5;
		}

		try {
			const { stdout } = await SafeExec.execGit(
				['log', '--oneline', `--pretty=format:%h|%s|%ci`, '-n', count.toString()],
				this.vaultPath
			);
			
			return stdout.trim().split('\n').filter((line: string) => line).map((line: string) => {
				const [hash, message, date] = line.split('|');
				return { hash, message, date };
			});
		} catch (error) {
			return [];
		}
	}

	/**
	 * 获取待提交的更改文件列表
	 */
	async getPendingChanges(): Promise<Array<{ status: string; file: string; statusText: string }>> {
		try {
			const { stdout } = await SafeExec.execGit(['status', '--porcelain'], this.vaultPath);
			const lines = stdout.trim().split('\n').filter((line: string) => line.length > 0);
			
			const statusMap: { [key: string]: string } = {
				'A ': '新增',
				' M': '修改',
				'M ': '已暂存',
				'D ': '删除',
				' D': '删除',
				'??': '未跟踪',
				'R ': '重命名',
				'C ': '复制'
			};
			
			return lines.map((line: string) => {
				const statusCode = line.substring(0, 2);
				const file = line.substring(3).trim();
				const statusText = statusMap[statusCode] || '更改';
				
				return {
					status: statusCode,
					file: file,
					statusText: statusText
				};
			});
		} catch (error) {
			return [];
		}
	}

	/**
	 * 添加指定文件到暂存区
	 */
	async addFiles(files: string[]): Promise<void> {
		if (files.length === 0) return;
		
		try {
			for (const file of files) {
				await SafeExec.execGit(['add', file], this.vaultPath);
			}
		} catch (error) {
			console.error('Git add files error:', error);
			throw new Error('添加文件到暂存区失败');
		}
	}

	/**
	 * 重置暂存区（取消所有暂存）
	 */
	async resetStaged(): Promise<void> {
		try {
			await SafeExec.execGit(['reset'], this.vaultPath);
		} catch (error) {
			console.error('Git reset error:', error);
			throw new Error('重置暂存区失败');
		}
	}

	/**
	 * 检查是否有远程仓库
	 */
	async hasRemote(): Promise<boolean> {
		try {
			const { stdout } = await SafeExec.execGit(['remote'], this.vaultPath);
			return stdout.trim().length > 0;
		} catch (error) {
			return false;
		}
	}

	/**
	 * 获取仓库状态摘要
	 */
	async getStatus(): Promise<{
		isRepo: boolean;
		hasRemote: boolean;
		currentBranch: string;
		hasChanges: boolean;
		remoteUrl: string;
	}> {
		const isRepo = await this.isGitRepository();
		if (!isRepo) {
			return {
				isRepo: false,
				hasRemote: false,
				currentBranch: '',
				hasChanges: false,
				remoteUrl: ''
			};
		}

		const [hasRemote, currentBranch, hasChanges, remoteUrl] = await Promise.all([
			this.hasRemote(),
			this.getCurrentBranch(),
			this.hasChanges(),
			this.getRemoteUrl()
		]);

		return {
			isRepo,
			hasRemote,
			currentBranch,
			hasChanges,
			remoteUrl
		};
	}
}
